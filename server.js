import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
  return cleaned || `Q-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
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
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.get('host');
  return `${proto}://${host}`;
}

app.use(cors());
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
    const response = await fetch(`${WORKER_URL}/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(45000)
    });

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
      title: data.title ||
