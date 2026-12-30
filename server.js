const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const EXCHANGE_RATE = 1450;

// معاملات تحويل تقريبية للعرض فقط في حال لم يكن السعر بالدولار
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

async function resolveFinalUrl(inputUrl) {
  let current = inputUrl;
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
    'Cookie': 'region=US; currency=USD; site=us'
  };

  for (let i = 0; i < 6; i++) {
    const res = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(10000)
    });

    const location = res.headers.get('location');
    const contentType = res.headers.get('content-type') || '';
    console.log(`[SHEIN hop ${i + 1}] status=${res.status} type=${contentType} url=${current}`);

    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }

    const html = await res.text().catch(() => '');
    console.log(`[SHEIN final] status=${res.status} htmlLen=${html.length}`);
    return { finalUrl: current, html, status: res.status };
  }

  return { finalUrl: current, html: '', status: 302 };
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
  if (!node || depth > 8 || out.length >= 30) return;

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
    node.mainImage ||
    node.thumbnail ||
    (Array.isArray(node.images) ? node.images[0] : '');

  const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
  const rawPrice =
    offers?.price ??
    node.salePrice?.amount ??
    node.salePrice ??
    node.retailPrice?.amount ??
    node.retailPrice ??
    node.price;

  const currency =
    offers?.priceCurrency ||
    node.currency ||
    node.salePrice?.currency ||
    'USD';

  const parsedPrice = parsePriceValue(rawPrice);
  const cleanName = decodeHtmlEntities(String(rawName || ''));
  const cleanImage = normalizeImageUrl(rawImage, baseUrl);

  if (cleanName && parsedPrice) {
    const qty = Math.max(1, parseInt(node.quantity || node.qty || 1, 10) || 1);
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
  const ldMatches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      collectItemsFromJsonNode(parsed, baseUrl, items);
    } catch {
      // تجاهل JSON-LD غير الصالح
    }
  }

  // 2) كائنات JSON مضمّنة شائعة (مثل __NUXT__ / __INITIAL_STATE__ / gbRawData)
  const stateMatches = [
    ...html.matchAll(/(?:window\.__[A-Z0-9_]+__|gbRawData|goodsDetail)\s*=\s*(\{[\s\S]{20,200000}?\});?/g)
  ];
  for (const m of stateMatches) {
    try {
      const parsed = JSON.parse(m[1]);
      collectItemsFromJsonNode(parsed, baseUrl, items);
    } catch {
      // تجاهل الحالات الجزئية
    }
  }

  // إزالة التكرار حسب الاسم والسعر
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
  const matches = [...html.matchAll(/(?:KWD|KD|USD|\$)\s*([0-9]+(?:\.[0-9]{1,2})?)/gi)];
  for (const m of matches) {
    const val = parsePriceValue(m[1]);
    if (val) prices.push(val);
  }
  return prices;
}

function extractProductsFromPage(html, baseUrl) {
  if (!html) return [];

  // الأولوية 1: منتجات مهيكلة من JSON-LD أو بيانات الصفحة المضمّنة
  const jsonItems = extractItemsFromJsonScripts(html, baseUrl);
  if (jsonItems.length) return jsonItems;

  // الأولوية 2: بيانات og/twitter مع أول سعر مقروء من الصفحة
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

  // الأولوية 3: سعر خام فقط بدون تفاصيل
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

    if (!items.length) {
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
