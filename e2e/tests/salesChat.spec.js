// @ts-check
// Sales assistant page (chat.doott.jaqyi.com → frontend/sales-chat.html), a Claude-style chat.
// The API is mocked with page.route, so this checks the page itself: sign-in, the sales-team check,
// sending screenshots and text, the live progress, coaching + reply cards, copy / WhatsApp, saved
// chats in the sidebar, reopening a chat by URL, the case file, delete, errors and the phone layout.
const { test, expect } = require("@playwright/test");
const path = require("path");

const SHOT = path.join(__dirname, "..", "..", "tests", "fixtures", "sales-chat", "chat-hinglish-caterers.png");
const TID = "6a9abb87437d50a400816899";

const STATE = {
  lead: { name: "Rohit", business: "Rohit Event Co.", city: "Pune", country: "India", language: "hinglish", phone: "919876543210" },
  transcript: [
    { from: "lead", text: "Mujhe Pune ke wedding caterers ka data chahiye", time: "10:02 am" },
    { from: "us", text: "Aap kis kaam ke liye data use karoge?", time: "10:15 am" },
  ],
  last_from: "lead", summary: "Tent house owner wants Pune wedding caterers.", intent: "caterers Pune",
  stage: "asking_questions", temperature: "hot", objections: ["price"], open_questions: ["Price kya hai?"], waiting: "",
};
const CHECKS = [{
  kind: "companies", terms: ["wedding caterers"], city: "Pune", country: "India", countryLabel: "India", contact: "mobile",
  categories: [{ name: "Caterers- Wedding & Events", count: 1024 }], cityCard: { name: "Pune", state: "Maharashtra", count: 6365 },
  searches: [{ label: "Caterers- Wedding & Events · Pune · valid mobile · India", total: 11, exact: true }],
}];
const THREAD = { id: TID, title: "Rohit · Rohit Event Co.", state: STATE, checks: CHECKS, created_at: "2026-12-23T10:00:00Z", updated_at: "2026-12-23T10:01:00Z" };
const userMsg = (id, text, images = 0) => ({ id, role: "user", text, images, data: {}, created_at: "2026-12-23T10:00:00Z" });
const assistantMsg = (id, text, replies, extra = {}) => ({
  id, role: "assistant", text, images: 0, created_at: "2026-12-23T10:00:01Z",
  data: {
    replies, next_step: "Send the join link if he agrees.", follow_up: { after: "after 24 hours", text: "Hi Rohit, Pune caterers ki list ready hai." },
    warnings: ["Our first message said 'verified contacts': do not repeat it."], facts_used: ["11 (data check, live)"],
    suggestions: ["Make it shorter", "He wants a sample"], checks: CHECKS, model: "gemini-3.8-flash",
    usage: { input_tokens: 5000, output_tokens: 900, cost_usd: 0.004 }, ms: 9000, ...extra,
  },
});
const FIRST = [
  userMsg("m1", "Came from the caterers ad", 1),
  assistantMsg("m2", "He wants *Pune wedding caterers* and asked the price. Give the real count.", [
    { label: "Recommended", text: "Doott ka lifetime access *₹179* hai. Pune me 11 wedding caterers valid mobile ke saath hain." },
    { label: "Shorter", text: "₹179 lifetime. Pune: 11 caterers." },
    { label: "Push to buy", text: "Abhi join karo: https://doott.jaqyi.com/join" },
  ]),
];
const SECOND = [
  userMsg("m3", "Make it shorter"),
  assistantMsg("m4", "Here is a shorter one.", [{ label: "Shorter", text: "₹179 lifetime, Pune me 11 caterers." }], { suggestions: [] }),
];

/** Mock the API. Returns what the page sent, and a gate to hold the next /chat answer. */
async function mockApi(page, { allowed = true, chatError = null } = {}) {
  const seen = { chats: [], deleted: [], renamed: [] };
  let threads = [];
  let messages = [];
  let gate = null;
  // Record every FormData the page sends (Chrome's interception drops the bytes of picked files).
  await page.addInitScript(() => {
    window.__sentForms = [];
    const orig = window.fetch;
    window.fetch = (input, init) => {
      if (init?.body instanceof FormData) {
        window.__sentForms.push(Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, v instanceof File ? { name: v.name, type: v.type, size: v.size } : v])));
      }
      return orig(input, init);
    };
  });
  // Opening /c/<id> directly: the dev server would serve the main app, production serves this page.
  await page.route(/\/c\/[0-9a-f]{24}$/, async (route) => {
    if (route.request().resourceType() !== "document") return route.continue();
    const r = await route.fetch({ url: new URL("/sales-chat.html", route.request().url()).toString() });
    await route.fulfill({ response: r });
  });
  await page.route("**/api/auth/login", async (route) => {
    const b = route.request().postDataJSON();
    await route.fulfill(b.password === "right-password" ? { json: { token: "tok-123", user: { email: b.email } } } : { status: 401, json: { error: "Invalid email or password." } });
  });
  await page.route("**/api/sales-chat/register", async (route) => {
    const b = route.request().postDataJSON();
    seen.register = b;
    await route.fulfill(b.inviteCode === "right-code"
      ? { status: 201, json: { token: "tok-new", user: { email: b.email }, joined_existing: false } }
      : { status: 403, json: { error: "Wrong registration password. Ask the admin for it.", code: "INVALID_INVITE_CODE" } });
  });
  await page.route("**/api/sales-chat/me", (route) => route.fulfill({
    json: { email: "seller@example.test", allowed, ai: { provider: "gemini", model: "gemini-3.8-flash", configured: true }, limits: { per_hour: 60, per_day_team: 400, max_images: 8 } },
  }));
  await page.route(/\/api\/sales-chat\/threads(\/[0-9a-f]+)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const id = (new URL(req.url()).pathname.match(/threads\/([0-9a-f]+)/) || [])[1];
    if (!id) return route.fulfill({ json: { threads } });
    if (req.method() === "DELETE") { seen.deleted.push(id); threads = threads.filter((t) => t.id !== id); return route.fulfill({ json: { ok: true } }); }
    if (req.method() === "PATCH") { seen.renamed.push(req.postDataJSON().title); return route.fulfill({ json: { ok: true } }); }
    if (id !== TID) return route.fulfill({ status: 404, json: { error: "Chat not found." } });
    return route.fulfill({ json: { thread: THREAD, messages } });
  });
  await page.route("**/api/sales-chat/chat", async (route) => {
    seen.chats.push({ auth: route.request().headers().authorization });
    if (gate) await gate.promise;
    if (chatError) {
      return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "stage", stage: "thinking" })}\n${JSON.stringify({ type: "error", ...chatError })}\n` });
    }
    const turn = messages.length ? SECOND : FIRST;
    messages = [...messages, ...turn];
    threads = [{ id: TID, title: THREAD.title, lead: STATE.lead, stage: STATE.stage, temperature: STATE.temperature, updated_at: THREAD.updated_at }];
    const lines = [{ type: "stage", stage: "reading" }, { type: "stage", stage: "checking" }, { type: "stage", stage: "writing" }, { type: "done", thread: THREAD, messages: turn }];
    return route.fulfill({ contentType: "application/x-ndjson", body: lines.map((l) => JSON.stringify(l)).join("\n") + "\n" });
  });
  return {
    seen,
    hold() { let release; const promise = new Promise((r) => { release = r; }); gate = { promise, release }; return () => { gate = null; release(); }; },
    preload() { messages = [...FIRST]; threads = [{ id: TID, title: THREAD.title, lead: STATE.lead, stage: STATE.stage, temperature: STATE.temperature, updated_at: THREAD.updated_at }]; },
  };
}

async function signIn(page, password = "right-password") {
  await page.goto("/sales-chat.html");
  await page.getByLabel("Doott email").fill("seller@example.test");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("send screenshots, get coaching and replies, copy, follow up, case file", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const api = await mockApi(page);

  await signIn(page, "wrong");
  await expect(page.getByRole("alert")).toHaveText("Invalid email or password.");
  await page.getByLabel("Password").fill("right-password");
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page.getByRole("heading", { name: "Which lead are we working on?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await expect(page.getByText("Your chats with leads will appear here.")).toBeVisible();

  await page.getByTestId("file-input").setInputFiles(SHOT);
  await expect(page.getByAltText("Screenshot 1")).toBeVisible();
  await page.getByLabel("Message").fill("Came from the caterers ad");
  await page.getByLabel("Reply language").selectOption("hinglish");
  await page.getByLabel("Goal").selectOption("close");

  // While the server works: the message shows at once, with the live step.
  const release = api.hold();
  await page.getByLabel("Message").press("Enter");
  await expect(page.getByText("Reading the screenshots…")).toBeVisible();
  await expect(page.getByLabel("Message")).toHaveValue("");
  release();

  // The answer.
  await expect(page.getByText("Pune wedding caterers", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/c/${TID}$`));
  await expect(page.getByTestId("chat-title")).toHaveText("Rohit · Rohit Event Co.");
  await expect(page.getByTestId("thread-item")).toHaveCount(1);
  await expect(page.getByTestId("reply-text")).toHaveCount(3);
  await expect(page.getByText("Our first message said 'verified contacts': do not repeat it.")).toBeVisible();
  const sent = await page.evaluate(() => window.__sentForms);
  expect(sent[0]).toEqual({
    images: { name: "chat-hinglish-caterers.png", type: "image/png", size: 41847 },
    text: "Came from the caterers ad", language: "hinglish", goal: "close",
  });
  expect(api.seen.chats[0].auth).toBe("Bearer tok-123");

  // Copy the recommended reply; open it in WhatsApp with the lead's number.
  await page.getByRole("button", { name: "Copy", exact: true }).first().click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FIRST[1].data.replies[0].text);
  await expect(page.getByRole("link", { name: "WhatsApp" }).first()).toHaveAttribute("href",
    `https://wa.me/919876543210?text=${encodeURIComponent(FIRST[1].data.replies[0].text)}`);

  // Details: next step, follow-up, data.
  await page.getByRole("button", { name: /Next step, follow-up and data/ }).click();
  await expect(page.getByText("Caterers- Wedding & Events · Pune · valid mobile · India: 11")).toBeVisible();
  await expect(page.getByText("Hi Rohit, Pune caterers ki list ready hai.")).toBeVisible();

  // A suggestion chip sends a follow-up turn in the same chat.
  await page.getByRole("button", { name: "Make it shorter" }).click();
  await expect(page.getByText("₹179 lifetime, Pune me 11 caterers.")).toBeVisible();
  const forms = await page.evaluate(() => window.__sentForms);
  expect(forms[1]).toEqual({ thread_id: TID, text: "Make it shorter", language: "hinglish", goal: "close" });
  await expect(page.getByTestId("assistant-message")).toHaveCount(2);

  // The case file shows what the assistant knows about the lead.
  await page.getByRole("button", { name: "Case file" }).click();
  const panel = page.getByRole("complementary", { name: "Case file" });
  await expect(panel.getByText("Aap kis kaam ke liye data use karoge?")).toBeVisible();
  await expect(panel.getByText("Price kya hai?")).toBeVisible();
  await expect(panel.getByText("+919876543210", { exact: false })).toBeVisible();
  await panel.getByRole("button", { name: "Close case file" }).click();

  // Rename the chat.
  await page.getByTestId("chat-title").click();
  await page.getByLabel("Chat title").fill("Rohit caterers");
  await page.getByLabel("Chat title").press("Enter");
  await expect(page.getByTestId("chat-title")).toHaveText("Rohit caterers");
  expect(api.seen.renamed).toEqual(["Rohit caterers"]);

  // New chat clears the screen.
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Which lead are we working on?" })).toBeVisible();
});

test("a saved chat opens from its link and can be deleted", async ({ page }) => {
  const api = await mockApi(page);
  api.preload();
  await signIn(page);
  await page.goto(`/c/${TID}`);
  await expect(page.getByTestId("chat-title")).toHaveText("Rohit · Rohit Event Co.");
  await expect(page.getByText("Came from the caterers ad")).toBeVisible();
  await expect(page.getByText("1 screenshot", { exact: true })).toBeVisible();
  await expect(page.getByTestId("reply-text")).toHaveCount(3);

  await page.getByRole("button", { name: `Delete ${THREAD.title}` }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByTestId("thread-item")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Which lead are we working on?" })).toBeVisible();
  expect(api.seen.deleted).toEqual([TID]);
});

test("create an account with the registration password", async ({ page }) => {
  const api = await mockApi(page);
  await page.goto("/sales-chat.html");
  await page.getByRole("tab", { name: "Create account" }).click();

  // Wrong registration password: the form comes back to the first step with the error.
  await page.getByLabel("Registration password").fill("wrong-code");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Full name").fill("Priya Sales");
  await page.getByLabel("Email").fill("priya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Str0ng!pass");
  await expect(page.getByText("Strong password")).toBeVisible();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert")).toHaveText("Wrong registration password. Ask the admin for it.");
  await expect(page.getByLabel("Registration password")).toHaveValue("");

  // Right one: the details are kept, the account is created and the chat opens.
  await page.getByLabel("Registration password").fill("right-code");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByLabel("Email")).toHaveValue("priya@example.test");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Which lead are we working on?" })).toBeVisible();
  expect(api.seen.register).toEqual({ name: "Priya Sales", email: "priya@example.test", password: "Str0ng!pass", inviteCode: "right-code" });
  expect(await page.evaluate(() => localStorage.getItem("doott_sales_token"))).toBe("tok-new");
});

test("users outside the sales team see a clear message", async ({ page }) => {
  await mockApi(page, { allowed: false });
  await signIn(page);
  await expect(page.getByText("This tool is only for the Doott sales team.")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Doott email")).toBeVisible();
});

test("AI errors are shown and the message is kept for another try", async ({ page }) => {
  await mockApi(page, { chatError: { error: "AI credits are used up. Ask the admin to top up the OpenRouter account.", code: "LLM_NO_CREDIT" } });
  await signIn(page);
  await page.getByLabel("Message").fill("Lead asked: is this B2B or B2C?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("alert")).toContainText("AI credits are used up");
  await expect(page.getByLabel("Message")).toHaveValue("Lead asked: is this B2B or B2C?");
});

test("fits a phone screen; the chat list opens from the menu", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const api = await mockApi(page);
  await signIn(page);
  await page.getByTestId("file-input").setInputFiles(SHOT);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("reply-text")).toHaveCount(3);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByRole("button", { name: "New chat" })).not.toBeInViewport();
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("button", { name: "New chat" })).toBeInViewport();
  await expect(page.getByTestId("thread-item")).toHaveCount(1);
  expect(api.seen.chats).toHaveLength(1);
});
