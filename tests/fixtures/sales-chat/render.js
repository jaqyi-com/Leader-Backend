// Renders made-up WhatsApp-style chats to PNG for the sales assistant tests and manual checks.
// All names and messages are fictional. Run: node tests/fixtures/sales-chat/render.js
const path = require("node:path");
const { chromium } = require("@playwright/test");

const CHATS = {
  "chat-hinglish-caterers": {
    name: "Rohit Event Co.",
    msgs: [
      ["lead", "Hi! I saw your ad on Instagram. Mujhe Pune ke wedding caterers ka data chahiye", "10:02 am"],
      ["lead", "Mobile number ke saath. Kitne milenge?", "10:02 am"],
      ["us", "Hi Rohit! Thanks for messaging Doott 🙂 Aap kis kaam ke liye data use karoge?", "10:15 am"],
      ["lead", "Main tent aur decoration ka kaam karta hu, caterers ko apni service offer karni hai", "10:21 am"],
      ["lead", "Price kya hai? Aur data genuine hai ya fake numbers?", "10:22 am"],
    ],
  },
  "not-a-chat": { image: true },
};

function html(chat) {
  if (chat.image) {
    return `<body style="margin:0;width:540px;height:960px;background:linear-gradient(135deg,#88c,#cc8);display:flex;align-items:center;justify-content:center;font:48px sans-serif;color:#fff">🌄 Holiday photo</body>`;
  }
  const bubbles = chat.msgs.map(([from, text, time]) => `
    <div style="display:flex;justify-content:${from === "us" ? "flex-end" : "flex-start"};margin:6px 10px">
      <div style="max-width:75%;background:${from === "us" ? "#d9fdd3" : "#fff"};border-radius:8px;padding:6px 9px 4px;box-shadow:0 1px .5px rgba(0,0,0,.13);font:15px/1.35 -apple-system,Segoe UI,Roboto,sans-serif;color:#111">
        ${text}<div style="text-align:right;font-size:11px;color:#667781;margin-top:2px">${time}${from === "us" ? " ✓✓" : ""}</div>
      </div></div>`).join("");
  return `<body style="margin:0;width:540px;min-height:960px;background:#efeae2;font-family:sans-serif">
    <div style="background:#008069;color:#fff;padding:14px 14px;display:flex;align-items:center;gap:12px">
      <div style="width:38px;height:38px;border-radius:50%;background:#cfd8dc"></div>
      <div><div style="font-weight:600;font-size:17px">${chat.name}</div><div style="font-size:12px;opacity:.85">online</div></div>
    </div>
    <div style="text-align:center;margin:10px"><span style="background:#fff;border-radius:6px;padding:3px 10px;font-size:12px;color:#54656f">TODAY</span></div>
    ${bubbles}</body>`;
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || "chrome" });
  const page = await browser.newPage({ viewport: { width: 540, height: 960 } });
  for (const [name, chat] of Object.entries(CHATS)) {
    await page.setContent(html(chat));
    await page.screenshot({ path: path.join(__dirname, `${name}.png`) });
  }
  await browser.close();
  console.log("rendered", Object.keys(CHATS).length, "images");
})();
