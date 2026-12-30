const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const WORKER_URL = (process.env.WORKER_URL || 'http://127.0.0.1:8080').trim().replace(/\/+$/, '');
const WORKER_TOKEN = (process.env.WORKER_TOKEN || '').trim();
const EXCHANGE_RATE = Number(process.env.EXCHANGE_RATE || 1450);
const DELIVERY_FEE_IQD = Number(process.env.DELIVERY_FEE_IQD || 5000);
const API_CACHE_TTL_MS = 5 * 60 * 1000;

app.use(express.json({ limit: '512kb' }));

// خدمة ملفات الواجهة (index.html, favicon.png, إلخ)
// إذا ملفاتك بمجلد public استبدل __dirname بـ path.join(__dirname, 'public')
app.use(express.static(__dirname));

const calcCache = new Map();
const ordersStore = new Map();
let pricedCount = Number(process.env.INITIAL_PRICED_COUNT || 0);

function isValidSheinUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (!/^https?:$/.test(u.protocol)) return false;
    return /(?:^|\.)shein\.com$|^(?:onelink\.shein\.com|shein\.top|api-shein\.shein\.com)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

function getCache(key) {
  const hit = calcCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    calcCache.delete(key);
    return null;
  }
  return hit.data;
}

function setCache(key, data) {
  calcCache.set(key, { data, expiresAt: Date.now() + API_CACHE_TTL_MS });
  if (calcCache.size > 400) {
    calcCache.delete(calcCache.keys().next().value);
  }
}

app.get('/api/health', async (_req, res) => {
  try {
    const r = await fetch(`${WORKER_URL}/health`, { signal: AbortSignal.timeout(5000) });
    const workerHealth = await r.json().catch(() => ({}));
    res.json({
      ok: true,
      workerUrl: WORKER_URL,
      exchangeRate: EXCHANGE_RATE,
      deliveryFeeIqd: DELIVERY_FEE_IQD,
      workerHealth
    });
  } catch (err) {
    res.status(503).json({ ok: false, workerUrl: WORKER_URL, error: err?.message || 'Worker unreachable' });
  }
});

app.get('/api/stats', (_req, res) => {
  res.json({ pricedCount });
});

app.post('/api/stats/increment', (_req, res) => {
  pricedCount += 1;
  res.json({ pricedCount });
});

app.post('/api/calculate', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  const mode = ['retail', 'sale', 'app_approx'].includes(req.body?.mode) ? req.body.mode : 'retail';
  const customMarkup = Number.parseFloat(req.body?.markup);

  if (!url || !isValidSheinUrl(url)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_URL',
      error: 'ضع رابط مشاركة سلة SHEIN صحيح.'
    });
  }

  const cacheKey = `${url}|${mode}|${Number.isFinite(customMarkup) ? customMarkup : 'default'}`;
  const cached = getCache(cacheKey);
  if (cached) {
    return res.json({ ...cached, cached: true });
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (WORKER_TOKEN) headers['x-worker-token'] = WORKER_TOKEN;

    const workerRes = await fetch(`${WORKER_URL}/scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(60000)
    });

    const workerData = await workerRes.json().catch(() => ({}));
    if (!workerRes.ok || !workerData.success || !Array.isArray(workerData.items)) {
      return res.status(workerRes.status || 422).json({
        success: false,
        code: workerData.code || 'SCRAPE_FAILED',
        resolvedUrl: workerData.resolvedUrl || '',
        error: workerData.error || 'تعذر استخراج السلة.'
      });
    }

    const factor =
      Number.isFinite(customMarkup) && customMarkup > 0.5 && customMarkup <= 2
        ? customMarkup
        : mode === 'app_approx'
          ? 1.05
          : 1;

    const items = workerData.items.map((item) => {
      const baseUsd = Number(item.priceUsd) || 0;
      const qty = Math.max(1, Number(item.quantity) || 1);
      const priceUsd = Number((baseUsd * factor).toFixed(2));
      const lineIqd = Math.round(priceUsd * qty * EXCHANGE_RATE);
      return { ...item, quantity: qty, priceUsd, lineIqd };
    });

    const totalUsd = Number(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0).toFixed(2)
    );
    const subtotalIqd = Math.round(totalUsd * EXCHANGE_RATE);
    const grandTotalIqd = items.length ? subtotalIqd + DELIVERY_FEE_IQD : 0;

    const payload = {
      success: true,
      mode,
      markup: factor,
      exchangeRate: EXCHANGE_RATE,
      deliveryFeeIqd: DELIVERY_FEE_IQD,
      resolvedUrl: workerData.resolvedUrl || url,
      totalUsd,
      subtotalIqd,
      grandTotalIqd,
      items
    };

    setCache(cacheKey, payload);
    return res.json(payload);
  } catch (err) {
    return res.status(502).json({
      success: false,
      code: 'WORKER_TIMEOUT',
      error: 'انتهت مهلة الاتصال بخدمة جلب السلة.',
      detail: err?.message || String(err)
    });
  }
});

app.post('/api/orders', (req, res) => {
  const order = req.body || {};
  const code = String(order.code || `Q-${crypto.randomBytes(3).toString('hex').toUpperCase()}`);
  ordersStore.set(code, { ...order, code, savedAt: new Date().toISOString() });
  const origin = `${req.protocol}://${req.get('host')}`;
  res.json({ ok: true, code, url: `${origin}/api/orders/${encodeURIComponent(code)}` });
});

app.get('/api/orders/:code', (req, res) => {
  const order = ordersStore.get(req.params.code);
  if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
  res.json({ ok: true, order });
});

// أي مسار ثاني يرجّع index.html
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`API server running on port ${PORT} -> worker: ${WORKER_URL}`);
});
