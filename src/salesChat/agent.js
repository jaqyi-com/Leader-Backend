"use strict";
// ============================================================
// SALES ASSISTANT — AGENT (plan → look up → check → write)
// ============================================================
// One salesperson turn:
//   1. UNDERSTAND  (prompts.js)  read screenshots / text into the lead's case file      fast model
//   2. PLAN        (this file)   decide which facts are needed and ask for tool calls   fast model
//      LOOK UP     (tools.js)    run the calls in parallel against the live database
//      … the planner sees the results and may ask for more, up to MAX_ROUNDS
//   3. WRITE       (prompts.js)  coach + WhatsApp replies from the playbook and the facts only
//   4. CHECK       (grounding.js) every number in the answer must come from a fact; else rewrite once
// Each step streams progress to the browser (routes.js) so the salesperson sees what is being checked.
// ============================================================

const llm = require("./llm");
const tools = require("./tools");
const prompts = require("./prompts");

const MAX_ROUNDS = Number(process.env.SALES_CHAT_PLAN_ROUNDS || 3);
const MAX_CALLS_PER_ROUND = 6;
const MAX_LIVE_CALLS = 8; // count / sample searches per turn (the team shares one account's rate limit)

const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/**
 * Plan and run the lookups for one turn.
 * @param {object}   o
 * @param {object}   o.state      updated case file
 * @param {object[]} o.history    earlier salesperson ↔ assistant messages
 * @param {string}   o.text       the salesperson's new text
 * @param {number}   o.imageCount
 * @param {object[]} o.known      facts from earlier turns (still valid, cached nightly / live)
 * @param {Function} o.callApi    in-process data API as the salesperson
 * @param {Function} o.onEvent    progress: {type:"tool", ...} / {type:"plan", ...}
 * @returns {Promise<{facts: object[], usage: object[], rounds: number, notes: string[]}>}
 */
async function lookUp({ state, history, text, imageCount, known = [], callApi, onEvent = () => {} }) {
  const facts = [];
  const usage = [];
  const notes = [];
  const seen = new Set();
  let live = 0;
  let rounds = 0;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const plan = await llm.generateJson({
      system: prompts.planSystem(tools.CATALOGUE),
      text: prompts.planPrompt({ state, history, text, imageCount, known, facts, round, maxRounds: MAX_ROUNDS }),
      temperature: 0.1, maxTokens: 1500, fast: true,
    });
    usage.push(plan.usage);
    rounds = round;
    if (plan.json?.note) notes.push(clip(plan.json.note, 200));
    const planned = (Array.isArray(plan.json?.calls) ? plan.json.calls : [])
      .filter((c) => c && tools.TOOLS[c.tool])
      .filter((c) => {
        const k = `${c.tool}:${JSON.stringify(c.args || {})}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, MAX_CALLS_PER_ROUND);
    // The live-search budget, in order: planned calls first, then the wider counts.
    let budget = MAX_LIVE_CALLS - live;
    const calls = [...planned, ...widen(planned, facts, seen)].filter((c) => !tools.LIVE.has(c.tool) || budget-- > 0);
    live = MAX_LIVE_CALLS - Math.max(budget, 0);
    if (!calls.length) break;
    const ids = calls.map((c, i) => `r${round}c${i + 1}`);
    calls.forEach((c, i) => onEvent({ type: "tool", id: ids[i], tool: c.tool, label: preview(c), status: "running" }));
    const results = await Promise.all(calls.map(async (c, i) => {
      const r = await tools.runTool(c, { callApi });
      onEvent({ type: "tool", id: ids[i], tool: c.tool, label: r.label, status: r.error ? "error" : "done", result: clip(r.text, 300) });
      return { id: ids[i], ...r };
    }));
    facts.push(...results);
    // A round that only searched the catalogue (names of categories / cities) is never the last one:
    // the counts come next, whatever the planner said.
    const onlyCatalogue = calls.every((c) => c.tool === "find_categories" || c.tool === "find_cities");
    if ((plan.json?.done === true && !onlyCatalogue) || round === MAX_ROUNDS) break;
  }
  return { facts, usage, rounds, notes };
}

/**
 * An exact category can be a small slice of what the lead means ("Caterers- Wedding & Events" 11, but
 * every "cater…" category 140). For each count of an exact category with no wider count planned, add
 * one over every category containing the word root (the root of the words the planner searched with,
 * when find_categories found that category; else of the category name). Companies only: for job
 * titles a root like "manag" would be far too wide.
 */
function widen(calls, facts, seen) {
  const extra = [];
  const searched = facts.filter((f) => f.tool === "find_categories" && Array.isArray(f.data));
  for (const c of calls) {
    const a = c.args || {};
    if (c.tool !== "count" || a.kind === "people" || !a.category || a.keyword) continue;
    const from = searched.find((f) => f.data.some((d) => d.name === a.category));
    const r = tools.root(from?.args?.query, "words") || tools.root(a.category);
    if (!r) continue;
    const wide = { tool: "count", args: { ...a, category: "", keyword: r } };
    const k = `${wide.tool}:${JSON.stringify(wide.args)}`;
    // Already planned: a count over the same root ("cater" / "caterer") for the same place.
    const place = (x) => { const f = tools.cleanFilters(x); return `${f.code}|${f.state}|${f.city}`; };
    const planned = calls.some((x) => {
      const kw = String(x.args?.keyword || "").toLowerCase();
      return x.tool === "count" && kw && (kw.startsWith(r) || r.startsWith(kw)) && place(x.args) === place(a);
    });
    if (planned || seen.has(k)) continue;
    seen.add(k);
    extra.push(wide);
  }
  return extra;
}

/** A short label for a call before it has run. */
function preview(c) {
  const a = c.args || {};
  if (c.tool === "count" || c.tool === "sample") return `${c.tool === "sample" ? "sample: " : ""}${tools.labelOf(tools.cleanFilters(a))}`;
  if (c.tool === "find_categories") return `${a.kind === "people" ? "job titles" : "industries"} like "${clip(a.query, 40)}"`;
  if (c.tool === "find_cities") return `cities${a.query ? ` like "${clip(a.query, 40)}"` : ""} (${clip(a.country, 30) || "India"})`;
  if (c.tool === "country_profile") return `${clip(a.country, 30) || "India"} profile`;
  return "Database overview";
}

/** Facts to remember for the next turns: the newest per label, at most 24. */
function remember(old, fresh) {
  const byLabel = new Map();
  for (const f of [...(Array.isArray(old) ? old : []), ...fresh]) {
    if (!f || f.error || !f.text) continue;
    byLabel.delete(f.label);
    byLabel.set(f.label, { label: f.label, text: f.text, source: f.source, exact: Boolean(f.exact), tool: f.tool, at: f.at || new Date().toISOString() });
  }
  return [...byLabel.values()].slice(-24);
}

module.exports = { lookUp, remember, preview, widen, MAX_ROUNDS, MAX_LIVE_CALLS };
