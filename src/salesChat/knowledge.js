"use strict";
// What the sales assistant knows about Doott: the editable playbook (playbook.md) plus live numbers
// from the nightly counts (app.explorer_counts, see src/utils/explorerCounts.js), and helpers that
// match what a lead asked for ("wedding caterers in Pune") to real Doott categories and cities.

const fs = require("fs");
const path = require("path");
const explorerCounts = require("../utils/explorerCounts");

const PLAYBOOK_FILE = process.env.SALES_CHAT_PLAYBOOK_FILE || path.join(__dirname, "playbook.md");
let playbookCache = { at: 0, text: "" };

/** The playbook text, re-read at most once a minute so edits on the server apply without a restart. */
function playbook() {
  if (Date.now() - playbookCache.at > 60_000) {
    try { playbookCache = { at: Date.now(), text: fs.readFileSync(PLAYBOOK_FILE, "utf8") }; }
    catch { playbookCache = { at: Date.now(), text: playbookCache.text || "" }; }
  }
  return playbookCache.text;
}

const fmt = (n) => Number(n || 0).toLocaleString("en-IN");
const asList = (x) => (Array.isArray(x) ? x : []);

/** Load the nightly counts (at most 5 minutes old) before building anything from them. */
function refresh() { return explorerCounts.refresh(); }

function snapshot() {
  return {
    countries: explorerCounts.get("countries") || {},
    categories: explorerCounts.get("categories") || {},
    cities: explorerCounts.get("cities") || {},
    world: explorerCounts.get("world_categories") || {},
  };
}

/** Short "LIVE NUMBERS" block for the prompt: totals, top countries, top niches and cities. */
function liveNumbers() {
  const s = snapshot();
  const t = s.countries.totals || {};
  const lines = [];
  const asOf = (s.countries.generatedAt || s.categories.generatedAt || "").slice(0, 10);
  lines.push(`Counts as of ${asOf || "the last nightly update"} (refreshed nightly from the live database).`);
  if (t.people) lines.push(`Total: ${fmt(t.people)} people and ${fmt(t.companies)} companies.`);
  const top = asList(s.countries.countries).slice(0, 6)
    .map((c) => `${c.name}: ${fmt(c.people)} people, ${fmt(c.companies)} companies`);
  if (top.length) lines.push(`By country: ${top.join("; ")}. Countries covered: ${asList(s.countries.countries).length}.`);
  const nIndustries = ["india", "usa"].reduce((a, k) => a + asList(s.categories[k]?.company).length + asList(s.categories[k]?.people).length, 0);
  if (nIndustries) lines.push(`India + USA industries and job titles with counts: ${fmt(nIndustries)}.`);
  const topNames = (list, n) => asList(list).slice(0, n).map((c) => `${c.name} ${fmt(c.count)}`).join(", ");
  if (s.categories.india) lines.push(`Top India company categories: ${topNames(s.categories.india.company, 10)}.`);
  if (s.categories.usa) lines.push(`Top USA company categories: ${topNames(s.categories.usa.company, 8)}.`);
  if (s.cities.india) lines.push(`Top India cities (companies): ${topNames(s.cities.india.companies, 10)}.`);
  if (s.cities.usa) lines.push(`Top USA cities (companies): ${topNames(s.cities.usa.companies, 6)}.`);
  return lines.join("\n");
}

// ── Matching ──────────────────────────────────────────────────────────────────
const STOP = new Set(["and", "the", "of", "in", "for", "with", "a", "an", "to", "&", "-", "services", "service", "data", "list", "leads", "contacts", "numbers", "number"]);
function tokens(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]+/g, " ").split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/ies$/, "y").replace(/(?<!s)s$/, "") : w)); // caterers → caterer, agencies → agency
}

/** 0..1: how well a category name matches any of the search terms. */
function score(name, terms) {
  const nt = tokens(name);
  if (!nt.length) return 0;
  let best = 0;
  for (const term of terms) {
    const tt = tokens(term);
    if (!tt.length) continue;
    const lowName = String(name).toLowerCase();
    if (lowName === String(term).toLowerCase().trim()) return 1;
    const hit = tt.filter((w) => nt.some((n) => n === w || (w.length >= 4 && n.length >= 4 && (n.startsWith(w) || w.startsWith(n))))).length;
    const s = hit / Math.max(tt.length, 1) * 0.8 + hit / nt.length * 0.2;
    best = Math.max(best, s);
  }
  return best;
}

/** India / USA / other: which built-in list to search, from a free-text country. */
function countryKey(country) {
  const c = String(country || "").toLowerCase().trim();
  if (!c || ["india", "in", "bharat", "ind"].includes(c)) return "india";
  if (["usa", "us", "united states", "america", "united states of america", "u.s.", "u.s.a."].includes(c)) return "usa";
  return null;
}

/**
 * Best Doott categories for what the lead asked for.
 * @param {"companies"|"people"} kind  companies = industries, people = job titles
 * @param {string[]} terms             the lead's words plus synonyms
 * @param {string} country
 */
function matchCategories(kind, terms, country, limit = 3) {
  const s = snapshot();
  const key = countryKey(country);
  let list = [];
  if (key) list = asList(s.categories[key]?.[kind === "people" ? "people" : "company"]);
  else {
    const entry = Object.values(s.world.countries || {}).find((c) => c.name?.toLowerCase() === String(country).toLowerCase())
      || (s.world.countries || {})[String(country).toUpperCase()];
    list = asList(entry?.[kind === "people" ? "people" : "companies"]);
  }
  const cleanTerms = asList(terms).map(String).filter(Boolean).slice(0, 8);
  if (!cleanTerms.length) return [];
  const scored = list
    .map((c) => ({ name: c.name, count: c.count, score: score(c.name, cleanTerms) }))
    .filter((c) => c.score >= 0.6);
  // Near-ties (within 0.1 of the best score) go to the bigger category: "Schools- Academic" (432)
  // beats "School Uniforms" (55) for "schools".
  const top = Math.max(0, ...scored.map((c) => c.score));
  const near = (c) => (c.score >= top - 0.1 ? 1 : 0);
  return scored
    .sort((a, b) => near(b) - near(a) || (near(a) ? b.count - a.count : 0) || b.score - a.score || b.count - a.count)
    .slice(0, limit);
}

/** The Doott city card for a city name (India / USA only), with its record count. */
function matchCity(kind, city, country) {
  const key = countryKey(country);
  if (!key || !city) return null;
  const list = asList(snapshot().cities[key]?.[kind === "people" ? "people" : "companies"]);
  const want = String(city).toLowerCase().trim();
  const alias = { bangalore: "bengaluru", bombay: "mumbai", gurgaon: "gurugram", "new delhi": "delhi", calcutta: "kolkata", madras: "chennai", "nyc": "new york" };
  const target = alias[want] || want;
  const hit = list.find((c) => c.name.toLowerCase() === target);
  return hit ? { name: hit.name, state: hit.state, count: hit.count } : null;
}

module.exports = { playbook, liveNumbers, refresh, snapshot, matchCategories, matchCity, countryKey, tokens, score };
