"use strict";
// ============================================================
// PEOPLE / COMPANIES PER COUNTRY  → explorer counts key "countries"
// ============================================================
// Each number is what selecting that country returns: the same rules as the search
// (src/utils/countries.js) — India / USA by address plus the phone country, every other country by
// the phone country unless the address says India / USA. Codes that are usually mis-parsed numbers
// (SUSPECT_CODES) are left out.
// The full scan of final.people (~45M rows) is split into block ranges so each piece fits in one
// API call (src/counts/job.js); the pieces are simply added up.
// "*" counts every row (with or without a country): the site's headline totals ("45.4M people").
// The same scan also counts contact quality per country ("CODE|metric" keys, e.g. "US|email_ok"), with
// the same rules as the search filters, so "how many USA people have a deliverable email" has an
// exact answer (the live search stops counting at 10,000):
//   email     has an email            (f_has_email=true)
//   email_ok  deliverable email       (f_email_status=deliverable)
//   phone     has a phone             (f_has_phone=true)
//   mobile    valid mobile number     (f_phone_status=mobile)
//   linkedin  LinkedIn URL            (people)
//   website   has a website           (companies; no website = companies − website)
// ============================================================

const { peopleCountryWhere, companiesCountryWhere, countryName, SUSPECT_CODES } = require("../utils/countries");
const { blockRange } = require("./cards");

const RULES = { people: peopleCountryWhere, companies: companiesCountryWhere };

const filled = (col) => `("${col}" IS NOT NULL AND "${col}" <> '' AND "${col}" <> '{}')`;
const EMAIL_OK = `"email_status" IN ('deliverable', 'valid')`;
const MOBILE = `("phone_status" = 'valid' AND "phone_line_type" IN ('mobile', 'fixed_or_mobile'))`;
const QUALITY = {
  people: { email: filled("emails"), email_ok: EMAIL_OK, phone: filled("phones"), mobile: MOBILE, linkedin: filled("linked_url") },
  companies: { email: filled("emails"), email_ok: EMAIL_OK, phone: `(${filled("phone")} OR ${filled("phones")})`, mobile: MOBILE, website: filled("website") },
};
const METRICS = [...new Set(Object.values(QUALITY).flatMap(Object.keys))];

/** Counts per country code for block range [from, to) of a table: { CODE: n, "CODE|metric": n }. */
async function countRange(db, kind, from, to) {
  const where = RULES[kind];
  const quality = Object.entries(QUALITY[kind])
    .map(([m, cond]) => `count(*) FILTER (WHERE ${cond})::bigint AS q_${m}`).join(", ");
  const { rows } = await db.query(`
    SELECT COALESCE((${where("US")}), false) AS is_us, COALESCE((${where("IN")}), false) AS is_in,
           phone_country, count(*)::bigint AS n, ${quality}
      FROM final.${kind} WHERE ${blockRange(from, to)} GROUP BY 1, 2, 3`);
  const counts = {};
  const add = (code, r) => {
    counts[code] = (counts[code] || 0) + Number(r.n);
    for (const m of Object.keys(QUALITY[kind])) {
      const v = Number(r[`q_${m}`]);
      if (v) counts[`${code}|${m}`] = (counts[`${code}|${m}`] || 0) + v;
    }
  };
  for (const r of rows) {
    add("*", r);
    if (r.is_us) add("US", r);
    if (r.is_in) add("IN", r);
    // Other countries: the phone country, unless the address already says India or the USA.
    if (!r.is_us && !r.is_in && r.phone_country && r.phone_country !== "US" && r.phone_country !== "IN") add(r.phone_country, r);
  }
  return counts;
}

/** { metric: n } for one code from a counts map (only the metrics this table has). */
function qualityOf(counts, code, kind) {
  return Object.fromEntries(Object.keys(QUALITY[kind]).map((m) => [m, counts[`${code}|${m}`] || 0]));
}

/** Add one range's counts into a running total (both { CODE: n }). */
function addCounts(total, part) {
  for (const [k, v] of Object.entries(part)) total[k] = (total[k] || 0) + v;
  return total;
}

/** The "countries" document from the people and companies totals. */
function assemble(people, companies) {
  const codes = new Set([...Object.keys(people), ...Object.keys(companies)]);
  const countries = [...codes]
    .filter((code) => /^[A-Z]{2}$/.test(code) && !SUSPECT_CODES.has(code) && countryName(code))
    .map((code) => ({ code, name: countryName(code), people: people[code] || 0, companies: companies[code] || 0 }))
    .sort((a, b) => (b.people + b.companies) - (a.people + a.companies) || a.name.localeCompare(b.name));
  const totals = { people: people["*"] || 0, companies: companies["*"] || 0 };
  // Contact quality per country (and "*" = all rows), kept apart so the country list stays small.
  const quality = {};
  for (const code of ["*", ...countries.map((c) => c.code)]) {
    quality[code] = { people: qualityOf(people, code, "people"), companies: qualityOf(companies, code, "companies") };
  }
  return { generatedAt: new Date().toISOString(), totals, countries, quality };
}

module.exports = { countRange, addCounts, assemble, QUALITY, METRICS };
