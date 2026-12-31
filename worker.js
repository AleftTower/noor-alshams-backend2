const { chromium } = require('playwright');

const DEFAULT_RATE = 1450;
const ROUND_ITEM_TO = 50;      // غيّرها إلى 1 إذا ما تريد تقريب القطعة
const ROUND_TOTAL_TO = 1000;   // غيّرها إلى 1 إذا ما تريد تقريب المجموع

function isProductOnlyUrl(url = '') {
    return (
        /-p-\d+/i.test(url) ||
        /\/goods-p-/i.test(url) ||
        (/\.html(\?|$)/i.test(url) && !/cart\/share/i.test(url))
    );
}

function roundToStep(value, step = 1) {
    const n = Number(value) || 0;
    if (!step || step <= 1) return Math.round(n);
    return Math.round(n / step) * step;
}

function parsePriceUsd(raw = '') {
    const cleaned = String(raw).replace(/,/g, '').match(/(\d+(?:\.\d{1,2})?)/);
    return cleaned ? parseFloat(cleaned[1]) : 0;
}

function extractGroupId(url = '') {
    try {
        const parsed = new URL(url);
        const direct = parsed.searchParams.get('group_id');
        if (direct) return direct;
    } catch (_) {}
    const match = String(url).match(/[?&]group_id=([^&#]+)/i);
    return match ? decodeURIComponent(match[1]) : '';
}

function buildKwCartUrl(groupId) {
    return `https://m.shein.com/ar/cart/share/landing?group_id=${encodeURIComponent(groupId)}&local_country=KW&cart_share=1`;
}

async function resolveShareLink(inputUrl) {
    try {
        const res = await fetch(inputUrl, {
            method: 'GET',
            redirect: 'follow',
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
            }
        });
        return res.url || inputUrl;
    } catch (_) {
        return inputUrl;
    }
}

async function scrapeSheinCart(inputUrl) {
    let browser;
    try {
        const initialResolved = await resolveShareLink(inputUrl);
        if (isProductOnlyUrl(initialResolved)) {
            return {
                success: false,
                code: 'SHEIN_PROTECTED',
                resolvedUrl: initialResolved,
                error: 'الرابط يشير إلى منتج واحد وليس سلة كاملة.'
            };
        }

        let groupId = extractGroupId(initialResolved) || extractGroupId(inputUrl);
        let targetUrl = groupId ? buildKwCartUrl(groupId) : initialResolved;

        browser = await chromium.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-blink-features=AutomationControlled'
            ]
        });

        const context = await browser.newContext({
            userAgent:
                'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
            locale: 'ar-KW',
            viewport: { width: 390, height: 844 }
        });

        // إجبار الكويت وعملة الدولار USD
        await context.addCookies([
            { name: 'currency', value: 'USD', domain: '.shein.com', path: '/' },
            { name: 'site_uid', value: 'm_ar', domain: '.shein.com', path: '/' },
            { name: 'local_country', value: 'KW', domain: '.shein.com', path: '/' }
        ]);

        const page = await context.newPage();
        page.setDefaultTimeout(25000);

        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(2500);

        let resolvedUrl = page.url();

        if (!groupId) {
            groupId = extractGroupId(resolvedUrl);
            if (groupId) {
                targetUrl = buildKwCartUrl(groupId);
                await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
                await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
                await page.waitForTimeout(2500);
                resolvedUrl = page.url();
            }
        }

        if (isProductOnlyUrl(resolvedUrl)) {
            return {
                success: false,
                code: 'SHEIN_PROTECTED',
                resolvedUrl,
                error: 'الرابط يشير إلى منتج واحد وليس سلة كاملة.'
            };
        }

        const extracted = await page.evaluate(() => {
            const candidates = Array.from(
                document.querySelectorAll(
                    '[class*="cart-item"], [class*="goods-item"], [data-goods-id], .c-goods-card, .bag-item'
                )
            );

            const items = [];
            for (const el of candidates) {
                const nameEl = el.querySelector('[class*="title"], [class*="name"], a[title]');
                const attrEl = el.querySelector('[class*="attr"], [class*="spec"], [class*="sku"]');
                const priceEl = el.querySelector('[class*="price"]:not([class*="origin"]):not([class*="del"]), [class*="discount"]');
                const origPriceEl = el.querySelector('[class*="origin"], [class*="retail"], del, s');
                const qtyEl = el.querySelector('[class*="qty"], [class*="num"], input[type="number"]');
                const imgEl = el.querySelector('img');
                const linkEl = el.querySelector('a[href*="-p-"]');

                const name = (nameEl?.textContent || nameEl?.getAttribute('title') || '').trim();
                const attr = (attrEl?.textContent || '').trim();
                const priceText = (priceEl?.textContent || '').trim();
                const origPriceText = (origPriceEl?.textContent || '').trim();
                const qtyRaw = qtyEl?.value ?? qtyEl?.textContent ?? '1';
                const quantity = Math.max(1, parseInt(String(qtyRaw).replace(/\D/g, ''), 10) || 1);
                const image = imgEl?.getAttribute('data-src') || imgEl?.getAttribute('src') || '';
                const url = linkEl?.getAttribute('href') || '';
                const idMatch = url.match(/-p-(\d+)/i);
                const id = el.getAttribute('data-goods-id') || (idMatch ? idMatch[1] : '');

                if (name || priceText) {
                    items.push({
                        id,
                        name: name || 'منتج من شي إن',
                        attr,
                        quantity,
                        priceText,
                        origPriceText,
                        image: image.startsWith('http') ? image : (image.startsWith('//') ? `https:${image}` : ''),
                        url: url.startsWith('http') ? url : (url ? `https://m.shein.com${url}` : '')
                    });
                }
            }

            return { items };
        });

        const items = extracted.items
            .map((item) => {
                const usd = parsePriceUsd(item.priceText);
                const origUsd = parsePriceUsd(item.origPriceText);
                const iqd = roundToStep(usd * DEFAULT_RATE, ROUND_ITEM_TO);
                const iqdBefore = origUsd > usd ? roundToStep(origUsd * DEFAULT_RATE, ROUND_ITEM_TO) : null;
                const discount = origUsd > usd ? Math.round(((origUsd - usd) / origUsd) * 100) : 0;

                return {
                    id: item.id || '',
                    name: item.name,
                    variant: item.attr || '',
                    attr: item.attr || '',
                    image: item.image,
                    url: item.url,
                    quantity: item.quantity,
                    priceUsd: usd,
                    usd,
                    localPrice: usd > 0 ? `$${usd}` : '',
                    iqd,
                    iqdBefore,
                    discount,
                    available: true
                };
            })
            .filter((i) => i.priceUsd > 0 || i.name);

        if (!items.length) {
            return {
                success: false,
                code: 'EMPTY_OR_BLOCKED',
                resolvedUrl,
                cartUrl: targetUrl,
                groupId,
                error: 'تعذر استخراج عناصر السلة تلقائياً من SHEIN.'
            };
        }

        const totalUsd = Number(
            items.reduce((sum, i) => sum + i.priceUsd * i.quantity, 0).toFixed(2)
        );
        const totalIqd = roundToStep(totalUsd * DEFAULT_RATE, ROUND_TOTAL_TO);

        return {
            success: true,
            groupId,
            sharedLink: inputUrl,
            cartUrl: targetUrl,
            resolvedUrl,
            exchangeRate: DEFAULT_RATE,
            rate: DEFAULT_RATE,
            roundTo: ROUND_ITEM_TO,
            totalRoundTo: ROUND_TOTAL_TO,
            totalUsd,
            totalIqd,
            availableCount: items.length,
            items,
            needsReview: items.some((i) => i.priceUsd <= 0)
        };
    } catch (err) {
        return {
            success: false,
            code: 'SCRAPE_ERROR',
            resolvedUrl: inputUrl,
            error: err?.message || 'حدث خطأ أثناء قراءة السلة.'
        };
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}

module.exports = { scrapeSheinCart };

if (require.main === module) {
    const testUrl = process.argv[2];
    if (!testUrl) {
        console.log('Usage: node worker.js "<shein_cart_url>"');
        process.exit(0);
    }
    scrapeSheinCart(testUrl).then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.success ? 0 : 1);
    });
}
