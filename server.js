'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const { scrapeSheinCart, calculatePricing } = require('./worker');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const REQUEST_TIMEOUT_MS = 90000;
const DELIVERY_IQD = 5000;

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// خدمة ملفات الواجهة الأمامية إذا كانت موجودة في public أو الجذر
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
} else {
  app.use(express.static(__dirname));
}

// فحص صحة السيرفر لـ Railway
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    store: 'Noor Al-Shams Store',
    handle: '@noor.store102',
    rate: 1450,
    deliveryIqd: DELIVERY_IQD,
    timestamp: new Date().toISOString(),
  });
});

// قراءة سلة SHEIN وحساب الأسعار
app.post('/api/quote', async (req, res) => {
  req.setTimeout(REQUEST_TIMEOUT_MS);
  res.setTimeout(REQUEST_TIMEOUT_MS);

  try {
    const rawUrl =
      req.body?.url ||
      req.body?.cartUrl ||
      req.body?.sharedLink ||
      req.body?.link ||
      '';

    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return res.status(400).json({
        ok: false,
        error: 'يرجى لصق رابط مشاركة سلة SHEIN أولاً.',
      });
    }

    const quote = await scrapeSheinCart(rawUrl.trim());
    return res.status(200).json({
      ok: true,
      store: 'Noor Al-Shams Store',
      handle: '@noor.store102',
      ...quote,
    });
  } catch (err) {
    console.error('[/api/quote] Error:', err && err.message ? err.message : err);
    return res.status(500).json({
      ok: false,
      error: 'تعذر قراءة سلة SHEIN حالياً، جرّب رابط مشاركة جديد من التطبيق.',
      details: err && err.message ? err.message : 'Unknown error',
    });
  }
});

// إعادة حساب فورية بعد حذف قطعة أو تعديل الكمية من الواجهة
app.post('/api/recalculate', (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const pricing = calculatePricing(items);

    return res.status(200).json({
      ok: true,
      ...pricing,
    });
  } catch (err) {
    console.error('[/api/recalculate] Error:', err && err.message ? err.message : err);
    return res.status(400).json({
      ok: false,
      error: 'تعذر إعادة حساب السلة.',
    });
  }
});

// توليد نص طلب واتساب مرتب مع التحقق من رقم الهاتف (11 رقماً)
app.post('/api/order-message', (req, res) => {
  const {
    customerName = '',
    phone = '',
    governorate = '',
    address = '',
    sharedLink = '',
    cartUrl = '',
    items = [],
    totalUsd = 0,
    totalIqd = 0,
    deliveryIqd = DELIVERY_IQD,
  } = req.body || {};

  const cleanPhone = String(phone).replace(/\D/g, '');
  if (cleanPhone.length !== 11) {
    return res.status(400).json({
      ok: false,
      error: 'رقم الهاتف يجب أن يتكون من 11 رقماً.',
    });
  }

  const finalDelivery = Number(deliveryIqd) || DELIVERY_IQD;
  const itemsTotalIqd = Number(totalIqd) || 0;
  const grandTotalIqd = itemsTotalIqd + finalDelivery;

  const lines = [
    'طلب جديد — Noor Al-Shams Store (@noor.store102)',
    customerName ? `الاسم: ${customerName}` : null,
    `الهاتف: ${cleanPhone}`,
    governorate ? `المحافظة: ${governorate}` : null,
    address ? `العنوان: ${address}` : null,
    `عدد القطع: ${Array.isArray(items) ? items.length : 0}`,
    `المجموع بالدولار: $${Number(totalUsd || 0).toFixed(2)}`,
    `سعر الأغراض: ${itemsTotalIqd.toLocaleString('en-US')} د.ع (شحن دولي مجاني)`,
    `التوصيل: ${finalDelivery.toLocaleString('en-US')} د.ع`,
    `الإجمالي النهائي: ${grandTotalIqd.toLocaleString('en-US')} د.ع`,
    sharedLink ? `رابط المشاركة: ${sharedLink}` : null,
    cartUrl ? `رابط السلة: ${cartUrl}` : null,
  ].filter(Boolean);

  return res.status(200).json({
    ok: true,
    phone: cleanPhone,
    grandTotalIqd,
    message: lines.join('\n'),
  });
});

//Fallback للواجهة إذا وُجد index.html
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();

  const indexInPublic = path.join(publicDir, 'index.html');
  const indexInRoot = path.join(__dirname, 'index.html');

  if (fs.existsSync(indexInPublic)) {
    return res.sendFile(indexInPublic);
  }
  if (fs.existsSync(indexInRoot)) {
    return res.sendFile(indexInRoot);
  }
  return next();
});

// معالج أخطاء عام
app.use((err, _req, res, _next) => {
  console.error('[server] Unhandled error:', err && err.message ? err.message : err);
  res.status(500).json({
    ok: false,
    error: 'حدث خطأ غير متوقع في السيرفر.',
  });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Noor Al-Shams Store server listening on port ${PORT}`);
});

server.requestTimeout = REQUEST_TIMEOUT_MS;
server.headersTimeout = REQUEST_TIMEOUT_MS + 5000;
