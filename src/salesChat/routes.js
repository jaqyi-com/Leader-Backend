"use strict";
// ============================================================
// SALES ASSISTANT — /api/sales-chat  (UI at chat.doott.jaqyi.com)
// ============================================================
// Internal tool for Doott's sales team, used like a chat with Claude: one chat ("thread") per lead.
// The salesperson pastes WhatsApp screenshots or types what the lead said / asks a question; the
// assistant keeps a case file of the lead (transcript, stage, wants), checks Doott's live data and
// answers with coaching plus ready-to-paste WhatsApp replies.
//
//   GET    /api/sales-chat/me            → who you are, whether you may use it, which model answers
//   GET    /api/sales-chat/threads       → your chats, newest first (?q= filters by title)
//   GET    /api/sales-chat/threads/:id   → one chat with its messages
//   PATCH  /api/sales-chat/threads/:id   → { title }
//   DELETE /api/sales-chat/threads/:id
//   POST   /api/sales-chat/chat          → multipart: thread_id (empty = new chat), text, language, goal,
//                                          images[] (0–8). Answers with NDJSON lines:
//                                          {type:"stage",stage} … then {type:"done",thread,messages} or {type:"error",error,code}
//
// Access: signed-in Doott users whose email is in SALES_CHAT_EMAILS or ADMIN_EMAIL (comma-separated).
// The global JWT guard in server.js has already authenticated the request.
// Screenshots stay in memory for the request only; they are never stored or logged. Only the text the
// assistant read from them is kept, in the salesperson's own chat.
// ============================================================

const express = require("express");
const multer = require("multer");
const authService = require("../services/authService");
const { authLimiter } = require("../middleware/rateLimiter");
const { inviteCodeMatches } = require("../config/registration");
const logger = require("../utils/logger").forAgent("SalesChat");
const db = require("../db/appDb");
const { dispatch } = require("../mcp/dispatch");
const llm = require("./llm");
const knowledge = require("./knowledge");
const dataChecks = require("./dataChecks");
const prompts = require("./prompts");

const router = express.Router();

const LANGUAGES = ["auto", "english", "hinglish", "hindi"];
const GOALS = ["auto", "answer", "close", "objection", "follow_up"];
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"]);
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 4000;
const HISTORY_MESSAGES = 12;

const emailList = (v) => String(v || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
function isSalesTeam(email) {
  const e = String(email || "").trim().toLowerCase();
  return Boolean(e) && [...emailList(process.env.SALES_CHAT_EMAILS), ...emailList(process.env.ADMIN_EMAIL)].includes(e);
}

/** Listed in SALES_CHAT_EMAILS / ADMIN_EMAIL, or joined from the sign-up page with the registration password. */
async function hasAccess(user) {
  if (!user?.userId || user.via === "api_key") return false;
  if (isSalesTeam(user.email)) return true;
  const row = await db.one("SELECT user_id FROM app.sales_chat_members WHERE user_id = $1", [String(user.userId)]);
  return Boolean(row);
}

async function requireSalesTeam(req, res, next) {
  if (!req.user?.userId) return res.status(401).json({ error: "Please sign in." });
  if (req.user.via === "api_key") return res.status(403).json({ error: "API keys cannot use the sales assistant." });
  try {
    if (!(await hasAccess(req.user))) {
      return res.status(403).json({ error: "This account is not on the Doott sales team. Create your account here with the registration password.", code: "NOT_SALES_TEAM" });
    }
  } catch (err) {
    logger.error(`[SalesChat] access: ${err.message}`);
    return res.status(500).json({ error: "Could not check your access. Please try again." });
  }
  next();
}

// ── Usage limits (in memory: one API process on the VPS) ─────────────────────
const HOURLY = () => Number(process.env.SALES_CHAT_HOURLY_LIMIT || 60);
const DAILY = () => Number(process.env.SALES_CHAT_DAILY_LIMIT || 400);
const perUser = new Map();            // userId → timestamps of the last hour
let today = { date: "", count: 0 };   // all users together

function takeQuota(userId) {
  const now = Date.now();
  const date = new Date().toISOString().slice(0, 10);
  if (today.date !== date) today = { date, count: 0 };
  const recent = (perUser.get(userId) || []).filter((t) => now - t < 3600_000);
  if (recent.length >= HOURLY()) return `You have used the assistant ${HOURLY()} times in the last hour. Try again a little later.`;
  if (today.count >= DAILY()) return "The team's daily limit for the assistant is used up. It resets at midnight (UTC).";
  recent.push(now);
  perUser.set(userId, recent);
  today.count++;
  return null;
}

const { str, oneOf, mergeState, cleanAnswer } = require("./caseFile");

/** Run the normal data API in-process as the signed-in salesperson (plan check + rate limits apply). */
function apiAs(req) {
  return async (method, path, query) => {
    const qs = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)]));
    const r = await dispatch(req.app, {
      method,
      url: `${path}?${qs}`,
      headers: { authorization: req.headers.authorization, "x-forwarded-for": req.ip || "127.0.0.1", "user-agent": "doott-sales-chat" },
    });
    let json = null;
    try { json = JSON.parse(r.body); } catch { /* not JSON */ }
    return { status: r.status, json };
  };
}

const addUsage = (a, b) => ({
  input_tokens: (a?.input_tokens || 0) + (b?.input_tokens || 0),
  output_tokens: (a?.output_tokens || 0) + (b?.output_tokens || 0),
  cost_usd: a?.cost_usd == null && b?.cost_usd == null ? null : Math.round(((a?.cost_usd || 0) + (b?.cost_usd || 0)) * 1e6) / 1e6,
});

// ── Storage ─────────────────────────────────────────────────────────────────
const threadOut = (t) => t && ({
  id: t._id, title: t.title, state: t.state || {}, checks: t.checks || [],
  created_at: t.createdAt, updated_at: t.updatedAt,
});
const messageOut = (m) => ({ id: m._id, role: m.role, text: m.text, images: m.images, data: m.data || {}, created_at: m.createdAt });

async function findThread(userId, id) {
  if (!db.isId(id)) return null;
  return db.one("SELECT * FROM app.sales_chat_threads WHERE id = $1 AND user_id = $2", [id, userId]);
}

function titleFor(state, text) {
  const l = state.lead || {};
  const who = [l.name, l.business].filter(Boolean).join(" · ");
  if (who) return who.slice(0, 80);
  if (l.phone) return `+${l.phone}`;
  return str(text, 60) || "New chat";
}

/** History for the prompt: the salesperson's words and the assistant's message + recommended reply. */
function historyFor(messages) {
  return messages.slice(-HISTORY_MESSAGES).map((m) => {
    if (m.role === "user") return { role: "user", text: str(`${m.images ? `[${m.images} screenshot(s)] ` : ""}${m.text}`, 800) };
    const d = m.data || {};
    const reply = d.replies?.[0]?.text ? ` | Recommended reply: ${d.replies[0].text}` : "";
    return { role: "assistant", text: str(`${m.text}${reply}`, 1000) };
  });
}

// ── Routes ──────────────────────────────────────────────────────────────────
// Sign-up, same rules as Doott's register page: the registration password is required. A new email
// creates a Doott account; an existing account joins the team when its own password is right.
// Public route (see PUBLIC_PATH_PREFIXES in server.js), rate-limited like /api/auth/register.
router.post("/register", authLimiter, async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 80);
  const email = str(b.email, 200).toLowerCase();
  const password = String(b.password ?? "");
  if (!inviteCodeMatches(String(b.inviteCode ?? ""))) {
    return res.status(403).json({ error: "Wrong registration password. Ask the admin for it.", code: "INVALID_INVITE_CODE" });
  }
  if (!name || !email || !password) return res.status(400).json({ error: "Name, email and password are required." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  try {
    let joinedExisting = false;
    if (await db.findUserByEmail(email)) {
      joinedExisting = true;
    } else {
      await authService.registerWithEmail({ name, email, password, orgName: str(b.orgName, 120) || "Doott Sales" });
    }
    let session;
    try {
      session = await authService.loginWithEmail({ email, password });
    } catch (err) {
      if (joinedExisting) {
        return res.status(409).json({ error: "A Doott account with this email already exists. Enter that account's password to join, or sign in.", code: "ACCOUNT_EXISTS" });
      }
      throw err;
    }
    const userId = String(session.user?._id || session.user?.id || "");
    await db.exec("INSERT INTO app.sales_chat_members (user_id, email) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING", [userId, email]);
    logger.info(`[SalesChat] team member added user=${userId} existing=${joinedExisting}`);
    res.status(201).json({ token: session.token, user: session.user, joined_existing: joinedExisting });
  } catch (err) {
    logger.error(`[SalesChat] register: ${err.message}`);
    res.status(err.statusCode && err.statusCode < 500 ? err.statusCode : 500).json({ error: err.statusCode && err.statusCode < 500 ? err.message : "Could not create the account. Please try again." });
  }
});

router.get("/me", async (req, res) => {
  if (!req.user?.userId) return res.status(401).json({ error: "Please sign in." });
  let allowed = false;
  try { allowed = await hasAccess(req.user); } catch (err) { logger.error(`[SalesChat] access: ${err.message}`); }
  res.json({
    email: req.user.email,
    allowed,
    ai: llm.describe(),
    limits: { per_hour: HOURLY(), per_day_team: DAILY(), max_images: MAX_IMAGES },
  });
});

router.get("/threads", requireSalesTeam, async (req, res) => {
  try {
    const q = str(req.query.q, 80);
    const rows = await db.many(
      `SELECT id, title, state->'lead' AS lead, state->>'stage' AS stage, state->>'temperature' AS temperature, updated_at
         FROM app.sales_chat_threads WHERE user_id = $1 ${q ? "AND title ILIKE $2" : ""}
        ORDER BY updated_at DESC LIMIT 200`,
      q ? [req.user.userId, `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`] : [req.user.userId],
    );
    res.json({ threads: rows.map((t) => ({ id: t._id, title: t.title, lead: t.lead || {}, stage: t.stage || "new", temperature: t.temperature || "warm", updated_at: t.updatedAt })) });
  } catch (err) {
    logger.error(`[SalesChat] list: ${err.message}`);
    res.status(500).json({ error: "Could not load your chats." });
  }
});

router.get("/threads/:id", requireSalesTeam, async (req, res) => {
  try {
    const t = await findThread(req.user.userId, req.params.id);
    if (!t) return res.status(404).json({ error: "Chat not found." });
    const messages = await db.many("SELECT * FROM app.sales_chat_messages WHERE thread_id = $1 ORDER BY created_at, id", [t._id]);
    res.json({ thread: threadOut(t), messages: messages.map(messageOut) });
  } catch (err) {
    logger.error(`[SalesChat] get: ${err.message}`);
    res.status(500).json({ error: "Could not load the chat." });
  }
});

router.patch("/threads/:id", requireSalesTeam, async (req, res) => {
  const title = str(req.body?.title, 80);
  if (!title) return res.status(400).json({ error: "title is required." });
  const t = await findThread(req.user.userId, req.params.id).catch(() => null);
  if (!t) return res.status(404).json({ error: "Chat not found." });
  await db.exec(`UPDATE app.sales_chat_threads SET title = $1, state = state || '{"custom_title": true}'::jsonb WHERE id = $2`, [title, t._id]);
  res.json({ ok: true, title });
});

router.delete("/threads/:id", requireSalesTeam, async (req, res) => {
  const n = db.isId(req.params.id)
    ? await db.exec("DELETE FROM app.sales_chat_threads WHERE id = $1 AND user_id = $2", [req.params.id, req.user.userId]).catch(() => 0)
    : 0;
  if (!n) return res.status(404).json({ error: "Chat not found." });
  res.json({ ok: true });
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_IMAGES, fields: 10, fieldSize: 8000 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_TYPES.has(file.mimetype)),
});

function uploadImages(req, res, next) {
  upload.array("images", MAX_IMAGES)(req, res, (err) => {
    if (!err) return next();
    const msg = {
      LIMIT_FILE_SIZE: `Each screenshot must be under ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`,
      LIMIT_FILE_COUNT: `Send at most ${MAX_IMAGES} screenshots at a time.`,
      LIMIT_UNEXPECTED_FILE: `Send at most ${MAX_IMAGES} screenshots, in the "images" field.`,
      LIMIT_FIELD_VALUE: "The message is too long.",
    }[err.code] || "Could not read the upload.";
    res.status(400).json({ error: msg });
  });
}

router.post("/chat", requireSalesTeam, uploadImages, async (req, res) => {
  const images = (req.files || []).map((f) => ({ mime: f.mimetype, data: f.buffer }));
  const text = str(req.body?.text, MAX_TEXT);
  const language = oneOf(req.body?.language, LANGUAGES, "auto");
  const goal = oneOf(req.body?.goal, GOALS, "auto");
  const threadId = str(req.body?.thread_id, 40);
  if (!images.length && !text) return res.status(400).json({ error: "Paste a screenshot (PNG, JPG, WEBP or HEIC) or type a message." });

  let thread = null;
  let messages = [];
  try {
    if (threadId) {
      thread = await findThread(req.user.userId, threadId);
      if (!thread) return res.status(404).json({ error: "Chat not found." });
      messages = await db.many("SELECT * FROM app.sales_chat_messages WHERE thread_id = $1 ORDER BY created_at, id", [thread._id]);
    }
  } catch (err) {
    logger.error(`[SalesChat] load: ${err.message}`);
    return res.status(500).json({ error: "Could not load the chat." });
  }
  const quotaError = takeQuota(req.user.userId);
  if (quotaError) return res.status(429).json({ error: quotaError });

  // From here on the answer streams: one JSON object per line.
  res.status(200).set({ "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
  res.flushHeaders?.();
  const send = (obj) => { if (!res.writableEnded) res.write(JSON.stringify(obj) + "\n"); };
  const fail = (error, code) => { send({ type: "error", error, code }); res.end(); };

  const started = Date.now();
  try {
    const oldState = thread?.state || {};
    const oldChecks = thread?.checks || [];

    send({ type: "stage", stage: images.length ? "reading" : "thinking" });
    const read = await llm.generateJson({
      system: prompts.UNDERSTAND_SYSTEM,
      text: prompts.understandPrompt({ state: oldState, text, imageCount: images.length }),
      images, temperature: 0.1, maxTokens: 6000, fast: true,
    });
    if (images.length && read.json?.is_chat === false) {
      return fail(str(read.json.problem, 300) || "These images don't look like a WhatsApp chat. Send screenshots of the conversation.", "NOT_A_CHAT");
    }
    const state = mergeState(oldState, read.json);

    let checks = oldChecks;
    const requests = (Array.isArray(read.json?.data_requests) ? read.json.data_requests : []).slice(0, 3);
    if (requests.length) {
      send({ type: "stage", stage: "checking" });
      const fresh = await dataChecks.run(requests, apiAs(req));
      if (fresh.length) checks = fresh;
    }

    send({ type: "stage", stage: "writing" });
    await knowledge.refresh();
    const write = await llm.generateJson({
      system: prompts.RESPOND_SYSTEM,
      text: prompts.respondPrompt({
        playbook: knowledge.playbook(), liveNumbers: knowledge.liveNumbers(), checks, state,
        history: historyFor(messages), text, imageCount: images.length, language, goal,
      }),
      temperature: 0.6, maxTokens: 3000,
    });
    const answer = cleanAnswer(write.json);
    if (!answer.message && !answer.replies.length) return fail("The AI did not answer. Please try again.", "LLM_EMPTY");

    const usage = addUsage(read.usage, write.usage);
    const ms = Date.now() - started;
    const { message, ...rest } = answer;
    const data = { ...rest, checks: requests.length ? checks : [], model: write.model, usage, ms, language, goal };

    // Save the turn: the chat (new or existing), the salesperson's message and the answer.
    const saved = await db.transaction(async (q) => {
      let id = thread?._id;
      if (!id) {
        id = db.newId();
        await q("INSERT INTO app.sales_chat_threads (id, user_id, title, state, checks) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)",
          [id, req.user.userId, titleFor(state, text), JSON.stringify(state), JSON.stringify(checks)]);
      } else {
        // A title the salesperson typed stays; an automatic one follows the lead's name once it is known.
        const keepTitle = Boolean(oldState.custom_title) || !(state.lead.name || state.lead.business || state.lead.phone);
        await q("UPDATE app.sales_chat_threads SET state = $1::jsonb, checks = $2::jsonb, title = $3, updated_at = now() WHERE id = $4",
          [JSON.stringify(state), JSON.stringify(checks), keepTitle ? thread.title : titleFor(state, thread.title), id]);
      }
      const u = db.newId();
      await q("INSERT INTO app.sales_chat_messages (id, thread_id, role, text, images, data) VALUES ($1, $2, 'user', $3, $4, '{}'::jsonb)", [u, id, text, images.length]);
      // A millisecond later, so the order is stable.
      const a = db.newId();
      await q("INSERT INTO app.sales_chat_messages (id, thread_id, role, text, images, data, created_at) VALUES ($1, $2, 'assistant', $3, 0, $4::jsonb, now() + interval '1 millisecond')", [a, id, message, JSON.stringify(data)]);
      return id;
    });
    const t = await db.one("SELECT * FROM app.sales_chat_threads WHERE id = $1", [saved]);
    const last = await db.many("SELECT * FROM app.sales_chat_messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT 2", [saved]);
    logger.info(`[SalesChat] turn user=${req.user.userId} thread=${saved} images=${images.length} model=${write.model} in=${usage.input_tokens} out=${usage.output_tokens} cost=${usage.cost_usd ?? "?"} ms=${ms}`);
    send({ type: "done", thread: threadOut(t), messages: last.reverse().map(messageOut) });
    res.end();
  } catch (err) {
    if (err instanceof llm.LlmError) return fail(err.message, err.code);
    logger.error(`[SalesChat] turn: ${err?.message}`);
    return fail("Something went wrong. Please try again.", "SERVER_ERROR");
  }
});

// Test hook: reset the in-memory limits.
router._resetLimits = () => { perUser.clear(); today = { date: "", count: 0 }; };

module.exports = router;
module.exports.isSalesTeam = isSalesTeam;
