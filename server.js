'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const STORE_NAME = (process.env.STORE_NAME || 'noor-al-shams').trim();
const WORKER_URL = (process.env.WORKER_URL || 'https://workerfortnite3.up.railway.app').replace(/\/+$/, '');
const DEFAULT_RATE = Number(process.env.EXCHANGE_RATE || 1450);
const DELIVERY_FEE_IQD = Number(process.env.DELIVERY_FEE_IQD || 5000);
const ROUND_ITEM_TO = Number(process.env.ROUND_ITEM_TO || 50);
const ROUND_TOTAL_TO = Number(process.env.ROUND_TOTAL_TO || 1000);

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const memoryOrders = new Map();
let memoryPricedCount = 1;

function ensureStorageDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(ORDERS_FILE)) {
      fs.writeFileSync(ORDERS_FILE, '{}', 'utf8');
    }
    if (!fs.existsSync(STATS_FILE)) {
      fs.writeFileSync(STATS_FILE, JSON.stringify({ pricedCount: memoryPricedCount }), 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

const canPersistToDisk = ensureStorageDir();

function loadAllOrders() {
  if (!canPersistToDisk) return Object.fromEntries(memoryOrders.entries());
  try {
    const raw = fs.readFileSync(ORDERS_FILE, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return Object.fromEntries(memoryOrders.entries());
  }
}

function saveOrderRecord(id, record) {
  memoryOrders.set(id, record);
  if (!canPersistToDisk) return;
  try {
    const all = loadAllOrders();
    all[id] = record;
    fs.writeFileSync(ORDERS_FILE, JSON.stringify(all, null, 2), 'utf8');
  } catch (err) {
    console.error('[orders] disk write failed:', err.message);
  }
}

function getOrderRecord(id) {
  if (memoryOrders.has(id)) return memoryOrders.get(id);
  const all = loadAllOrders();
  return all[id] || null;
}

function getPricedCount() {
  if (!canPersistToDisk) return memoryPricedCount;
  try {
    const raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8') || '{}');
    const count = Number(raw.pricedCount);
    return Number.isFinite(count) && count >= 0 ? count : memoryPricedCount;
  } catch {
    return memoryPricedCount;
  }
}

function incrementPricedCount() {
  const next = getPricedCount() + 1;
  memoryPricedCount = next;
  if (canPersistToDisk) {
    try {
      fs.writeFileSync(STATS_FILE, JSON.stringify({ pricedCount: next }), 'utf8');
    } catch (err) {
      console.error('[stats] disk write failed:', err.message);
    }
  }
  return next;
}

function isProductOnlyUrl(url = '') {
  return (
    /-p-\d+/i.test(url) ||
    /\/goods-p-/i.test(url) ||
    (/\.html(\?|$)/i.test(url) && !/cart\/share/i.test(url))
  );
}

function extractGroupId(url = '') {
  try {
    const parsed = new URL(url);
    const direct = parsed.searchParams.get('group_id') || parsed.searchParams.get('groupId');
    if (direct) return direct;
  } catch {}
  const match = String(url || '').match(/[?&]group_?id=([^&#]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

function buildKwCartUrl(groupId = '') {
  if (!groupId) return '';
  return `https://m.shein.com/ar/cart/share/landing?group_id=${encodeURIComponent(groupId)}&local_country=KW&cart_share=1`;
}

function roundUpToStep(value, step = 1) {
  const n = Number(value) || 0;
  if (!step || step <= 1) return Math.ceil(n);
  return Math.ceil(n / step) * step;
}

function sanitizeOrderId(raw = '') {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (cleaned) return cleaned;
  return 'Q-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const host = req.get('host');
  return proto + '://' + host;
}

function resolveIconFile() {
  const candidates = [
    path.join(__dirname, 'favicon.png'),
    path.join(__dirname, 'public', 'favicon.png'),
    path.join(__dirname, 'avatar.png'),
    path.join(__dirname, 'public', 'avatar.png')
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 45000) {
  if (typeof fetch === 'function') {
    return fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs)
    });
  }
  const nodeFetch = require('node-fetch');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await nodeFetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '2mb' }));

app.get('/favicon.png', (_req, res) => {
  const iconPath = resolveIconFile();
  if (iconPath) return res.sendFile(iconPath);
  return res.status(204).end();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/health', (_req, res) => {
  res.json({ ok: true, store: STORE_NAME, workerConfigured: Boolean(WORKER_URL) });
});

app.get('/api/stats', (_req, res) => {
  res.json({ pricedCount: getPricedCount() });
});

app.post('/api/stats/increment', (_req, res) => {
  res.json({ pricedCount: incrementPricedCount() });
});

app.post('/api/calculate', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({
      success: false,
      error: 'ضع رابط السلة كامله وليس منتج واحد !'
    });
  }

  if (isProductOnlyUrl(url)) {
    return res.status(400).json({
      success: false,
      code: 'SHEIN_PROTECTED',
      error: 'ضع رابط السلة كامله وليس منتج واحد !'
    });
  }

  const reqGroupId = extractGroupId(url);
  const reqCartUrl = buildKwCartUrl(reqGroupId);

  try {
    const response = await fetchWithTimeout(
      WORKER_URL + '/scrape',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: reqCartUrl || url,
          sharedLink: url,
          groupId: reqGroupId,
          local_country: 'KW',
          currency: 'USD',
          cart_share: 1
        })
      },
      45000
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !Array.isArray(data.items) || !data.items.length) {
      const resolvedUrl = String(data.resolvedUrl || '');
      const isProtected = Boolean(data.captchaDetected) || isProductOnlyUrl(resolvedUrl);
      return res.status(isProtected ? 422 : 502).json({
        success: false,
        code: isProtected ? 'SHEIN_PROTECTED' : 'WORKER_EMPTY',
        resolvedUrl,
        error: isProtected
          ? 'ضع رابط السلة كامله وليس منتج واحد !'
          : (data.error || 'تعذر الوصول إلى خدمة جلب السلة حالياً. استخدم الحساب اليدوي بالأسفل.')
      });
    }

    const exchangeRate = Number(data.exchangeRate || data.rate || DEFAULT_RATE);
    const roundTo = Number(data.roundTo || ROUND_ITEM_TO);
    const totalRoundTo = Number(data.totalRoundTo || ROUND_TOTAL_TO);

    const items = data.items.map((item) => {
      const qty = Math.max(1, Number(item.quantity) || 1);
      const usd = Number(item.priceUsd ?? item.usd ?? 0) || 0;
      const origUsd = Number(item.origPriceUsd ?? item.compareAtUsd ?? 0) || 0;
      const iqd = Number(item.iqd ?? roundUpToStep(usd * exchangeRate, roundTo));
      const iqdBefore =
        item.iqdBefore != null
          ? Number(item.iqdBefore)
          : (origUsd > usd ? roundUpToStep(origUsd * exchangeRate, roundTo) : null);
      const discount =
        item.discount != null
          ? Number(item.discount)
          : (origUsd > usd ? Math.round(((origUsd - usd) / origUsd) * 100) : 0);

      return {
        id: item.id || null,
        sku: item.sku || null,
        name: item.name || 'منتج من شي إن',
        attr: item.attr || item.variant || '',
        variant: item.variant || item.attr || '',
        image: item.image || null,
        url: item.url || (item.id ? `https://m.shein.com/ar/item-p-${item.id}.html` : ''),
        localPrice: item.localPrice || (usd > 0 ? `$${usd}` : ''),
        usd,
        priceUsd: usd,
        iqd,
        iqdBefore,
        discount,
        available: item.available !== false,
        lowStock: item.lowStock ?? null,
        quantity: qty
      };
    });

    const totalUsd = Number(
      (
        data.totalUsd ??
        items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0)
      ).toFixed(2)
    );
    const totalIqd = Number(data.totalIqd ?? roundUpToStep(totalUsd * exchangeRate, totalRoundTo));
    const groupId = String(data.groupId || extractGroupId(data.resolvedUrl || '') || reqGroupId || '');
    const cartUrl = String(data.cartUrl || buildKwCartUrl(groupId) || reqCartUrl || '');
    const summaryToken = String(data.summaryToken || crypto.randomBytes(16).toString('base64url'));

    return res.json({
      success: true,
      store: STORE_NAME,
      quoteId: sanitizeOrderId(data.quoteId || ''),
      createdAt: data.createdAt || new Date().toISOString(),
      groupId,
      cartUrl,
      sharedLink: url,
      title: data.title || '',
      items,
      availableCount: items.filter((i) => i.available !== false).length,
      totalUsd,
      totalIqd,
      rate: exchangeRate,
      exchangeRate,
      roundTo,
      totalRoundTo,
      summaryToken
    });
  } catch (err) {
    console.error('[api/calculate] error:', err.message);
    return res.status(504).json({
      success: false,
      code: 'WORKER_UNREACHABLE',
      error: 'تعذر الوصول إلى خدمة جلب السلة حالياً. استخدم الحساب اليدوي بالأسفل.'
    });
  }
});

app.post('/api/orders', (req, res) => {
  const payload = req.body || {};
  const id = sanitizeOrderId(payload.code || payload.quoteId);
  const exchangeRate = Number(payload.exchangeRate || payload.rate || DEFAULT_RATE);
  const roundTo = Number(payload.roundTo || ROUND_ITEM_TO);
  const totalRoundTo = Number(payload.totalRoundTo || ROUND_TOTAL_TO);
  const items = Array.isArray(payload.items) ? payload.items : [];

  const totalQty = items.reduce((s, i) => s + (Number(i.quantity) || 1), 0);
  const productsCount = items.length;
  const repeatedCount = items.reduce((s, i) => s + Math.max(0, (Number(i.quantity) || 1) - 1), 0);
  const totalUsd = Number(
    (
      payload.totalUsd ??
      items.reduce((sum, item) => sum + (Number(item.priceUsd ?? item.usd) || 0) * (Number(item.quantity) || 1), 0)
    ).toFixed(2)
  );
  const totalIqd = Number(
    payload.totalIqd ?? (totalQty > 0 ? roundUpToStep(totalUsd * exchangeRate, totalRoundTo) + DELIVERY_FEE_IQD : 0)
  );

  const cartLink = String(payload.cartLink || payload.cartUrl || payload.sharedLink || '');
  const groupId = String(payload.groupId || extractGroupId(cartLink) || '');
  const summaryToken = String(payload.summaryToken || crypto.randomBytes(16).toString('base64url'));

  const record = {
    store: STORE_NAME,
    quoteId: id,
    code: id,
    createdAt: new Date().toISOString(),
    createdAtLabel:
      payload.createdAtLabel ||
      new Date().toLocaleString('ar-IQ', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      }),
    groupId,
    cartUrl: buildKwCartUrl(groupId) || cartLink,
    sharedLink: payload.sharedLink || cartLink,
    customer: payload.customer || {},
    items,
    availableCount: items.length,
    totalUsd,
    totalIqd,
    totalQty,
    productsCount,
    repeatedCount,
    rate: exchangeRate,
    exchangeRate,
    roundTo,
    totalRoundTo,
    summaryToken,
    cartLink,
    savedAt: Date.now()
  };

  saveOrderRecord(id, record);

  return res.status(201).json({
    ok: true,
    id,
    quoteId: id,
    summaryToken,
    url: getBaseUrl(req) + '/s/' + encodeURIComponent(id)
  });
});

app.get('/s/:id', (req, res) => {
  const id = sanitizeOrderId(req.params.id);
  const order = getOrderRecord(id);
  const baseUrl = getBaseUrl(req);
  const iconUrl = baseUrl + '/favicon.png';

  if (!order) {
    return res.status(404).type('html').send(
      '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="' +
        iconUrl +
        '"><title>الطلب غير موجود</title></head><body style="font-family:sans-serif;background:#090614;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center"><div><h2>الطلب غير موجود</h2><p style="color:#d8b4fe">تأكد من رابط الطلب أو أعد إرساله من الحاسبة.</p></div></body></html>'
    );
  }

  const itemsHtml = (order.items || [])
    .map((item, idx) => {
      const qty = Number(item.quantity) || 1;
      const unitUsd = Number(item.priceUsd ?? item.usd) || 0;
      const unitIqd = Number(item.iqd ?? roundUpToStep(unitUsd * (order.exchangeRate || DEFAULT_RATE), order.roundTo || ROUND_ITEM_TO));
      const lineIqd = unitIqd * qty;
      const repeated = qty > 1;
      const img = item.image
        ? '<img src="' + escapeHtml(item.image) + '" alt="" class="item-img">'
        : '<div class="item-img item-ph">🛍️</div>';

      return (
        '<div class="item-card ' +
        (repeated ? 'item-repeated' : '') +
        '">' +
        img +
        '<div class="item-meta">' +
        '<div class="item-title">' +
        (idx + 1) +
        '. ' +
        escapeHtml(item.name || 'منتج من شي إن') +
        '</div>' +
        (item.variant || item.attr ? '<div class="item-var">' + escapeHtml(item.variant || item.attr) + '</div>' : '') +
        '<div class="item-tags">' +
        (repeated
          ? '<span class="badge-rep">× ' + qty + ' • مكرر</span>'
          : '<span class="badge-qty">× ' + qty + '</span>') +
        '<span class="unit-txt">' +
        unitIqd.toLocaleString('en-US') +
        ' د.ع للقطعة</span>' +
        (item.discount ? '<span class="badge-qty">-' + Number(item.discount) + '%</span>' : '') +
        '</div></div>' +
        '<div class="item-total">' +
        lineIqd.toLocaleString('en-US') +
        ' د.ع</div></div>'
      );
    })
    .join('');

  const customer = order.customer || {};
  const customerLines = [
    customer.fullName ? 'الاسم: ' + escapeHtml(customer.fullName) : '',
    customer.phoneMain ? 'الهاتف: ' + escapeHtml(customer.phoneMain) : '',
    customer.governorate ? 'المحافظة: ' + escapeHtml(customer.governorate) : '',
    customer.area ? 'المنطقة: ' + escapeHtml(customer.area) : ''
  ]
    .filter(Boolean)
    .join(' • ');

  const safeCode = escapeHtml(order.code);
  const safeDate = escapeHtml(order.createdAtLabel || '');
  const safeTotalIqd = Number(order.totalIqd || 0).toLocaleString('en-US');
  const safeTotalUsd = Number(order.totalUsd || 0).toFixed(2);
  const safeRate = Number(order.exchangeRate || DEFAULT_RATE).toLocaleString('en-US');

  return res.type('html').send(
    '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<link rel="icon" type="image/png" href="' + iconUrl + '">' +
      '<link rel="apple-touch-icon" href="' + iconUrl + '">' +
      '<meta property="og:title" content="Noor Al-Shams Store • ' + safeCode + '">' +
      '<meta property="og:description" content="تفاصيل السلة • ' + safeTotalIqd + ' د.ع">' +
      '<meta property="og:image" content="' + iconUrl + '">' +
      '<title>تفاصيل السلة (' + safeCode + ') | Noor Al-Shams Store</title>' +
      '<script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>' +
      '<style>' +
      '*{box-sizing:border-box}' +
      'body{margin:0;min-height:100vh;padding:18px 14px 36px;color:#f8f5ff;font-family:system-ui,-apple-system,Segoe UI,sans-serif;' +
      'background:radial-gradient(circle at 15% 12%,rgba(168,85,247,.28),transparent 42%),radial-gradient(circle at 85% 18%,rgba(56,189,248,.18),transparent 40%),linear-gradient(160deg,#090614 0%,#160d2e 48%,#241347 100%)}' +
      '.wrap{max-width:480px;margin:0 auto}' +
      '.sheet{background:linear-gradient(145deg,rgba(255,255,255,.15),rgba(255,255,255,.06));backdrop-filter:blur(22px);border:1px solid rgba(226,212,255,.28);border-radius:28px;overflow:hidden;box-shadow:0 22px 50px rgba(5,2,16,.55)}' +
      '.top{display:flex;justify-content:space-between;align-items:center;padding:18px 20px;border-bottom:1px solid rgba(226,212,255,.18)}' +
      '.code{font-size:18px;font-weight:900;color:#fff}.sub{font-size:11px;color:#e9d5ff;opacity:.85;margin-top:2px}' +
      '.brand{display:flex;align-items:center;gap:8px;padding:6px 12px 6px 8px;border-radius:16px;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.25);font-weight:800;font-size:12px;color:#fff}' +
      '.brand img{width:28px;height:28px;border-radius:999px;object-fit:cover}' +
      '.body{padding:16px;display:flex;flex-direction:column;gap:14px}' +
      '.cust{font-size:12px;color:#f3e8ff;background:rgba(15,9,32,.55);border:1px solid rgba(226,212,255,.18);padding:10px 12px;border-radius:16px;font-weight:700}' +
      '.hero{background:linear-gradient(135deg,rgba(192,132,252,.45),rgba(129,140,248,.38),rgba(56,189,248,.28));border:1px solid rgba(255,255,255,.35);border-radius:22px;padding:16px}' +
      '.hero-top{display:flex;justify-content:space-between;align-items:flex-start}' +
      '.price{font-size:30px;font-weight:900;color:#fff;line-height:1.15}' +
      '.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;text-align:center;margin-top:12px;padding-top:12px;border-top:1px solid rgba(255,255,255,.22)}' +
      '.stats div span{display:block;font-size:10px;color:#e9d5ff}.stats div strong{font-size:14px;font-weight:900;color:#fff}' +
      '.items{display:flex;flex-direction:column;gap:10px}' +
      '.item-card{display:flex;gap:12px;align-items:center;background:rgba(255,255,255,.08);border:1px solid rgba(226,212,255,.2);border-radius:18px;padding:11px}' +
      '.item-repeated{background:rgba(244,63,94,.14);border-color:rgba(251,113,133,.55)}' +
      '.item-img{width:58px;height:58px;border-radius:14px;object-fit:cover;flex-shrink:0;border:1px solid rgba(255,255,255,.2)}' +
      '.item-ph{display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.12)}' +
      '.item-meta{flex:1;min-width:0}.item-title{font-weight:800;font-size:13px;color:#fff}.item-var{font-size:11px;color:#ddd6fe;margin-top:2px}' +
      '.item-tags{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px}' +
      '.badge-rep{background:#e11d48;color:#fff;font-size:10px;font-weight:900;padding:2px 8px;border-radius:999px}' +
      '.badge-qty{background:rgba(255,255,255,.14);color:#f3e8ff;font-size:10px;font-weight:800;padding:2px 8px;border-radius:999px}' +
      '.unit-txt{font-size:11px;color:#cbd5e1}.item-total{font-weight:900;font-size:13px;color:#6ee7b7;white-space:nowrap}' +
      '.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px}' +
      'button{border:1px solid rgba(255,255,255,.32);border-radius:16px;padding:13px;font-weight:900;font-size:13px;cursor:pointer;color:#fff}' +
      '.btn-img{background:rgba(255,255,255,.16)}.btn-pdf{background:linear-gradient(135deg,#c084fc,#818cf8,#38bdf8)}' +
      '@media print{.actions{display:none}body{background:#fff;padding:0;color:#0f172a}.sheet{background:#fff;color:#0f172a;border:0;box-shadow:none}.code,.item-title,.stats div strong{color:#0f172a}.item-total{color:#047857}}' +
      '</style></head><body><div class="wrap"><div id="sheet" class="sheet"><div class="top"><div><div class="sub">تفاصيل السلة</div><div class="code">' +
      safeCode +
      '</div><div class="sub">' +
      safeDate +
      '</div></div><div class="brand"><img src="' +
      iconUrl +
      '" alt="" onerror="this.style.display=\'none\'"><span>Noor Al-Shams</span></div></div><div class="body">' +
      (customerLines ? '<div class="cust">' + customerLines + '</div>' : '') +
      '<div class="hero"><div class="hero-top"><div><div class="sub">السعر الكلي</div><div class="price">' +
      safeTotalIqd +
      ' د.ع</div></div><div style="text-align:left;font-size:12px;font-weight:800"><div>$' +
      safeTotalUsd +
      '</div><div class="sub">شحن مجاني</div></div></div><div class="stats">' +
      '<div><span>عدد القطع</span><strong>' + Number(order.totalQty || 0) + '</strong></div>' +
      '<div><span>المنتجات</span><strong>' + Number(order.productsCount || 0) + '</strong></div>' +
      '<div><span>قطع مكررة</span><strong>' + Number(order.repeatedCount || 0) + '</strong></div>' +
      '<div><span>سعر الصرف</span><strong>' + safeRate + '</strong></div>' +
      '</div></div><div class="items">' +
      itemsHtml +
      '</div></div></div><div class="actions">' +
      '<button class="btn-img" onclick="saveImg()">حفظ صورة</button>' +
      '<button class="btn-pdf" onclick="window.print()">تنزيل PDF</button>' +
      '</div></div>' +
      '<script>async function saveImg(){const el=document.getElementById("sheet");const canvas=await html2canvas(el,{scale:2,useCORS:true,backgroundColor:"#160d2e"});const a=document.createElement("a");a.download="' +
      safeCode +
      '.png";a.href=canvas.toDataURL("image/png");a.click();}</script></body></html>'
  );
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
});
