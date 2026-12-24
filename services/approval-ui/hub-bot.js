// Optional Telegram bot that controls all three services from one chat: generate
// content (content factory), approve and schedule it (this service), and check the
// outreach agent.
//
// It uses its own bot token, because two pollers on one Telegram token steal each
// other's messages and the token refresher already polls TELEGRAM_BOT_TOKEN.
//
// createHubBot() only maps a message to a reply, so it can be tested without a
// network. startHubBot() connects it to Telegram.

const crypto = require("node:crypto");
const {
  STATES,
  readAutoApproveConfig,
  readAutoScheduleConfig,
  writeAutoApproveConfig,
  writeAutoScheduleConfig,
} = require("@contentstudio/shared");
const { safeErrorMessage } = require("@contentstudio/shared/redact");
const { listen, sendMessage } = require("@contentstudio/shared/telegram");
const { escapeHtml } = require("@contentstudio/shared/html");
const { listAwaitingApproval, listFolders } = require("./lib/pieces");
const { normalizeDailyTime } = require("./lib/time");

const HELP = [
  "🛰 <b>ContentStudio</b>",
  "",
  "<b>Generate</b>",
  "/generate [topic] — make a piece (blank = pick a topic)",
  "/series — list generation series",
  "/seriesrun &lt;id&gt; · /seriespause &lt;id&gt; · /seriesresume &lt;id&gt; · /seriesdelete &lt;id&gt;",
  "",
  "<b>Post</b>",
  "/pending — pieces waiting for approval",
  "/approve &lt;key|all&gt; — approve and queue for posting",
  "/postmode &lt;all|policy|off&gt; — what is approved automatically",
  "/autopost &lt;on|off&gt; [HH:MM] — when the next piece is released each day",
  "",
  "<b>Status</b>",
  "/status — all services · /outreach — outreach agent queues",
].join("\n");

const SERIES_ACTIONS = {
  "/seriesrun": { path: "run", body: {} },
  "/seriespause": { path: "pause", body: { paused: true } },
  "/seriesresume": { path: "pause", body: { paused: false } },
  "/seriesdelete": { path: "delete", body: {} },
};

// deps:
//   send(chatId, text)        how replies go out
//   factoryFetch(path, init)  content factory client
//   approvePending(piece)     moves a pending piece into the queue
//   outreachBase, outreachToken, fetchImpl  for the outreach agent's status
function createHubBot({
  send,
  factoryFetch,
  approvePending,
  outreachBase = process.env.OUTREACH_BASE_URL || "http://localhost:4500",
  outreachToken = process.env.ADMIN_QUEUES_SECRET || "",
  fetchImpl = fetch,
}) {
  const outreachUrl = outreachBase.replace(/\/+$/, "");

  async function probe(path, headers = {}) {
    try {
      const response = await fetchImpl(outreachUrl + path, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      return response.ok ? response : null;
    } catch {
      return null;
    }
  }

  async function generate(topic) {
    // The key makes a retry safe: the factory returns the same piece for the same key.
    const requestId = crypto.randomUUID();
    const result = await factoryFetch("/generate", {
      method: "POST",
      headers: { "idempotency-key": requestId },
      body: JSON.stringify({ topic: topic || undefined, format: "REEL", count: 1, requestId }),
    });
    if (!result.ok) {
      return `❌ Generate failed: ${escapeHtml(result.body?.error || result.status)} · retry key ${requestId}`;
    }
    const ids = (result.body.pieceIds || []).map((id) => escapeHtml(String(id).slice(0, 8)));
    return `✅ Generating ${ids.length} piece(s): <code>${ids.join(", ")}</code>`;
  }

  async function listSeries() {
    const result = await factoryFetch("/series");
    if (!result.ok) return `❌ ${escapeHtml(result.body?.error || "Content factory unreachable")}`;
    const series = result.body.series || [];
    if (!series.length) return "No series yet. Add one in the dashboard.";
    const lines = series.map(
      (s) =>
        `• <b>${escapeHtml(s.name)}</b> <code>${escapeHtml(s.id.slice(0, 8))}</code> — ` +
        `${escapeHtml(s.pillar)}/${escapeHtml(s.cadence)}/${escapeHtml((s.formatPlan || []).join("·"))}` +
        (s.paused ? " ⏸" : ""),
    );
    return `<b>Series</b>\n${lines.join("\n")}`;
  }

  async function changeSeries(command, idPrefix) {
    if (!idPrefix) return `Usage: ${command} &lt;series id&gt;`;
    const { body } = await factoryFetch("/series");
    const matches = (body?.series || []).filter((s) => s.id.startsWith(idPrefix));
    if (matches.length !== 1) {
      const problem = matches.length ? "More than one series matches" : "No series matching";
      return `${problem} ${escapeHtml(idPrefix)}`;
    }
    const [series] = matches;
    const action = SERIES_ACTIONS[command];
    const requestId = action.path === "run" ? crypto.randomUUID() : null;
    const result = await factoryFetch(`/series/${series.id}/${action.path}`, {
      method: "POST",
      ...(requestId ? { headers: { "idempotency-key": requestId } } : {}),
      body: JSON.stringify({ ...action.body, ...(requestId ? { requestId } : {}) }),
    });
    return result.ok
      ? `✅ ${command.slice(1)} → ${escapeHtml(series.name)}`
      : `❌ ${escapeHtml(result.body?.error || result.status)}`;
  }

  function listPending() {
    const pieces = listAwaitingApproval();
    if (!pieces.length) return "No pending pieces.";
    const lines = pieces.map(
      ({ folderName, metadata }) =>
        `• <code>${escapeHtml(folderName)}</code> — ${escapeHtml(metadata?.title || "")}`,
    );
    return `<b>Pending</b>\n${lines.join("\n")}`;
  }

  async function approve(target) {
    if (!target) return "Usage: /approve &lt;piece key | all&gt;";
    const pending = listAwaitingApproval();
    const exact = pending.filter(({ folderName }) => folderName === target);
    const pieces = exact.length
      ? exact
      : pending.filter(({ folderName }) => target === "all" || folderName.startsWith(target));
    if (!pieces.length) return `No pending piece matching ${escapeHtml(target)}`;
    const failures = [];
    for (const piece of pieces) {
      try {
        await approvePending(piece);
      } catch (e) {
        failures.push(`❌ ${escapeHtml(piece.folderName)}: ${escapeHtml(safeErrorMessage(e))}`);
      }
    }
    return [
      ...failures,
      `✅ Approved ${pieces.length - failures.length}/${pieces.length} → queued for posting.`,
    ].join("\n");
  }

  function setPostMode(mode) {
    if (!["all", "policy", "off"].includes(mode)) return "Usage: /postmode &lt;all|policy|off&gt;";
    const cfg = readAutoApproveConfig();
    const enabled = mode !== "off";
    writeAutoApproveConfig({ ...cfg, enabled, mode: enabled ? mode : cfg.mode });
    return `✅ Auto-approve: ${enabled ? `ON · mode ${mode}` : "OFF (manual approval)"}`;
  }

  function setAutoPost(argument) {
    const [state = "", requested, ...extra] = argument.split(/\s+/);
    const on = state.toLowerCase();
    if (!["on", "off"].includes(on) || extra.length) {
      return "Usage: /autopost &lt;on|off&gt; [HH:MM]";
    }
    if (requested && !normalizeDailyTime(requested)) {
      return "Time must be a real 24-hour HH:MM value (for example 09:30).";
    }
    const cfg = readAutoScheduleConfig();
    const time = normalizeDailyTime(requested) || normalizeDailyTime(cfg.time) || "10:00";
    writeAutoScheduleConfig({ ...cfg, enabled: on === "on", time });
    return `✅ Auto-schedule: ${on === "on" ? `ON · daily ${time} IST` : "OFF"}`;
  }

  async function status() {
    const count = (state) => listFolders(state).length;
    const [factory, outreach] = await Promise.all([factoryFetch("/health"), probe("/health")]);
    const approveCfg = readAutoApproveConfig();
    const scheduleCfg = readAutoScheduleConfig();
    return [
      "<b>Status</b>",
      `Pending ${count(STATES.PENDING)} · In progress ${count(STATES.IN_PROGRESS)} · Published ${count(STATES.PUBLISHED)} · Failed ${count(STATES.FAILED)}`,
      `Auto-approve: ${approveCfg.enabled ? approveCfg.mode : "off"} · Auto-schedule: ${scheduleCfg.enabled ? scheduleCfg.time : "off"}`,
      `Content factory: ${factory.ok ? "up" : "down"} · Outreach agent: ${outreach ? "up" : "down"}`,
    ].join("\n");
  }

  async function outreachStatus() {
    const headers = outreachToken ? { "x-contentstudio-admin-token": outreachToken } : {};
    const [health, queues] = await Promise.all([probe("/health"), probe("/admin/queues", headers)]);
    const details = await queues?.json().catch(() => null);
    return (
      `<b>Outreach agent</b> — ${health ? "up" : "down"}` +
      (details ? `\n<code>${escapeHtml(JSON.stringify(details).slice(0, 600))}</code>` : "")
    );
  }

  async function reply(text) {
    const [first, ...rest] = text.trim().split(/\s+/);
    const command = first.toLowerCase().replace(/@.*$/, ""); // "/help@my_bot" in groups
    const argument = rest.join(" ");
    if (command in SERIES_ACTIONS) return changeSeries(command, argument);
    switch (command) {
      case "/start":
      case "/help":
        return HELP;
      case "/generate":
        return generate(argument);
      case "/series":
        return listSeries();
      case "/pending":
        return listPending();
      case "/approve":
        return approve(argument);
      case "/postmode":
        return setPostMode(argument.toLowerCase());
      case "/autopost":
        return setAutoPost(argument);
      case "/status":
        return status();
      case "/outreach":
        return outreachStatus();
      default:
        return "Unknown command. /help shows the list.";
    }
  }

  return {
    handle: async (chatId, text) => send(chatId, await reply(String(text || ""))),
  };
}

function allowedChats(env = process.env) {
  const list = env.TELEGRAM_HUB_ALLOWED_CHAT_IDS || env.TELEGRAM_CHAT_ID || "";
  return new Set(
    list
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

function startHubBot(deps) {
  const token = process.env.TELEGRAM_HUB_BOT_TOKEN;
  if (!token) return null;
  const allowed = allowedChats();
  // This bot can publish. Without a list of allowed chats it stays off.
  if (!allowed.size) {
    console.error("[hub-bot] Not started: set TELEGRAM_HUB_ALLOWED_CHAT_IDS first");
    return null;
  }
  const bot = createHubBot({ ...deps, send: (chatId, text) => sendMessage(token, chatId, text) });
  console.log(`[hub-bot] Started for ${allowed.size} allowed chat(s)`);
  return listen({ token, allowedChats: allowed, onMessage: bot.handle, label: "hub-bot" });
}

module.exports = { HELP, allowedChats, createHubBot, startHubBot };
