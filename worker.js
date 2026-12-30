const express = require('express');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || process.env.WORKER_PORT || 4000;
const WORKER_TOKEN = (process.env.WORKER_TOKEN || '').trim();
const PROXY_URL = (process.env.SCRAPER_PROXY_URL || '').trim();
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

app.use(express.json({ limit: '512kb' }));

const cache = new Map();
let browserPromise = null;

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

async function getBrowser() {
  if (!browserPromise) {
    const launchOptions = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled'
      ]
    };
    if (PROXY_URL) launchOptions.proxy = { server: PROXY_URL };

    console.log('[worker] launching chromium...');
    browserPromise = chromium.launch(launchOptions).catch((err) => {
      browserPromise = null;
      console.error('[worker] chromium launch failed:', err?.message || err);
      throw err;
    });
  }
  return browserPromise;
}

function parsePrice(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw < 50000 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '').trim();
  const match = cleaned.match(/([0-9]+(?:\.[0-9]{1,2})?)/);
  if (!match) return null;
  const val = parseFloat(match[1]);
  return Number.isFinite(val) && val > 0 && val < 50000 ? val : null;
}

function detectCurrencyFromPriceObj(priceObj, node, fallback = 'KWD') {
  const symbolText = [
    priceObj?.currency,
    priceObj?.amountWithSymbol,
    priceObj?.usdAmountWithSymbol,
    node?.currency,
    node?.currency_code,
    node?.currencyCode,
    node?.priceCurrency
  ]
    .filter(Boolean)
    .join(' ')
    .toUpperCase();

  if (/\bKD\b|KWD|د\.ك/i.test(symbolText)) return 'KWD';
  if (/\bSR\b|SAR|ر\.س/i.test(symbolText)) return 'SAR';
  if (/\bAED\b|د\.إ/i.test(symbolText)) return 'AED';
  if (/\bQAR\b|ر\.ق/i.test(symbolText)) return 'QAR';
  if (/\bBHD\b|د\.ب/i.test(symbolText)) return 'BHD';
  if (/US\$|\bUSD\b|\$/i.test(symbolText)) return 'USD';
  return fallback;
}

function normalizePriceToUsd(amount, currency = 'USD') {
  const code = String(currency || 'USD').toUpperCase().trim();
  const rates = {
    USD: 1,
    KWD: 3.25,
    KD: 3.25,
    SAR: 0.266,
    AED: 0.272,
    QAR: 0.274,
    BHD: 2.65
  };
  const factor = rates[code] ?? 1;
  return Number((amount * factor).toFixed(2));
}

function extractPriceUsdFromNode(node) {
  const offers = Array.isArray(node?.offers) ? node.offers[0] : node?.offers;
  const priceObjs = [
    node?.salePrice,
    node?.sale_price,
    node?.currentPrice,
    node?.current_price,
    node?.retailPrice,
    node?.retail_price
  ].filter((p) => p && typeof p === 'object');

  for (const p of priceObjs) {
    const amt = parsePrice(p.amount ?? p.value ?? p.price);
    const cur = detectCurrencyFromPriceObj(p, node, 'USD');

    if (amt !== null && cur === 'KWD') {
      const converted = normalizePriceToUsd(amt, 'KWD');
      return { priceUsd: converted, raw: amt, currency: 'KWD', source: 'kwd_amount' };
    }

    const usdAmount = parsePrice(p.usdAmount ?? p.usd_amount ?? p.usdAmountWithSymbol);
    if (usdAmount !== null) {
      return { priceUsd: usdAmount, raw: amt ?? usdAmount, currency: 'USD', source: 'usdAmount' };
    }

    if (amt !== null) {
      return { priceUsd: normalizePriceToUsd(amt, cur), raw: amt, currency: cur, source: 'priceObj' };
    }
  }

  const directCandidates = [
    node?.unit_price,
    node?.promotion_price,
    node?.promotionPrice,
    offers?.price,
    node?.price
  ];

  for (const c of directCandidates) {
    const amt = parsePrice(c);
    if (amt !== null) {
      const cur = detectCurrencyFromPriceObj(null, node, 'USD');
      return { priceUsd: normalizePriceToUsd(amt, cur), raw: amt, currency: cur, source: 'direct' };
    }
  }

  return null;
}

function isRecommendationKey(key = '') {
  return /recommend|similar|related|guess|may_?like|hot_?sale|upsell|cross_?sell|you_may/i.test(
    String(key)
  );
}

function collectCartItemsFromJson(node, out, depth = 0, pathKey = '', allowAny = false) {
  if (!node || depth > 10 || out.length >= 30) return;

  if (Array.isArray(node)) {
    for (const item of node) {
      collectCartItemsFromJson(item, out, depth + 1, pathKey, allowAny);
    }
    return;
  }
  if (typeof node !== 'object') return;

  const isCartContext =
    allowAny || /cart|share|bag|goods_?list|item_?list|order_?goods|sku_?list/i.test(pathKey);

  const name =
    node.name ||
    node.goods_name ||
    node.goodsName ||
    node.title ||
    node.product_name ||
    '';

  const image =
    node.image ||
    node.goods_img ||
    node.goodsImg ||
    node.goods_thumb ||
    node.mainImage ||
    node.thumbnail ||
    (Array.isArray(node.images) ? node.images[0] : '');

  const extracted = extractPriceUsdFromNode(node);

  const variant =
    node.variant ||
    node.attr_value ||
    node.sale_attr ||
    node.color_name ||
    node.size ||
    '';

  const looksLikeProduct = Boolean(
    name && extracted && (image || variant || node.goods_id || node.goodsId)
  );

  if (isCartContext && looksLikeProduct) {
    if (out.length === 0) {
  console.log('[worker] FULL ITEM KEYS:', JSON.stringify(node));
}
    const qty = Math.max(1, parseInt(node.quantity || node.qty || node.goods_num || 1, 10) || 1);
    out.push({
      name: String(name).trim().slice(0, 140),
      variant: String(variant || '').trim().slice(0, 80),
      quantity: Math.min(qty, 50),
      priceUsd: extracted.priceUsd,
      image: typeof image === 'string' ? image : '',
      _rawPrice: extracted.raw,
      _currency: extracted.currency,
      _priceSource: extracted.source
    });
  }

  for (const [k, val] of Object.entries(node)) {
    if (isRecommendationKey(k)) continue;
    if (val && typeof val === 'object') {
      const nextKey = pathKey ? `${pathKey}.${k}` : k;
      collectCartItemsFromJson(val, out, depth + 1, nextKey, allowAny);
    }
  }
}

function dedupeItems(items) {
  const seen = new Set();
  return items
    .filter((item) => {
      const key = `${item.name.toLowerCase()}|${item.variant.toLowerCase()}|${item.image}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ _rawPrice, _currency, _priceSource, ...clean }) => clean);
}

async function safeEvaluateDom(page, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await page.evaluate(() => {
        const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
        const ogImage = document.querySelector('meta[property="og:image"]')?.content || '';
        const bodyText = document.body?.innerText || '';
        const hasCaptcha = /captcha|verify|robot|security check/i.test(bodyText);

        const imgs = [...document.querySelectorAll('img')]
          .map((img) => ({
            src: img.currentSrc || img.src || img.getAttribute('data-src') || '',
            alt: img.alt || ''
          }))
          .filter((i) => /sheinimg\.com|imgltstatic\.com/i.test(i.src));

        const ldScripts = [...document.querySelectorAll('script[type="application/ld+json"]')]
          .map((s) => s.textContent || '')
          .map((raw) => {
            try {
              return JSON.parse(raw);
            } catch {
              return null;
            }
          })
          .filter(Boolean);

        return { ogTitle, ogImage, hasCaptcha, imgs, ldScripts };
      });
    } catch (err) {
      const msg = String(err?.message || '');
      const isContextDestroyed = msg.includes('Execution context was destroyed');
      if (!isContextDestroyed || attempt === retries) throw err;
      console.log(`[worker] context destroyed, retrying evaluate (${attempt}/${retries})...`);
      await page.waitForTimeout(1200);
    }
  }
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, cacheSize: cache.size, proxyConfigured: Boolean(PROXY_URL) });
});

app.post('/scrape', async (req, res) => {
  if (WORKER_TOKEN) {
    const token = String(req.headers['x-worker-token'] || '').trim();
    if (token !== WORKER_TOKEN) {
      return res.status(401).json({ success: false, error: 'Unauthorized worker token' });
    }
  }

  const url = String(req.body?.url || '').trim();
  console.log('[worker] received:', url || '(empty)');
  if (!url) return res.status(400).json({ success: false, error: 'Missing url' });

  const cached = getCached(url);
  if (cached) {
    console.log('[worker] cache hit:', { count: cached.items?.length || 0, totalUsd: cached.totalUsd });
    return res.json({ ...cached, cached: true });
  }

  let context;
  const startedAt = Date.now();

  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      locale: 'ar-KW',
      timezoneId: 'Asia/Kuwait',
      extraHTTPHeaders: {
        'Accept-Language': 'ar-KW,ar;q=0.9,en-US;q=0.8,en;q=0.7'
      },
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    });

    await context.addCookies([
      { name: 'currency', value: 'USD', domain: '.shein.com', path: '/' },
      { name: 'country', value: 'US', domain: '.shein.com', path: '/' },
      { name: 'site_uid', value: 'us', domain: '.shein.com', path: '/' },
      { name: 'lang', value: 'ar', domain: '.shein.com', path: '/' }
    ]);

    const page = await context.newPage();
    page.setDefaultTimeout(30000);

    const cartJsonCandidates = [];
    const fallbackJsonCandidates = [];
    const apiUrls = [];

    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'media' || type === 'font' || type === 'stylesheet') {
        return route.abort();
      }
      return route.continue();
    });

    page.on('response', async (response) => {
      const reqUrl = response.url();
      const contentType = response.headers()['content-type'] || '';
      const isCartApi = /cart\/share|share_cart|share\/detail|group_detail/i.test(reqUrl);
      const isInterestingUrl = /appjump|share|cart|group|goods/i.test(reqUrl);

      if (!contentType.includes('application/json') && !isInterestingUrl) return;
      if (apiUrls.length < 25) apiUrls.push(`${response.status()} ${reqUrl.slice(0, 120)}`);

      if (response.status() !== 200) return;

      try {
        const json = await response.json();
        if (isCartApi) {
          collectCartItemsFromJson(json, cartJsonCandidates, 0, 'cart_share', true);
        } else if (/share|cart/i.test(reqUrl)) {
          collectCartItemsFromJson(json, cartJsonCandidates, 0, reqUrl, false);
        } else {
          collectCartItemsFromJson(json, fallbackJsonCandidates, 0, reqUrl, false);
        }
      } catch {
        // تجاهل الاستجابات غير القابلة للتحليل كـ JSON
      }
    });

    console.log('[worker] navigating (KW)...');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page
      .waitForFunction(() => location.href.includes('/cart/share/landing'), { timeout: 15000 })
      .catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(4500);

    const domData = await safeEvaluateDom(page);

    const domItems = [];
    for (const ld of domData.ldScripts) {
      collectCartItemsFromJson(ld, domItems, 0, 'ld_json', true);
    }

    const rawPool = cartJsonCandidates.length
      ? cartJsonCandidates
      : [...domItems, ...fallbackJsonCandidates];

    console.log(
      '[worker] raw prices debug:',
      rawPool.slice(0, 10).map((x) => ({
        name: x.name.slice(0, 28),
        raw: x._rawPrice,
        cur: x._currency,
        src: x._priceSource,
        usd: x.priceUsd
      }))
    );

    const items = dedupeItems(rawPool);

    if (!items.length && (domData.ogTitle || domData.ogImage || domData.imgs.length)) {
      const priceMatch = await page.evaluate(() => {
        const txt = document.body?.innerText || '';
        const match = txt.match(/(?:US\$|\$|USD|KWD|KD|SAR|AED)\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
        return match ? { amount: parseFloat(match[1]), currency: match[0] } : null;
      });

      if (priceMatch?.amount > 0) {
        const currency = /KWD|KD/i.test(priceMatch.currency)
          ? 'KWD'
          : /SAR/i.test(priceMatch.currency)
            ? 'SAR'
            : /AED/i.test(priceMatch.currency)
              ? 'AED'
              : 'USD';

        items.push({
          name: domData.ogTitle || domData.imgs[0]?.alt || 'منتج من SHEIN',
          variant: '',
          quantity: 1,
          priceUsd: normalizePriceToUsd(priceMatch.amount, currency),
          image: domData.ogImage || domData.imgs[0]?.src || ''
        });
      }
    }

    const elapsedMs = Date.now() - startedAt;

    if (!items.length) {
      console.log('[worker] no items:', {
        elapsedMs,
        captcha: domData.hasCaptcha,
        resolvedUrl: page.url(),
        imgsCount: domData.imgs.length,
        apiUrls
      });

      return res.status(422).json({
        success: false,
        code: 'SHEIN_PROTECTED',
        captchaDetected: domData.hasCaptcha,
        resolvedUrl: page.url(),
        error: 'تعذر استخراج القطع تلقائياً من صفحة مشاركة السلة.'
      });
    }

    const totalUsd = Number(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0).toFixed(2)
    );

    const payload = { success: true, resolvedUrl: page.url(), totalUsd, items };
    console.log('[worker] success:', { elapsedMs, count: items.length, totalUsd });
    setCached(url, payload);
    return res.json(payload);
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    console.error('[worker error]', { elapsedMs, message: err?.message || String(err) });
    return res.status(502).json({
      success: false,
      code: 'WORKER_FAILED',
      error: 'فشل تشغيل جلسة المتصفح لجلب السلة.'
    });
  } finally {
    if (context) await context.close().catch(() => {});
  }
});

app.listen(PORT, () => {
  console.log(`Playwright worker running on http://localhost:${PORT}`);
});
