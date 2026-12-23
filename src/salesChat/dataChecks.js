"use strict";
// Turn what a lead asked for ("wedding caterers in Pune, with mobile numbers") into real Doott numbers:
// matching categories with their nightly counts, the city card, and one live search through the normal
// API (as the salesperson, so plan checks and rate limits apply). Only totals are kept: no contact
// records ever reach the AI or the browser from here.

const knowledge = require("./knowledge");

const MAX_REQUESTS = 3;
const SEARCH_TIMEOUT_MS = Number(process.env.SALES_CHAT_SEARCH_TIMEOUT_MS || 15_000);

const clip = (s, n = 80) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

// Indian states and union territories: the reader sometimes puts a state in "city" ("Gujarat").
const INDIA_STATES = new Set(["andhra pradesh", "arunachal pradesh", "assam", "bihar", "chhattisgarh", "goa", "gujarat", "haryana",
  "himachal pradesh", "jharkhand", "karnataka", "kerala", "madhya pradesh", "maharashtra", "manipur", "meghalaya", "mizoram",
  "nagaland", "odisha", "orissa", "punjab", "rajasthan", "sikkim", "tamil nadu", "telangana", "tripura", "uttar pradesh",
  "uttarakhand", "west bengal", "andaman and nicobar islands", "dadra and nagar haveli and daman and diu", "jammu and kashmir",
  "ladakh", "lakshadweep", "puducherry", "pondicherry"]);

function normalise(r) {
  const kind = r?.kind === "people" ? "people" : "companies";
  const terms = (Array.isArray(r?.terms) ? r.terms : [r?.terms]).map((t) => clip(t, 60)).filter(Boolean).slice(0, 6);
  const country = clip(r?.country, 40) || "India";
  const contact = ["mobile", "phone", "email"].includes(r?.contact) ? r.contact : "any";
  // "Businesses without a website" (web designers' favourite ask): companies only.
  const noWebsite = kind === "companies" && (r?.no_website === true || r?.no_website === "true");
  let city = clip(r?.city, 60);
  let state = clip(r?.state, 60);
  if (city && INDIA_STATES.has(city.toLowerCase()) && /^india$/i.test(country)) { state = state || city; city = ""; }
  return { kind, terms, city, state, country, contact, noWebsite };
}

/** Word root for a broad "contains" search: "manufacturing" → "manufactur", "caterers" → "cater". */
const GENERIC = new Set(["companies", "company", "business", "businesses", "firms", "firm", "shops", "shop", "services", "service",
  "owners", "owner", "data", "leads", "lead", "contacts", "contact", "numbers", "number", "list", "india", "indian", "local", "all"]);
function root(term) {
  const w = String(term || "").toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 3 && !GENERIC.has(x)).sort((a, b) => b.length - a.length)[0] || "";
  const r = w.replace(/(ings?|ers?|ies|es|s)$/, "");
  return r.length >= 4 ? r : w;
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timed out")), ms); })]).finally(() => clearTimeout(t));
}

/**
 * One live count through the normal search API: an exact category, or (category = null) every
 * category whose name contains the root of the lead's word.
 */
async function liveCount(callApi, req, category) {
  const q = { page: 1, limit: 1, f_country: req.country };
  const bits = [];
  const col = req.kind === "companies" ? "industry" : "job_title";
  if (category) { q[`f_${col}_eq`] = category.name; bits.push(category.name); }
  else if (req.terms[0]) {
    const r = root(req.terms[0]);
    q[`f_${col}`] = r;
    bits.push(`every ${col === "industry" ? "category" : "job title"} containing "${r}"`);
  }
  else bits.push(req.kind === "companies" ? "all categories" : "all job titles");
  if (req.city) { q.f_city = req.city; bits.push(req.city); }
  else if (req.state) { q.f_state = req.state; bits.push(req.state); }
  if (req.contact === "mobile") { q.f_phone_status = "mobile"; bits.push("valid mobile"); }
  else if (req.contact === "phone") { q.f_has_phone = "true"; bits.push("with phone"); }
  else if (req.contact === "email") { q.f_email_status = "deliverable"; bits.push("verified email"); }
  if (req.noWebsite) { q.f_website_empty = "true"; bits.push("no website"); }
  bits.push(req.country);

  const label = bits.join(" · ");
  const path = req.kind === "companies" ? "/api/final-companies" : "/api/final-people";
  try {
    let r = await withTimeout(callApi("GET", path, q), SEARCH_TIMEOUT_MS);
    // An approximate total is the database planner's guess when the exact count was slow (cold cache);
    // it can be far off. The first run warms the cache, so a second run is usually exact.
    if (r.status === 200 && r.json && !r.json.total_exact) {
      const again = await withTimeout(callApi("GET", path, q), SEARCH_TIMEOUT_MS).catch(() => null);
      if (again?.status === 200 && typeof again.json?.total === "number") r = again;
    }
    if (r.status !== 200 || typeof r.json?.total !== "number") {
      return { label, error: r.json?.error ? clip(r.json.error, 120) : `HTTP ${r.status}` };
    }
    return { label, total: r.json.total, exact: Boolean(r.json.total_exact) };
  } catch (err) {
    return { label, error: clip(err.message, 120) };
  }
}

/**
 * @param {object[]} requests  data_requests from the screenshot reader
 * @param {(method: string, path: string, query: object) => Promise<{status: number, json: any}>} callApi
 */
async function run(requests, callApi) {
  await knowledge.refresh();
  // A request needs a niche, or at least a place / "no website" to count everything there.
  const list = (Array.isArray(requests) ? requests : []).map(normalise)
    .filter((r) => r.terms.length || r.city || r.state || r.noWebsite).slice(0, MAX_REQUESTS);
  return Promise.all(list.map(async (req) => {
    const key = knowledge.countryKey(req.country);
    const categories = req.terms.length ? knowledge.matchCategories(req.kind, req.terms, req.country, 3) : [];
    const cityCard = req.city ? knowledge.matchCity(req.kind, req.city, req.country) : null;
    const best = categories[0] && categories[0].score >= 0.75 ? categories[0] : null;
    // The category card already answers "how many X in <country>"; search live only when the lead
    // narrowed it (city, state, contact type) or when no category matched.
    const needsSearch = Boolean(req.city || req.state || req.contact !== "any" || req.noWebsite || !best);
    // Two strong matches (e.g. "Caterers" and "Caterers- Wedding & Events"): count both. With an exact
    // category, also count every related category ("manufactur…"): the exact one alone can be tiny
    // (Gujarat: "Manufacturing" 0 with a mobile, but 1,635 in all manufacturing categories).
    const second = best && categories[1] && categories[1].score >= 0.9 ? categories[1] : null;
    const broad = best && req.kind === "companies" && req.terms.length && root(req.terms[0]).length >= 4;
    const searches = needsSearch && callApi
      ? await Promise.all([
        liveCount(callApi, req, best),
        ...(second ? [liveCount(callApi, req, second)] : []),
        ...(broad ? [liveCount(callApi, req, null)] : []),
      ])
      : [];
    return {
      ...req,
      countryLabel: key === "usa" ? "USA" : key === "india" ? "India" : req.country,
      categories: categories.map(({ name, count }) => ({ name, count })),
      cityCard,
      searches,
    };
  }));
}

module.exports = { run, normalise, root };
