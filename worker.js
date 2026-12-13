/**
 * amazon-deals-bot — Telegram bot + mini app for Amazon Egypt deals.
 *
 * Design: used / like-new items first, cheapest-first and biggest-discount
 * sorting, and alerts when something hits 70%+ off.
 * Runtime: Cloudflare Worker (ES module) + Telegram webhook + cron trigger.
 *
 * This file is a clean starter rebuild of the design. The original deployed
 * source could not be recovered, so treat it as a working starting point:
 * see README.md.
 *
 * No secrets here. The bot token comes from env.TELEGRAM_TOKEN (wrangler secret).
 */

const AMAZON = 'https://www.amazon.com.eg';

const HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'accept-language': 'ar-EG,ar;q=0.9,en;q=0.8',
  accept: 'text/html,application/xhtml+xml',
};

/** Search categories the bot covers. `q` is the Amazon search term. */
const CATEGORIES = [
  { key: 'phones', ar: 'موبايلات', q: 'smartphone' },
  { key: 'laptops', ar: 'لابتوبات', q: 'laptop' },
  { key: 'headphones', ar: 'هيدفون', q: 'headphones' },
  { key: 'watches', ar: 'ساعات', q: 'smart watch' },
  { key: 'cameras', ar: 'كاميرات', q: 'camera' },
  { key: 'tvs', ar: 'تلفزيونات', q: 'smart tv' },
  { key: 'tablets', ar: 'تابلت', q: 'tablet' },
  { key: 'keyboards', ar: 'كيبورد', q: 'keyboard' },
  { key: 'speakers', ar: 'سبيكرات', q: 'speaker' },
  { key: 'consoles', ar: 'ألعاب', q: 'playstation' },
];

const USED_RE = /مستعمل|مستعملة|مجدد|used|renewed|like new|شبه جديد/i;

/* ------------------------------------------------------------------ utils */

function parsePrice(text) {
  if (!text) return null;
  // Amazon Egypt shows prices like "١٢٣٤٫٥٦ ج.م." or "EGP 1,234.56"
  const latin = text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[^\d.,]/g, '');
  if (!latin) return null;
  const n = parseFloat(latin.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function discountPct(price, listPrice) {
  if (!price || !listPrice || listPrice <= price) return 0;
  return Math.round(((listPrice - price) / listPrice) * 100);
}

function money(n) {
  return n == null ? '—' : `${Math.round(n).toLocaleString('en-US')} ج.م`;
}

/* ------------------------------------------------------- Amazon scraping */

/**
 * Read one Amazon Egypt search page and return normalised items.
 * Amazon has no public API for this, so the page markup is parsed with
 * HTMLRewriter. Markup changes break it; that is a known cost of the free path.
 */
async function searchAmazon(term) {
  const url = `${AMAZON}/s?k=${encodeURIComponent(term)}`;
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`amazon ${res.status}`);
  if (/captcha|api-services-support@amazon/i.test(await res.clone().text())) {
    throw new Error('amazon captcha');
  }

  const items = [];
  let cur = null;

  const rewriter = new HTMLRewriter()
    .on('div[data-component-type="s-search-result"]', {
      element(el) {
        const asin = el.getAttribute('data-asin') || '';
        cur = { asin, title: '', price: null, listPrice: null, rating: null, condition: '' };
        items.push(cur);
      },
    })
    .on('div[data-component-type="s-search-result"] h2 span', {
      text(t) {
        if (cur) cur.title += t.text;
      },
    })
    .on('span.a-price span.a-offscreen', {
      text(t) {
        if (!cur) return;
        const v = parsePrice(t.text);
        if (v == null) return;
        if (cur.price == null) cur.price = v;
        else if (cur.listPrice == null) cur.listPrice = v;
      },
    })
    .on('span.a-icon-alt', {
      text(t) {
        if (!cur) return;
        const m = t.text.match(/([\d.]+)\s*من\s*5|([\d.]+)\s*out of\s*5/);
        if (m) cur.rating = parseFloat(m[1] || m[2]);
      },
    })
    .on('div[data-component-type="s-search-result"] .a-color-secondary', {
      text(t) {
        if (cur && USED_RE.test(t.text)) cur.condition += ` ${t.text}`;
      },
    });

  // Consume the transformed body so every handler runs.
  await rewriter.transform(res).text();

  return items
    .filter((i) => i.asin && i.title && i.price)
    .map((i) => {
      const used = USED_RE.test(i.condition) || USED_RE.test(i.title);
      return {
        asin: i.asin,
        title: i.title.replace(/\s+/g, ' ').trim().slice(0, 160),
        price: i.price,
        listPrice: i.listPrice,
        discount: discountPct(i.price, i.listPrice),
        rating: i.rating,
        condition: used ? 'used' : 'new',
        url: `${AMAZON}/dp/${i.asin}`,
      };
    });
}

/** Search several categories, tag each item with its category, drop duplicates. */
async function searchMany(terms) {
  const out = [];
  const seen = new Set();
  for (const term of terms) {
    let items = [];
    try {
      items = await searchAmazon(term);
    } catch (err) {
      console.log('search failed', term, err.message);
    }
    for (const it of items) {
      if (seen.has(it.asin)) continue;
      seen.add(it.asin);
      out.push(it);
    }
  }
  return out;
}

function sortItems(items, sort) {
  const copy = [...items];
  if (sort === 'discount') copy.sort((a, b) => b.discount - a.discount);
  else if (sort === 'rating') copy.sort((a, b) => (b.rating || 0) - (a.rating || 0));
  else copy.sort((a, b) => a.price - b.price);
  return copy;
}

function filterItems(items, { condition = 'all', minDiscount = 0 } = {}) {
  return items.filter(
    (i) =>
      (condition === 'all' || i.condition === condition) &&
      (minDiscount ? i.discount >= minDiscount : true),
  );
}

/* --------------------------------------------------------------- Telegram */

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) console.log('telegram error', method, data.description);
  return data;
}

function dealsMessage(items, heading) {
  if (!items.length) return `${heading}\n\nمفيش نتايج دلوقتي. جرّب تاني بعد شوية.`;
  const lines = items.slice(0, 8).map((i, n) => {
    const off = i.discount ? ` — خصم ${i.discount}%` : '';
    const cond = i.condition === 'used' ? '♻️' : '🆕';
    return `${n + 1}. ${cond} ${i.title}\n   ${money(i.price)}${off}\n   ${i.url}`;
  });
  return `${heading}\n\n${lines.join('\n\n')}`;
}

async function isSubscribed(env, chatId) {
  return (await env.DEALS_KV.get(`sub:${chatId}`)) === '1';
}

async function handleUpdate(env, update) {
  const msg = update.message || update.channel_post;
  if (!msg || !msg.text) return;
  const chatId = msg.chat.id;
  const text = msg.text.trim();

  if (text.startsWith('/start')) {
    return tg(env, 'sendMessage', {
      chat_id: chatId,
      text:
        'أهلاً 👋\nابعت أي كلمة وهأجيبلك أرخص العروض من أمازون مصر، والمستعمل الأول.\n\n' +
        '/alerts on — تشغيل إشعارات خصم 70%+\n/alerts off — إيقافها\n' +
        '/testalert — إشعار تجريبي\n' +
        'أو افتح الميني آب من الزرار اللي تحت.',
      reply_markup: {
        inline_keyboard: [[{ text: '🛍️ افتح المتجر', web_app: { url: `${env.PUBLIC_URL}/app` } }]],
      },
    });
  }

  if (text.startsWith('/alerts')) {
    const on = !/off|ايقاف|إيقاف|stop/i.test(text);
    if (on) await env.DEALS_KV.put(`sub:${chatId}`, '1');
    else await env.DEALS_KV.delete(`sub:${chatId}`);
    return tg(env, 'sendMessage', {
      chat_id: chatId,
      text: on ? 'تمام، هبعتلك أي حاجة فوق 70% خصم ✅' : 'قفلت الإشعارات 🔕',
    });
  }

  if (text.startsWith('/testalert')) {
    return tg(env, 'sendMessage', {
      chat_id: chatId,
      text: '🔔 إشعار تجريبي: كده هتشوف الرسالة لما تلاقي حاجة بخصم 70%+.',
    });
  }

  if (text.startsWith('/')) return;

  const items = filterItems(sortItems(await searchMany([text]), 'price'), {});
  return tg(env, 'sendMessage', {
    chat_id: chatId,
    text: dealsMessage(items, `🔎 نتايج "${text}" — الأرخص الأول`),
    disable_web_page_preview: true,
  });
}

/* ---------------------------------------------------------------- Alerts */

async function runAlerts(env) {
  const minDiscount = Number(env.MIN_DISCOUNT || 70);
  const subs = [];
  let cursor;
  do {
    const page = await env.DEALS_KV.list({ prefix: 'sub:', cursor });
    for (const k of page.keys) subs.push(k.name.slice(4));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  if (!subs.length) return;

  const items = filterItems(await searchMany(CATEGORIES.map((c) => c.q)), {
    minDiscount,
  });

  for (const item of items) {
    const key = `alert:${item.asin}`;
    if (await env.DEALS_KV.get(key)) continue;
    await env.DEALS_KV.put(key, '1', { expirationTtl: 7 * 24 * 3600 });
    const text = dealsMessage([item], `🔥 خصم ${item.discount}% على أمازون مصر`);
    for (const chatId of subs) {
      await tg(env, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
    }
  }
}

/* --------------------------------------------------------------- Mini app */

function miniAppHtml(env) {
  const cats = JSON.stringify(CATEGORIES.map((c) => ({ key: c.key, ar: c.ar })));
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>عروض أمازون مصر</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f6f7f9; color: #14181f; }
  header { padding: 16px 16px 8px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .sub { font-size: 13px; color: #6b7280; }
  .bar { display: flex; gap: 8px; overflow-x: auto; padding: 12px 16px; }
  .bar button { border: 1px solid #e5e7eb; background: #fff; color: inherit; border-radius: 999px; padding: 8px 14px; font-size: 13px; white-space: nowrap; }
  .bar button.on { background: #14181f; color: #fff; border-color: #14181f; }
  main { padding: 4px 16px 32px; display: grid; gap: 10px; }
  .card { background: #fff; border-radius: 14px; padding: 12px 14px; border: 1px solid #eceef2; }
  .card h2 { font-size: 14px; line-height: 1.5; margin: 0 0 8px; font-weight: 600; }
  .row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .price { font-size: 16px; font-weight: 700; }
  .was { font-size: 12px; color: #9ca3af; text-decoration: line-through; }
  .off { font-size: 12px; font-weight: 700; color: #b91c1c; background: #fef2f2; border-radius: 6px; padding: 2px 6px; }
  .cond { font-size: 12px; color: #4b5563; }
  a.go { display: inline-block; margin-top: 10px; font-size: 13px; color: #1d4ed8; text-decoration: none; }
  .empty { text-align: center; color: #6b7280; font-size: 14px; padding: 40px 0; }
</style>
</head>
<body>
<header>
  <h1>عروض أمازون مصر</h1>
  <div class="sub">المستعمل والشبه جديد الأول · أرخص سعر · أكبر خصم</div>
</header>
<div class="bar" id="cats"></div>
<div class="bar" id="sorts">
  <button data-sort="price" class="on">الأرخص</button>
  <button data-sort="discount">أكبر خصم</button>
  <button data-sort="rating">الأعلى تقييم</button>
  <button data-cond="used">♻️ مستعمل</button>
  <button data-cond="new">🆕 جديد</button>
</div>
<main id="list"><div class="empty">بنجيب العروض…</div></main>
<script>
const CATS = ${cats};
const state = { cat: CATS[0].key, sort: 'price', cond: 'all' };
const catsEl = document.getElementById('cats');
const listEl = document.getElementById('list');

CATS.forEach((c, i) => {
  const b = document.createElement('button');
  b.textContent = c.ar;
  if (i === 0) b.className = 'on';
  b.onclick = () => { state.cat = c.key; [...catsEl.children].forEach(x => x.className = ''); b.className = 'on'; load(); };
  catsEl.appendChild(b);
});

document.getElementById('sorts').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.sort) {
    state.sort = b.dataset.sort; state.cond = 'all';
    [...b.parentElement.children].forEach(x => x.className = x === b ? 'on' : '');
  } else if (b.dataset.cond) {
    state.cond = state.cond === b.dataset.cond ? 'all' : b.dataset.cond;
    b.className = state.cond === b.dataset.cond ? 'on' : '';
  }
  load();
};

function card(it) {
  const off = it.discount ? '<span class="off">-' + it.discount + '%</span>' : '';
  const was = it.listPrice ? '<span class="was">' + Math.round(it.listPrice).toLocaleString('en-US') + ' ج.م</span>' : '';
  const cond = it.condition === 'used' ? '♻️ مستعمل' : '🆕 جديد';
  const rating = it.rating ? ' · ⭐ ' + it.rating : '';
  return '<div class="card"><h2>' + it.title + '</h2><div class="row">' +
    '<span class="price">' + Math.round(it.price).toLocaleString('en-US') + ' ج.م</span>' + was + off + '</div>' +
    '<div class="row"><span class="cond">' + cond + rating + '</span></div>' +
    '<a class="go" href="' + it.url + '" target="_blank" rel="noopener">افتح على أمازون ↗</a></div>';
}

async function load() {
  listEl.innerHTML = '<div class="empty">بنجيب العروض…</div>';
  try {
    const r = await fetch('/api/deals?cat=' + state.cat + '&sort=' + state.sort + '&cond=' + state.cond);
    const data = await r.json();
    if (!data.items || !data.items.length) { listEl.innerHTML = '<div class="empty">مفيش نتايج دلوقتي</div>'; return; }
    listEl.innerHTML = data.items.map(card).join('');
  } catch (e) {
    listEl.innerHTML = '<div class="empty">حصلت مشكلة، جرّب تاني</div>';
  }
}
load();
</script>
</body>
</html>`;
}

/* ---------------------------------------------------------------- Router */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return new Response('amazon-deals-bot ok', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    if (url.pathname === '/app') {
      return new Response(miniAppHtml(env), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/api/deals') {
      const cat = CATEGORIES.find((c) => c.key === url.searchParams.get('cat')) || CATEGORIES[0];
      const sort = url.searchParams.get('sort') || 'price';
      const cond = url.searchParams.get('cond') || 'all';
      let items = [];
      try {
        items = filterItems(sortItems(await searchMany([cat.q]), sort), { condition: cond });
      } catch (err) {
        console.log('deals failed', err.message);
      }
      return Response.json(
        { cat: cat.key, sort, cond, count: items.length, items: items.slice(0, 24) },
        { headers: { 'cache-control': 'public, max-age=120' } },
      );
    }

    // Telegram webhook. Keep the path secret-ish and register it with setWebhook.
    if (url.pathname === '/webhook' && request.method === 'POST') {
      if (env.WEBHOOK_SECRET && url.searchParams.get('s') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await request.json();
      try {
        await handleUpdate(env, update);
      } catch (err) {
        console.log('update failed', err.message);
      }
      return new Response('ok');
    }

    return new Response('not found', { status: 404 });
  },

  // Cron trigger (see wrangler.toml): look for 70%+ deals and push them.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runAlerts(env));
  },
};
