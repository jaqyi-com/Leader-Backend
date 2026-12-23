"use strict";
// ============================================================
// SALES ASSISTANT — TOOLS (what the agent can look up in Doott's live database)
// ============================================================
// The planner (agent.js) asks for tool calls as JSON; this file checks the arguments, runs the calls
// and turns each result into one plain-text FACT with its source, which is all the writer step sees:
//
//   database_overview    headline totals, countries, contact quality worldwide       (nightly counts)
//   country_profile      one country: people, companies, contact quality, top categories / cities
//   find_categories      Doott's real industries / job titles that match words ("wedding planners")
//   find_cities          Doott's city cards that match a name, or a country's biggest cities
//   count                live exact count through the normal search API, any filters
//   sample               a few example records (which contacts they have, never the contacts) as proof
//
// Live searches run as the signed-in salesperson through the normal API (plan checks and rate limits
// apply). No contact details ever reach the AI: a sample only says which contacts a record has.
// Results are cached for a few minutes: the same question in the same chat costs nothing twice.
// ============================================================

const knowledge = require("./knowledge");
const explorerCounts = require("../utils/explorerCounts");
const { normalizeCountry, countryName } = require("../utils/countries");

const SEARCH_TIMEOUT_MS = Number(process.env.SALES_CHAT_SEARCH_TIMEOUT_MS || 15_000);
const CACHE_TTL_MS = Number(process.env.SALES_CHAT_TOOL_CACHE_MS ?? 10 * 60 * 1000);
const CACHE_MAX = 500;
const EXACT_CAP = 10_000; // the live search counts exactly up to this; beyond it gives an estimate

const fmt = (n) => Number(n || 0).toLocaleString("en-IN");
const clip = (s, n = 80) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const asList = (x) => (Array.isArray(x) ? x : []);

// Indian states and union territories: a state named as a "city" ("Gujarat") is searched as a state.
const INDIA_STATES = new Set(["andhra pradesh", "arunachal pradesh", "assam", "bihar", "chhattisgarh", "goa", "gujarat", "haryana",
  "himachal pradesh", "jharkhand", "karnataka", "kerala", "madhya pradesh", "maharashtra", "manipur", "meghalaya", "mizoram",
  "nagaland", "odisha", "orissa", "punjab", "rajasthan", "sikkim", "tamil nadu", "telangana", "tripura", "uttar pradesh",
  "uttarakhand", "west bengal", "andaman and nicobar islands", "dadra and nagar haveli and daman and diu", "jammu and kashmir",
  "ladakh", "lakshadweep", "puducherry", "pondicherry", "delhi ncr"]);
const CITY_ALIAS = { bangalore: "Bengaluru", bombay: "Mumbai", gurgaon: "Gurugram", "new delhi": "Delhi", calcutta: "Kolkata", madras: "Chennai", nyc: "New York", baroda: "Vadodara", poona: "Pune" };

// ── Tool catalogue (what the planner reads) ────────────────────────────────────
const FILTER_ARGS = `kind: "companies"|"people" (companies = businesses by industry; people = professionals by job title),
      country: name or code (default India), state, city,
      category: an EXACT Doott industry (companies) or job title (people) name from find_categories,
      keyword: a word root to match inside industry / job title names (e.g. "cater", "manufactur", "hr"), when no exact category fits or to cover every related category,
      email: "deliverable" (verified deliverable email) | "any" (has an email),
      phone: "mobile" (valid mobile number) | "any" (has a phone),
      website: "none" (businesses WITHOUT a website) | "has"   (companies only)`;

const CATALOGUE = `
1. database_overview {}  → total people and companies, countries covered, contact quality worldwide. Use for "how much data do we have".
2. country_profile {country}  → that country's people, companies, deliverable emails, valid mobiles, websites, top categories and cities (exact, nightly).
3. find_categories {kind, query, country}  → Doott's real industry / job-title names matching the words, with counts. Use before counting a niche, to get exact names.
4. find_cities {kind, country, query?}  → city cards with counts; without query: the country's biggest cities.
5. count {${FILTER_ARGS}}  → live count with those filters (exact up to 10,000; beyond that "10,000+" with an estimate).
6. sample {same filters as count, n (1-5)}  → a few example records (category, city, which contacts they have), to show a lead what the data looks like.`;

// ── Argument cleaning ────────────────────────────────────────────────────────
function cleanFilters(a = {}) {
  const kind = a.kind === "people" ? "people" : "companies";
  const countryRaw = clip(a.country, 40) || "India";
  const code = normalizeCountry(countryRaw);
  let city = clip(a.city, 60);
  let state = clip(a.state, 60);
  if (city && code === "IN" && INDIA_STATES.has(city.toLowerCase())) { state = state || city; city = ""; }
  if (city && CITY_ALIAS[city.toLowerCase()]) city = CITY_ALIAS[city.toLowerCase()];
  const email = ["deliverable", "any"].includes(a.email) ? a.email : "";
  const phone = ["mobile", "any"].includes(a.phone) ? a.phone : "";
  const website = kind === "companies" && ["none", "has"].includes(a.website) ? a.website : "";
  return {
    kind,
    country: code ? countryName(code) : countryRaw,
    code,
    state, city,
    category: clip(a.category, 80),
    keyword: clip(a.keyword, 40).toLowerCase(),
    email, phone, website,
  };
}

/** Human label for a filter set: "companies · Caterers · Pune · valid mobile · India". */
function labelOf(f) {
  const bits = [f.kind];
  if (f.category) bits.push(f.category);
  if (f.keyword) bits.push(`every ${f.kind === "people" ? "job title" : "category"} containing "${f.keyword}"`);
  if (f.city) bits.push(f.city);
  else if (f.state) bits.push(f.state);
  if (f.email === "deliverable") bits.push("deliverable email");
  if (f.email === "any") bits.push("with email");
  if (f.phone === "mobile") bits.push("valid mobile");
  if (f.phone === "any") bits.push("with phone");
  if (f.website === "none") bits.push("no website");
  if (f.website === "has") bits.push("with website");
  bits.push(f.country);
  return bits.join(" · ");
}

/** Search API query for a filter set. */
function apiQuery(f, limit = 1) {
  const q = { page: 1, limit };
  if (f.code || f.country) q.f_country = f.code || f.country;
  const col = f.kind === "companies" ? "industry" : "job_title";
  if (f.category) q[`f_${col}_eq`] = f.category;
  if (f.keyword) q[`f_${col}`] = f.keyword;
  if (f.city) q.f_city = f.city;
  else if (f.state) q.f_state = f.state;
  if (f.email === "deliverable") q.f_email_status = "deliverable";
  if (f.email === "any") q.f_has_email = "true";
  if (f.phone === "mobile") q.f_phone_status = "mobile";
  if (f.phone === "any") q.f_has_phone = "true";
  if (f.website === "none") q.f_website_empty = "true";
  if (f.website === "has") q.f_website_nonempty = "true";
  return q;
}

/**
 * Word root for a broad "contains" count. Doott category names put the noun first ("Caterers- Wedding &
 * Events" → "cater"); what people type puts it last ("wedding caterers" → "cater"): from = "name" | "words".
 */
const GENERIC = new Set(["companies", "company", "business", "businesses", "firms", "firm", "shops", "shop", "services", "service",
  "owners", "owner", "data", "leads", "lead", "contacts", "contact", "numbers", "number", "list", "india", "indian", "local", "all",
  "and", "the", "for", "with", "event", "events", "other", "general"]);
function root(term, from = "name") {
  const words = String(term || "").toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 3 && !GENERIC.has(x));
  const w = (from === "words" ? words[words.length - 1] : words[0]) || "";
  const r = w.replace(/(ings?|ers?|ors|ies|es|s)$/, "");
  return r.length >= 4 ? r : w.length >= 4 ? w : "";
}

const pathOf = (kind) => (kind === "companies" ? "/api/final-companies" : "/api/final-people");

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timed out")), ms); })]).finally(() => clearTimeout(t));
}

// ── Nightly numbers ──────────────────────────────────────────────────────────
function countriesDoc() { return explorerCounts.get("countries") || {}; }
function asOf() {
  const d = countriesDoc().generatedAt || "";
  return d ? d.slice(0, 10) : "the last nightly count";
}

const QUALITY_WORDS = {
  people: { email: "with an email", email_ok: "with a deliverable email", phone: "with a phone", mobile: "with a valid mobile", linkedin: "with a LinkedIn URL" },
  companies: { email: "with an email", email_ok: "with a deliverable email", phone: "with a phone", mobile: "with a valid mobile", website: "with a website" },
};

function qualityText(q, kind) {
  if (!q) return "";
  return Object.entries(QUALITY_WORDS[kind]).filter(([m]) => typeof q[m] === "number")
    .map(([m, w]) => `${fmt(q[m])} ${w}`).join(", ");
}

/**
 * A count the nightly numbers answer exactly: a whole country, optionally with one contact filter.
 * null when the filters need a live search.
 */
function nightlyCount(f) {
  if (f.category || f.keyword || f.city || f.state || !f.code) return null;
  const doc = countriesDoc();
  const row = asList(doc.countries).find((c) => c.code === f.code);
  if (!row) return null;
  const extra = [f.email, f.phone, f.website].filter(Boolean);
  if (!extra.length) return row[f.kind];
  if (extra.length > 1) return null;
  const q = doc.quality?.[f.code]?.[f.kind];
  if (!q) return null;
  if (f.email === "deliverable") return q.email_ok ?? null;
  if (f.email === "any") return q.email ?? null;
  if (f.phone === "mobile") return q.mobile ?? null;
  if (f.phone === "any") return q.phone ?? null;
  if (f.website === "has") return q.website ?? null;
  if (f.website === "none") return typeof q.website === "number" ? row.companies - q.website : null;
  return null;
}

// ── Tools ────────────────────────────────────────────────────────────────────
async function databaseOverview() {
  await knowledge.refresh();
  const doc = countriesDoc();
  const t = doc.totals || {};
  const q = doc.quality?.["*"];
  const top = asList(doc.countries).slice(0, 8).map((c) => `${c.name} ${fmt(c.people)} people / ${fmt(c.companies)} companies`).join("; ");
  const lines = [`Whole database (exact, nightly count of ${asOf()}): ${fmt(t.people)} people and ${fmt(t.companies)} companies in ${asList(doc.countries).length} countries.`];
  if (q) {
    lines.push(`People: ${qualityText(q.people, "people")}.`);
    lines.push(`Companies: ${qualityText(q.companies, "companies")}.`);
  } else lines.push("Contact-quality totals are not counted yet (next nightly run): use count for a country with email / phone filters.");
  if (top) lines.push(`Biggest countries: ${top}.`);
  return { label: "Database overview", text: lines.join(" "), source: "nightly", exact: true };
}

async function countryProfile(args, ctx) {
  await knowledge.refresh();
  const code = normalizeCountry(args.country || "India");
  if (!code) return { label: `Country "${clip(args.country, 40)}"`, text: `"${clip(args.country, 40)}" is not a country Doott knows. Doott covers the countries in database_overview.`, source: "nightly", exact: true };
  const doc = countriesDoc();
  const row = asList(doc.countries).find((c) => c.code === code);
  const name = countryName(code);
  if (!row) return { label: name, text: `${name}: no records in Doott.`, source: "nightly", exact: true };
  const lines = [`${name} (exact, nightly count of ${asOf()}): ${fmt(row.people)} people and ${fmt(row.companies)} companies.`];
  const q = doc.quality?.[code];
  if (q) {
    lines.push(`People: ${qualityText(q.people, "people")}.`);
    lines.push(`Companies: ${qualityText(q.companies, "companies")}${typeof q.companies?.website === "number" ? `, ${fmt(row.companies - q.companies.website)} without a website` : ""}.`);
  } else if (ctx?.callApi) {
    // Not in the nightly counts yet: count the main contact types live (exact up to 10,000).
    const live = await Promise.all([
      count({ kind: "people", country: code, email: "deliverable" }, ctx),
      count({ kind: "people", country: code, phone: "mobile" }, ctx),
      count({ kind: "companies", country: code, phone: "mobile" }, ctx),
    ]);
    lines.push(`Contact quality (live): ${live.map((r) => r.text).join("; ")}.`);
  } else lines.push("Contact-quality numbers for this country are not counted yet.");
  const key = knowledge.countryKey(name);
  const s = knowledge.snapshot();
  const top = (list, n) => asList(list).slice(0, n).map((c) => `${c.name} ${fmt(c.count)}`).join(", ");
  if (key) {
    lines.push(`Top industries: ${top(s.categories[key]?.company, 8)}.`);
    lines.push(`Top job titles: ${top(s.categories[key]?.people, 6)}.`);
    lines.push(`Top cities (companies): ${top(s.cities[key]?.companies, 8)}.`);
  } else {
    const w = s.world.countries?.[code];
    if (w) lines.push(`Top industries: ${top(w.companies, 8)}.`);
    const wc = (explorerCounts.get("world_cities") || {}).countries?.[code];
    if (wc) lines.push(`Top cities (companies): ${top(wc.companies, 8)}.`);
  }
  return { label: `${name} profile`, text: lines.join(" "), source: "nightly", exact: true };
}

async function findCategories(args) {
  await knowledge.refresh();
  const kind = args.kind === "people" ? "people" : "companies";
  const country = clip(args.country, 40) || "India";
  const query = clip(args.query, 80);
  const terms = query.split(/[,/|]| or /i).map((t) => t.trim()).filter(Boolean);
  const hits = knowledge.matchCategories(kind, terms.length ? terms : [query], country, 8);
  const what = kind === "people" ? "job titles" : "industries";
  if (!hits.length) {
    return { label: `${what} like "${query}" (${country})`, text: `No Doott ${what} in ${country} match "${query}". Try other words, or count with a keyword root.`, source: "nightly", exact: true };
  }
  return {
    label: `${what} like "${query}" (${country})`,
    text: `Doott ${what} in ${country} matching "${query}" (exact nightly counts, all cities): ${hits.map((h) => `${h.name} = ${fmt(h.count)}`).join("; ")}.`,
    source: "nightly", exact: true,
    data: hits.map(({ name, count }) => ({ name, count })),
  };
}

async function findCities(args) {
  await knowledge.refresh();
  const kind = args.kind === "people" ? "people" : "companies";
  const code = normalizeCountry(args.country || "India") || "IN";
  const name = countryName(code);
  const query = clip(args.query, 60).toLowerCase();
  const s = knowledge.snapshot();
  const key = knowledge.countryKey(name);
  const list = key
    ? asList(s.cities[key]?.[kind])
    : asList((explorerCounts.get("world_cities") || {}).countries?.[code]?.[kind]);
  const target = CITY_ALIAS[query]?.toLowerCase() || query;
  const hits = target
    ? list.filter((c) => c.name.toLowerCase().includes(target) || String(c.state || "").toLowerCase() === target).slice(0, 8)
    : list.slice(0, 12);
  const label = `${kind} cities${query ? ` like "${query}"` : ""} (${name})`;
  if (!hits.length) return { label, text: `No ${name} city card matches "${query}": use count with city="${clip(args.query, 60)}" for a live number.`, source: "nightly", exact: true };
  return { label, text: `${name} cities (${kind}, exact nightly counts): ${hits.map((c) => `${c.name}${c.state ? ` (${c.state})` : ""} = ${fmt(c.count)}`).join("; ")}.`, source: "nightly", exact: true };
}

async function count(args, ctx) {
  const f = cleanFilters(args);
  const label = labelOf(f);
  await knowledge.refresh();
  const nightly = nightlyCount(f);
  if (typeof nightly === "number") {
    return { label, text: `${label}: ${fmt(nightly)} (exact, nightly count of ${asOf()})`, source: "nightly", exact: true, total: nightly };
  }
  if (!ctx?.callApi) return { label, text: `${label}: could not run a live search here. Do not quote a number.`, source: "live", error: true };
  const q = apiQuery(f, 1);
  try {
    let r = await withTimeout(ctx.callApi("GET", pathOf(f.kind), q), SEARCH_TIMEOUT_MS);
    // An approximate total is the planner's guess when the exact count was slow (cold cache): retry once.
    if (r.status === 200 && r.json && !r.json.total_exact && !(r.json.total > EXACT_CAP)) {
      const again = await withTimeout(ctx.callApi("GET", pathOf(f.kind), q), SEARCH_TIMEOUT_MS).catch(() => null);
      if (again?.status === 200 && typeof again.json?.total === "number") r = again;
    }
    if (r.status === 429) return { label, text: `${label}: the database is busy (rate limit). Do not quote a number; say we will confirm.`, source: "live", error: true };
    if (r.status !== 200 || typeof r.json?.total !== "number") {
      return { label, text: `${label}: search failed (${clip(r.json?.error, 100) || `HTTP ${r.status}`}). Do not quote a number.`, source: "live", error: true };
    }
    const total = r.json.total;
    if (r.json.total_exact) return { label, text: `${label}: ${fmt(total)} (exact, live)`, source: "live", exact: true, total };
    if (total > EXACT_CAP) return { label, text: `${label}: more than 10,000 (database estimate about ${fmt(total)}; say "10,000+")`, source: "live", exact: false, total: EXACT_CAP, estimate: total };
    return { label, text: `${label}: rough estimate only (can be far off). Do NOT quote it; say we will confirm the exact number.`, source: "live", exact: false, error: true };
  } catch (err) {
    return { label, text: `${label}: search failed (${clip(err.message, 80)}). Do not quote a number.`, source: "live", error: true };
  }
}

// Samples say WHICH contacts a record has, never the contact itself (no digits, no addresses, no domains).
const filled = (v) => Boolean(String(v ?? "").replace(/[{}"\s]/g, ""));
function contactFlags(r) {
  const out = [];
  if (filled(r.phone) || filled(r.phones)) {
    const kind = r.phone_line_type === "mobile" || r.phone_line_type === "fixed_or_mobile" ? "mobile" : r.phone_line_type === "fixed_line" ? "landline" : "phone";
    out.push(r.phone_status === "valid" ? `valid ${kind}` : r.phone_status === "invalid" ? "phone (failed check)" : "phone (not checked)");
  }
  if (filled(r.emails)) out.push(r.email_status ? `email (${r.email_status})` : "email");
  if (filled(r.linked_url)) out.push("LinkedIn URL");
  return out.join(", ") || "no contact details";
}

// No names either: the AI would paste them into replies (seen live 2026-12-23), handing records out free.
function sampleLine(kind, r) {
  const where = [r.city, r.state].filter(Boolean).join(", ");
  if (kind === "companies") {
    return `a ${clip(r.industry, 50) || "business"}${where ? ` in ${where}` : ""}, ${filled(r.business_name) ? "with its name" : "no name"}, ${filled(r.website) ? "has a website" : "no website"}; ${contactFlags(r)}`;
  }
  return `a ${clip(r.job_title, 60) || "professional"}${where ? ` in ${where}` : ""}, ${filled(r.full_name) ? "with full name" : "no name"}; ${contactFlags(r)}`;
}

async function sample(args, ctx) {
  const f = cleanFilters(args);
  const n = Math.max(1, Math.min(5, Number(args.n) || 3));
  const label = `sample: ${labelOf(f)}`;
  if (!ctx?.callApi) return { label, text: `${label}: not available here.`, source: "live", error: true };
  try {
    const r = await withTimeout(ctx.callApi("GET", pathOf(f.kind), apiQuery(f, n)), SEARCH_TIMEOUT_MS);
    const rows = asList(r.json?.records).slice(0, n);
    if (r.status !== 200) return { label, text: `${label}: search failed (HTTP ${r.status}).`, source: "live", error: true };
    if (!rows.length) return { label, text: `${label}: no records match.`, source: "live", exact: true, total: 0 };
    return {
      label,
      text: `${label} — ${rows.length} example record(s), what each record holds (no names or contacts are shown here): ${rows.map((x, i) => `(${i + 1}) ${sampleLine(f.kind, x)}`).join(" ")}`,
      source: "live", exact: true,
    };
  } catch (err) {
    return { label, text: `${label}: search failed (${clip(err.message, 80)}).`, source: "live", error: true };
  }
}

const TOOLS = {
  database_overview: databaseOverview,
  country_profile: countryProfile,
  find_categories: findCategories,
  find_cities: findCities,
  count,
  sample,
};
const LIVE = new Set(["count", "sample"]); // these use the search API (and its rate limit)

// ── Cache ────────────────────────────────────────────────────────────────────
const cache = new Map(); // key → { at, result }
function cacheKey(name, args) {
  const a = name === "count" || name === "sample" ? { ...cleanFilters(args), n: args.n } : args;
  return `${name}:${JSON.stringify(a, Object.keys(a || {}).sort())}`;
}

/**
 * Run one tool call. Never throws: a failure is a result that says not to quote a number.
 * @returns {Promise<{tool, args, label, text, source, exact?, error?, cached?, ms}>}
 */
async function runTool(call, ctx) {
  const name = String(call?.tool || "");
  const args = call?.args && typeof call.args === "object" ? call.args : {};
  const fn = TOOLS[name];
  const started = Date.now();
  if (!fn) return { tool: name, args, label: name || "unknown tool", text: `Unknown tool "${clip(name, 40)}".`, source: "none", error: true, ms: 0 };
  const key = cacheKey(name, args);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { ...hit.result, cached: true, ms: 0 };
  let result;
  try { result = await fn(args, ctx); }
  catch (err) { result = { label: name, text: `${name} failed (${clip(err.message, 80)}).`, source: "none", error: true }; }
  const out = { tool: name, args, ...result, ms: Date.now() - started };
  if (!out.error) {
    cache.set(key, { at: Date.now(), result: out });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return out;
}

module.exports = { CATALOGUE, TOOLS, LIVE, runTool, cleanFilters, labelOf, apiQuery, nightlyCount, sampleLine, root, _clearCache: () => cache.clear() };
