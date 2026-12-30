const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const EXCHANGE_RATE = 1450;
const WORKER_URL = (process.env.WORKER_URL || '').trim();
const WORKER_TOKEN = (process.env.WORKER_TOKEN || '').trim();
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const responseCache = new Map();

function normalizeCacheKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

function getCached(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (responseCache.has(key)) {
    responseCache.delete(key);
  }
  responseCache.set(key, {
    data,
    expiresAt: Date.now() + CACHE_TTL_MS
  });

  while (responseCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    responseCache.delete(oldestKey);
  }
}

function isAllowedUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    return (
      /(^|\.)shein\.com$|(^|\.)shein\.co\.uk$|(^|\.)shein\.kw$|(^|\.)onelink\.me$|(^|\.)shein\.top$/i.test(
        parsed.hostname
      ) || parsed.hostname.includes('shein')
    );
  } catch {
    return false;
  }
}

function sanitizeItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .map((item) => {
      const baseName = String(item?.name || 'منتج من شي إن').trim().slice(0, 140);
      const variant = String(item?.variant || '').trim().slice(0, 80);
      const name = variant && !baseName.includes(variant) ? `${baseName} (${variant})` : baseName;
      const quantity = Math.max(1, parseInt(item?.quantity || 1, 10) || 1);
      const priceUsd = Number(item?.priceUsd);
      const image = typeof item?.image === 'string' ? item.image.trim() : '';

      if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null;
      return {
        name,
        quantity,
        priceUsd: Number(priceUsd.toFixed(2)),
        image
      };
    })
    .filter(Boolean);
}

async function scrapeViaWorker(rawUrl) {
  if (!WORKER_URL) return null;

  const endpoint = `${WORKER_URL.replace(/\/+$/, '')}/scrape`;
  const headers = { 'Content-Type': 'application/json' };
  if (WORKER_TOKEN) {
    headers['x-worker-token'] = WORKER_TOKEN;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: rawUrl }),
    signal: AbortSignal.timeout(30000)
  });

  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok && Boolean(data?.success),
    status: res.status,
    data
  };
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    workerConfigured: Boolean(WORKER_URL),
    cacheSize: responseCache.size
  });
});

app.post('/api/calculate', async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim();
  if (!isAllowedUrl(rawUrl)) {
    return res.status(400).json({
      success: false,
      error: 'الرابط غير صالح أو ليس من روابط مشاركة SHEIN.'
    });
  }

  const cacheKey = normalizeCacheKey(rawUrl);
  const cached = getCached(cacheKey);
  if (cached) {
    return res.json({ ...cached, cached: true });
  }

  try {
    if (!WORKER_URL) {
      return res.status(422).json({
        success: false,
        code: 'SHEIN_PROTECTED',
        error:
          'رابط السلة محمي من SHEIN ولا يمكن قراءته تلقائياً بدون خدمة الجلب (WORKER_URL). استخدم الحساب اليدوي بالأسفل.'
      });
    }

    const workerResult = await scrapeViaWorker(rawUrl);
    const items = sanitizeItems(workerResult?.data?.items);

    if (!workerResult?.ok || !items.length) {
      return res.status(422).json({
        success: false,
        code: workerResult?.data?.code || 'SHEIN_PROTECTED',
        captchaDetected: Boolean(workerResult?.data?.captchaDetected),
        resolvedUrl: workerResult?.data?.resolvedUrl || rawUrl,
        error:
          workerResult?.data?.error ||
          'تعذر قراءة قطع السلة تلقائياً بسبب حماية SHEIN. استخدم الحساب اليدوي بالأسفل.'
      });
    }

    const totalUsd = Number(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0).toFixed(2)
    );

    const payload = {
      success: true,
      resolvedUrl: workerResult.data.resolvedUrl || rawUrl,
      exchangeRate: EXCHANGE_RATE,
      totalUsd,
      items
    };

    setCached(cacheKey, payload);
    return res.json(payload);
  } catch (err) {
    console.error('[api/calculate error]', err?.message || err);
    return res.status(502).json({
      success: false,
      code: 'WORKER_UNAVAILABLE',
      error: 'تعذر الوصول إلى خدمة جلب السلة حالياً. استخدم الحساب اليدوي بالأسفل.'
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT} (worker=${WORKER_URL || 'disabled'})`);
});
