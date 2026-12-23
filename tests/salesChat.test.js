"use strict";
// Sales assistant (/api/sales-chat): access rules, the chat flow (screenshots → case file → live data
// checks → coaching + replies), saved chats, follow-up turns that remember the lead, errors and limits.
// The AI is a fake OpenRouter-compatible server in this process, so nothing leaves the machine. The
// data checks run against the hermetic stack's synthetic companies.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { startStack, available } = require("./helpers/stack");

const skip = (!available.postgres && "PostgreSQL not installed");
const FIXTURES = path.join(__dirname, "fixtures", "sales-chat");
const SELLER = "seller.salesteam@example.test";
const PASSWORD = "Passw0rd!integration";
const HOURLY = 16;

// ── Unit tests (no server) ──────────────────────────────────────────────────
test("parseJson accepts fenced and wrapped JSON, rejects junk", () => {
  const { parseJson } = require("../src/salesChat/llm");
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('Here you go: {"a":{"b":2}} thanks'), { a: { b: 2 } });
  assert.throws(() => parseJson("no json here"), /not valid JSON/);
});

test("category matching finds real Doott categories and ignores weak matches", () => {
  const k = require("../src/salesChat/knowledge");
  assert.equal(k.matchCategories("companies", ["wedding caterers", "caterer"], "India")[0].name, "Caterers- Wedding & Events");
  assert.equal(k.matchCategories("companies", ["schools", "school"], "India")[0].name, "Schools- Academic- Elementary & Secondary");
  assert.equal(k.matchCategories("companies", ["dentist"], "USA")[0].name, "Dentists");
  assert.deepEqual(k.matchCategories("companies", ["gym", "fitness centre"], "India"), []);
  assert.equal(k.matchCity("companies", "Bangalore", "India").name, "Bengaluru");
  assert.equal(k.countryKey("United States"), "usa");
  assert.match(k.liveNumbers(), /people and .* companies/);
});

test("the case file merges new facts and keeps what it already knew", () => {
  const { mergeState } = require("../src/salesChat/caseFile");
  const old = {
    lead: { name: "Rohit", business: "", city: "Pune", country: "India", language: "hinglish", phone: "919800000000" },
    transcript: [{ from: "lead", text: "hi", time: "" }], last_from: "lead", summary: "Old", stage: "new", temperature: "warm", custom_title: true,
  };
  const s = mergeState(old, { lead: { business: "Tent house", phone: "+91 98000-00000", language: "nope" }, transcript: null, stage: "interested", data_requests: [] });
  assert.equal(s.lead.name, "Rohit");
  assert.equal(s.lead.business, "Tent house");
  assert.equal(s.lead.phone, "919800000000");
  assert.equal(s.lead.language, "hinglish");
  assert.deepEqual(s.transcript, old.transcript, "null transcript keeps the old one");
  assert.equal(s.stage, "interested");
  assert.equal(s.summary, "Old");
  assert.equal(s.custom_title, true);
  const t = mergeState(old, { transcript: [{ from: "us", text: "Hello" }, { from: "x", text: "" }], last_from: "us" });
  assert.deepEqual(t.transcript, [{ from: "us", text: "Hello", time: "" }]);
  assert.equal(t.last_from, "us");
});

test("data requests: a state typed as a city is searched as a state; broad word roots", () => {
  const { normalise, root } = require("../src/salesChat/dataChecks");
  assert.deepEqual(normalise({ kind: "companies", terms: ["manufacturing"], city: "Gujarat", contact: "mobile" }),
    { kind: "companies", terms: ["manufacturing"], city: "", state: "Gujarat", country: "India", contact: "mobile", noWebsite: false });
  assert.equal(normalise({ terms: ["x"], city: "Surat", state: "Gujarat" }).city, "Surat");
  assert.equal(normalise({ kind: "people", terms: [], no_website: true }).noWebsite, false, "no_website is for companies only");
  assert.equal(root("manufacturing"), "manufactur");
  assert.equal(root("wedding caterers"), "cater");
  assert.equal(root("IT companies"), "");
});

test("the respond prompt carries the playbook, data checks, chat history and the new turn", () => {
  const p = require("../src/salesChat/prompts");
  const text = p.respondPrompt({
    playbook: "PLAYBOOK-TEXT", liveNumbers: "LIVE-TEXT",
    checks: [{ kind: "companies", terms: [], city: "Indore", country: "India", contact: "mobile", noWebsite: true, countryLabel: "India",
      categories: [], cityCard: null, searches: [{ label: "all categories · Indore · valid mobile · no website · India", total: 1234, exact: false }] }],
    state: { lead: { language: "hinglish" }, last_from: "us", transcript: [{ from: "us", text: "hi" }] },
    history: [{ role: "user", text: "first question" }, { role: "assistant", text: "first answer" }],
    text: "make it shorter", imageCount: 0, language: "auto", goal: "follow_up",
  });
  for (const s of ["PLAYBOOK-TEXT", "LIVE-TEXT", "(all categories) without a website in Indore", "rough database estimate only",
    "Salesperson: first question", "You: first answer", '"""make it shorter"""', "follow-up", "hinglish", "lead has not answered"]) {
    assert.ok(text.includes(s), `prompt should include ${s}`);
  }
});

// ── Integration tests ───────────────────────────────────────────────────────
let stack, fake, seller, other;

const UNDERSTAND_FIRST = {
  is_chat: true, turn: "screenshots",
  lead: { name: "Rohit", business: "Tent house", city: "Mumbai", country: "India", language: "hinglish", phone: "+91 98765 43210" },
  transcript: [
    { from: "us", text: "Hello sir, we have verified contacts", time: "10:00" },
    { from: "lead", text: "Mumbai ke software companies ka data chahiye, mobile ke saath", time: "10:02" },
  ],
  last_from: "lead", summary: "Wants software companies in Mumbai.", intent: "software companies Mumbai",
  stage: "asking_questions", temperature: "hot", objections: ["price"], open_questions: ["Kitne milenge?"],
  data_requests: [{ kind: "companies", terms: ["software"], city: "Mumbai", country: "India", contact: "mobile", no_website: false }],
  waiting: "",
};
const UNDERSTAND_FOLLOW = {
  is_chat: true, turn: "question", lead: {}, transcript: null, last_from: "lead", summary: "", intent: "",
  stage: "trust_objection", temperature: "warm", data_requests: [], waiting: "",
};
const RESPOND = {
  message: "He wants Mumbai software companies. *Our first message said 'verified'*: correct it gently.",
  replies: [
    { label: "Recommended", text: "Mumbai me 5 software companies valid mobile ke saath hain." },
    { label: "Shorter", text: "5 mil jayenge." },
    { label: "Push to buy", text: "₹179 lifetime: https://doott.jaqyi.com/join" },
  ],
  next_step: "Wait for reply", follow_up: { after: "24 hours", text: "Hi Rohit, any questions?" },
  warnings: ["Our first message claimed 'verified contacts'"], facts_used: ["5 (data check, live)"],
  suggestions: ["Make it shorter", "He wants a sample"],
};

// Fake OpenRouter: answers the UNDERSTAND and RESPOND steps according to `state.mode`.
function startFakeLlm() {
  const state = { mode: "ok", calls: [], failNext: 0, understand: UNDERSTAND_FIRST };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const j = JSON.parse(body || "{}");
      const system = j.messages?.[0]?.content || "";
      const content = j.messages?.[1]?.content || [];
      const step = system.startsWith("ROLE: UNDERSTAND") ? "understand" : "respond";
      const prompt = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
      const imageUrl = content.find((c) => c.type === "image_url")?.image_url?.url;
      state.calls.push({ step, model: j.model, hasImage: Boolean(imageUrl), imageUrl, prompt, auth: req.headers.authorization });
      const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (state.mode === "no_credit") return send(402, { error: { message: "Insufficient credits" } });
      if (state.failNext > 0) { state.failNext--; return send(503, { error: { message: "busy" } }); }
      if (state.quotaModels?.includes(j.model)) return send(429, { error: { message: "You exceeded your current quota, please check your plan." } });
      const answer = step === "understand"
        ? (state.mode === "not_chat" ? { is_chat: false, problem: "This is a holiday photo, not a chat." } : state.understand)
        : RESPOND;
      send(200, { choices: [{ message: { content: "```json\n" + JSON.stringify(answer) + "\n```" } }], usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.0004 } });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ state, server, url: `http://127.0.0.1:${server.address().port}/api/v1` })));
}

async function login(email) {
  const r = await stack.http("POST", "/api/auth/login", { body: { email, password: PASSWORD } });
  assert.equal(r.status, 200);
  return r.json.token;
}

/** POST /chat and read the NDJSON stream. Returns { status, events, done, error, json (non-stream errors) }. */
async function chat(token, { files = [], type = "image/png", text = "", thread_id = "", language = "", goal = "" } = {}) {
  const form = new FormData();
  for (const f of files) form.append("images", new Blob([fs.readFileSync(path.join(FIXTURES, f))], { type }), f);
  for (const [k, v] of Object.entries({ text, thread_id, language, goal })) if (v) form.append(k, v);
  const res = await fetch(stack.base + "/api/sales-chat/chat", {
    method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: form, signal: AbortSignal.timeout(30000),
  });
  const raw = await res.text();
  if (!/ndjson/.test(res.headers.get("content-type") || "")) {
    let json = null;
    try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: res.status, json, events: [] };
  }
  const events = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { status: res.status, events, done: events.find((e) => e.type === "done"), error: events.find((e) => e.type === "error") };
}

test("sales assistant API", { skip }, async (t) => {
  fake = await startFakeLlm();
  stack = await startStack({
    env: {
      SALES_CHAT_EMAILS: `someone@example.test, ${SELLER.toUpperCase()}`,
      SALES_CHAT_PROVIDER: "openrouter",
      SALES_CHAT_OPENROUTER_URL: fake.url,
      SALES_CHAT_OPENROUTER_KEY: "test-key",
      SALES_CHAT_MODEL: "fake/primary",
      SALES_CHAT_FAST_MODEL: "fake/fast",
      SALES_CHAT_FALLBACK_MODEL: "fake/fallback",
      SALES_CHAT_BUSY_RETRY_MS: "0",
      REGISTRATION_INVITE_CODE: "team-code-123",
      SALES_CHAT_HOURLY_LIMIT: String(HOURLY),
      EXPLORER_COUNTS_TTL_MS: "0",
    },
  });
  t.after(async () => { await stack.stop(); fake.server.close(); });

  const reg = await stack.http("POST", "/api/auth/register", { body: { name: "Seller", email: SELLER, password: PASSWORD } });
  assert.equal(reg.status, 201);
  seller = await login(SELLER);
  other = (await stack.newUser("notsales")).token;
  let threadId;

  await t.test("needs a login", async () => {
    assert.equal((await stack.http("GET", "/api/sales-chat/me")).status, 401);
    assert.equal((await stack.http("GET", "/api/sales-chat/threads")).status, 401);
    assert.equal((await chat(null, { text: "hi" })).status, 401);
  });

  await t.test("/me tells whether the user is on the sales team", async () => {
    const a = await stack.http("GET", "/api/sales-chat/me", { token: seller });
    assert.equal(a.status, 200);
    assert.equal(a.json.allowed, true);
    assert.deepEqual(a.json.ai, { provider: "openrouter", model: "fake/primary", configured: true });
    assert.equal((await stack.http("GET", "/api/sales-chat/me", { token: other })).json.allowed, false);
  });

  await t.test("users outside the sales team are refused", async () => {
    const r = await chat(other, { text: "hi" });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "NOT_SALES_TEAM");
    assert.equal((await stack.http("GET", "/api/sales-chat/threads", { token: other })).status, 403);
    assert.equal(fake.state.calls.length, 0, "no AI call for a refused user");
  });

  await t.test("needs a message or a screenshot; other file types are ignored", async () => {
    assert.equal((await chat(seller)).status, 400);
    const r = await chat(seller, { files: ["chat-hinglish-caterers.png"], type: "text/plain" });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /screenshot/);
    assert.equal((await chat(seller, { text: "hi", thread_id: "0123456789abcdef01234567" })).status, 404);
  });

  await t.test("screenshots start a chat: case file, live data, coaching and replies, saved", async () => {
    fake.state.calls.length = 0;
    const r = await chat(seller, { files: ["chat-hinglish-caterers.png"], text: "Came from the software ad", language: "hinglish", goal: "answer" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.events.filter((e) => e.type === "stage").map((e) => e.stage), ["reading", "checking", "writing"]);
    assert.ok(r.done, JSON.stringify(r.events));
    const { thread, messages } = r.done;
    threadId = thread.id;
    assert.match(threadId, /^[0-9a-f]{24}$/);
    assert.equal(thread.title, "Rohit · Tent house");
    assert.equal(thread.state.lead.phone, "919876543210");
    assert.equal(thread.state.stage, "asking_questions");
    assert.equal(thread.state.transcript.length, 2);
    assert.deepEqual(messages.map((m) => [m.role, m.images]), [["user", 1], ["assistant", 0]]);
    assert.equal(messages[0].text, "Came from the software ad");
    const a = messages[1];
    assert.match(a.text, /correct it gently/);
    assert.equal(a.data.replies.length, 3);
    assert.deepEqual(a.data.suggestions, ["Make it shorter", "He wants a sample"]);
    assert.deepEqual(a.data.usage, { input_tokens: 200, output_tokens: 100, cost_usd: 0.0008 });

    // The live count is the real search: Software + Mumbai + valid mobile + India = 5 synthetic companies.
    const search = a.data.checks[0].searches[0];
    assert.equal(search.label, "Software · Mumbai · valid mobile · India");
    assert.equal(search.total, 5);
    assert.equal(search.exact, true);
    const direct = await stack.http("GET", "/api/final-companies?limit=1&f_country=India&f_city=Mumbai&f_industry_eq=Software&f_phone_status=mobile", { token: seller });
    assert.equal(direct.json.total, 5);

    // Step 1 reads the screenshot on the fast model; step 2 gets the facts but no contact records.
    assert.deepEqual(fake.state.calls.map((c) => [c.step, c.model, c.hasImage]), [["understand", "fake/fast", true], ["respond", "fake/primary", false]]);
    const [read, write] = fake.state.calls;
    assert.match(read.imageUrl, /^data:image\/png;base64,iVBOR/);
    assert.equal(read.auth, "Bearer test-key");
    assert.match(read.prompt, /\(empty: new lead\)/);
    assert.match(read.prompt, /Came from the software ad/);
    for (const s of ["=== PLAYBOOK ===", "₹179", "Questions leads ask often", "Software · Mumbai · valid mobile · India\": 5 (exact, live)", "Hinglish", "Came from the software ad"]) {
      assert.ok(write.prompt.includes(s), `step 2 prompt should include ${s}`);
    }
    assert.doesNotMatch(write.prompt, /OUR CHAT SO FAR/, "no history on the first turn");
    assert.doesNotMatch(write.prompt, /@example\.test|\+1000\d{7}/, "no emails or phone numbers of records reach the AI");
  });

  await t.test("a follow-up turn remembers the lead and the chat", async () => {
    fake.state.calls.length = 0;
    fake.state.understand = UNDERSTAND_FOLLOW;
    const r = await chat(seller, { thread_id: threadId, text: "He asks: is this data verified?" });
    fake.state.understand = UNDERSTAND_FIRST;
    assert.ok(r.done, JSON.stringify(r.events));
    assert.deepEqual(r.events.filter((e) => e.type === "stage").map((e) => e.stage), ["thinking", "writing"], "no new data request → no data check");
    assert.equal(r.done.thread.id, threadId);
    assert.equal(r.done.thread.state.stage, "trust_objection");
    assert.equal(r.done.thread.state.transcript.length, 2, "transcript kept");
    assert.equal(r.done.thread.state.lead.name, "Rohit", "lead kept");
    assert.equal(r.done.messages[1].data.checks.length, 0, "no new checks on this turn");
    assert.equal(r.done.thread.checks[0].searches[0].total, 5, "the chat keeps the last checks");
    const [read, write] = fake.state.calls;
    assert.equal(read.hasImage, false);
    assert.match(read.prompt, /Mumbai ke software companies/, "step 1 sees the case file");
    for (const s of ["=== OUR CHAT SO FAR", "Salesperson: [1 screenshot(s)] Came from the software ad", "Recommended reply: Mumbai me 5 software", '"""He asks: is this data verified?"""', "\": 5 (exact, live)"]) {
      assert.ok(write.prompt.includes(s), `step 2 prompt should include ${s}`);
    }
  });

  await t.test("chats are listed, opened, renamed and private to their owner", async () => {
    const list = await stack.http("GET", "/api/sales-chat/threads", { token: seller });
    assert.equal(list.status, 200);
    assert.equal(list.json.threads.length, 1);
    assert.deepEqual(list.json.threads[0], { ...list.json.threads[0], id: threadId, title: "Rohit · Tent house", stage: "trust_objection", temperature: "warm" });
    assert.equal((await stack.http("GET", "/api/sales-chat/threads?q=tent", { token: seller })).json.threads.length, 1);
    assert.equal((await stack.http("GET", "/api/sales-chat/threads?q=zzz", { token: seller })).json.threads.length, 0);

    const one = await stack.http("GET", `/api/sales-chat/threads/${threadId}`, { token: seller });
    assert.deepEqual(one.json.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(one.json.messages[2].text, "He asks: is this data verified?");

    const ren = await stack.http("PATCH", `/api/sales-chat/threads/${threadId}`, { token: seller, body: { title: "Rohit — software Mumbai" } });
    assert.equal(ren.status, 200);
    const again = await chat(seller, { thread_id: threadId, text: "Make it shorter" });
    assert.equal(again.done.thread.title, "Rohit — software Mumbai", "a typed title stays");

    // Another salesperson cannot see, rename, continue or delete the seller's chat.
    assert.equal((await stack.http("POST", "/api/auth/register", { body: { name: "Colleague", email: "someone@example.test", password: PASSWORD } })).status, 201);
    const colleague = await login("someone@example.test");
    assert.equal((await stack.http("GET", `/api/sales-chat/threads/${threadId}`, { token: colleague })).status, 404);
    assert.equal((await stack.http("PATCH", `/api/sales-chat/threads/${threadId}`, { token: colleague, body: { title: "x" } })).status, 404);
    assert.equal((await stack.http("DELETE", `/api/sales-chat/threads/${threadId}`, { token: colleague })).status, 404);
    assert.equal((await chat(colleague, { thread_id: threadId, text: "hi" })).status, 404);
    assert.equal((await stack.http("GET", "/api/sales-chat/threads", { token: colleague })).json.threads.length, 0);
    assert.equal((await stack.http("GET", `/api/sales-chat/threads/${threadId}`, { token: other })).status, 403);
  });

  await t.test("images that are not a chat get a clear error and save nothing", async () => {
    fake.state.mode = "not_chat";
    const r = await chat(seller, { files: ["not-a-chat.png"] });
    fake.state.mode = "ok";
    assert.equal(r.error.code, "NOT_A_CHAT");
    assert.match(r.error.error, /holiday photo/);
    assert.equal((await stack.http("GET", "/api/sales-chat/threads", { token: seller })).json.threads.length, 1);
  });

  await t.test("a busy model is retried, then the next model answers", async () => {
    fake.state.calls.length = 0;
    fake.state.failNext = 2; // fast model busy twice → primary model reads the chat
    const r = await chat(seller, { files: ["chat-hinglish-caterers.png"] });
    assert.ok(r.done);
    assert.deepEqual(fake.state.calls.slice(0, 3).map((c) => c.model), ["fake/fast", "fake/fast", "fake/primary"]);
  });

  await t.test("a model over its quota is skipped at once (no retry)", async () => {
    fake.state.calls.length = 0;
    fake.state.quotaModels = ["fake/fast"];
    const r = await chat(seller, { text: "Lead asked: B2B or B2C?" });
    fake.state.quotaModels = [];
    assert.ok(r.done);
    assert.deepEqual(fake.state.calls.map((c) => [c.step, c.model]), [["understand", "fake/fast"], ["understand", "fake/primary"], ["respond", "fake/primary"]]);
  });

  await t.test("no AI credit gives a clear error", async () => {
    fake.state.mode = "no_credit";
    const r = await chat(seller, { text: "hi" });
    fake.state.mode = "ok";
    assert.equal(r.error.code, "LLM_NO_CREDIT");
    assert.match(r.error.error, /top up/);
  });

  await t.test("chats can be deleted", async () => {
    const list = (await stack.http("GET", "/api/sales-chat/threads", { token: seller })).json.threads;
    assert.equal(list.length, 3);
    assert.equal((await stack.http("DELETE", `/api/sales-chat/threads/${threadId}`, { token: seller })).status, 200);
    assert.equal((await stack.http("GET", `/api/sales-chat/threads/${threadId}`, { token: seller })).status, 404);
    assert.equal((await stack.http("DELETE", `/api/sales-chat/threads/${threadId}`, { token: seller })).status, 404);
    const n = await stack.pg.pool.query("SELECT count(*)::int AS n FROM app.sales_chat_messages WHERE thread_id = $1", [threadId]);
    assert.equal(n.rows[0].n, 0, "messages go with the chat");
  });

  await t.test("sign-up needs the registration password and gives access", async () => {
    const reg = (body) => stack.http("POST", "/api/sales-chat/register", { body });
    const nu = { name: "New Seller", email: "new.seller@example.test", password: "Str0ng!pass" };

    const wrong = await reg({ ...nu, inviteCode: "nope" });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.json.code, "INVALID_INVITE_CODE");
    assert.equal((await stack.http("POST", "/api/auth/login", { body: { email: nu.email, password: nu.password } })).status, 401, "no account was created");
    assert.equal((await reg({ ...nu, inviteCode: "team-code-123", password: "short" })).status, 400);
    assert.equal((await reg({ ...nu, inviteCode: "team-code-123", email: "not-an-email" })).status, 400);

    const ok = await reg({ ...nu, inviteCode: "team-code-123" });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.joined_existing, false);
    const me = await stack.http("GET", "/api/sales-chat/me", { token: ok.json.token });
    assert.equal(me.json.allowed, true);
    assert.equal(me.json.email, nu.email);
    assert.ok((await chat(ok.json.token, { text: "Lead asked: B2B or B2C?" })).done, "the new member can use the assistant");
    // Same login works on the main site.
    assert.equal((await stack.http("POST", "/api/auth/login", { body: { email: nu.email, password: nu.password } })).status, 200);

    // An existing Doott account joins with its own password; a wrong one is refused.
    const existing = await stack.newUser("existing");
    assert.equal((await stack.http("GET", "/api/sales-chat/me", { token: existing.token })).json.allowed, false);
    const bad = await reg({ name: "x", email: existing.email, password: "WrongPass!123", inviteCode: "team-code-123" });
    assert.equal(bad.status, 409);
    assert.equal(bad.json.code, "ACCOUNT_EXISTS");
    const join = await reg({ name: "x", email: existing.email, password: existing.password, inviteCode: "team-code-123" });
    assert.equal(join.status, 201);
    assert.equal(join.json.joined_existing, true);
    assert.equal((await stack.http("GET", "/api/sales-chat/me", { token: existing.token })).json.allowed, true);
  });

  await t.test("the hourly limit per user is enforced", async () => {
    let last;
    for (let i = 0; i < HOURLY + 1; i++) {
      last = await chat(seller, { text: "hi" });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
    assert.match(last.json.error, /last hour/);
  });
});
