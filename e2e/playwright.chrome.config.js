// Same as playwright.config.js, but uses the installed Google Chrome instead of Playwright's bundled
// Chromium (handy when the browser download is missing): npx playwright test -c e2e/playwright.chrome.config.js
const base = require("./playwright.config.js");
module.exports = { ...base, projects: base.projects.map((p) => ({ ...p, use: { ...p.use, channel: "chrome" } })) };
