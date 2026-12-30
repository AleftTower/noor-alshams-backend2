const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const WORKER_URL = (process.env.WORKER_URL || 'https://workerfortnite3.up.railway.app').replace(/\/+$/, '');
const DEFAULT_RATE = Number(process.env.EXCHANGE_RATE || 1450);
const DELIVERY_FEE_IQD = Number(process.env.DELIVERY_FEE_IQD || 5000);

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const memoryOrders = new Map();

function ensureStorageDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(ORDERS_FILE)) {
      fs.writeFileSync(ORDERS_FILE, '{}', 'utf8');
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

function isProductOnlyUrl(url = '') {
  return (
    /-p-\d+/i.test(url) ||
    /\/goods-p-/i.test(url) ||
    (/\.html(\?|$)/i.test(url) && !/cart\/share/i.test(url))
  );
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
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/health', (_req, res) => {
  res.json({ ok: true, workerConfigured: Boolean(WORKER_URL) });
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

  try {
    const response = await fetchWithTimeout(
      WORKER_URL + '/scrape',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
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

    const exchangeRate = Number(data.exchangeRate || DEFAULT_RATE);
    const totalUsd = Number(
      data.totalUsd ??
        data.items.reduce((sum, item) => sum + (Number(item.priceUsd) || 0) * (Number(item.quantity) || 1), 0)
    );

    return res.json({
      success: true,
      title: data.title || '',
      items: data.items,
      totalUsd: Number(totalUsd.toFixed(2)),
      exchangeRate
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
  const id = sanitizeOrderId(payload.code);
  const exchangeRate = Number(payload.exchangeRate || DEFAULT_RATE);
  const items = Array.isArray(payload.items) ? payload.items : [];

  const totalQty = items.reduce((s, i) => s + (Number(i.quantity) || 1), 0);
  const productsCount = items.length;
  const repeatedCount = items.reduce((s, i) => s + Math.max(0, (Number(i.quantity) || 1) - 1), 0);
  const totalUsd = Number(
    payload.totalUsd ??
      items.reduce((s, i) => s + (Number(i.priceUsd) || 0) * (Number(i.quantity) || 1), 0)
  );
  const totalIqd = Number(
    payload.totalIqd ?? (totalQty > 0 ? Math.round(totalUsd * exchangeRate) + DELIVERY_FEE_IQD : 0)
  );

  const record = {
    code: id,
    createdAtLabel:
      payload.createdAtLabel ||
      new Date().toLocaleString('ar-IQ', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      }),
    customer: payload.customer || {},
    items,
    totalUsd: Number(totalUsd.toFixed(2)),
    totalIqd,
    totalQty,
    productsCount,
    repeatedCount,
    exchangeRate,
    cartLink: String(payload.cartLink || ''),
    savedAt: Date.now()
  };

  saveOrderRecord(id, record);

  return res.status(201).json({
    ok: true,
    id,
    url: getBaseUrl(req) + '/s/' + encodeURIComponent(id)
  });
});

app.get('/s/:id', (req, res) => {
  const id = sanitizeOrderId(req.params.id);
  const order = getOrderRecord(id);

  if (!order) {
    return res.status(404).type('html').send(
      '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الطلب غير موجود</title></head><body style="font-family:sans-serif;background:#0f172a;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center"><div><h2>الطلب غير موجود</h2><p style="color:#cbd5e1">تأكد من رابط الطلب أو أعد إرساله من الحاسبة.</p></div></body></html>'
    );
  }

  const itemsHtml = (order.items || [])
    .map((item, idx) => {
      const qty = Number(item.quantity) || 1;
      const unitUsd = Number(item.priceUsd) || 0;
      const unitIqd = Math.round(unitUsd * (order.exchangeRate || DEFAULT_RATE));
      const lineIqd = unitIqd * qty;
      const repeated = qty > 1;
      const img = item.image
        ? '<img src="' + escapeHtml(item.image) + '" alt="" style="width:60px;height:60px;border-radius:12px;object-fit:cover;border:1px solid #e2e8f0;flex-shrink:0">'
        : '<div style="width:60px;height:60px;border-radius:12px;background:#e2e8f0;display:flex;align-items:center;justify-content:center;flex-shrink:0">🛍️</div>';

      return (
        '<div style="display:flex;gap:12px;align-items:center;border:1px solid ' +
        (repeated ? '#fda4af' : '#e2e8f0') +
        ';background:' +
        (repeated ? '#fff1f2' : '#f8fafc') +
        ';border-radius:16px;padding:12px">' +
        img +
        '<div style="flex:1;min-width:0">' +
        '<div style="font-weight:800;font-size:13px;color:#0f172a">' +
        (idx + 1) +
        '. ' +
        escapeHtml(item.name || 'منتج من شي إن') +
        '</div>' +
        (item.variant ? '<div style="font-size:11px;color:#64748b;margin-top:2px">' + escapeHtml(item.variant) + '</div>' : '') +
        '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px">' +
        (repeated
          ? '<span style="background:#e11d48;color:#fff;font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px">× ' + qty + ' • مكرر</span>'
          : '<span style="font-size:11px;font-weight:700;color:#475569">× ' + qty + '</span>') +
        '<span style="font-size:11px;color:#475569">' +
        unitIqd.toLocaleString('en-US') +
        ' د.ع للقطعة</span>' +
        '</div></div>' +
        '<div style="font-weight:800;font-size:13px;color:#0f172a;white-space:nowrap">' +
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
    '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تفاصيل السلة (' +
      safeCode +
      ')</title><script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script><style>body{margin:0;background:#0f172a;font-family:system-ui,-apple-system,sans-serif;padding:16px;color:#0f172a}.wrap{max-width:460px;margin:0 auto}.sheet{background:#fff;border-radius:24px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.35)}.top{display:flex;justify-content:space-between;align-items:flex-start;padding:18px 20px;border-bottom:1px solid #e2e8f0}.logo{background:#1e1b4b;color:#fff;padding:8px 12px;border-radius:12px;font-weight:800;font-size:12px}.body{padding:16px;display:flex;flex-direction:column;gap:14px}.card{background:#1d4ed8;color:#fff;border-radius:18px;padding:16px}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;text-align:center;margin-top:12px;padding-top:12px;border-top:1px solid rgba(255,255,255,.22)}.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px}button{border:0;border-radius:14px;padding:12px;font-weight:800;font-size:13px;cursor:pointer}.btn-img{background:#e2e8f0;color:#0f172a}.btn-pdf{background:#7c3aed;color:#fff}@media print{.actions{display:none}body{background:#fff;padding:0}.sheet{box-shadow:none}}</style></head><body><div class="wrap"><div id="sheet" class="sheet"><div class="top"><div><div style="font-size:12px;color:#64748b;font-weight:700">تفاصيل السلة</div><div style="font-size:18px;font-weight:900">' +
      safeCode +
      '</div><div style="font-size:11px;color:#64748b;margin-top:2px">' +
      safeDate +
      '</div></div><div class="logo">Noor Al-Shams</div></div><div class="body">' +
      (customerLines ? '<div style="font-size:12px;color:#334155;background:#f1f5f9;padding:10px 12px;border-radius:12px;font-weight:700">' + customerLines + '</div>' : '') +
      '<div class="card"><div style="display:flex;justify-content:space-between;align-items:flex-start"><div><div style="font-size:11px;opacity:.85">السعر الكلي</div><div style="font-size:28px;font-weight:900">' +
      safeTotalIqd +
      ' د.ع</div></div><div style="text-align:left;font-size:12px"><div>$' +
      safeTotalUsd +
      '</div><div style="opacity:.85">شحن مجاني</div></div></div><div class="grid"><div><div style="font-size:10px;opacity:.85">عدد القطع</div><div style="font-weight:900">' +
      Number(order.totalQty || 0) +
      '</div></div><div><div style="font-size:10px;opacity:.85">المنتجات</div><div style="font-weight:900">' +
      Number(order.productsCount || 0) +
      '</div></div><div><div style="font-size:10px;opacity:.85">قطع مكررة</div><div style="font-weight:900">' +
      Number(order.repeatedCount || 0) +
      '</div></div><div><div style="font-size:10px;opacity:.85">سعر الصرف</div><div style="font-weight:900">' +
      safeRate +
      '</div></div></div></div><div style="display:flex;flex-direction:column;gap:10px">' +
      itemsHtml +
      '</div></div></div><div class="actions"><button class="btn-img" onclick="saveImg()">حفظ صورة</button><button class="btn-pdf" onclick="window.print()">تنزيل PDF</button></div></div><script>async function saveImg(){const el=document.getElementById("sheet");const canvas=await html2canvas(el,{scale:2,useCORS:true,backgroundColor:"#ffffff"});const a=document.createElement("a");a.download="' +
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
