GitHub Release → Telegram Bot (Cloudflare Worker)

A simple Cloudflare Worker that notifies your Telegram chats when a subscribed GitHub repository publishes a new release. Messages include the tag, name, a link to the release, and trimmed release notes.

Quick start

- Requirements: Cloudflare account, Wrangler CLI, and a Telegram bot token.

1) Create a Telegram bot

- Talk to @BotFather in Telegram and create a bot to get a `TELEGRAM_BOT_TOKEN`.

2) Configure the Worker

Set secrets (you’ll be prompted for values):

```
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_WEBHOOK_SECRET
# Optional (recommended for higher GitHub API limits):
# wrangler secret put GITHUB_TOKEN
```

3) Create KV namespace

```
wrangler kv namespace create SUBSCRIPTIONS
```

Ensure the returned `id` is present in `wrangler.toml` under the `[[kv_namespaces]]` block for `SUBSCRIPTIONS`.

4) Deploy

```
wrangler deploy
```

5) Connect your bot to the Worker

Tell Telegram where to send your bot’s updates (replace placeholders):

```
curl -sS "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -d url="https://<your-subdomain>.workers.dev/telegram" \
  -d secret_token="<TELEGRAM_WEBHOOK_SECRET>"
```

Verify:

```
curl -sS "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getWebhookInfo"
```

Using the bot

- Add the bot to a chat (or DM it).
- Commands:
  - `/subscribe owner/repo`
  - `/unsubscribe owner/repo`
  - `/list`
  - `/help`

What it does

- Notifies this chat when subscribed repos publish a new release.
- Includes release notes (trimmed to fit Telegram).

Endpoints

- Health: `GET /__health`
- Telegram updates: `POST /telegram`

Local development

```
wrangler dev
```

Troubleshooting

- Stream logs: `wrangler tail` (or use the Cloudflare Dashboard → Workers & Pages → your Worker → Logs).
- If messages don’t arrive, verify your bot token, that the bot is in the chat, and that `getWebhookInfo` shows the correct URL.
