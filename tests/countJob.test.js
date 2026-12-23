"use strict";
// The daily count job, run by our own API: GET /api/cron/refresh-counts (Vercel Cron) works in
// slices, saves its place in app.count_jobs and calls itself until done. With a 1 ms budget every
// call does exactly one unit, so this exercises the whole chain (≈100 calls) on the fixture data.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startStack, available } = require("./helpers/stack");

const skip = !available.postgres && "PostgreSQL not installed";
const SECRET = "cron-secret-" + "x".repeat(32);
let stack, user;

test.before(async () => {
  if (skip) return;
  stack = await startStack({ env: { CRON_SECRET: SECRET, COUNT_JOB_BUDGET_MS: "1", COUNT_JOB_WATCH_MS: "0", EXPLORER_COUNTS_TTL_MS: "0", COUNTRY_COUNTS_FILE: "" } });
  user = await stack.newUser("cronjob");
});
test.after(async () => { if (stack) await stack.stop(); });

const cron = (path, secret = SECRET) => fetch(`${stack.base}/api/cron/${path}`, { headers: secret ? { authorization: `Bearer ${secret}` } : {} });
const q = (sql, v) => stack.pg.pool.query(sql, v);

async function waitDone(ms = 180000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const s = await (await cron("refresh-counts/status")).json();
    if (s.runs[0] && s.runs[0].status !== "running") return s;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("count job did not finish");
}

test("the cron route needs the secret", { skip }, async () => {
  assert.equal((await cron("refresh-counts", null)).status, 401);
  assert.equal((await cron("refresh-counts", "Bearer-wrong")).status, 401);
  assert.equal((await cron("refresh-counts/status", null)).status, 401);
});

test("a full run completes in many small slices and publishes every count", { skip }, async () => {
  const first = await cron("refresh-counts?force=1&full=1");
  assert.equal(first.status, 202);
  assert.equal((await first.json()).status, "started");
  const s = await waitDone();
  assert.equal(s.runs[0].status, "done", JSON.stringify(s.log.slice(-5)));
  assert.ok(s.runs[0].slices >= 12, `one unit per call: ${s.runs[0].slices} chained calls`);
  const keys = (await q("SELECT key FROM app.explorer_counts ORDER BY key")).rows.map((r) => r.key);
  assert.deepEqual(keys, ["categories", "cities", "countries", "world_categories", "world_cities"]);
  // done for today: another call does nothing
  const again = await cron("refresh-counts");
  assert.equal((await again.json()).status, "up_to_date");
});

test("block-range totals equal one whole-table count", { skip }, async () => {
  const country = require("../src/counts/countryCounts");
  const live = (await q("SELECT data FROM app.explorer_counts WHERE key = 'countries'")).rows[0].data;
  const whole = country.assemble(await country.countRange(stack.pg.pool, "people", 0, null), await country.countRange(stack.pg.pool, "companies", 0, null));
  assert.deepEqual(live.countries, whole.countries);
  // headline totals: every row, with or without a country
  const rows = async (t) => Number((await q(`SELECT count(*) n FROM final.${t}`)).rows[0].n);
  assert.deepEqual(live.totals, { people: await rows("people"), companies: await rows("companies") });
  assert.equal(live.countries.find((c) => c.code === "DE").companies, 15);
  assert.deepEqual(live.quality, whole.quality);
});

test("contact quality per country matches the search filters", { skip }, async () => {
  const get = async (url) => (await stack.http("GET", url, { token: user.token })).json;
  const { data } = (await q("SELECT data FROM app.explorer_counts WHERE key = 'countries'")).rows[0];
  const n = async (url) => (await get(url + "&limit=500")).records.length;
  for (const [code, country] of [["IN", "india"], ["US", "usa"]]) {
    const p = data.quality[code].people;
    assert.equal(p.email_ok, await n(`/api/final-people?f_country=${country}&f_email_status=deliverable`), `${code} deliverable`);
    assert.equal(p.mobile, await n(`/api/final-people?f_country=${country}&f_phone_status=mobile`), `${code} mobile`);
    assert.equal(p.email, await n(`/api/final-people?f_country=${country}&f_has_email=true`), `${code} email`);
    assert.equal(p.phone, await n(`/api/final-people?f_country=${country}&f_has_phone=true`), `${code} phone`);
    const c = data.quality[code].companies;
    assert.equal(c.phone, await n(`/api/final-companies?f_country=${country}&f_has_phone=true`), `${code} company phone`);
    assert.equal(c.website, await n(`/api/final-companies?f_country=${country}&f_website_nonempty=true`), `${code} website`);
  }
  assert.ok(data.quality.IN.people.email_ok > 0 && data.quality.IN.people.mobile > 0, "fixture has both");
  assert.equal(data.quality["*"].people.email + 0 >= data.quality.IN.people.email, true);
  // the country picker gets the list without the breakdown
  const pub = await get("/api/explorer-counts?keys=countries");
  assert.equal(pub.countries.quality, undefined);
  assert.ok(pub.countries.countries.length > 0);
});

test("each card's number is what its search finds", { skip }, async () => {
  const get = async (url) => (await stack.http("GET", url, { token: user.token })).json;
  const { data: cats } = (await q("SELECT data FROM app.explorer_counts WHERE key = 'categories'")).rows[0];
  const software = cats.india.company.find((c) => c.name === "Software");
  assert.ok(software, "India Software category card");
  assert.equal(software.count, (await get("/api/final-companies?f_industry_eq=Software&f_country=india&limit=500")).records.length);
  const { data: cities } = (await q("SELECT data FROM app.explorer_counts WHERE key = 'cities'")).rows[0];
  const mumbai = cities.india.people.find((c) => c.name === "Mumbai");
  assert.equal(mumbai.count, (await get("/api/final-people?f_city=Mumbai&f_country=india&limit=500")).records.length);
  const austin = cities.usa.companies.find((c) => c.name === "Austin");
  assert.equal(austin.count, (await get("/api/final-companies?f_city=Austin&f_state_eq=TX&limit=500")).records.length);
  // other countries' category cards (world_categories): Germany's industries
  const { data: wcat } = (await q("SELECT data FROM app.explorer_counts WHERE key = 'world_categories'")).rows[0];
  const deSoftware = wcat.countries.DE.companies.find((c) => c.name === "Software");
  assert.ok(deSoftware, "Germany Software category card");
  assert.equal(deSoftware.count, (await get("/api/final-companies?f_industry_eq=Software&country=DE&limit=500")).records.length);
  assert.ok(!wcat.countries.GB, "a US address with a UK number counts for the USA, not the UK");
  // and the app serves the new numbers without a deploy
  const served = await stack.http("GET", "/api/explorer-counts?keys=categories", { token: user.token });
  assert.equal(served.json.categories.india.company.find((c) => c.name === "Software").count, software.count);
});

test("a stalled run is restarted by ordinary API traffic", { skip }, async () => {
  const job = require("../src/counts/job");
  // a run that nobody is working on: no lease, last touched 10 minutes ago
  const { job: row } = await job.startOrResume(stack.pg.pool, { force: true, steps: ["world:companies", "world:people", "world:publish"] });
  await q("UPDATE app.count_jobs SET updated_at = now() - interval '10 minutes', lease_until = NULL WHERE id = $1", [row.id]);
  await stack.http("GET", "/api/health");   // any request
  const until = Date.now() + 60000;
  let status;
  while (Date.now() < until) {
    status = (await q("SELECT status FROM app.count_jobs WHERE id = $1", [row.id])).rows[0].status;
    if (status !== "running") break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(status, "done");
});

test("block ranges cover the table exactly once", () => {
  const { ranges, blockRange } = require("../src/counts/cards");
  assert.deepEqual(ranges(10, 3), [[0, 4], [4, 8], [8, null]]);
  assert.deepEqual(ranges(0, 24), [[0, null]]);
  assert.deepEqual(ranges(5, 24), [[0, 1], [1, 2], [2, 3], [3, 4], [4, null]]);
  assert.equal(blockRange(4, null), "ctid >= '(4,0)'::tid");
  assert.equal(blockRange(0, 4), "ctid >= '(0,0)'::tid AND ctid < '(4,0)'::tid");
});

// Run 25 (2026-12-15 … 21): the platform killed each slice inside "fill", so no error was ever
// recorded and the unit was retried in 559 slices. A unit left in flight now counts as a failure.
test("a unit killed mid-slice counts as a failure; an optional step is skipped, others end the run", { skip }, async () => {
  const job = require("../src/counts/job");
  const db = stack.pg.pool;
  const killed = async (steps) => {
    const { job: row } = await job.startOrResume(db, { force: true, steps });
    for (let k = 0; k < 3; k++) {   // three slices that die inside the unit
      const st = (await q("SELECT state FROM app.count_jobs WHERE id = $1", [row.id])).rows[0].state;
      st.inflight = { name: st.steps[st.i], at: new Date().toISOString() };
      await q("UPDATE app.count_jobs SET state = $2, lease_until = NULL WHERE id = $1", [row.id, JSON.stringify(st)]);
      if (k < 2) await job.runSlice(db, row.id, { budgetMs: 1 });
    }
    return row.id;
  };
  // "fill" is best effort: skipped, and the run goes on to finish
  const a = await killed(["fill", "world:publish"]);
  let r;
  do { r = await job.runSlice(db, a, { budgetMs: 1 }); } while (!r.done);
  const ra = (await q("SELECT status, state FROM app.count_jobs WHERE id = $1", [a])).rows[0];
  assert.equal(ra.status, "done");
  assert.ok(ra.state.log.some((l) => l.includes("skipping fill")));
  // any other step ends the run
  const b = await killed(["world:publish"]);
  r = await job.runSlice(db, b, { budgetMs: 1 });
  assert.equal(r.status, "failed");
  assert.match((await q("SELECT error FROM app.count_jobs WHERE id = $1", [b])).rows[0].error, /slice stopped during world:publish/);
});

test("COUNT_JOB_SKIP_STEPS leaves out an optional step, also in a run already going", { skip }, async () => {
  const job = require("../src/counts/job");
  await q("UPDATE app.count_jobs SET status = 'done', finished_at = now() WHERE status = 'running'");
  const { job: row } = await job.startOrResume(stack.pg.pool, { force: true, steps: ["fill"] });
  // as if a slice had died inside fill before the setting was made
  await q("UPDATE app.count_jobs SET state = state || $2::jsonb WHERE id = $1", [row.id, JSON.stringify({ inflight: { name: "fill", at: "x" } })]);
  process.env.COUNT_JOB_SKIP_STEPS = "fill, countries:publish";   // only optional steps can be skipped
  try {
    const r = await job.runSlice(stack.pg.pool, row.id, { budgetMs: 60000 });
    const after = (await q("SELECT status, state FROM app.count_jobs WHERE id = $1", [row.id])).rows[0];
    assert.equal(after.status, "done", JSON.stringify(after.state.log));
    assert.ok(after.state.log.some((l) => l.endsWith("skipping fill (COUNT_JOB_SKIP_STEPS)")));
    assert.ok(!after.state.log.some((l) => /error in fill/.test(l)), "a skipped step that was in flight is not a failure");
    assert.equal(after.state.results?.fill, undefined, "fill did not run");
    assert.ok(r.done);
    const { job: next } = await job.startOrResume(stack.pg.pool, { force: true, full: false });
    assert.ok(next.state.steps.includes("countries:publish"), "a required step is never skipped");
    await q("UPDATE app.count_jobs SET status = 'done', finished_at = now() WHERE id = $1", [next.id]);
  } finally { delete process.env.COUNT_JOB_SKIP_STEPS; }
});

test("a run past the slice cap is stopped", { skip }, async () => {
  const job = require("../src/counts/job");
  const { job: row } = await job.startOrResume(stack.pg.pool, { force: true, steps: ["world:publish"] });
  await q("UPDATE app.count_jobs SET slices = $2 WHERE id = $1", [row.id, job.MAX_SLICES]);
  const r = await job.runSlice(stack.pg.pool, row.id, { budgetMs: 1 });
  assert.equal(r.status, "failed");
  assert.match(r.error, /^stopped: /);
});

test("more cards than PostgreSQL's 1664-column limit are counted in batches", { skip }, async () => {
  const { countCards, CARDS_PER_QUERY } = require("../src/counts/cards");
  const cards = Array.from({ length: CARDS_PER_QUERY * 2 + 5 }, (_, i) => ({ i }));
  const out = await countCards(stack.pg.pool, "SELECT g AS v, 1 AS n FROM generate_series(1, 10) g", cards,
    (c) => ({ whereStr: "WHERE v <= $1", values: [c.i % 10] }));
  assert.equal(out.length, cards.length);
  assert.deepEqual(out.slice(0, 12).map((c) => c.count), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1]);
  assert.equal(out.at(-1).count, (cards.length - 1) % 10);
});
