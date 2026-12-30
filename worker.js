const express = require('express');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || process.env.WORKER_PORT || 4000;
const WORKER_TOKEN = (process.env.WORKER_TOKEN || '').trim();
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

const rawMarkup = Number.parseFloat(process.env.PRICE_MARKUP || '1');
const PRICE_MARKUP = Number.isFinite(rawMarkup) && rawMarkup > 0.5 && rawMarkup <= 2 ? rawMarkup : 1;
// بعد الاختبار ضع المسار المثبت مثل: PRICE_PATH=salePrice
const PRICE_PATH = (process.env.PRICE_PATH || '').trim();
const DEBUG_PRICES = process.env.DEBUG_PRICES !== '0';
const MAX_ITEMS = 300;

// كل حقول usdAmount داخل عنصر المنتج مع مساراتها
function collectPrices(obj, path = '', out = {}, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return out;
  const usd = parsePrice(obj.usdAmount);
  if (usd !== null) out[path] = usd;
  for (const [k, v] of Object.entries(obj)) {
    collectPrices(v, path ? `${path}.${k}` : k, out, depth + 1);
  }
  return out;
}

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
    return Number.isFinite(raw) && raw > 0 && raw < 50000 ? Number(raw.toFixed(2)) : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '').trim();
  const match = cleaned.match(/([0-9]+(?:\.[0-9]{1,2})?)/);
  if (!match) return null;
  const val = parseFloat(match[1]);
  return Number.isFinite(val) && val > 0 && val < 50000 ? Number(val.toFixed(2)) : null;
}

function detectCurrencyFromPriceObj(priceObj, node, fallback = 'USD') {
  const symbolText = [
    priceObj?.currency,
    priceObj?.amountWithSymbol,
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
    node?.retailPrice,
    node?.retail_price,
    node?.salePrice,
    node?.sale_price,
    node?.currentPrice,
    node?.current_price,
    node?.showUnitPriceInfo?.price,
    node?.priceData?.unitPrice?.price
  ].filter((p) => p && typeof p === 'object');

  for (const p of priceObjs) {
    const usdAmount = parsePrice(p.usdAmount ?? p.usd_amount ?? p.usdAmountWithSymbol);
    const amt = parsePrice(p.amount ?? p.value ?? p.price);
    const cur = detectCurrencyFromPriceObj(p, node, 'USD');

    if (usdAmount !== null) {
      return { priceUsd: usdAmount, raw: amt ?? usdAmount, currency: 'USD', source: 'usdAmount' };
    }
    if (cur === 'USD' && amt !== null) {
      return { priceUsd: amt, raw: amt, currency: 'USD', source: 'shein_usd_amount' };
    }
    if (amt !== null) {
      return {
        priceUsd: normalizePriceToUsd(amt, cur),
        raw: amt,
        currency: cur,
        source: 'normalized_local'
      };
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
      return {
        priceUsd: cur === 'USD' ? amt : normalizePriceToUsd(amt, cur),
        raw: amt,
        currency: cur,
        source: 'direct'
      };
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
  if (!node || depth > 10 || out.length >= MAX_ITEMS) return;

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
    node.goodsAttr ||
    node.attr_value ||
    node.sale_attr ||
    node.color_name ||
    node.size ||
    '';

  const goodsId = node.goods_id || node.goodsId || node.sku_code || node.itemSku || '';
  const looksLikeProduct = Boolean(name && extracted && (image || variant || goodsId));

  if (isCartContext && looksLikeProduct) {
    const rawQty = parseInt(node.quantity ?? node.qty ?? node.goods_num ?? 1, 10);
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(rawQty, 50) : 1;

    out.push({
      goodsId: String(goodsId || '').trim(),
      name: String(name).trim().slice(0, 140),
      variant: String(variant || '').trim().slice(0, 80),
      quantity: qty,
      priceUsd: extracted.priceUsd,
      image: typeof image === 'string' ? image : '',
      _rawPrice: extracted.raw,
      _currency: extracted.currency,
      _priceSource: extracted.source,
      _path: pathKey,
      _prices: collectPrices(node)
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

// قائمة واحدة فقط (أكبر قائمة في رد واحد) حتى لا تتكرر القطع بين الردود،
// ثم تُجمع كميات الأسطر المتطابقة بدل حذفها.
function selectCartItems(responses) {
  const groups = [];
  for (const r of responses) {
    const byPath = new Map();
    for (const it of r.items) {
      if (!byPath.has(it._path)) byPath.set(it._path, []);
      byPath.get(it._path).push(it);
    }
    for (const list of byPath.values()) groups.push({ isCartApi: r.isCartApi, list });
  }
  groups.sort((a, b) => b.isCartApi - a.isCartApi || b.list.length - a.list.length);
  if (!groups.length) return { list: [], needsReview: false };

  const keyOf = (i) => `${i.goodsId || i.name}|${i.variant}`.toLowerCase();
  const byKey = new Map();
  let needsReview = false;
  for (const item of groups[0].list) {
    const existing = byKey.get(keyOf(item));
    if (existing) {
      existing.quantity += item.quantity;
      needsReview = true; // سطر مكرر: تحقق من الكمية
    } else byKey.set(keyOf(item), { ...item });
  }
  // قطع ظهرت في قوائم أخرى ولم تدخل الحساب
  if (groups.some((g) => g.list.some((i) => !byKey.has(keyOf(i))))) needsReview = true;
  if (responses.some((r) => r.items.length >= MAX_ITEMS)) needsReview = true;
  return { list: [...byKey.values()], needsReview };
}

async function safeEvaluateDom(page, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await page.evaluate(() => {
        const bodyText = document.body?.innerText || '';
        const hasCaptcha = /captcha|verify|robot|security check/i.test(bodyText);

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

        return { hasCaptcha, ldScripts };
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
  res.json({ ok: true, cacheSize: cache.size, proxyConfigured: false, priceMarkup: PRICE_MARKUP });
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

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return res.status(400).json({ success: false, error: 'Invalid url' });
  }

  if (
    !/^https?:$/.test(parsedUrl.protocol) ||
    !/shein\.com|onelink\.shein\.com|shein\.top/i.test(parsedUrl.hostname)
  ) {
    return res.status(400).json({ success: false, error: 'URL must be a valid SHEIN link' });
  }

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
      { name: 'country', value: 'KW', domain: '.shein.com', path: '/' },
      { name: 'site_uid', value: 'kw', domain: '.shein.com', path: '/' },
      { name: 'lang', value: 'ar', domain: '.shein.com', path: '/' }
    ]);

    const page = await context.newPage();
    page.setDefaultTimeout(35000);

    const responses = [];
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
        if (!isCartApi && !/share|cart/i.test(reqUrl)) return;
        const items = [];
        collectCartItemsFromJson(json, items, 0, isCartApi ? 'cart_share' : reqUrl, isCartApi);
        if (items.length) responses.push({ isCartApi, items });
      } catch {
        // تجاهل الاستجابات غير القابلة للتحليل كـ JSON
      }
    });

    console.log('[worker] navigating (KW/USD)...');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page
      .waitForFunction(() => location.href.includes('/cart/share/landing'), { timeout: 20000 })
      .catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(7000);

    const domData = await safeEvaluateDom(page);

    // لا نسعّر من ld+json أو ردود المنتجات العامة: فقط ردود السلة/المشاركة
    const { list, needsReview } = selectCartItems(responses);

    if (DEBUG_PRICES && list.length) {
      console.log('[debug items]', JSON.stringify(list.map((i) => ({
        id: i.goodsId, qty: i.quantity, ...i._prices
      }))));
      // سطر واحد جاهز للنسخ: مجموع السلة حسب كل حقل سعر
      const totals = {};
      for (const p of new Set(list.flatMap((i) => Object.keys(i._prices)))) {
        const found = list.filter((i) => i._prices[p] != null);
        const total = found.reduce((s, i) => s + i._prices[p] * i.quantity, 0);
        totals[p] = `${total.toFixed(2)} (${found.length}/${list.length})`;
      }
      console.log('[MATCH]', JSON.stringify(totals));
    }

    const elapsedMs = Date.now() - startedAt;

    if (!list.length) {
      console.log('[worker] no items:', {
        elapsedMs,
        captcha: domData.hasCaptcha,
        resolvedUrl: page.url(),
        apiUrls
      });

      return res.status(422).json({
        success: false,
        code: 'SHEIN_PROTECTED',
        captchaDetected: domData.hasCaptcha,
        resolvedUrl: page.url(),
        error: 'تعذر استخراج القطع تلقائياً من صفحة مشاركة السلة. يرجى المحاولة مرة أخرى.'
      });
    }

    if (PRICE_PATH && list.some((i) => !(i._prices[PRICE_PATH] > 0))) {
      return res.status(422).json({
        success: false,
        code: 'PRICE_MISSING',
        error: 'تعذر تحديد سعر إحدى القطع، استخدم الحساب اليدوي بالأسفل.'
      });
    }

    const items = list.map(({ goodsId, _rawPrice, _currency, _priceSource, _path, _prices, ...item }) => ({
      ...item,
      priceUsd: Number(((PRICE_PATH ? _prices[PRICE_PATH] : item.priceUsd) * PRICE_MARKUP).toFixed(2))
    }));

    const totalUsd = Number(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0).toFixed(2)
    );

    const payload = {
      success: true,
      resolvedUrl: page.url(),
      totalUsd,
      markup: PRICE_MARKUP,
      needsReview,
      items
    };
    console.log('[worker] success:', { elapsedMs, count: items.length, totalUsd, markup: PRICE_MARKUP });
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
  console.log(`Playwright worker running on http://localhost:${PORT} (markup=${PRICE_MARKUP})`);
});
