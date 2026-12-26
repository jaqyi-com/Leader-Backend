"use strict";
// Sales assistant (/api/sales-chat): access rules, the agent flow (screenshots → case file → planned
// look-ups in the live database → coaching + replies → number check), saved chats, follow-up turns
// that remember the lead, errors and limits.
// The AI is a fake OpenRouter-compatible server in this process, so nothing leaves the machine. The
// look-ups run against the hermetic stack's synthetic people and companies.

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
  assert.deepEqual(k.matchCategories("companies", ["spaceship hangar", "rocket launchpad"], "India"), [], "no real category, no match");
  assert.equal(k.matchCategories("companies", ["gym", "fitness centre"], "India")[0]?.name, "Gym", "India has a Gym category since the 2026-12 counts");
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

test("tool filters: a state typed as a city is searched as a state; labels and search queries", () => {
  const t = require("../src/salesChat/tools");
  const f = t.cleanFilters({ kind: "companies", category: "Manufacturing", city: "Gujarat", phone: "mobile" });
  assert.deepEqual([f.city, f.state, f.code, f.country], ["", "Gujarat", "IN", "India"]);
  assert.equal(t.labelOf(f), "companies · Manufacturing · Gujarat · valid mobile · India");
  assert.deepEqual(t.apiQuery(f), { page: 1, limit: 1, f_country: "IN", f_industry_eq: "Manufacturing", f_state: "Gujarat", f_phone_status: "mobile" });
  assert.equal(t.cleanFilters({ city: "Surat", state: "Gujarat" }).city, "Surat");
  assert.equal(t.cleanFilters({ city: "bangalore" }).city, "Bengaluru");
  assert.equal(t.cleanFilters({ kind: "people", website: "none" }).website, "", "website is for companies only");
  const p = t.cleanFilters({ kind: "people", country: "usa", keyword: "HR", email: "deliverable" });
  assert.deepEqual(t.apiQuery(p, 3), { page: 1, limit: 3, f_country: "US", f_job_title: "hr", f_email_status: "deliverable" });
  assert.deepEqual(t.apiQuery(t.cleanFilters({ city: "Indore", website: "none" })), { page: 1, limit: 1, f_country: "IN", f_city: "Indore", f_website_empty: "true" });
});

test("samples say what a record holds, never names or contacts", () => {
  const t = require("../src/salesChat/tools");
  const line = t.sampleLine("companies", { business_name: "Shree Caterers", industry: "Caterers", city: "Pune", website: "", phone: "+919800000000",
    phone_status: "valid", phone_line_type: "mobile", emails: "{owner@shree.example}", email_status: "deliverable" });
  assert.equal(line, "a Caterers in Pune, with its name, no website; valid mobile, email (deliverable)");
  const person = t.sampleLine("people", { full_name: "Rahul Kumar Sharma", job_title: "HR Manager", city: "Delhi", emails: "r@x.example", email_status: "risky", linked_url: "https://in.linkedin.com/in/x" });
  assert.equal(person, "a HR Manager in Delhi, with full name; email (risky), LinkedIn URL");
  assert.doesNotMatch(line + person, /Shree|Rahul|9800|@|linkedin\.com/);
});

test("an exact category count also gets a count over every related category (companies)", () => {
  const { widen } = require("../src/salesChat/agent");
  const t = require("../src/salesChat/tools");
  assert.equal(t.root("Caterers- Wedding & Events"), "cater");
  assert.equal(t.root("wedding caterers", "words"), "cater");
  assert.equal(t.root("manufacturing companies", "words"), "manufactur");
  assert.equal(t.root("Interior Decorators & Designers"), "interior");
  assert.equal(t.root("CA firms", "words"), "");
  const facts = [{ tool: "find_categories", args: { query: "wedding caterers" }, data: [{ name: "Caterers- Wedding & Events", count: 1024 }] }];
  const count = { tool: "count", args: { kind: "companies", category: "Caterers- Wedding & Events", city: "Pune", phone: "mobile" } };
  assert.deepEqual(widen([count], facts, new Set()), [{ tool: "count", args: { ...count.args, category: "", keyword: "cater" } }]);
  // a wider count for ANOTHER niche in the same city does not count as planned (seen live: "decor" hid "cater")
  assert.equal(widen([count, { tool: "count", args: { kind: "companies", keyword: "decor", city: "Pune", phone: "mobile" } }], facts, new Set()).length, 1);
  // already planned (same root, same place), people, or already seen → nothing added
  assert.deepEqual(widen([count, { tool: "count", args: { kind: "companies", keyword: "cater", city: "Pune" } }], facts, new Set()), []);
  assert.deepEqual(widen([{ tool: "count", args: { kind: "people", category: "HR Manager" } }], [], new Set()), []);
  const seen = new Set();
  widen([count], facts, seen);
  assert.deepEqual(widen([count], facts, seen), []);
});

test("the number check accepts rounded facts and catches invented numbers", () => {
  const g = require("../src/salesChat/grounding");
  const facts = ["United States: 89,85,420 people. People: 12,34,567 with a deliverable email.", "caterers · Pune: more than 10,000 (estimate about 14,200)", "Plan ₹179 lifetime; 20% off yearly"];
  const bad = (text) => g.check({ message: "", replies: [{ text }] }, facts);
  for (const ok of ["89.8 lakh people", "about 9 million", "89,85,420", "12.3 lakh deliverable emails", "10,000+ caterers", "₹179", "20% off", "call 9876543210 in 2026", "3 options"]) {
    assert.deepEqual(bad(ok), [], ok);
  }
  assert.deepEqual(bad("43.9M verified contacts"), ["43.9M"]);
  assert.deepEqual(bad("50,000 caterers and 25% off"), ["50,000", "25%"]);
  assert.deepEqual(g.check({ message: "We have 7,777 of them", replies: [], follow_up: { text: "Still 8,888 left" } }, facts), ["7,777", "8,888"]);
});

test("the plan and respond prompts carry the case file, facts, history and the new turn", () => {
  const p = require("../src/salesChat/prompts");
  const tools = require("../src/salesChat/tools");
  const state = { lead: { language: "hinglish" }, wants: "caterers in Pune with mobile", last_from: "us", transcript: [{ from: "us", text: "hi" }] };
  const history = [{ role: "user", text: "first question" }, { role: "assistant", text: "first answer" }];
  const facts = [{ label: "L1", tool: "count", text: "companies · Caterers · Pune · valid mobile · India: 1,234 (exact, live)" }];
  const known = [{ label: "L0", text: "India profile: 3,05,005 companies" }, { label: "L1", text: "old L1" }];
  const plan = p.planPrompt({ state, history, text: "how many?", imageCount: 0, known, facts, round: 2, maxRounds: 3 });
  for (const s of ["caterers in Pune with mobile", "Salesperson: first question", '"""how many?"""', "FACTS ALREADY KNOWN", "India profile", "RESULTS SO FAR", "[count] companies · Caterers"]) {
    assert.ok(plan.includes(s), `plan prompt should include ${s}`);
  }
  assert.match(p.planSystem(tools.CATALOGUE), /5\. count \{kind/);
  const text = p.respondPrompt({ playbook: "PLAYBOOK-TEXT", liveNumbers: "LIVE-TEXT", facts, known, state, history, text: "make it shorter", imageCount: 0, language: "auto", goal: "follow_up", fix: ["43.9M"] });
  for (const s of ["PLAYBOOK-TEXT", "LIVE-TEXT", "Looked up now:\n- companies · Caterers · Pune · valid mobile · India: 1,234 (exact, live)", "Looked up earlier in this chat:\n- India profile",
    "Salesperson: first question", "You: first answer", '"""make it shorter"""', "follow-up", "hinglish", "lead has not answered", "not in FACTS, LIVE NUMBERS or the PLAYBOOK: 43.9M"]) {
    assert.ok(text.includes(s), `respond prompt should include ${s}`);
  }
  assert.doesNotMatch(text, /old L1/, "a fact looked up again replaces the old one");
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
  wants: "software companies in Mumbai with mobile numbers",
  waiting: "",
};
const UNDERSTAND_FOLLOW = {
  is_chat: true, turn: "question", lead: {}, transcript: null, last_from: "lead", summary: "", intent: "",
  stage: "trust_objection", temperature: "warm", waiting: "",
};
const RESPOND = {
  message: "He wants Mumbai software companies. *Our first message said 'verified'*: correct it gently.",
  replies: [
    { label: "Recommended", text: "Mumbai me 5 software companies valid mobile ke saath hain." },
    { label: "Shorter", text: "5 mil jayenge." },
    { label: "Push to buy", text: "₹179 lifetime: https://doott.jaqyi.com/join" },
  ],
  next_step: "Wait for reply", follow_up: { after: "24 hours", text: "Hi Rohit, any questions?" },
  warnings: ["Our first message claimed 'verified contacts'"], facts_used: ["5 (live count)"],
  suggestions: ["Make it shorter", "He wants a sample"],
};

// The planner's answers for the first turn: find the category, then count and sample with the lead's filters.
const PLAN_FIRST = [
  { calls: [{ tool: "find_categories", args: { kind: "companies", query: "software", country: "India" } }], done: true, note: "find the niche" },  // "done", but only the catalogue: the counts still follow
  { calls: [
    { tool: "count", args: { kind: "companies", category: "Software", city: "Mumbai", phone: "mobile" } },
    { tool: "count", args: { kind: "companies", keyword: "softw", city: "Mumbai" } },
    { tool: "count", args: { kind: "people", country: "USA", email: "deliverable" } },
    { tool: "sample", args: { kind: "companies", category: "Software", city: "Mumbai", n: 2 } },
    { tool: "nope", args: {} },
  ], done: true, note: "count Mumbai software" },
];

// Fake OpenRouter: answers the UNDERSTAND, PLAN and RESPOND steps according to `state`.
// state.plans: queued planner answers (default: nothing to look up); state.responds: queued answers.
function startFakeLlm() {
  const state = { mode: "ok", calls: [], failNext: 0, understand: UNDERSTAND_FIRST, plans: [], responds: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const j = JSON.parse(body || "{}");
      const system = j.messages?.[0]?.content || "";
      const content = j.messages?.[1]?.content || [];
      const step = system.startsWith("ROLE: UNDERSTAND") ? "understand" : system.startsWith("ROLE: PLAN") ? "plan" : "respond";
      const prompt = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
      const imageUrl = content.find((c) => c.type === "image_url")?.image_url?.url;
      state.calls.push({ step, model: j.model, hasImage: Boolean(imageUrl), imageUrl, prompt, auth: req.headers.authorization });
      const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (state.mode === "no_credit") return send(402, { error: { message: "Insufficient credits" } });
      if (state.failNext > 0) { state.failNext--; return send(503, { error: { message: "busy" } }); }
      if (state.quotaModels?.includes(j.model)) return send(429, { error: { message: "You exceeded your current quota, please check your plan." } });
      if (step === "plan" && state.mode === "bad_plan") return send(200, { choices: [{ message: { content: "I think we should count things" } }], usage: {} });
      const answer = step === "understand"
        ? (state.mode === "not_chat" ? { is_chat: false, problem: "This is a holiday photo, not a chat." } : state.understand)
        : step === "plan" ? (state.plans.shift() || { calls: [], done: true })
          : (state.responds.shift() || RESPOND);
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

  await t.test("screenshots start a chat: case file, planned look-ups, coaching and replies, saved", async () => {
    fake.state.calls.length = 0;
    fake.state.plans = structuredClone(PLAN_FIRST);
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
    assert.equal(thread.state.wants, "software companies in Mumbai with mobile numbers");
    assert.equal(thread.state.transcript.length, 2);
    assert.deepEqual(messages.map((m) => [m.role, m.images]), [["user", 1], ["assistant", 0]]);
    assert.equal(messages[0].text, "Came from the software ad");
    const a = messages[1];
    assert.match(a.text, /correct it gently/);
    assert.equal(a.data.replies.length, 3);
    assert.deepEqual(a.data.suggestions, ["Make it shorter", "He wants a sample"]);
    // understand + 2 planner rounds + respond, 100/50 tokens each
    assert.deepEqual(a.data.usage, { input_tokens: 400, output_tokens: 200, cost_usd: 0.0016 });
    assert.deepEqual(a.data.plan, { rounds: 2, notes: ["find the niche", "count Mumbai software"] });
    assert.deepEqual(a.data.grounding, { unsupported: [], repaired: false });

    // Each look-up streamed while it ran, then finished.
    const tools = r.events.filter((e) => e.type === "tool");
    assert.deepEqual([...new Set(tools.map((e) => e.id))], ["r1c1", "r2c1", "r2c2", "r2c3", "r2c4"], "unknown tools are dropped");
    for (const id of ["r1c1", "r2c1"]) assert.deepEqual(tools.filter((e) => e.id === id).map((e) => e.status), ["running", "done"]);

    // The facts are the real searches: Software + Mumbai + valid mobile + India = 5 synthetic companies.
    const facts = Object.fromEntries(a.data.facts.map((f) => [f.label, f]));
    assert.match(facts['industries like "software" (India)'].text, /Software = \d/);
    const mobile = facts["companies · Software · Mumbai · valid mobile · India"];
    assert.equal(mobile.text, "companies · Software · Mumbai · valid mobile · India: 5 (exact, live)");
    assert.equal(mobile.source, "live");
    const direct = await stack.http("GET", "/api/final-companies?limit=1&f_country=India&f_city=Mumbai&f_industry_eq=Software&f_phone_status=mobile", { token: seller });
    assert.equal(direct.json.total, 5);
    const broad = facts['companies · every category containing "softw" · Mumbai · India'];
    assert.equal(broad.text, `companies · every category containing "softw" · Mumbai · India: ${(await stack.http("GET", "/api/final-companies?limit=1&f_country=India&f_city=Mumbai&f_industry=softw", { token: seller })).json.total} (exact, live)`);
    // A whole country with a contact type comes from the nightly counts.
    assert.match(facts["people · deliverable email · United States"].text, /^people · deliverable email · United States: [\d,]+ \((exact, nightly count|exact, live)/);
    const sample = facts["sample: companies · Software · Mumbai · India"];
    assert.match(sample.text, /2 example record\(s\).*\(1\) a Software in Mumbai, Maharashtra, with its name, has a website; valid mobile, email \(pending\)/);
    assert.doesNotMatch(sample.text, /Company \d+/, "no record names reach the AI");
    // The chat keeps what it found for the next turns.
    assert.ok(thread.checks.some((f) => f.label === "companies · Software · Mumbai · valid mobile · India" && f.text.endsWith("5 (exact, live)")));

    // Understand reads the screenshot on the fast model; the planner runs on the fast model; the writer gets the facts but no contacts.
    assert.deepEqual(fake.state.calls.map((c) => [c.step, c.model, c.hasImage]),
      [["understand", "fake/fast", true], ["plan", "fake/fast", false], ["plan", "fake/fast", false], ["respond", "fake/primary", false]]);
    const [read, plan1, plan2, write] = fake.state.calls;
    assert.match(read.imageUrl, /^data:image\/png;base64,iVBOR/);
    assert.equal(read.auth, "Bearer test-key");
    assert.match(read.prompt, /\(empty: new lead\)/);
    assert.match(read.prompt, /Came from the software ad/);
    assert.match(plan1.prompt, /software companies in Mumbai with mobile numbers/);
    assert.doesNotMatch(plan1.prompt, /RESULTS SO FAR/);
    assert.match(plan2.prompt, /RESULTS SO FAR[\s\S]*\[find_categories\] Doott industries in India matching "software"/);
    for (const s of ["=== PLAYBOOK ===", "₹179", "Questions leads ask often", "Looked up now:", "companies · Software · Mumbai · valid mobile · India: 5 (exact, live)", "Hinglish", "Came from the software ad"]) {
      assert.ok(write.prompt.includes(s), `respond prompt should include ${s}`);
    }
    assert.doesNotMatch(write.prompt, /OUR CHAT SO FAR/, "no history on the first turn");
    assert.doesNotMatch(plan2.prompt + write.prompt, /@example\.test|\+1000\d{7}/, "no emails or phone numbers of records reach the AI");
  });

  await t.test("a number the facts don't back is rewritten once, then flagged", async () => {
    // fixed on the rewrite
    fake.state.calls.length = 0;
    fake.state.responds = [{ ...RESPOND, replies: [{ label: "Recommended", text: "Mumbai me 4,321 companies hain." }] }, RESPOND];
    const r = await chat(seller, { thread_id: threadId, text: "How many can he get?" });
    assert.ok(r.done, JSON.stringify(r.events));
    assert.deepEqual(r.events.filter((e) => e.type === "stage").map((e) => e.stage), ["thinking", "checking", "writing", "verifying"]);
    const a = r.done.messages[1];
    assert.deepEqual(a.data.grounding, { unsupported: [], repaired: true });
    assert.equal(a.data.replies[0].text, RESPOND.replies[0].text);
    const fix = fake.state.calls.filter((c) => c.step === "respond")[1];
    assert.match(fix.prompt, /not in FACTS, LIVE NUMBERS or the PLAYBOOK: 4,321/);
    // still wrong after the rewrite: the salesperson is warned
    fake.state.responds = [{ ...RESPOND, message: "We have 43.9M verified" }, { ...RESPOND, message: "We have 43.9M verified" }];
    const w = await chat(seller, { thread_id: threadId, text: "And in total?" });
    assert.deepEqual(w.done.messages[1].data.grounding, { unsupported: ["43.9M"], repaired: false });
    assert.match(w.done.messages[1].data.warnings[0], /^Check before sending: 43\.9M is not backed by our data\./);
  });

  await t.test("a follow-up turn remembers the lead, the chat and what was looked up", async () => {
    fake.state.calls.length = 0;
    fake.state.understand = UNDERSTAND_FOLLOW;
    const r = await chat(seller, { thread_id: threadId, text: "He asks: is this data verified?" });
    fake.state.understand = UNDERSTAND_FIRST;
    assert.ok(r.done, JSON.stringify(r.events));
    assert.deepEqual(r.events.filter((e) => e.type === "stage").map((e) => e.stage), ["thinking", "checking", "writing"]);
    assert.equal(r.events.filter((e) => e.type === "tool").length, 0, "nothing new to look up");
    assert.equal(r.done.thread.id, threadId);
    assert.equal(r.done.thread.state.stage, "trust_objection");
    assert.equal(r.done.thread.state.transcript.length, 2, "transcript kept");
    assert.equal(r.done.thread.state.lead.name, "Rohit", "lead kept");
    assert.equal(r.done.thread.state.wants, "software companies in Mumbai with mobile numbers", "wants kept");
    assert.equal(r.done.messages[1].data.facts.length, 0, "no new look-ups on this turn");
    assert.ok(r.done.thread.checks.some((f) => f.text.endsWith("5 (exact, live)")), "the chat keeps the earlier facts");
    const [read, plan, write] = fake.state.calls;
    assert.equal(read.hasImage, false);
    assert.match(read.prompt, /Mumbai ke software companies/, "understand sees the case file");
    assert.match(plan.prompt, /FACTS ALREADY KNOWN[\s\S]*5 \(exact, live\)/, "the planner knows what was already looked up");
    for (const s of ["=== OUR CHAT SO FAR", "Salesperson: [1 screenshot(s)] Came from the software ad", "Recommended reply: Mumbai me 5 software", '"""He asks: is this data verified?"""', "Looked up earlier in this chat:", "Mumbai · valid mobile · India: 5 (exact, live)"]) {
      assert.ok(write.prompt.includes(s), `respond prompt should include ${s}`);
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
    assert.deepEqual(one.json.messages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant"]);
    assert.equal(one.json.messages[6].text, "He asks: is this data verified?");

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
    assert.deepEqual(fake.state.calls.map((c) => [c.step, c.model]),
      [["understand", "fake/fast"], ["understand", "fake/primary"], ["plan", "fake/fast"], ["plan", "fake/primary"], ["respond", "fake/primary"]]);
  });

  await t.test("a broken planner does not block the answer (it just quotes no new numbers)", async () => {
    fake.state.mode = "bad_plan";
    const r = await chat(seller, { text: "Lead asked: do you have Pune data?" });
    fake.state.mode = "ok";
    assert.ok(r.done, JSON.stringify(r.events));
    assert.deepEqual(r.done.messages[1].data.facts, []);
    assert.equal(r.done.messages[1].data.plan.rounds, 0);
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
    assert.equal(list.length, 4);
    assert.equal((await stack.http("DELETE", `/api/sales-chat/threads/${threadId}`, { token: seller })).status, 200);
    assert.equal((await stack.http("GET", `/api/sales-chat/threads/${threadId}`, { token: seller })).status, 404);
    assert.equal((await stack.http("DELETE", `/api/sales-chat/threads/${threadId}`, { token: seller })).status, 404);
    const n = await stack.pg.pool.query("SELECT count(*)::int AS n FROM app.sales_chat_messages WHERE thread_id = $1", [threadId]);
    assert.equal(n.rows[0].n, 0, "messages go with the chat");
  });

  await t.test("the team password opens the shared team account; no sign-up", async () => {
    const unlock = (password) => stack.http("POST", "/api/sales-chat/unlock", { body: { password } });
    const wrong = await unlock("nope");
    assert.equal(wrong.status, 403);
    assert.equal(wrong.json.code, "WRONG_PASSWORD");
    assert.equal((await unlock("")).status, 403);
    assert.equal((await stack.http("POST", "/api/sales-chat/register", { body: { inviteCode: "team-code-123" } })).status, 401, "no sign-up route");

    const a = await unlock("team-code-123");
    assert.equal(a.status, 200);
    const me = await stack.http("GET", "/api/sales-chat/me", { token: a.json.token });
    assert.equal(me.json.allowed, true);
    assert.equal(me.json.email, "sales-team@doott.internal");

    // A second salesperson (another unlock) is the same account and sees the same chats.
    const r = await chat(a.json.token, { text: "Lead asked: B2B or B2C?" });
    assert.ok(r.done);
    const b = await unlock("team-code-123");
    const list = await stack.http("GET", "/api/sales-chat/threads", { token: b.json.token });
    assert.deepEqual(list.json.threads.map((t) => t.id), [r.done.thread.id]);
    const users = await stack.pg.pool.query("SELECT count(*)::int AS n FROM app.users WHERE email = 'sales-team@doott.internal'");
    assert.equal(users.rows[0].n, 1, "one team account");
  });

  await t.test("usage limits count per device on the shared account", async () => {
    const tok = (await stack.http("POST", "/api/sales-chat/unlock", { body: { password: "team-code-123" } })).json.token;
    const send = async (device) => {
      const form = new FormData();
      form.append("text", "hi");
      const res = await fetch(stack.base + "/api/sales-chat/chat", { method: "POST", headers: { authorization: `Bearer ${tok}`, "x-sales-device": device }, body: form });
      await res.text();
      return res.status;
    };
    let last;
    for (let i = 0; i < HOURLY + 1; i++) { last = await send("phone-a"); if (last === 429) break; }
    assert.equal(last, 429, "phone A hit its hourly limit");
    assert.equal(await send("phone-b"), 200, "phone B still works");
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
