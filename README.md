# amazon-deals-bot

بوت تيليجرام + ميني آب بيعرض عروض أمازون مصر، والمستعمل/الشبه جديد الأول، مع ترتيب بالأرخص وبأكبر خصم، وإشعارات لما حاجة تنزل بخصم 70%+.
Telegram bot + mini app for Amazon Egypt deals: used / like-new first, sort by cheapest price or biggest discount, and 70%+ discount alerts.

> ⚠️ **Starting point / نقطة بداية**
> This repo is a clean, runnable rebuild of the bot's design. The original deployed Worker source was not recovered, so this is a starter: the structure and features match what the bot does, but it has not been deployed or tested against live Amazon pages yet.
> الريبو ده نسخة نضيفة من نفس الفكرة. الكود الأصلي اللي كان منشور على Cloudflare متلاقاش، فاللي هنا نقطة بداية شغالة: نفس الشكل والخصائص، بس لسه ما اتنشرش ولا اتجرب على صفحات أمازون الحقيقية.

---

## What it does / بيعمل إيه

- Searches Amazon Egypt (`amazon.com.eg`) directly for 10 categories: phones, laptops, headphones, watches, cameras, TVs, tablets, keyboards, speakers, consoles.
- Tags every result as ♻️ used / 🆕 new and can filter to used only.
- Sorts by cheapest price, biggest discount, or highest rating.
- Telegram: send any word and get the cheapest matches; `/alerts on|off`, `/testalert`.
- Cron trigger every 15 minutes: scans the categories, and pushes anything with 70%+ discount to subscribers (each deal sent once, de-duplicated for 7 days).
- Mini app at `/app`: Arabic, RTL, category chips, sort buttons, used/new toggle.
- يبحث في أمازون مصر مباشرة في 10 أقسام، ويعلّم كل نتيجة مستعمل/جديد، ويرتب بالأرخص أو أكبر خصم أو أعلى تقييم. وفي إشعارات كل 15 دقيقة لأي حاجة فوق 70% خصم.

## How it runs / بيشتغل إزاي

Cloudflare Worker (ES module) + Telegram webhook + cron trigger + KV for subscribers.

```
Telegram  ──webhook──▶  Worker /webhook  ──▶  Amazon search  ──▶  reply
Cron (*/15) ─────────▶  Worker scheduled  ──▶  Amazon search  ──▶  70%+ alerts
Mini app  ──/app─────▶  Worker  ──/api/deals──▶  Amazon search
```

### 1. Install / التنصيب

```bash
npm install
```

### 2. KV namespace (for subscribers and alert de-duplication)

```bash
npx wrangler kv namespace create DEALS_KV
```

Copy the printed `id` into `wrangler.toml` under `[[kv_namespaces]]` (replacing `PASTE_YOUR_KV_NAMESPACE_ID`).

### 3. Bot token / توكن البوت

The token is **never** stored in this repo. Set it as a Worker secret:

```bash
npx wrangler secret put TELEGRAM_TOKEN
```

Paste the token from @BotFather when prompted. For local dev, copy `.dev.vars.example` to `.dev.vars` and fill it in there (`.dev.vars` is git-ignored).

### 4. Deploy / النشر

```bash
npx wrangler deploy
```

Then set `PUBLIC_URL` in `wrangler.toml` to the deployed URL (e.g. `https://amazon-bot.<your-subdomain>.workers.dev`) and deploy again, so the mini app button in Telegram points at the right place.

### 5. Webhook / ربط الويبهوك

```bash
curl "https://api.telegram.org/bot<TELEGRAM_TOKEN>/setWebhook?url=https://<your-worker-url>/webhook&secret_token=<WEBHOOK_SECRET>"
```

If you set `WEBHOOK_SECRET`, register the webhook with `?s=<WEBHOOK_SECRET>` in the URL instead (the Worker checks that query value).

## Endpoints

| Path | What |
| --- | --- |
| `/` | health check, returns `amazon-deals-bot ok` |
| `/app` | the mini app |
| `/api/deals?cat=phones&sort=discount&cond=used` | JSON deals for the mini app |
| `/webhook` (POST) | Telegram updates |

## Notes / ملاحظات

- Amazon has no free public API for this, so the Worker reads the search HTML with `HTMLRewriter`. Markup changes break the parser; the free path is brittle by nature.
- Egypt's used stock is small and mostly accessories, so results can be thin.
- No keys, tokens or passwords belong in this repo. Keep them in `wrangler secret` / `.dev.vars`.
