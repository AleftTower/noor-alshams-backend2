const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// دالة مساعدة لاستخراج رابط شي إن من نص المشاركة
function extractSheinUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s]+/i);
  return match ? match[0] : null;
}

// نقطة فحص حالة السيرفر
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    store: 'نور الشمس ستور (@noor.alshams_shein)',
    message: 'سيرفر حاسبة شي إن يعمل بنجاح'
  });
});

// نقطة حساب السلة من رابط المشاركة
app.post('/api/calculate', async (req, res) => {
  try {
    const rawInput = req.body.url;
    const shareUrl = extractSheinUrl(rawInput);

    if (!shareUrl || !shareUrl.includes('shein')) {
      return res.status(400).json({
        success: false,
        error: 'الرابط غير صالح. يرجى لصق رابط مشاركة سلة من تطبيق شي إن.'
      });
    }

    // 1. فك الرابط المختصر (مثل api-shein.shein.com أو m.shein.com)
    const response = await fetch(shareUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8'
      }
    });

    const finalUrl = response.url;
    const html = await response.text();

    // 2. استخراج بيانات المنتجات (الأسعار العامة بعد عروض الموقع فقط)
    // ملاحظة: شي إن تضع بيانات السلة المشتركة داخل كائن JSON أو وسم script بالصفحة
    let items = [];
    const jsonPatterns = [
      /window\.gbCommonInfo\s*=\s*(\{.*?\});/s,
      /shareInfo\s*[:=]\s*(\{.*?\})/s,
      /"goodsList"\s*:\s*(\[.*?\])/s
    ];

    for (const pattern of jsonPatterns) {
      const match = html.match(pattern);
      if (match && match[1]) {
        try {
          const parsed = JSON.parse(match[1]);
          const list = Array.isArray(parsed)
            ? parsed
            : parsed.goodsList || parsed.items || [];

          if (Array.isArray(list) && list.length > 0) {
            items = list.map((item) => {
              // السعر بعد عروض الموقع المباشرة فقط (salePrice)
              const salePrice = Number(
                item?.salePrice?.amount ||
                  item?.salePrice ||
                  item?.price ||
                  0
              );
              const retailPrice = Number(
                item?.retailPrice?.amount ||
                  item?.retailPrice ||
                  salePrice
              );

              return {
                id: item.goods_id || item.goodsId || Math.random().toString(36).slice(2),
                name: item.goods_name || item.goodsName || 'منتج من شي إن',
                image: item.goods_img || item.goodsImg || '',
                priceUsd: salePrice,
                retailPriceUsd: retailPrice,
                quantity: Number(item.quantity || 1)
              };
            }).filter((i) => i.priceUsd > 0);
            break;
          }
        } catch (_) {
          // نكمل المحاولة مع النمط التالي
        }
      }
    }

    if (items.length === 0) {
      return res.status(422).json({
        success: false,
        finalUrl,
        error:
          'لم نتمكن من قراءة تفاصيل السلة تلقائياً (قد يتطلب شي إن تحقق إضافي). تأكدي أن الرابط لمشاركة السلة وليس رابط حساب خاص.'
      });
    }

    const totalUsd = items.reduce(
      (sum, item) => sum + item.priceUsd * item.quantity,
      0
    );

    // سعر الصرف القابل للتعديل من إعدادات Railway (الافتراضي 1500)
    const exchangeRate = Number(process.env.EXCHANGE_RATE || 1500);
    const totalIqd = Math.round(totalUsd * exchangeRate);

    return res.json({
      success: true,
      note: 'الأسعار تشمل عروض الموقع المباشرة فقط (بدون كوبونات، بدون نقاط، وبدون خصم شي إن كلوب).',
      exchangeRate,
      itemCount: items.length,
      totalUsd: Number(totalUsd.toFixed(2)),
      totalIqd,
      items
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء الاتصال بخادم شي إن. حاولي مرة أخرى بعد قليل.'
    });
  }
});

app.listen(PORT, () => {
  console.log(`Noor Alshams backend running on port ${PORT}`);
});
