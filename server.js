const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const EXCHANGE_RATE = 1450;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function isAllowedUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    return /(^|\.)shein\.com$|(^|\.)shein\.co\.uk$|(^|\.)shein\.kw$|(^|\.)onelink\.me$|(^|\.)shein\.top$/i.test(parsed.hostname)
      || parsed.hostname.includes('shein');
  } catch {
    return false;
  }
}

async function resolveFinalUrl(inputUrl) {
  let current = inputUrl;
  for (let i = 0; i < 6; i++) {
    const res = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        'Accept-Language': 'en-KW,en;q=0.9,ar;q=0.8',
        'Cookie': 'region=KW; currency=KWD; site=kw'
      }
    });

    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }

    const html = await res.text().catch(() => '');
    return { finalUrl: current, html };
  }
  return { finalUrl: current, html: '' };
}

function extractPricesFromHtml(html) {
  const prices = [];
  const matches = [...html.matchAll(/(?:KWD|KD|USD|\$)\s*([0-9]+(?:\.[0-9]{1,2})?)/gi)];
  for (const m of matches) {
    const val = parseFloat(m[1]);
    if (Number.isFinite(val) && val > 0 && val < 5000) prices.push(val);
  }
  return prices;
}

app.post('/api/calculate', async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim();
  if (!isAllowedUrl(rawUrl)) {
    return res.status(400).json({
      success: false,
      error: 'الرابط غير صالح أو ليس من روابط مشاركة SHEIN.'
    });
  }

  try {
    const { finalUrl, html } = await resolveFinalUrl(rawUrl);
    const prices = extractPricesFromHtml(html);

    // إذا كانت صفحة سلة محمية ولا تعرض JSON/أسعار صريحة، نرجع تنبيهاً واضحاً للإدخال اليدوي
    if (!prices.length) {
      return res.status(422).json({
        success: false,
        resolvedUrl: finalUrl,
        error: 'رابط السلة محمي من SHEIN ولا يسمح بقراءة القطع تلقائياً. استخدم الحساب اليدوي بالأسفل.'
      });
    }

    // تقدير مبدئي بالدولار (في حال وجدت أسعار في الصفحة)
    const sampleUsd = Number(prices[0].toFixed(2));
    return res.json({
      success: true,
      resolvedUrl: finalUrl,
      exchangeRate: EXCHANGE_RATE,
      totalUsd: sampleUsd,
      items: [
        {
          name: 'سلة SHEIN (مقروءة من الرابط)',
          quantity: 1,
          priceUsd: sampleUsd,
          image: ''
        }
      ]
    });
  } catch (err) {
    return res.status(502).json({
      success: false,
      error: 'تعذر الوصول إلى رابط السلة حالياً.'
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
