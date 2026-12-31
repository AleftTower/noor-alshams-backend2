'use strict';

const express = require('express');
const crypto = require('crypto');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || process.env.WORKER_PORT || 4000;
const WORKER_TOKEN = (process.env.WORKER_TOKEN || '').trim();
const STORE_NAME = (process.env.STORE_NAME || 'noor-al-shams').trim();
const SCRAPER_PROXY_URL = (process.env.SCRAPER_PROXY_URL || '').trim();
const CACHE_TTL_MS = Number.isFinite(Number(process.env.CACHE_TTL_MS))
  ? Math.max(0, Number(process.env.CACHE_TTL_MS))
  : 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const EXCHANGE_RATE = Number(process.env.EXCHANGE_RATE || 1450);
const ROUND_ITEM_TO = Number(process.env.ROUND_ITEM_TO || 50);
const ROUND_TOTAL_TO = Number(process.env.ROUND_TOTAL_TO || 500);
const PRICE_FIELD = (process.env.PRICE_FIELD || 'retail').toLowerCase().trim(); // 'retail' | 'unit'

const TARGET_GOODS_IDS = new Set(
  (process.env.PRICE_DEBUG_IDS || '569933925,428611088,52612368,581413206')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

function resolvePriceMarkup() {
  const raw = Number.parseFloat(process.env.PRICE_MARKUP || '1');
  if (!Number.isFinite(raw) || raw <= 0.5 || raw > 2) return 1;
  return Number(raw.toFixed(4));
}

const PRICE_MARKUP = resolvePriceMarkup();

app.use(express.json({ limit: '512kb' }));

const cache = new Map();
let browserPromise = null;

function getCached(key) {
  if (CACHE_TTL_MS <= 0) return null;
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  if (CACHE_TTL_MS <= 0) return;
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

function roundUpToStep(value, step = 1) {
  const n = Number(value) || 0;
  if (!step || step <= 1) return Math.ceil(n);
  return Math.ceil(n / step) * step;
}

function roundUsd(value) {
  const n = Number(value) || 0;
  return Number(n.toFixed(2));
}

function generateQuoteId() {
  return 'Q-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function extractGroupId(input = '') {
  const text = String(input || '');
  try {
    const parsed = new URL(text);
    const direct = parsed.searchParams.get('group_id') || parsed.searchParams.get('groupId');
    if (direct) return direct;
  } catch {}
  const match = text.match(/group[_-]?id["'=:\s]+([A-Za-z0-9+/=_-]{16,})/i);
  if (match) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return '';
}

function forceMobileKwCartUrl(groupId = '') {
  if (!groupId) return '';
  return `https://m.shein.com/ar/cart/share/landing?group_id=${encodeURIComponent(groupId)}&local_country=KW&cart_share=1`;
}

async function resolveForcedMobileCartUrl(page, originalUrl, hints = []) {
  const candidates = [page.url(), originalUrl, ...hints];
  for (const c of candidates) {
    const gid = extractGroupId(c);
    if (gid) return { groupId: gid, cartUrl: forceMobileKwCartUrl(gid) };
  }

  try {
    const html = await page.content();
    const gid = extractGroupId(html);
    if (gid) return { groupId: gid, cartUrl: forceMobileKwCartUrl(gid) };
  } catch {}

  try {
    const u = new URL(page.url() || originalUrl);
    u.hostname = 'm.shein.com';
    if (!u.searchParams.get('local_country')) u.searchParams.set('local_country', 'KW');
    if (!u.searchParams.get('cart_share')) u.searchParams.set('cart_share', '1');
    return { groupId: '', cartUrl: u.toString() };
  } catch {
    return { groupId: '', cartUrl: page.url() || originalUrl };
  }
}

function buildProxyConfig(rawProxyUrl) {
  if (!rawProxyUrl) return null;
  try {
    const u = new URL(rawProxyUrl);
    const cfg = { server: `${u.protocol}//${u.host}` };
    if (u.username) cfg.username = decodeURIComponent(u.username);
    if (u.password) cfg.password = decodeURIComponent(u.password);
    return cfg;
  } catch {
    console.warn('[worker] invalid SCRAPER_PROXY_URL ignored');
    return null;
  }
}

async function getBrowser() {
  if (!browserPromise) {
    const proxy = buildProxyConfig(SCRAPER_PROXY_URL);
    const launchOptions = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled'
      ]
    };
    if (proxy) {
      launchOptions.proxy = proxy;
      console.log('[worker] proxy enabled:', proxy.server);
    }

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
    return Number.isFinite(raw) && raw > 0 && raw < 50000 ? roundUsd(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '').trim();
  const match = cleaned.match(/([0-9]+(?:\.[0-9]{1,2})?)/);
  if (!match) return null;
  const val = parseFloat(match[1]);
  return Number.isFinite(val) && val > 0 && val < 50000 ? roundUsd(val) : null;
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
  return roundUsd(amount * factor);
}

function extractPriceUsdFromNode(node) {
  const offers = Array.isArray(node?.offers) ? node.offers[0] : node?.offers;
  const priceObjs =
    PRICE_FIELD === 'unit'
      ? [
          node?.priceData?.unitPrice?.price,
          node?.salePrice,
          node?.sale_price,
          node?.currentPrice,
          node?.current_price,
          node?.showUnitPriceInfo?.price,
          node?.retailPrice,
          node?.retail_price
        ]
      : [
          node?.retailPrice,
          node?.retail_price,
          node?.salePrice,
          node?.sale_price,
          node?.currentPrice,
          node?.current_price,
          node?.showUnitPriceInfo?.price,
          node?.priceData?.unitPrice?.price
        ];

  for (const p of priceObjs.filter((x) => x && typeof x === 'object')) {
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

function extractOrigPriceUsdFromNode(node, currentUsd) {
  const origCandidates = [
    node?.priceData?.originalPrice?.price?.usdAmount,
    node?.priceData?.originalPrice?.price?.amount,
    node?.marketPrice?.amount,
    node?.market_price,
    node?.originalPrice?.amount,
    node?.original_price,
    node?.linePrice?.amount,
    node?.line_price
  ];

  for (const c of origCandidates) {
    const amt = parsePrice(c);
    if (amt !== null && amt > currentUsd) {
      return amt;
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
  if (!node || depth > 10 || out.length >= 50) return;

  if (Array.isArray(node)) {
    for (const item of node) {
      collectCartItemsFromJson(item, out, depth + 1, pathKey, allowAny);
    }
    return;
  }
  if (typeof node !== 'object') return;

  const isCartContext =
    allowAny || /cart|share|bag|goods_?list|item_?list|order_?goods|sku_?list|normalProducts/i.test(pathKey);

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

  const goodsId = node.goods_id || node.goodsId || node.id || '';
  const sku = node.sku || node.sku_code || node.itemSku || node.skuCode || '';
  const lowStock = node.lowStock ?? node.low_stock ?? null;
  const available = node.available !== false && node.is_sold_out !== true;
  const looksLikeProduct = Boolean(name && extracted && (image || variant || goodsId || sku));

  if (isCartContext && looksLikeProduct) {
    const rawQty = parseInt(node.quantity ?? node.qty ?? node.goods_num ?? 1, 10);
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(rawQty, 50) : 1;
    const origUsd = extractOrigPriceUsdFromNode(node, extracted.priceUsd);

    out.push({
      id: String(goodsId || sku || '').trim(),
      goodsId: String(goodsId || '').trim(),
      sku: String(sku || '').trim() || null,
      name: String(name).trim().slice(0, 220),
      variant: String(variant || '').trim().slice(0, 120),
      attr: String(variant || '').trim().slice(0, 120),
      quantity: qty,
      priceUsd: extracted.priceUsd,
      origPriceUsd: origUsd,
      image: typeof image === 'string' ? image : '',
      available,
      lowStock,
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
  const byKey = new Map();

  for (const item of items) {
    const skuOrId = item.sku || item.goodsId || item.id || item.name.toLowerCase();
    const key = `${skuOrId}|${(item.variant || '').toLowerCase()}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      continue;
    }

    if (existing._priceSource !== 'usdAmount' && item._priceSource === 'usdAmount') {
      byKey.set(key, item);
    }
  }

  return [...byKey.values()].map(({ goodsId, _rawPrice, _currency, _priceSource, ...clean }) => clean);
}

function traceTargetPriceNodes(root, responseUrl, status) {
  if (!TARGET_GOODS_IDS.size) return;
  const visited = new WeakSet();

  function walk(node, path = '$', depth = 0) {
    if (!node || typeof node !== 'object' || depth > 20) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${path}[${i}]`, depth + 1));
      return;
    }

    const goodsId = String(node.goods_id ?? node.goodsId ?? '');
    if (TARGET_GOODS_IDS.has(goodsId)) {
      const priceFields = {};
      for (const [key, value] of Object.entries(node)) {
        if (/price|amount|currency|discount|promotion|sku|quantity|goods_num/i.test(key)) {
          priceFields[key] = value;
        }
      }

      console.log(
        '[PRICE_TRACE]',
        JSON.stringify({
          status,
          responseUrl: responseUrl.slice(0, 140),
          path,
          goodsId,
          skuId: node.sku_id ?? node.skuId ?? node.sku_code ?? node.sku ?? null,
          quantity: node.quantity ?? node.qty ?? node.goods_num ?? null,
          priceFields
        })
      );
    }

    for (const [key, value] of Object.entries(node)) {
      if (value && typeof value === 'object') {
        walk(value, `${path}.${key}`, depth + 1);
      }
    }
  }

  walk(root);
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
  res.json({
    ok: true,
    store: STORE_NAME,
    cacheSize: cache.size,
    cacheTtlMs: CACHE_TTL_MS,
    proxyConfigured: Boolean(SCRAPER_PROXY_URL),
    priceField: PRICE_FIELD,
    priceMarkup: PRICE_MARKUP,
    exchangeRate: EXCHANGE_RATE,
    roundTo: ROUND_ITEM_TO,
    totalRoundTo: ROUND_TOTAL_TO
  });
});

app.post('/scrape', async (req, res) => {
  if (WORKER_TOKEN) {
    const token = String(req.headers['x-worker-token'] || '').trim();
    if (token !== WORKER_TOKEN) {
      return res.status(401).json({ success: false, error: 'Unauthorized worker token' });
    }
  }

  const url = String(req.body?.url || '').trim();
  const sharedLink = String(req.body?.sharedLink || url).trim();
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

  const requestedGroupId = String(req.body?.groupId || extractGroupId(url) || extractGroupId(sharedLink) || '');
  const cacheKey = requestedGroupId ? `kw:${requestedGroupId}:${PRICE_FIELD}` : `${url}:${PRICE_FIELD}`;

  const cached = getCached(cacheKey);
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
      { name: 'local_country', value: 'KW', domain: '.shein.com', path: '/' },
      { name: 'site_uid', value: 'kw', domain: '.shein.com', path: '/' },
      { name: 'lang', value: 'ar', domain: '.shein.com', path: '/' }
    ]);

    const page = await context.newPage();
    page.setDefaultTimeout(35000);

    const bffCartItems = [];
    const cartJsonCandidates = [];
    const fallbackJsonCandidates = [];
    const apiUrls = [];
    const redirectHints = [];

    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'media' || type === 'font' || type === 'stylesheet') {
        return route.abort();
      }
      return route.continue();
    });

    page.on('response', async (response) => {
      const reqUrl = response.url();
      const loc = response.headers()['location'];
      if (loc && redirectHints.length < 15) redirectHints.push(loc);

      const contentType = response.headers()['content-type'] || '';
      const isBffLanding = reqUrl.includes('/bff-api/order/cart/share/landing');
      const isCartApi = /cart\/share|share_cart|share\/detail|group_detail/i.test(reqUrl);
      const isInterestingUrl = /appjump|share|cart|group|goods/i.test(reqUrl);

      if (!contentType.includes('application/json') && !isInterestingUrl) return;
      if (apiUrls.length < 25) apiUrls.push(`${response.status()} ${reqUrl.slice(0, 120)}`);

      if (response.status() !== 200) return;

      try {
        const json = await response.json();

        // تتبع تشخيصي بدون تغيير السعر
        traceTargetPriceNodes(json, reqUrl, response.status());

        if (isBffLanding && Array.isArray(json?.info?.normalProducts)) {
          for (const p of json.info.normalProducts) {
            const extracted = extractPriceUsdFromNode(p);
            if (!extracted) continue;
            const rawQty = parseInt(p.quantity ?? p.qty ?? p.goods_num ?? 1, 10);
            const qty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(rawQty, 50) : 1;
            const origUsd = extractOrigPriceUsdFromNode(p, extracted.priceUsd);

            bffCartItems.push({
              id: String(p.goods_id ?? p.sku_code ?? '').trim(),
              sku: String(p.sku_code ?? p.sku_id ?? '').trim() || null,
              name: String(p.goods_name || '').trim().slice(0, 220),
              variant: String(p.goodsAttr || '').trim().slice(0, 120),
              attr: String(p.goodsAttr || '').trim().slice(0, 120),
              quantity: qty,
              priceUsd: extracted.priceUsd,
              origPriceUsd: origUsd,
              image: typeof p.goods_img === 'string' ? p.goods_img : '',
              available: p.is_sold_out !== true && p.available !== false,
              lowStock: p.lowStock ?? p.low_stock ?? null
            });
          }
          return;
        }

        if (isCartApi) {
          collectCartItemsFromJson(json, cartJsonCandidates, 0, 'cart_share', true);
        } else if (/share|cart/i.test(reqUrl)) {
          collectCartItemsFromJson(json, cartJsonCandidates, 0, reqUrl, false);
        } else {
          collectCartItemsFromJson(json, fallbackJsonCandidates, 0, reqUrl, false);
        }
      } catch {}
    });

    const initialUrl = requestedGroupId ? forceMobileKwCartUrl(requestedGroupId) : sharedLink || url;
    console.log('[worker] navigating (KW/USD):', initialUrl);

    await page.goto(initialUrl, { waitUntil: 'domcontentloaded' });
    await page
      .waitForFunction(() => location.href.includes('/cart/share/landing'), { timeout: 20000 })
      .catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(4000);

    const forced = await resolveForcedMobileCartUrl(page, url, [sharedLink, ...redirectHints]);
    const targetUrl = forced.cartUrl || initialUrl;
    const resolvedGroupId = forced.groupId || requestedGroupId;

    if (
      targetUrl &&
      page.url() !== targetUrl &&
      (!/local_country=KW/i.test(page.url()) || !/^https:\/\/m\.shein\.com/i.test(page.url()))
    ) {
      console.log('[worker] forcing mobile KW url:', targetUrl);
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(4000);
    }

    const resolvedUrl = page.url();
    const domData = await safeEvaluateDom(page);

    const domItems = [];
    for (const ld of domData.ldScripts) {
      collectCartItemsFromJson(ld, domItems, 0, 'ld_json', true);
    }

    const baseItems = bffCartItems.length
      ? bffCartItems
      : dedupeItems(cartJsonCandidates.length ? cartJsonCandidates : [...domItems, ...fallbackJsonCandidates]);

    const elapsedMs = Date.now() - startedAt;

    if (!baseItems.length) {
      console.log('[worker] no items:', {
        elapsedMs,
        captcha: domData.hasCaptcha,
        resolvedUrl,
        apiUrls
      });

      return res.status(422).json({
        success: false,
        code: 'SHEIN_PROTECTED',
        captchaDetected: domData.hasCaptcha,
        resolvedUrl,
        groupId: resolvedGroupId,
        cartUrl: targetUrl,
        error: 'تعذر استخراج القطع تلقائياً من صفحة مشاركة السلة. يرجى المحاولة مرة أخرى.'
      });
    }

    const items = baseItems.map((item) => {
      const usd = roundUsd(item.priceUsd * PRICE_MARKUP);
      const origUsd = item.origPriceUsd ? roundUsd(item.origPriceUsd * PRICE_MARKUP) : null;
      const iqd = roundUpToStep(usd * EXCHANGE_RATE, ROUND_ITEM_TO);
      const iqdBefore = origUsd && origUsd > usd ? roundUpToStep(origUsd * EXCHANGE_RATE, ROUND_ITEM_TO) : null;
      const discount = origUsd && origUsd > usd ? Math.round(((origUsd - usd) / origUsd) * 100) : 0;

      return {
        id: item.id || null,
        sku: item.sku || null,
        name: item.name,
        attr: item.attr || item.variant || '',
        variant: item.variant || item.attr || '',
        image: item.image,
        url: item.id ? `https://m.shein.com/ar/item-p-${item.id}.html` : '',
        localPrice: `$${usd}`,
        usd,
        priceUsd: usd,
        iqd,
        iqdBefore,
        discount,
        available: item.available !== false,
        lowStock: item.lowStock ?? null,
        quantity: item.quantity
      };
    });

    console.log(
      '[worker] items debug:',
      items.map((x) => ({
        id: x.id,
        sku: x.sku,
        usd: x.usd,
        iqd: x.iqd,
        iqdBefore: x.iqdBefore,
        discount: x.discount,
        qty: x.quantity
      }))
    );

    const totalUsd = roundUsd(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0)
    );
    const totalIqd = roundUpToStep(totalUsd * EXCHANGE_RATE, ROUND_TOTAL_TO);

    const payload = {
      success: true,
      store: STORE_NAME,
      quoteId: generateQuoteId(),
      createdAt: new Date().toISOString(),
      groupId: resolvedGroupId,
      cartUrl: targetUrl,
      sharedLink,
      resolvedUrl,
      source: bffCartItems.length ? 'bff_landing' : 'fallback',
      items,
      availableCount: items.filter((i) => i.available !== false).length,
      totalUsd,
      totalIqd,
      rate: EXCHANGE_RATE,
      exchangeRate: EXCHANGE_RATE,
      roundTo: ROUND_ITEM_TO,
      totalRoundTo: ROUND_TOTAL_TO,
      markup: PRICE_MARKUP,
      priceField: PRICE_FIELD,
      summaryToken: crypto.randomBytes(16).toString('base64url')
    };
    console.log('[worker] success:', { elapsedMs, source: payload.source, count: items.length, totalUsd, totalIqd });
    setCached(cacheKey, payload);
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
  console.log(
    `Playwright worker running on http://localhost:${PORT} (markup=${PRICE_MARKUP}, field=${PRICE_FIELD}, roundTotal=${ROUND_TOTAL_TO})`
  );
});
