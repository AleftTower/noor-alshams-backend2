const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { scrapeSheinCart } = require('./worker');

const app = express();
const PORT = process.env.PORT || 3000;
const STORE_NAME = 'noor-alshams';
const DELIVERY_FEE_IQD = 5000;
const DEFAULT_RATE = 1450;

const DATA_DIR = path.join(__dirname, 'data');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(STATS_FILE)) {
    fs.writeFileSync(STATS_FILE, JSON.stringify({ pricedCount: 0 }, null, 2));
}
if (!fs.existsSync(ORDERS_FILE)) {
    fs.writeFileSync(ORDERS_FILE, JSON.stringify({}, null, 2));
}

app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});
app.use(express.json({ limit: '1mb' }));

const publicDir = fs.existsSync(path.join(__dirname, 'public'))
    ? path.join(__dirname, 'public')
    : __dirname;
app.use(express.static(publicDir));

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
        return fallback;
    }
}

function writeJson(file, data) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function roundToStep(value, step = 1) {
    const n = Number(value) || 0;
    if (!step || step <= 1) return Math.round(n);
    return Math.round(n / step) * step;
}

function buildQuoteId() {
    const token = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `Q-${token}`;
}

app.get('/health', (_req, res) => {
    res.status(200).send('ok');
});

app.get('/api/stats', (_req, res) => {
    const stats = readJson(STATS_FILE, { pricedCount: 0 });
    res.json({ pricedCount: Number(stats.pricedCount) || 0 });
});

app.post('/api/stats/increment', (_req, res) => {
    const stats = readJson(STATS_FILE, { pricedCount: 0 });
    stats.pricedCount = (Number(stats.pricedCount) || 0) + 1;
    writeJson(STATS_FILE, stats);
    res.json({ pricedCount: stats.pricedCount });
});

app.post('/api/calculate', async (req, res) => {
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
        return res.status(400).json({ success: false, error: 'رابط غير صالح.' });
    }

    const result = await scrapeSheinCart(url);
    if (!result.success) {
        return res.status(422).json(result);
    }

    const rate = Number(result.exchangeRate || result.rate || DEFAULT_RATE);
    const roundTo = Number(result.roundTo || 50);
    const totalRoundTo = Number(result.totalRoundTo || 1000);
    const items = Array.isArray(result.items) ? result.items : [];

    const totalUsd = Number(
        (
            result.totalUsd ??
            items.reduce((sum, i) => sum + (Number(i.priceUsd ?? i.usd) || 0) * (Number(i.quantity) || 1), 0)
        ).toFixed(2)
    );
    const totalIqd = roundToStep(totalUsd * rate, totalRoundTo);

    return res.status(200).json({
        ...result,
        store: STORE_NAME,
        quoteId: buildQuoteId(),
        createdAt: new Date().toISOString(),
        exchangeRate: rate,
        rate,
        roundTo,
        totalRoundTo,
        totalUsd,
        totalIqd,
        totalWithDeliveryIqd: totalIqd + DELIVERY_FEE_IQD,
        availableCount: items.filter((i) => i.available !== false).length
    });
});

app.post('/api/orders', (req, res) => {
    const order = req.body || {};
    const code = String(order.code || order.quoteId || '').trim();
    if (!code) {
        return res.status(400).json({ error: 'رقم الطلب مطلوب.' });
    }

    const rate = Number(order.exchangeRate || order.rate || DEFAULT_RATE);
    const items = Array.isArray(order.items) ? order.items : [];
    const totalUsd = Number(
        (
            order.totalUsd ??
            items.reduce((sum, i) => sum + (Number(i.priceUsd ?? i.usd) || 0) * (Number(i.quantity) || 1), 0)
        ).toFixed(2)
    );
    const totalIqd = Number(order.totalIqd || roundToStep(totalUsd * rate, 1000));

    const orders = readJson(ORDERS_FILE, {});
    const record = {
        store: STORE_NAME,
        quoteId: code,
        createdAt: order.createdAt || new Date().toISOString(),
        groupId: order.groupId || '',
        cartUrl: order.cartUrl || order.cartLink || '',
        sharedLink: order.sharedLink || order.cartLink || '',
        customer: order.customer || {},
        items,
        availableCount: items.length,
        totalUsd,
        totalIqd,
        rate,
        exchangeRate: rate,
        roundTo: Number(order.roundTo || 50),
        totalRoundTo: Number(order.totalRoundTo || 1000),
        totalQty: Number(order.totalQty || items.reduce((s, i) => s + (Number(i.quantity) || 1), 0)),
        productsCount: Number(order.productsCount || items.length),
        repeatedCount: Number(order.repeatedCount || items.reduce((s, i) => s + Math.max(0, (Number(i.quantity) || 1) - 1), 0)),
        summaryToken: crypto.randomBytes(16).toString('base64url'),
        savedAt: new Date().toISOString()
    };

    orders[code] = record;
    writeJson(ORDERS_FILE, orders);

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    return res.json({
        code,
        quoteId: code,
        summaryToken: record.summaryToken,
        url: `${baseUrl}/s/${encodeURIComponent(code)}`
    });
});

app.get('/api/orders/:code', (req, res) => {
    const orders = readJson(ORDERS_FILE, {});
    const order = orders[req.params.code];
    if (!order) {
        return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    return res.json(order);
});

app.get('/s/:code', (req, res) => {
    const orders = readJson(ORDERS_FILE, {});
    const order = orders[req.params.code];
    if (!order) {
        return res.status(404).send('الطلب غير موجود');
    }

    const itemsHtml = (order.items || [])
        .map((item, idx) => {
            const qty = Number(item.quantity) || 1;
            const usd = Number(item.priceUsd ?? item.usd) || 0;
            const iqd = Number(item.iqd || roundToStep(usd * (order.rate || DEFAULT_RATE), 50));
            const beforeBadge = item.iqdBefore
                ? `<span style="text-decoration:line-through;color:#fca5a5;margin-inline-end:8px;">${Number(item.iqdBefore).toLocaleString('en-US')} د.ع</span>`
                : '';
            const discBadge = item.discount
                ? `<span style="background:#be123c;color:#fff;padding:2px 6px;border-radius:999px;font-size:11px;">-${item.discount}%</span>`
                : '';
            return `
                <div style="display:flex;gap:12px;align-items:center;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:14px;padding:12px;margin-bottom:10px;">
                    ${item.image ? `<img src="${item.image}" alt="" style="width:56px;height:56px;border-radius:10px;object-fit:cover;">` : ''}
                    <div style="flex:1;min-width:0;">
                        <div style="font-weight:700;font-size:14px;">${idx + 1}. ${item.name || 'منتج'}</div>
                        <div style="font-size:12px;color:#d8b4fe;">${item.attr || item.variant || ''}</div>
                        <div style="font-size:12px;margin-top:4px;">× ${qty} • $${usd.toFixed(2)} • ${beforeBadge}<strong>${iqd.toLocaleString('en-US')} د.ع</strong> ${discBadge}</div>
                    </div>
                </div>
            `;
        })
        .join('');

    res.type('html').send(`
        <!doctype html>
        <html lang="ar" dir="rtl">
        <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>طلب ${order.quoteId || order.code}</title>
        </head>
        <body style="font-family:sans-serif;background:#140b2c;color:#f8f5ff;padding:20px;max-width:680px;margin:auto;">
            <div style="background:rgba(255,255,255,0.08);border:1px solid rgba(216,180,254,0.3);border-radius:20px;padding:20px;">
                <h2 style="margin:0 0 6px;">تفاصيل الطلب: ${order.quoteId || order.code}</h2>
                <p style="color:#d8b4fe;margin:0 0 16px;font-size:13px;">${order.createdAt || ''}</p>
                <p><strong>الاسم:</strong> ${order.customer?.fullName || '-'}</p>
                <p><strong>الهاتف:</strong> ${order.customer?.phoneMain || '-'}</p>
                <p><strong>المحافظة:</strong> ${order.customer?.governorate || '-'} — ${order.customer?.area || ''}</p>
                <p><strong>السعر الكلي:</strong> ${Number(order.totalIqd || 0).toLocaleString('en-US')} د.ع ($${Number(order.totalUsd || 0).toFixed(2)})</p>
                <p style="font-size:13px;color:#cbd5e1;">سعر الصرف: ${order.rate || DEFAULT_RATE} | تقريب القطعة: ${order.roundTo || 50} | تقريب الكلي: ${order.totalRoundTo || 1000}</p>
                <hr style="border-color:rgba(255,255,255,0.14);margin:16px 0;">
                ${itemsHtml}
            </div>
        </body>
        </html>
    `);
});

app.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
});
