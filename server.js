const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const EXCHANGE_RATE = 1450;

// معاملات تحويل تقريبية للعرض فقط إذا لم يكن السعر بالدولار
const CURRENCY_TO_USD = {
  USD: 1,
  KWD: 3.25,
  KD: 3.25,
  SAR: 0.266,
  AED: 0.272,
  QAR: 0.274,
  BHD: 2.65
};

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function isAllowedUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    return (
      /(^|\.)shein\.com$|(^|\.)shein\.co\.uk$|(^|\.)shein\.kw$|(^|\.)onelink\.me$|(^|\.)shein\.top$/i.test(parsed.hostname) ||
      parsed.hostname.includes('shein')
    );
  } catch {
    return false;
  }
}

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\\u002F/g, '/')
    .trim();
}

function safeDecodeComponent(val = '') {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function normalizeImageUrl(img, baseUrl) {
  if (!img || typeof img !== 'string') return '';
  const clean = decodeHtmlEntities(img).replace(/\\\//g, '/');
  if (clean.startsWith('//')) return `https:${clean}`;
  try {
    return new URL(clean, baseUrl).toString();
  } catch {
    return '';
  }
}

function parsePriceValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 && raw < 5000 ? raw : null;
  if (typeof raw !== 'string') return null;
  const match = raw.replace(/,/g, '').match(/([0-9]+(?:\.[0-9]{1,2})?)/);
  if (!match) return null;
  const val = parseFloat(match[1]);
  return Number.isFinite(val) && val > 0 && val < 5000 ? val : null;
}

function toUsd(price, currency = 'USD') {
  const code = String(currency || 'USD').toUpperCase().trim();
  const factor = CURRENCY_TO_USD[code] ?? 1;
  return Number((price * factor).toFixed(2));
}

function canonicalUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.hostname}${u.pathname}`.toLowerCase();
  } catch {
    return String(rawUrl).toLowerCase();
  }
}

function extractUrlParamRedirect(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const keys = ['af_web_dp', 'af_dp', 'redirect_url', 'redirectUrl', 'url', 'target', 'deep_link_value'];
    for (const key of keys) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      const decoded = safeDecodeComponent(val).trim();
      if (/^https?:\/\//i.test(decoded) && isAllowedUrl(decoded)) {
        return decoded;
      }
    }
  } catch {
    // تجاهل الروابط غير القابلة للتحليل
  }
  return '';
}

function extractRedirectFromHtml(html, baseUrl) {
  if (!html) return '';
  const isAppJumpPage = /\/h5\/sharejump\/appjump/i.test(baseUrl);

  // 1) meta refresh (تجاهل إذا كان يشير لنفس مسار appjump)
  const metaRefresh = html.match(
    /<meta[^>]+http-equiv=["']refresh["'][^>]*content=["'][^;]*;\s*url=([^"']+)["']/i
  );
  if (metaRefresh?.[1]) {
    try {
      const target = new URL(decodeHtmlEntities(metaRefresh[1]).trim(), baseUrl).toString();
      if (isAllowedUrl(target) && !(isAppJumpPage && /\/h5\/sharejump\/appjump/i.test(target))) {
        return target;
      }
    } catch {
      // تجاهل
    }
  }

  // 2) روابط مضمّنة في السكربتات أو السمات
  const paramMatch = html.match(
    /(?:af_web_dp|af_dp|redirect_?url|deeplink|web_url)["']?\s*[:=]\s*["'](https?:\/\/[^"'\s<>]+)["']/i
  );
  if (paramMatch?.[1]) {
    const decoded = safeDecodeComponent(decodeHtmlEntities(paramMatch[1]));
    if (isAllowedUrl(decoded) && !(isAppJumpPage && /\/h5\/sharejump\/appjump/i.test(decoded))) {
      return decoded;
    }
  }

  // 3) رابط shein مباشر داخل HTML الوسيط (فقط إذا لم نكن أصلاً في appjump)
  if (!isAppJumpPage) {
    const sheinHref = html.match(
      /https?:\/\/(?:[a-z0-9-]+\.)?shein\.[a-z.]+\/[^\s"'<>)]+/i
    );
    if (sheinHref?.[0]) {
      const cleaned = decodeHtmlEntities(sheinHref[0]);
      if (isAllowedUrl(cleaned)) return cleaned;
    }
  }

  return '';
}

async function fetchWithHeaders(url) {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
    'Cookie': 'region=US; currency=USD; site=us'
  };

  return fetch(url, {
    method: 'GET',
    redirect: 'manual',
    headers,
    signal: AbortSignal.timeout(10000)
  });
}

async function resolveFinalUrl(inputUrl) {
  let current = extractUrlParamRedirect(inputUrl) || inputUrl;
  const visited = new Set();
  const visitedPaths = new Set();
  let lastStatus = 0;
  let lastHtml = '';

  for (let i = 0; i < 8; i++) {
    const pathKey = canonicalUrlKey(current);
    if (visited.has(current)) {
      console.log(`[SHEIN loop-stop] already visited exact ${current}`);
      break;
    }
    visited.add(current);

    const res = await fetchWithHeaders(current);
    lastStatus = res.status;
    const location = res.headers.get('location');
    const contentType = res.headers.get('content-type') || '';
    console.log(`[SHEIN hop ${i + 1}] status=${res.status} type=${contentType} url=${current}`);

    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }

    const html = await res.text().catch(() => '');
    lastHtml = html;
    console.log(`[SHEIN page] status=${res.status} htmlLen=${html.length} url=${current}`);

    // إذا تكرر نفس المسار (مثل appjump) مع نفس المحتوى تقريباً، نوقف التوجيه ونبدأ الاستخراج
    if (visitedPaths.has(pathKey) && /\/h5\/sharejump\/appjump/i.test(current)) {
      console.log(`[SHEIN appjump-stop] stopping repeated appjump redirect`);
      break;
    }
    visitedPaths.add(pathKey);

    const embeddedRedirect = extractRedirectFromHtml(html, current);
    if (embeddedRedirect && !visited.has(embeddedRedirect)) {
      console.log(`[SHEIN html-redirect] -> ${embeddedRedirect}`);
      current = embeddedRedirect;
      continue;
    }

    return { finalUrl: current, html, status: res.status };
  }

  return { finalUrl: current, html: lastHtml, status: lastStatus };
}

function extractMetaTags(html, baseUrl) {
  const getMeta = (pattern) => {
    const m = html.match(pattern);
    return m ? decodeHtmlEntities(m[1]) : '';
  };

  const title =
    getMeta(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    getMeta(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i) ||
    getMeta(/<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i);

  const image = normalizeImageUrl(
    getMeta(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      getMeta(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      getMeta(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i),
    baseUrl
  );

  return { title, image };
}

function collectItemsFromJsonNode(node, baseUrl, out, depth = 0) {
  if (!node || depth > 9 || out.length >= 40) return;

  if (Array.isArray(node)) {
    for (const entry of node) collectItemsFromJsonNode(entry, baseUrl, out, depth + 1);
    return;
  }

  if (typeof node !== 'object') return;

  const rawName =
    node.name ||
    node.goods_name ||
    node.goodsName ||
    node.title ||
    node.productName ||
    '';

  const rawImage =
    node.image ||
    node.goods_img ||
    node.goodsImg ||
    node.goods_thumb ||
    node.mainImage ||
    node.thumbnail ||
    (Array.isArray(node.images) ? node.images[0] : '');

  const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
  const rawPrice =
    offers?.price ??
    node.salePrice?.amount ??
    node.salePrice ??
    node.sale_price?.amount ??
    node.sale_price ??
    node.retailPrice?.amount ??
    node.retailPrice ??
    node.unit_price ??
    node.price;

  const currency =
    offers?.priceCurrency ||
    node.currency ||
    node.salePrice?.currency ||
    node.sale_price?.currency ||
    'USD';

  const parsedPrice = parsePriceValue(rawPrice);
  const cleanName = decodeHtmlEntities(String(rawName || ''));
  const cleanImage = normalizeImageUrl(rawImage, baseUrl);

  if (cleanName && parsedPrice) {
    const qty = Math.max(1, parseInt(node.quantity || node.qty || node.goods_num || 1, 10) || 1);
    out.push({
      name: cleanName.slice(0, 140),
      quantity: qty,
      priceUsd: toUsd(parsedPrice, currency),
      image: cleanImage
    });
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      collectItemsFromJsonNode(val, baseUrl, out, depth + 1);
    }
  }
}

function extractItemsFromJsonScripts(html, baseUrl) {
  const items = [];

  // 1) JSON-LD
  const ldMatches = [
    ...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
  ];
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      collectItemsFromJsonNode(parsed, baseUrl, items);
    } catch {
      // تجاهل JSON-LD غير الصالح
    }
  }

  // 2) كائنات JSON مضمّنة في السكربتات
  const stateMatches = [
    ...html.matchAll(/(?:window\.__[A-Z0-9_]+__|gbRawData|goodsDetail|shareData)\s*=\s*(\{[\s\S]{20,250000}?\});?/g)
  ];
  for (const m of stateMatches) {
    try {
      const parsed = JSON.parse(m[1]);
      collectItemsFromJsonNode(parsed, baseUrl, items);
    } catch {
      // تجاهل الحالات الجزئية
    }
  }

  // 3) مصفوفات أو كائنات نصية شائعة لمنتجات SHEIN داخل HTML
  const rawGoodsMatches = [
    ...html.matchAll(/"goods_name"\s*:\s*"([^"]{2,140})"[\s\S]{0,600}?"(?:sale_price|retail_price|price)"\s*:\s*\{?\s*"?amount"?\s*:?\s*"?([0-9]+(?:\.[0-9]{1,2})?)"?/gi)
  ];
  for (const m of rawGoodsMatches) {
    const price = parsePriceValue(m[2]);
    if (price) {
      items.push({
        name: decodeHtmlEntities(m[1]).slice(0, 140),
        quantity: 1,
        priceUsd: price,
        image: ''
      });
    }
  }

  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.name.toLowerCase()}|${item.priceUsd}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractPricesFromHtml(html) {
  const prices = [];
  const matches = [...html.matchAll(/(?:US\$|KWD|KD|USD|\$)\s*([0-9]+(?:\.[0-9]{1,2})?)/gi)];
  for (const m of matches) {
    const val = parsePriceValue(m[1]);
    if (val) prices.push(val);
  }
  return prices;
}

function extractProductsFromPage(html, baseUrl) {
  if (!html) return [];

  const jsonItems = extractItemsFromJsonScripts(html, baseUrl);
  if (jsonItems.length) return jsonItems;

  const meta = extractMetaTags(html, baseUrl);
  const prices = extractPricesFromHtml(html);
  if (prices.length && (meta.title || meta.image)) {
    return [
      {
        name: meta.title || 'منتج من SHEIN (مقروء من الرابط)',
        quantity: 1,
        priceUsd: Number(prices[0].toFixed(2)),
        image: meta.image
      }
    ];
  }

  if (prices.length) {
    return [
      {
        name: 'سلة SHEIN (مقروءة من الرابط)',
        quantity: 1,
        priceUsd: Number(prices[0].toFixed(2)),
        image: ''
      }
    ];
  }

  return [];
}

app.post('/api/calculate', async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim();
  if (!isAllowedUrl(rawUrl)) {
    return res.status(400).json({
      success: false,
      error: 'الرابط غير صالح أو ليس من روابط مشاركة SHEIN.'
    });
  }

  try {
    const { finalUrl, html, status } = await resolveFinalUrl(rawUrl);
    const items = extractProductsFromPage(html, finalUrl);
    console.log(`[SHEIN extract] items=${items.length} finalUrl=${finalUrl}`);

    if (!items.length) {
      const hints = html.match(/goods_name|salePrice|shareData|cart|captcha|verify/gi) || [];
      console.log(`[SHEIN hints] ${[...new Set(hints.map((h) => h.toLowerCase()))].join(', ')}`);

      return res.status(422).json({
        success: false,
        code: 'SHEIN_PROTECTED',
        upstreamStatus: status,
        resolvedUrl: finalUrl,
        error: 'رابط السلة محمي من SHEIN ولا يسمح بقراءة القطع تلقائياً. استخدم الحساب اليدوي بالأسفل.'
      });
    }

    const totalUsd = Number(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0).toFixed(2)
    );

    return res.json({
      success: true,
      resolvedUrl: finalUrl,
      exchangeRate: EXCHANGE_RATE,
      totalUsd,
      items
    });
  } catch (err) {
    console.error('[api/calculate error]', err?.message || err);
    return res.status(502).json({
      success: false,
      code: 'SHEIN_PROTECTED',
      error: 'تعذر الوصول إلى رابط السلة حالياً. استخدم الحساب اليدوي بالأسفل.'
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
