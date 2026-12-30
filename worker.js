const express = require('express');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || process.env.WORKER_PORT || 4000;
const WORKER_TOKEN = (process.env.WORKER_TOKEN || '').trim();
const PROXY_URL = (process.env.SCRAPER_PROXY_URL || '').trim();
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

app.use(express.json({ limit: '512kb' }));

const cache = new Map();
let browserPromise = null;

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS
  });

  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

async function getBrowser() {
  if (!browserPromise) {
    const launchOptions = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled'
      ]
    };

    if (PROXY_URL) {
      launchOptions.proxy = { server: PROXY_URL };
    }

    console.log('[worker] launching chromium...');
    browserPromise = chromium.launch(launchOptions).catch((err) => {
      browserPromise = null;
      console.error('[worker] chromium launch failed:', err?.message || err);
      throw err;
    });
  }
  return browserPromise;
}

function parsePrice(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw < 5000 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const match = raw.replace(/,/g, '').match(/([0-9]+(?:\.[0-9]{1,2})?)/);
  if (!match) return null;
  const val = parseFloat(match[1]);
  return Number.isFinite(val) && val > 0 && val < 5000 ? val : null;
}

function collectFromJson(node, out, depth = 0) {
  if (!node || depth > 8 || out.length >= 40) return;
  if (Array.isArray(node)) {
    for (const item of node) collectFromJson(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;

  const name = node.name || node.goods_name || node.goodsName || node.title || '';
  const image =
    node.image ||
    node.goods_img ||
    node.goodsImg ||
    node.mainImage ||
    (Array.isArray(node.images) ? node.images[0] : '');

  const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
  const rawPrice =
    offers?.price ??
    node.salePrice?.amount ??
    node.salePrice ??
    node.sale_price?.amount ??
    node.sale_price ??
    node.price;

  const variant =
    node.variant ||
    node.attr_value ||
    node.color_name ||
    node.size ||
    '';

  const priceUsd = parsePrice(rawPrice);
  if (name && priceUsd) {
    out.push({
      name: String(name).trim().slice(0, 140),
      variant: String(variant || '').trim().slice(0, 80),
      quantity: Math.max(1, parseInt(node.quantity || node.qty || 1, 10) || 1),
      priceUsd,
      image: typeof image === 'string' ? image : ''
    });
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectFromJson(val, out, depth + 1);
  }
}

function dedupeItems(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.name.toLowerCase()}|${item.priceUsd}|${item.variant.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    cacheSize: cache.size,
    proxyConfigured: Boolean(PROXY_URL)
  });
});

app.post('/scrape', async (req, res) => {
  if (WORKER_TOKEN) {
    const token = String(req.headers['x-worker-token'] || '').trim();
    if (token !== WORKER_TOKEN) {
      console.warn('[worker] unauthorized request');
      return res.status(401).json({ success: false, error: 'Unauthorized worker token' });
    }
  }

  const url = String(req.body?.url || '').trim();
  console.log('[worker] received:', url || '(empty)');

  if (!url) {
    return res.status(400).json({ success: false, error: 'Missing url' });
  }

  const cached = getCached(url);
  if (cached) {
    console.log('[worker] cache hit:', { count: cached.items?.length || 0, totalUsd: cached.totalUsd });
    return res.json({ ...cached, cached: true });
  }

  let context;
  const startedAt = Date.now();

  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      locale: 'en-US',
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    });

    const page = await context.newPage();
    page.setDefaultTimeout(25000);

    const interceptedItems = [];

    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'media' || type === 'font' || type === 'stylesheet') {
        return route.abort();
      }
      return route.continue();
    });

    page.on('response', async (response) => {
      const contentType = response.headers()['content-type'] || '';
      if (!contentType.includes('application/json')) return;
      try {
        const json = await response.json();
        collectFromJson(json, interceptedItems);
      } catch {
        // تجاهل الاستجابات غير القابلة للتحليل
      }
    });

    console.log('[worker] navigating...');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4000);

    const domData = await page.evaluate(() => {
      const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
      const ogImage = document.querySelector('meta[property="og:image"]')?.content || '';
      const bodyText = document.body?.innerText || '';
      const hasCaptcha = /captcha|verify|robot|security check/i.test(bodyText);

      const ldScripts = [...document.querySelectorAll('script[type="application/ld+json"]')]
        .map((s) => s.textContent || '')
        .map((raw) => {
          try {
            return JSON.parse(raw);
          } catch {
            return null;
          }
        })
        .filter(Boolean);

      return { ogTitle, ogImage, hasCaptcha, ldScripts };
    });

    const domItems = [];
    for (const ld of domData.ldScripts) {
      collectFromJson(ld, domItems);
    }

    let items = dedupeItems([...interceptedItems, ...domItems]);

    if (!items.length && (domData.ogTitle || domData.ogImage)) {
      const priceMatch = await page.evaluate(() => {
        const txt = document.body?.innerText || '';
        const match = txt.match(/(?:US\$|\$|USD|KWD|KD)\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
        return match ? parseFloat(match[1]) : 0;
      });

      if (priceMatch > 0) {
        items = [
          {
            name: domData.ogTitle || 'منتج من SHEIN',
            variant: '',
            quantity: 1,
            priceUsd: priceMatch,
            image: domData.ogImage || ''
          }
        ];
      }
    }

    const elapsedMs = Date.now() - startedAt;

    if (!items.length) {
      console.log('[worker] no items:', {
        elapsedMs,
        captcha: domData.hasCaptcha,
        resolvedUrl: page.url()
      });

      return res.status(422).json({
        success: false,
        code: 'SHEIN_PROTECTED',
        captchaDetected: domData.hasCaptcha,
        resolvedUrl: page.url(),
        error: 'تعذر استخراج القطع تلقائياً بسبب حماية SHEIN أو التحقق.'
      });
    }

    const totalUsd = Number(
      items.reduce((sum, item) => sum + item.priceUsd * item.quantity, 0).toFixed(2)
    );

    const payload = {
      success: true,
      resolvedUrl: page.url(),
      totalUsd,
      items
    };

    console.log('[worker] success:', {
      elapsedMs,
      count: items.length,
      totalUsd
    });

    setCached(url, payload);
    return res.json(payload);
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    console.error('[worker error]', { elapsedMs, message: err?.message || String(err) });
    return res.status(502).json({
      success: false,
      code: 'WORKER_FAILED',
      error: 'فشل تشغيل جلسة المتصفح لجلب السلة.'
    });
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
});

app.listen(PORT, () => {
  console.log(`Playwright worker running on http://localhost:${PORT}`);
});
