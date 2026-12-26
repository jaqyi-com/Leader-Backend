// Headline numbers for the public pages ("47M+ people"), index.html and the SEO tags.
// They come from the built-in country counts (countries.json "totals": every row of final.people /
// final.companies), made by the count job (src/counts/countryCounts.js). Refresh them with
//   node scripts/refresh_counts.js --only countries --files
// and deploy. Never type these numbers by hand.
import COUNTS from "./countries.json" with { type: "json" };

const T = COUNTS.totals || {};
export const PEOPLE_TOTAL = T.people || 0;
export const COMPANIES_TOTAL = T.companies || 0;

// Rounded down so the site never claims more than we have: 47,038,022 → "47".
const down = (n, unit) => (Math.floor((n / unit) * 10) / 10).toFixed(1).replace(/\.0$/, "");
/** "47M" */
export const PEOPLE_M = `${down(PEOPLE_TOTAL, 1e6)}M`;
/** "47 million" */
export const PEOPLE_MILLION = `${down(PEOPLE_TOTAL, 1e6)} million`;
/** "47,038,022" — exact count with thousands separators */
export const PEOPLE_EXACT = PEOPLE_TOTAL.toLocaleString("en-US");
/** "4.4M" */
export const COMPANIES_M = `${down(COMPANIES_TOTAL, 1e6)}M`;
