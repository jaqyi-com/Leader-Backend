"use strict";
// Headline totals for server-side text ("47M people and 4.4M companies"): the Claude connector's
// instructions and the default feature descriptions. Same source and rounding as the website
// (frontend/src/siteStats.js): the "totals" in frontend/src/countries.json, made by the count job.
// Refresh the file and deploy; never type these numbers by hand.
const { totals = {} } = require("../../frontend/src/countries.json");

const PEOPLE_TOTAL = totals.people || 0;
const COMPANIES_TOTAL = totals.companies || 0;

// Rounded down so we never claim more than we have: 47,038,022 → "47", 4,416,248 → "4.4".
const down = (n, unit) => (Math.floor((n / unit) * 10) / 10).toFixed(1).replace(/\.0$/, "");

module.exports = {
  PEOPLE_TOTAL,
  COMPANIES_TOTAL,
  PEOPLE_M: `${down(PEOPLE_TOTAL, 1e6)}M`,
  COMPANIES_M: `${down(COMPANIES_TOTAL, 1e6)}M`,
};
