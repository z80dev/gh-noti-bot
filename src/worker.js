// Cloudflare Worker: GitHub Release -> Telegram notifier
// - Verifies GitHub HMAC signature
// - Manages per-chat subscriptions via KV
// - Handles Telegram slash commands via webhook
// - Sends Telegram message for release:published, including notes

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function hmacSha256Hex(keyStr, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(keyStr),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  const bytes = new Uint8Array(sig);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let res = 0;
  for (let i = 0; i < a.length; i++) {
    res |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return res === 0;
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Convert GitHub markdown to Telegram HTML
function markdownToTelegramHtml(md) {
  if (!md) return "";
  let text = md;

  // Escape HTML entities first (before we add our own HTML tags)
  text = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Remove HTML comments
  text = text.replace(/&lt;!--[\s\S]*?--&gt;/g, "");

  // Headers: # Header -> <b>Header</b>
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  // Bold: **text** or __text__
  text = text.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  text = text.replace(/__(.+?)__/g, "<b>$1</b>");

  // Italic: *text* or _text_ (but not inside words for underscore)
  text = text.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, "<i>$1</i>");
  text = text.replace(/(?<![a-zA-Z0-9])_(?!_)(.+?)(?<!_)_(?![a-zA-Z0-9_])/g, "<i>$1</i>");

  // Strikethrough: ~~text~~
  text = text.replace(/~~(.+?)~~/g, "<s>$1</s>");

  // Inline code: `code`
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");

  // Code blocks: ```code``` -> <pre>code</pre>
  text = text.replace(/```[\w]*\n?([\s\S]*?)```/g, "<pre>$1</pre>");

  // Links: [text](url) -> <a href="url">text</a>
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  // Bare URLs (simple pattern, after link conversion)
  text = text.replace(/(?<!href="|">)(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');

  // Clean up excessive newlines
  text = text.replace(/\n{3,}/g, "\n\n");

  return text.trim();
}

function isAlphaRelease(release = {}) {
  const tag = release?.tag_name || "";
  const name = release?.name || "";
  const re = /(^|[^a-z])alpha([^a-z]|$)/i;
  return (typeof tag === "string" && re.test(tag)) || (typeof name === "string" && re.test(name));
}

function parseAllowedRepos(env) {
  const raw = (env.ALLOWED_REPOS || "").trim();
  if (!raw) return new Set();
  return new Set(raw.split(",").map((x) => x.trim()).filter(Boolean));
}

async function verifyGithubSignature(request, env, bodyBytes) {
  // Allow bypass during local dev when explicitly set
  if ((env.DEV_NO_VERIFY || "0") === "1") return true;

  const signature = request.headers.get("x-hub-signature-256");
  if (!signature || !signature.startsWith("sha256=")) return false;
  const provided = signature.slice("sha256=".length);
  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return false;
  const computed = await hmacSha256Hex(secret, bodyBytes);
  return timingSafeEqualHex(provided, computed);
}

async function sendTelegram(env, text, extra = {}) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = extra.chat_id || env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN or chat_id");
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  };
  const resp = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Telegram API error ${resp.status}: ${errText}`);
  }
}

function formatReleaseMsg(payload) {
  const repo = payload?.repository?.full_name || "unknown/repo";
  const tag = payload?.release?.tag_name || "unknown-tag";
  const name = payload?.release?.name || "";
  const url = payload?.release?.html_url || payload?.release?.url || "";
  const body = payload?.release?.body || "";
  const pre = payload?.release?.prerelease ? " (pre-release)" : "";
  const safeRepo = escapeHtml(repo);
  const safeTag = escapeHtml(tag);
  const safeName = name ? ` – ${escapeHtml(name)}` : "";
  const link = url ? `<a href="${url}">${safeTag}</a>` : safeTag;
  const header = `New release in <b>${safeRepo}</b>: ${link}${safeName}${pre}`;
  if (!body) return header;
  // Include a trimmed version of release notes, converted from markdown to HTML
  const MAX_TOTAL = 3800; // keep below Telegram 4096 limit
  const sep = "\n\n";
  const remaining = Math.max(0, MAX_TOTAL - header.length - sep.length - 30); // budget for ellipsis/link
  let snippet = markdownToTelegramHtml(body);
  if (snippet.length > remaining) snippet = snippet.slice(0, remaining) + "…";
  return `${header}${sep}${snippet}`;
}

async function handleGithubWebhook(request, env) {
  const delivery = request.headers.get("x-github-delivery") || "";
  const event = request.headers.get("x-github-event") || "";
  const bodyBytes = new Uint8Array(await request.arrayBuffer());

  const ok = await verifyGithubSignature(request, env, bodyBytes);
  if (!ok) {
    return new Response("Invalid signature", { status: 401 });
  }

  const bodyText = textDecoder.decode(bodyBytes);
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch (e) {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Handle webhook ping quickly
  if (event === "ping") {
    return Response.json({ ok: true, pong: true, delivery });
  }

  if (event !== "release") {
    return Response.json({ ok: true, ignored: true, reason: "not a release event" });
  }

  if (payload.action !== "published") {
    return Response.json({ ok: true, ignored: true, reason: `action=${payload.action}` });
  }

  const repoFullName = payload?.repository?.full_name;
  const allowed = parseAllowedRepos(env);
  if (allowed.size && repoFullName && !allowed.has(repoFullName)) {
    return Response.json({ ok: true, ignored: true, reason: `repo ${repoFullName} not allowed` });
  }

  // Ignore alpha releases unless enabled for this repo
  const cfg = await getRepoConfig(env, repoFullName);
  if (isAlphaRelease(payload?.release) && !cfg.alpha) {
    return Response.json({ ok: true, ignored: true, reason: "alpha releases disabled" });
  }

  // Get list of subscribed chats for this repo
  const chatIds = await getRepoChats(env, repoFullName);
  if (!chatIds || chatIds.size === 0) {
    // Nothing to deliver
    return Response.json({ ok: true, delivered: false, reason: "no subscribers", delivery });
  }

  const text = formatReleaseMsg(payload);
  let delivered = 0;
  for (const chatId of chatIds) {
    try {
      await sendTelegram(env, text, { chat_id: chatId });
      delivered++;
    } catch (e) {
      // Continue on failures to other chats
    }
  }

  return Response.json({ ok: true, delivered: delivered > 0, deliveries: delivered, delivery });
}

function notFound() {
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Health check and simple info
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/__health")) {
      return Response.json({
        ok: true,
        service: "gh-release-telegram-bot",
        allowed_repos: [...parseAllowedRepos(env)],
      });
    }

    // GitHub webhook endpoint
    if (request.method === "POST" && url.pathname === "/webhook") {
      return handleGithubWebhook(request, env);
    }

    // Telegram webhook endpoint
    if (request.method === "POST" && url.pathname === "/telegram") {
      return handleTelegramWebhook(request, env, ctx);
    }

    return notFound();
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runPoller(env));
    // Note: setTelegramCommands is only called on /start or /help, not every poll
  },
};

// ===== Subscriptions (KV) =====
async function kvGetJSON(env, key, fallback) {
  const val = await env.SUBSCRIPTIONS?.get(key);
  if (!val) return fallback;
  try { return JSON.parse(val); } catch (_) { return fallback; }
}

async function kvPutJSON(env, key, value) {
  await env.SUBSCRIPTIONS?.put(key, JSON.stringify(value));
}

function chatKey(chatId) { return `chat:${chatId}`; }
function repoKey(repo) { return `repo:${repo.toLowerCase()}`; }
function stateKey(repo) { return `state:repo:${repo.toLowerCase()}`; }
function cfgKey(repo) { return `cfg:repo:${repo.toLowerCase()}`; }

async function getRepoConfig(env, repo) {
  const cfg = await kvGetJSON(env, cfgKey(repo), null);
  if (!cfg || typeof cfg !== 'object') return { alpha: false };
  return { alpha: !!cfg.alpha };
}

async function setRepoAlpha(env, repo, enabled) {
  const current = await getRepoConfig(env, repo);
  const next = { ...current, alpha: !!enabled };
  await kvPutJSON(env, cfgKey(repo), next);
  return next;
}

async function addSubscription(env, chatId, repo) {
  const repoNorm = repo.toLowerCase();
  const chatSubs = new Set(await kvGetJSON(env, chatKey(chatId), []));
  chatSubs.add(repoNorm);
  await kvPutJSON(env, chatKey(chatId), [...chatSubs]);

  const repoSubs = new Set(await kvGetJSON(env, repoKey(repoNorm), []));
  repoSubs.add(String(chatId));
  await kvPutJSON(env, repoKey(repoNorm), [...repoSubs]);
}

async function removeSubscription(env, chatId, repo) {
  const repoNorm = repo.toLowerCase();
  const chatSubs = new Set(await kvGetJSON(env, chatKey(chatId), []));
  chatSubs.delete(repoNorm);
  await kvPutJSON(env, chatKey(chatId), [...chatSubs]);

  const repoSubs = new Set(await kvGetJSON(env, repoKey(repoNorm), []));
  repoSubs.delete(String(chatId));
  await kvPutJSON(env, repoKey(repoNorm), [...repoSubs]);
}

async function listChatSubscriptions(env, chatId) {
  return new Set(await kvGetJSON(env, chatKey(chatId), []));
}

async function getRepoChats(env, repo) {
  const list = await kvGetJSON(env, repoKey(repo), []);
  return new Set(list);
}

async function listSubscribedRepos(env) {
  if (!env.SUBSCRIPTIONS?.list) return new Set();
  const repos = new Set();
  let cursor = undefined;
  do {
    const page = await env.SUBSCRIPTIONS.list({ prefix: "repo:", cursor });
    for (const k of page.keys || []) {
      const name = k.name?.slice("repo:".length);
      if (name) repos.add(name);
    }
    cursor = page.cursor;
  } while (cursor);
  return repos;
}

// ===== Telegram webhook handling =====
function parseBotCommand(text = "") {
  // Use the first token; strip bot username suffix
  const first = text.trim().split(/\s+/)[0] || "";
  if (!first.startsWith("/")) return null;
  return first.split("@")[0].toLowerCase();
}

function parseArgs(text = "") {
  const parts = text.trim().split(/\s+/);
  return parts.slice(1);
}

function isValidRepo(str) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(str || "");
}

async function handleTelegramWebhook(request, env, ctx) {
  // Verify Telegram secret if provided
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (secret) {
    const got = request.headers.get("x-telegram-bot-api-secret-token");
    if (got !== secret) return new Response("Forbidden", { status: 403 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const msg = update.message || update.channel_post;
  if (!msg) return Response.json({ ok: true, ignored: true });

  const chat = msg.chat;
  const chatId = chat?.id;
  const text = msg.text || "";
  const command = parseBotCommand(text);
  const args = parseArgs(text);

  if (!command) {
    // ignore non-commands
    return Response.json({ ok: true, ignored: true });
  }

  switch (command) {
    case "/start":
    case "/help": {
      if (ctx) ctx.waitUntil(setTelegramCommands(env));
      const help = [
        "Hi! I notify this chat about GitHub releases.",
        "I check for new releases regularly and include release notes.",
        "",
        "Commands:",
        "- /subscribe owner/repo",
        "- /unsubscribe owner/repo",
        "- /enable_alpha owner/repo",
        "- /list",
      ].join("\n");
      await sendTelegram(env, escapeHtml(help), { chat_id: chatId, parse_mode: "HTML" });
      return Response.json({ ok: true });
    }
    case "/subscribe": {
      const repo = args[0];
      if (!isValidRepo(repo)) {
        await sendTelegram(env, "Usage: /subscribe owner/repo", { chat_id: chatId });
        return Response.json({ ok: true });
      }
      await addSubscription(env, chatId, repo);
      await sendTelegram(env, `Subscribed to <b>${escapeHtml(repo)}</b>.`, { chat_id: chatId });
      return Response.json({ ok: true });
    }
    case "/unsubscribe": {
      const repo = args[0];
      if (!isValidRepo(repo)) {
        await sendTelegram(env, "Usage: /unsubscribe owner/repo", { chat_id: chatId });
        return Response.json({ ok: true });
      }
      await removeSubscription(env, chatId, repo);
      await sendTelegram(env, `Unsubscribed from <b>${escapeHtml(repo)}</b>.`, { chat_id: chatId });
      return Response.json({ ok: true });
    }
    case "/enable_alpha": {
      const repo = args[0];
      if (!isValidRepo(repo)) {
        await sendTelegram(env, "Usage: /enable_alpha owner/repo", { chat_id: chatId });
        return Response.json({ ok: true });
      }
      await setRepoAlpha(env, repo, true);
      await sendTelegram(env, `Alpha releases enabled for <b>${escapeHtml(repo)}</b>.`, { chat_id: chatId });
      return Response.json({ ok: true });
    }
    case "/list": {
      const subs = [...await listChatSubscriptions(env, chatId)];
      const msgText = subs.length ? `Subscriptions:\n- ${subs.map(escapeHtml).join("\n- ")}` : "No subscriptions yet.";
      await sendTelegram(env, msgText, { chat_id: chatId });
      return Response.json({ ok: true });
    }
    default:
      await sendTelegram(env, "Unknown command. Try /help", { chat_id: chatId });
      return Response.json({ ok: true });
  }
}

// ===== Polling GitHub releases on schedule =====
async function runPoller(env) {
  const repos = await listSubscribedRepos(env);
  if (!repos.size) return;
  for (const repo of repos) {
    try {
      await pollRepo(env, repo);
    } catch (e) {
      // Swallow per-repo errors to keep poller healthy
    }
  }
}

async function pollRepo(env, repo) {
  const state = (await kvGetJSON(env, stateKey(repo), null)) || {};
  const cfg = await getRepoConfig(env, repo);
  const token = env.GITHUB_TOKEN;
  const headers = {
    'User-Agent': 'cf-worker-gh-release-bot',
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (state.etag) headers['If-None-Match'] = state.etag;

  const url = `https://api.github.com/repos/${repo}/releases?per_page=1`;
  const resp = await fetch(url, { headers });
  if (resp.status === 304) {
    return; // no change
  }
  if (!resp.ok) {
    // Possibly rate limited; back off implicitly
    return;
  }
  const etag = resp.headers.get('etag') || state.etag;
  const releases = await resp.json().catch(() => []);
  if (!Array.isArray(releases) || releases.length === 0) {
    // No releases
    await kvPutJSON(env, stateKey(repo), { ...state, etag });
    return;
  }
  const latest = releases[0];
  const latestId = latest?.id;
  if (!latestId) {
    await kvPutJSON(env, stateKey(repo), { ...state, etag });
    return;
  }

  // Skip alpha releases unless enabled for this repo
  if (isAlphaRelease(latest) && !cfg.alpha) {
    // Update ETag to avoid reprocessing until something changes, but keep last_id
    await kvPutJSON(env, stateKey(repo), { ...state, etag });
    return;
  }

  if (state.last_id && state.last_id === latestId) {
    // Already notified
    await kvPutJSON(env, stateKey(repo), { ...state, etag });
    return;
  }

  // Notify subscribers
  const payload = { repository: { full_name: repo }, release: latest };
  const text = formatReleaseMsg(payload);
  const chats = await getRepoChats(env, repo);
  for (const chatId of chats) {
    try { await sendTelegram(env, text, { chat_id: chatId }); } catch (_) {}
  }
  await kvPutJSON(env, stateKey(repo), {
    etag,
    last_id: latestId,
    last_tag: latest?.tag_name || null,
    last_published_at: latest?.published_at || null,
  });
}

// ===== Bot command registration =====
async function setTelegramCommands(env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/setMyCommands`;
  const commands = [
    { command: "subscribe", description: "Subscribe to owner/repo releases" },
    { command: "unsubscribe", description: "Unsubscribe from owner/repo" },
    { command: "list", description: "List current subscriptions" },
    { command: "enable_alpha", description: "Enable alpha releases for repo" },
    { command: "help", description: "Show help" },
  ];
  const resp = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commands }),
  });
  // Ignore errors silently to avoid impacting main flow
  try { if (!resp.ok) await resp.text(); } catch (_) {}
}
