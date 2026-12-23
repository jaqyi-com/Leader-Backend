// API calls for the sales assistant. The page is served on chat.doott.jaqyi.com and the API is on the
// same origin (/api → Doott backend), so no base URL is needed; in development Vite proxies /api.

const TOKEN_KEY = "doott_sales_token";

export const getToken = () => localStorage.getItem(TOKEN_KEY) || "";
export const setToken = (t) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call(method, path, { body, form, timeoutMs = 300000 } = {}) {
  const headers = { "x-sales-device": deviceId() };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: form || (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ApiError(err?.name === "TimeoutError" ? "This is taking too long. Please try again." : "No connection to the server. Check your internet.", 0);
  }
  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  if (res.status === 401) setToken("");
  if (!res.ok) throw new ApiError(json?.error || `Error ${res.status}`, res.status, json?.code);
  return json;
}

export const unlock = (password) => call("POST", "/sales-chat/unlock", { body: { password }, timeoutMs: 30000 });

/** A random id for this browser: usage limits count per device (the whole team shares one account). */
export function deviceId() {
  let id = localStorage.getItem("doott_sales_device");
  if (!id) {
    id = (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`).replace(/[^\w-]/g, "");
    localStorage.setItem("doott_sales_device", id);
  }
  return id;
}
export const me = () => call("GET", "/sales-chat/me", { timeoutMs: 30000 });
export const threads = (q = "") => call("GET", `/sales-chat/threads${q ? `?q=${encodeURIComponent(q)}` : ""}`, { timeoutMs: 30000 });
export const thread = (id) => call("GET", `/sales-chat/threads/${encodeURIComponent(id)}`, { timeoutMs: 30000 });
export const renameThread = (id, title) => call("PATCH", `/sales-chat/threads/${encodeURIComponent(id)}`, { body: { title }, timeoutMs: 30000 });
export const deleteThread = (id) => call("DELETE", `/sales-chat/threads/${encodeURIComponent(id)}`, { timeoutMs: 30000 });

/**
 * Send one turn (text and/or screenshots). The server streams one JSON object per line:
 * {type:"stage", stage} and {type:"tool", id, tool, label, status, result} while it works, then
 * {type:"done", thread, messages} or {type:"error"}. onProgress(event) gets each stage / tool event;
 * resolves with the "done" event.
 */
export async function chat(form, onProgress, timeoutMs = 300000) {
  const headers = { "x-sales-device": deviceId() };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch("/api/sales-chat/chat", { method: "POST", headers, body: form, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new ApiError(err?.name === "TimeoutError" ? "This is taking too long. Please try again." : "No connection to the server. Check your internet.", 0);
  }
  if (!res.ok) {
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    if (res.status === 401) setToken("");
    throw new ApiError(json?.error || `Error ${res.status}`, res.status, json?.code);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const handle = (line) => {
    if (!line.trim()) return null;
    let ev;
    try { ev = JSON.parse(line); } catch { return null; }
    if (ev.type === "stage" || ev.type === "tool") { onProgress?.(ev); return null; }
    if (ev.type === "error") throw new ApiError(ev.error || "Something went wrong.", 502, ev.code);
    if (ev.type === "done") return ev;
    return null;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buf += decoder.decode(value || new Uint8Array(), { stream: !done });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const out = handle(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (out) return out;
      }
      if (done) break;
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(err?.name === "TimeoutError" ? "This is taking too long. Please try again." : "The connection dropped. Please try again.", 0);
  }
  const out = handle(buf);
  if (out) return out;
  throw new ApiError("The answer was cut off. Please try again.", 0);
}

/** WhatsApp link that opens a chat with the lead with the text typed in (the salesperson still presses send). */
export const whatsappLink = (phone, text) =>
  `https://wa.me/${String(phone || "").replace(/\D/g, "")}?text=${encodeURIComponent(text || "")}`;

/**
 * Make big screenshots smaller before upload (phones take 1–4 MB PNGs): at most 1080 px wide, JPEG.
 * Small files and formats the browser can't draw (HEIC on most browsers) are sent unchanged.
 */
export async function shrinkImage(file) {
  if (file.size < 700 * 1024 || !/^image\/(png|jpeg|webp)$/.test(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1080 / bitmap.width);
    if (scale === 1 && file.size < 1.5 * 1024 * 1024) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

/** Copy text; falls back to a hidden textarea where the Clipboard API is not allowed. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}
