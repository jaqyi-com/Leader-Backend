"use strict";
// ============================================================
// SALES ASSISTANT — GROUNDING CHECK
// ============================================================
// After the answer is written, every number in it (coaching message, WhatsApp replies, follow-up) must
// come from somewhere we trust: the facts looked up this turn or earlier, the playbook (prices,
// sample size…), the live-numbers block, or the lead's / salesperson's own words. A number that
// matches nothing is "unsupported": the writer gets one chance to fix it, then the salesperson is
// warned. Small numbers (under 100: "2 days", "3 options") are not checked, except percentages
// ("25% off" must be in the playbook).
// ============================================================

const UNIT = { k: 1e3, thousand: 1e3, l: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5, m: 1e6, mn: 1e6, million: 1e6, cr: 1e7, crore: 1e7, crores: 1e7, b: 1e9, bn: 1e9, billion: 1e9 };
const MIN_CHECKED = 100;

// "89,89,343"  "1,190,048"  "10,000+"  "89.8L"  "13 lakh"  "45.4M"  "1.2 million"  "₹999"  "25%"
const NUM_RE = /(?<![\w.])(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)(\s?(?:k|l|lac|lacs|lakh|lakhs|m|mn|million|cr|crore|crores|b|bn|billion|thousand)\b)?(\+)?(\s?%)?/gi;

/** Every number in a text: { raw, value, plus, unit }. */
function numbersIn(text) {
  const out = [];
  for (const m of String(text || "").matchAll(NUM_RE)) {
    const digits = m[1].replace(/,/g, "");
    let value = Number(digits);
    if (!Number.isFinite(value)) continue;
    const unit = (m[2] || "").trim().toLowerCase();
    if (unit) value *= UNIT[unit] || 1;
    // Years, times and phone numbers are not counts.
    if (!unit && /^(19|20)\d{2}$/.test(digits)) continue;
    if (!unit && digits.length >= 10 && !m[1].includes(",")) continue;
    const pct = Boolean(m[4]);
    out.push({ raw: m[0].trim(), value: pct ? value : Math.round(value), plus: Boolean(m[3]), pct, unit: Boolean(unit), rounded: !pct && (Boolean(unit) || /0{2,}$/.test(digits)) });
  }
  return out;
}

/** Is n backed by one of the trusted values? Rounded forms ("89 lakh", "10,000+", "1.2M") are allowed. */
function supported(n, trusted) {
  if (n.pct) return trusted.includes(n.value);   // a percentage (discount, share) must appear as written
  if (n.value < MIN_CHECKED) return true;
  for (const t of trusted) {
    if (!t) continue;
    if (n.value === t) return true;
    const diff = Math.abs(n.value - t) / t;
    if (n.rounded && diff <= 0.06) return true;                 // "89.8 lakh" for 89,89,343; "45M" for 45,460,624
    if (n.plus && n.value <= t && n.value >= t * 0.5) return true; // "10,000+" when there are 12,345
    if (!n.rounded && diff <= 0.001) return true;
  }
  return false;
}

/**
 * @param {object} answer   cleanAnswer() output
 * @param {string[]} sources texts whose numbers are trusted
 * @returns {string[]} the unsupported numbers as written ("43.9M", "50,000")
 */
function check(answer, sources) {
  const trusted = [...new Set(sources.flatMap((s) => numbersIn(s).map((n) => n.value)))];
  const texts = [answer.message, ...(answer.replies || []).map((r) => r.text), answer.follow_up?.text];
  const bad = [];
  for (const t of texts) {
    for (const n of numbersIn(t)) {
      if (!supported(n, trusted) && !bad.includes(n.raw)) bad.push(n.raw);
    }
  }
  return bad;
}

module.exports = { check, numbersIn, supported };
