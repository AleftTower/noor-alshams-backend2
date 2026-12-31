'use strict';

const { chromium, devices } = require('playwright');

const RATE = 1450;
const ROUND_TO = 50;
const TOTAL_ROUND_TO = 1000;
const DELIVERY_IQD = 5000;
const DEFAULT_TIMEOUT = 45000;

const roundUpTo = (value, step) => Math.ceil(value / step) * step;

function extractSheinUrl(rawInput) {
  const text = String(rawInput || '').trim();
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : text;
}

function extractGroupId(inputUrl) {
  try {
    const u = new URL(inputUrl);
    return (
      u.searchParams.get('group_id') ||
      u.searchParams.get('groupId') ||
      null
    );
  } catch {
    return null;
  }
}

function buildMobileCartUrl(groupId, fallbackUrl) {
  if (groupId) {
    return `https://m.shein.com/ar/cart/share/landing?group_id=${encodeURIComponent(groupId)}&local_country=KW&cart_share=1`;
  }
  return String(fallbackUrl || '').replace(
    /^https?:\/\/(www\.|ar\.)?shein\.com/i,
    'https://m.shein.com'
  );
}

function calculatePricing(rawItems) {
  let totalUsd = 0;

  const items = rawItems.map((item) => {
    const usd = Number(item.usd) || 0;
    const qty = Math.max(1, Number(item.qty) || 1);
    const usdBefore = item.usdBefore ? Number(item.usdBefore) : null;

    totalUsd += usd * qty;

    const iqd = roundUpTo(usd * RATE, ROUND_TO);
    const iqdBefore =
      usdBefore && usdBefore > usd
        ? roundUpTo(usdBefore * RATE, ROUND_TO)
        : null;
    const discount =
      usdBefore && usdBefore > usd
        ? Math.round(((usdBefore - usd) / usdBefore) * 100)
        : 0;

    return {
      id: item.id || null,
      sku: item.sku || null,
      name: item.name || 'قطعة SHEIN',
      attr: item.attr || '',
      image: item.image || null,
      url: item.id ? `https://m.shein.com/ar/item-p-${item.id}.html` : item.url || null,
      localPrice: `$${usd}`,
      usd,
      qty,
      iqd,
      iqdBefore,
      discount,
      available: item.available !== false,
      lowStock: item.lowStock || null,
    };
  });

  const totalIqd = roundUpTo(totalUsd * RATE, TOTAL_ROUND_TO);

  return {
    items,
    availableCount: items.filter((i) => i.available).length,
    totalUsd: Number(totalUsd.toFixed(2)),
    totalIqd,
    deliveryIqd: DELIVERY_IQD,
    grandTotalIqd: totalIqd + DELIVERY_IQD,
    rate: RATE,
    roundTo: ROUND_TO,
    totalRoundTo: TOTAL_ROUND_TO,
  };
}

async function scrapeSheinCart(rawInput) {
  const sharedLink = extractSheinUrl(rawInput);

  if (!sharedLink || !/^https?:\/\//i.test(sharedLink)) {
    throw new Error('رابط سلة SHEIN غير صالح.');
  }

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  });

  try {
    const context = await browser.newContext({
      ...devices['iPhone 13'],
      locale: 'ar-KW',
      timezoneId: 'Asia/Kuwait',
    });

    await context.addCookies([
      { name: 'siteUID', value: 'ar', domain: '.shein.com', path: '/' },
      { name: 'currency', value: 'USD', domain: '.shein.com', path: '/' },
      { name: 'country', value: 'KW', domain: '.shein.com', path: '/' },
    ]);

    const page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_TIMEOUT);

    await page.goto(sharedLink, {
      waitUntil: 'domcontentloaded',
      timeout: DEFAULT_TIMEOUT,
    });
    await page.waitForTimeout(2500);

    const resolvedUrl = page.url();
    const groupId = extractGroupId(resolvedUrl) || extractGroupId(sharedLink);
    const cartUrl = buildMobileCartUrl(groupId, resolvedUrl);

    if (page.url() !== cartUrl) {
      await page.goto(cartUrl, {
        waitUntil: 'networkidle',
        timeout: DEFAULT_TIMEOUT,
      });
      await page.waitForTimeout(2500);
    }

    const rawItems = await page.evaluate(() => {
      const results = [];
      const cards = Array.from(
        document.querySelectorAll(
          '[class*="goods"], [class*="cart-item"], [class*="share-item"], [class*="item"]'
        )
      );

      for (const el of cards) {
        const text = (el.innerText || '').trim();
        if (!text) continue;

        const priceMatches = text.match(/(?:US\$|\$)\s*(\d+(?:\.\d+)?)/gi);
        if (!priceMatches || priceMatches.length === 0) continue;

        const numericPrices = priceMatches
          .map((p) => {
            const m = p.match(/(\d+(?:\.\d+)?)/);
            return m ? Number(m[1]) : null;
          })
          .filter((n) => n !== null && n > 0);

        if (numericPrices.length === 0) continue;

        const usd = Math.min(...numericPrices);
        const usdBefore =
          numericPrices.length > 1 ? Math.max(...numericPrices) : null;

        const img = el.querySelector('img');
        const link = el.querySelector('a[href*="item-p-"], a[href*="-p-"]');
        const href = link ? link.getAttribute('href') || '' : '';
        const idMatch = href.match(/-p-(\d+)\.html/);

        const qtyMatch = text.match(/(?:x|×|الكمية[:\s]*)\s*(\d+)/i);
        const qty = qtyMatch ? Math.max(1, Number(qtyMatch[1])) : 1;

        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);

        results.push({
          id: idMatch ? idMatch[1] : null,
          sku: null,
          name: (lines[0] || 'قطعة SHEIN').slice(0, 180),
          attr: '',
          image: img
            ? img.getAttribute('src') || img.getAttribute('data-src') || null
            : null,
          url: idMatch
            ? `https://m.shein.com/ar/item-p-${idMatch[1]}.html`
            : href || null,
          usd,
          usdBefore,
          qty,
          available: true,
        });
      }

      const seen = new Set();
      return results.filter((item) => {
        const key = `${item.id || item.name}_${item.usd}_${item.qty}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    });

    const pricing = calculatePricing(rawItems);

    return {
      store: 'noor-al-shams',
      createdAt: new Date().toISOString(),
      groupId,
      cartUrl,
      sharedLink,
      ...pricing,
    };
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  const testUrl = process.argv[2];
  if (!testUrl) {
    console.error('Usage: node worker.js "<SHEIN_CART_URL>"');
    process.exit(1);
  }

  scrapeSheinCart(testUrl)
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((err) => {
      console.error('Error:', err.message);
      process.exit(1);
    });
}

module.exports = {
  scrapeSheinCart,
  extractSheinUrl,
  extractGroupId,
  buildMobileCartUrl,
  calculatePricing,
};
