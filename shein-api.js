const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;
const EXCHANGE_RATE = Number(process.env.EXCHANGE_RATE || 1450);
const DELIVERY_FEE_IQD = Number(process.env.DELIVERY_FEE_IQD || 5000);
const PRICE_MARKUP = Number(process.env.PRICE_MARKUP || 1.0);

app.use(express.json({ limit: '512kb' }));

const MOBILE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'ar-KW,ar;q=0.9,en-US;q=0.8,en;q=0.7',
  'Cookie': 'currency=USD; country=KW; site_uid=kw; lang=ar;'
};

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

function extractPriceFromNode(node, mode = 'retail') {
  const order =
    mode === 'sale'
      ? [node?.salePrice, node?.sale_price, node?.retailPrice, node?.retail_price]
      : [node?.retailPrice, node?.retail_price, node?.salePrice, node?.sale_price];

  for (const p of order) {
    if (!p || typeof p !== 'object') continue;
    const usd = parsePrice(p.usdAmount ?? p.usd_amount ?? p.usdAmountWithSymbol ?? p.amount);
    if (usd !== null) return usd;
  }
  return null;
}

function collectItems(node, out, mode = 'retail', depth = 0) {
  if (!node || depth > 12 || out.length >= 40) return;

  if (Array.isArray(node)) {
    for (const el of node) collectItems(el, out, mode, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;

  const name = node.goods_name || node.goodsName || node.name || node.title || '';
  const priceUsd = extractPriceFromNode(node, mode);
  const goodsId = node.goods_id || node.goodsId || node.sku_code || '';
  const image = node.goods_img || node.goodsImg || node.goods_thumb || node.image || '';
  const variant = node.goodsAttr || node.variant || node.attr_value || node.size || '';

  if (name && priceUsd !== null && (goodsId || image || variant)) {
    const qty = Math.max(1, Math.min(50, parseInt(node.quantity ?? node.qty ?? node.goods_num ?? 1, 10) || 1));
    out.push({
      goodsId: String(goodsId),
      name: String(name).trim().slice(0, 140),
      variant: String(variant).trim().slice(0, 80),
      image: typeof image === 'string' ? image : '',
      quantity: qty,
      priceUsd
    });
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectItems(val, out, mode, depth + 1);
  }
}

function dedupe(items) {
  const map = new Map();
  for (const item of items) {
    const key = item.goodsId ? `${item.goodsId}|${item.variant}` : `${item.name}|${item.variant}`;
    if (!map.has(key)) map.set(key, item);
  }
  return [...map.values()].map(({ goodsId, ...rest }) => rest);
}

// استخراج JSON المضمّن داخل HTML (مثل __INITIAL_STATE__ أو gbRawData)
function extractEmbeddedJson(html) {
  const results = [];
  const patterns = [
    /window\.gbRawData\s*=\s*(\{[\s\S]*?\});/,
    /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/,
    /window\.__NUXT__\s*=\s*(\{[\s\S]*?\});/
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      try {
        results.push(JSON.parse(m[1]));
      } catch {
        // تجاهل إذا لم يكن JSON صالحاً
      }
    }
  }
  return results;
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, mode: 'direct-api' });
});

app.post('/api/calculate', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  const mode = req.body?.mode === 'sale' ? 'sale' : 'retail';

  if (!url || !/^https?:\/\/.*shein/i.test(url)) {
    return res.status(400).json({ success: false, error: 'رابط شي إن غير صالح.' });
  }

  const startedAt = Date.now();
  try {
    // 1. تتبع رابط onelink للحصول على رابط landing و group_id
    const r1 = await fetch(url, {
      method: 'GET',
      headers: MOBILE_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(15000)
    });

    const finalUrl = r1.url;
    const html = await r1.text();

    // 2. استخراج القطع من البيانات المضمّنة في الصفحة
    const jsonBlocks = extractEmbeddedJson(html);
    const rawItems = [];
    for (const block of jsonBlocks) {
      collectItems(block, rawItems, mode);
    }

    const items = dedupe(rawItems).map((item) => ({
      ...item,
      priceUsd: Number((item.priceUsd * PRICE_MARKUP).toFixed(2))
    }));

    const elapsedMs = Date.now() - startedAt;

    if (!items.length) {
      return res.status(422).json({
        success: false,
        code: 'NO_EMBEDDED_DATA',
        httpStatus: r1.status,
        resolvedUrl: finalUrl,
        elapsedMs,
        error: 'لم يتم العثور على بيانات السلة مباشرة (قد يكون الرابط محمي بـ Captcha/JS).'
      });
    }

    const totalUsd = Number(
      items.reduce((sum, i) => sum + i.priceUsd * i.quantity, 0).toFixed(2)
    );
    const subtotalIqd = Math.round(totalUsd * EXCHANGE_RATE);
    const grandTotalIqd = subtotalIqd + DELIVERY_FEE_IQD;

    return res.json({
      success: true,
      mode,
      elapsedMs,
      resolvedUrl: finalUrl,
      totalUsd,
      subtotalIqd,
      grandTotalIqd,
      exchangeRate: EXCHANGE_RATE,
      deliveryFeeIqd: DELIVERY_FEE_IQD,
      items
    });
  } catch (err) {
    return res.status(502).json({
      success: false,
      code: 'DIRECT_API_ERROR',
      error: err?.message || String(err)
    });
  }
});

app.listen(PORT, () => {
  console.log(`Direct SHEIN API running on http://localhost:${PORT}`);
});
