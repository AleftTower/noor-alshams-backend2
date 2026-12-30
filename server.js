const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const EXCHANGE_RATE = Number(process.env.EXCHANGE_RATE || 1450);

app.get('/health', (_req, res) => {
  res.send('ok');
});

function extractJsonArray(html, keyRegex) {
  const match = html.match(keyRegex);
  if (!match) return null;
  const startIdx = html.indexOf('[', match.index);
  if (startIdx === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = startIdx; i < html.length; i++) {
    const ch = html[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\') {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(startIdx, i + 1));
          } catch (_) {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function normalizePrice(val) {
  if (val == null) return 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'object') {
    return normalizePrice(val.amount ?? val.usdAmount ?? val.value ?? 0);
  }
  const num = parseFloat(String(val).replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? num : 0;
}

function parseSheinItems(html) {
  const patterns = [
    /"goodsList"\s*:/,
    /"cartGoodsList"\s*:/,
    /"goods_list"\s*:/,
    /"itemList"\s*:/,
    /"productList"\s*:/,
    /"shareCartGoods"\s*:/
  ];

  for (const regex of patterns) {
    const arr = extractJsonArray(html, regex);
    if (Array.isArray(arr) && arr.length > 0) {
      const items = arr
        .map((g) => {
          const name = g.goods_name || g.goodsName || g.title || g.name || 'منتج من شي إن';
          const quantity = Number(g.quantity || g.num || g.count || 1) || 1;
          const priceUsd = normalizePrice(
            g.salePrice ??
              g.sale_price ??
              g.retailPrice ??
              g.retail_price ??
              g.unit_price ??
              g.price ??
              0
          );
          let image = g.goods_img || g.goodsImg || g.goods_thumb || g.image || g.picUrl || '';
          if (image && image.startsWith('//')) image = 'https:' + image;
          return { name, quantity, priceUsd, image };
        })
        .filter((item) => item.priceUsd > 0 || item.name);

      if (items.length > 0) return items;
    }
  }
  return [];
}

function extractRedirectUrl(html, baseUrl) {
  const patterns = [
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^;]*;\s*url=([^"'>\s]+)/i,
    /<link[^>]+rel=["']?canonical["']?[^>]+href=["']([^"']+)/i,
    /<meta[^>]+property=["']?og:url["']?[^>]+content=["']([^"']+)/i,
    /(https?:\/\/(?:[a-z0-9-]+\.)?shein\.com\/[^\s"'<>\\)]+)/i
  ];

  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      try {
        return new URL(m[1].replace(/&amp;/g, '&'), baseUrl).toString();
      } catch (_) {}
    }
  }
  return null;
}

async function fetchHtml(targetUrl, referer) {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'ar-IQ,ar;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache'
  };
  if (referer) headers.Referer = referer;

  const response = await fetch(targetUrl, {
    redirect: 'follow',
    headers
  });
  const html = await response.text();
  return {
    status: response.status,
    finalUrl: response.url,
    html
  };
}

app.post('/api/calculate', async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
    return res.status(400).json({
      success: false,
      error: 'يرجى إدخال رابط مشاركة سلة شي إن صحيح.'
    });
  }

  try {
    const initialUrl = url.trim();
    let { status, finalUrl, html } = await fetchHtml(initialUrl);
    let items = parseSheinItems(html);
    let resolvedUrl = null;

    if (!items.length) {
      const nextUrl = extractRedirectUrl(html, finalUrl);
      if (nextUrl && nextUrl !== finalUrl) {
        resolvedUrl = nextUrl;
        const second = await fetchHtml(nextUrl, finalUrl);
        status = second.status;
        finalUrl = second.finalUrl;
        html = second.html;
        items = parseSheinItems(html);
      }
    }

    console.log('[SHEIN CHECK]', {
      status,
      finalUrl,
      resolvedUrl,
      htmlLength: html.length,
      itemsFound: items.length
    });

    if (!items.length) {
      return res.status(422).json({
        success: false,
        finalUrl,
        error:
          'لم نتمكن من قراءة تفاصيل السلة تلقائياً. تأكدي أن الرابط لمشاركة السلة وليس رابط حساب خاص.'
      });
    }

    const totalUsd = items.reduce(
      (sum, item) => sum + (Number(item.priceUsd) || 0) * (Number(item.quantity) || 1),
      0
    );
    const totalIqd = Math.round(totalUsd * EXCHANGE_RATE);

    return res.json({
      success: true,
      items,
      totalUsd: Number(totalUsd.toFixed(2)),
      exchangeRate: EXCHANGE_RATE,
      totalIqd
    });
  } catch (err) {
    console.error('[SHEIN ERROR]', err.message);
    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء الاتصال بسيرفر شي إن.'
    });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} with exchange rate ${EXCHANGE_RATE}`);
});
