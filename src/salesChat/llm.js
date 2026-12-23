"use strict";
// Gemini for the sales assistant, through either
//   • Google's Gemini API directly (GEMINI_API_KEY), or
//   • OpenRouter (SALES_CHAT_OPENROUTER_KEY / OPENROUTER_API_KEY, or OPENAI_API_KEY when OPENAI_BASE_URL is OpenRouter).
// One function: generateJson({ system, text, images }) → { json, model, usage }. The prompt asks for JSON;
// the reply is parsed leniently (code fences, text around the object). On a failed or unparsable answer the
// next model in the list is tried.

// Fast models get a short timeout so a hung call moves on to the next model quickly; the last model
// in the list (the slow, reliable fallback) gets the long one.
const TIMEOUT_MS = Number(process.env.SALES_CHAT_LLM_TIMEOUT_MS || 90_000);
const FAST_TIMEOUT_MS = Number(process.env.SALES_CHAT_FAST_TIMEOUT_MS || 35_000);
// Gemini 3.x "thinks" before answering. Reading a chat and writing a short reply needs little of it:
// "low" is faster and cheaper. "default" leaves the model's own setting.
const BUSY_RETRY_MS = Number(process.env.SALES_CHAT_BUSY_RETRY_MS ?? 1500);
const THINKING = () => (process.env.SALES_CHAT_THINKING || "low").toLowerCase();

function config() {
  const geminiKey = process.env.GEMINI_API_KEY || "";
  const openaiBase = process.env.OPENAI_BASE_URL || "";
  const provider = (process.env.SALES_CHAT_PROVIDER || (geminiKey ? "gemini" : "openrouter")).toLowerCase();
  const extra = (process.env.SALES_CHAT_FALLBACK_MODEL || "").split(",").map((m) => m.trim()).filter(Boolean);
  if (provider === "gemini") {
    return {
      provider,
      key: geminiKey,
      url: (process.env.GEMINI_API_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, ""),
      // Flash-lite first: it answers in a second or two and writes good WhatsApp replies; the bigger Flash
      // models were often busy (503) or over quota (429) in testing (2026-12-23), so they are fallbacks.
      models: [process.env.SALES_CHAT_MODEL || "gemini-3.5-flash-lite", ...(extra.length ? extra : ["gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-3.5-flash"])],
      fastModel: process.env.SALES_CHAT_FAST_MODEL || "gemini-3.5-flash-lite",
    };
  }
  const viaOpenAiVars = /openrouter\.ai/i.test(openaiBase);
  return {
    provider: "openrouter",
    key: process.env.SALES_CHAT_OPENROUTER_KEY || process.env.OPENROUTER_API_KEY || (viaOpenAiVars ? process.env.OPENAI_API_KEY : "") || "",
    url: (process.env.SALES_CHAT_OPENROUTER_URL || (viaOpenAiVars ? openaiBase : "") || "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
    models: [process.env.SALES_CHAT_MODEL || "google/gemini-3.8-flash", ...(extra.length ? extra : ["google/gemini-3.7-flash"])],
    fastModel: process.env.SALES_CHAT_FAST_MODEL || "",
  };
}

/** Public description (no key) for the UI and the health check. */
function describe() {
  const c = config();
  return { provider: c.provider, model: c.models[0], configured: Boolean(c.key) };
}

class LlmError extends Error {
  constructor(message, { code = "LLM_ERROR", status = 502, retry = true } = {}) {
    super(message);
    this.code = code;
    this.statusCode = status;
    this.retry = retry;
  }
}

/** Pull the JSON object out of a model answer (tolerates ```json fences and text around it). */
function parseJson(text) {
  if (text && typeof text === "object") return text;
  const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try { return JSON.parse(s); } catch { /* try the outermost braces */ }
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch { /* fall through */ }
  }
  throw new LlmError("The AI answer was not valid JSON.", { code: "LLM_BAD_JSON" });
}

async function post(url, headers, body, timeoutMs = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw new LlmError(timeout ? "The AI took too long to answer." : "Could not reach the AI service.", { code: timeout ? "LLM_TIMEOUT" : "LLM_UNREACHABLE" });
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = String(json?.error?.message || json?.error || text || "").slice(0, 200);
    if (res.status === 401 || res.status === 403) {
      throw new LlmError("The AI key was refused. Ask the admin to check the Gemini / OpenRouter key.", { code: "LLM_BAD_KEY", status: 503, retry: false });
    }
    if (res.status === 402) {
      throw new LlmError("AI credits are used up. Ask the admin to top up the OpenRouter account.", { code: "LLM_NO_CREDIT", status: 503, retry: false });
    }
    if (res.status === 429) {
      // "You exceeded your current quota": this model's daily / plan limit is used up; waiting a moment won't help.
      if (/quota/i.test(detail)) throw new LlmError("The AI quota for today is used up. Try again later or ask the admin.", { code: "LLM_QUOTA", status: 503 });
      throw new LlmError("The AI service is busy (rate limit). Try again in a minute.", { code: "LLM_RATE_LIMIT", status: 503 });
    }
    throw new LlmError(`AI service error ${res.status}${detail ? `: ${detail}` : ""}`, { code: "LLM_HTTP_" + res.status });
  }
  return json;
}

async function callOpenRouter(c, model, { system, text, images, temperature, maxTokens, timeoutMs }) {
  const content = [{ type: "text", text }];
  for (const img of images) content.push({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.data.toString("base64")}` } });
  const j = await post(`${c.url}/chat/completions`, {
    authorization: `Bearer ${c.key}`,
    "http-referer": process.env.SALES_CHAT_PUBLIC_URL || "https://chat.doott.jaqyi.com",
    "x-title": "Doott Sales Assistant",
  }, {
    model,
    messages: [{ role: "system", content: system }, { role: "user", content }],
    response_format: { type: "json_object" },
    temperature,
    max_tokens: maxTokens,
    usage: { include: true },
    ...(THINKING() !== "default" ? { reasoning: { effort: THINKING(), exclude: true } } : {}),
  }, timeoutMs);
  const out = j?.choices?.[0]?.message?.content;
  if (!out) throw new LlmError("The AI returned an empty answer.", { code: "LLM_EMPTY" });
  const u = j.usage || {};
  return { raw: out, usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0, cost_usd: typeof u.cost === "number" ? u.cost : null } };
}

async function callGemini(c, model, { system, text, images, temperature, maxTokens, timeoutMs }, thinking = THINKING()) {
  const parts = [{ text }];
  for (const img of images) parts.push({ inline_data: { mime_type: img.mime, data: img.data.toString("base64") } });
  let j;
  try {
    j = await post(`${c.url}/models/${encodeURIComponent(model)}:generateContent`, { "x-goog-api-key": c.key }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseMimeType: "application/json", temperature, maxOutputTokens: maxTokens,
        ...(thinking && thinking !== "default" ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
      },
    }, timeoutMs);
  } catch (err) {
    // Some models don't accept thinkingLevel: retry once without it.
    if (thinking && thinking !== "default" && err.code === "LLM_HTTP_400" && /thinking/i.test(err.message)) {
      return callGemini(c, model, { system, text, images, temperature, maxTokens, timeoutMs }, null);
    }
    throw err;
  }
  const out = (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
  if (!out) {
    const reason = j?.promptFeedback?.blockReason || j?.candidates?.[0]?.finishReason;
    throw new LlmError(`The AI returned an empty answer${reason ? ` (${reason})` : ""}.`, { code: "LLM_EMPTY" });
  }
  const u = j.usageMetadata || {};
  return { raw: out, usage: { input_tokens: u.promptTokenCount || 0, output_tokens: u.candidatesTokenCount || 0, cost_usd: null } };
}

/**
 * @param {{system: string, text: string, images?: {mime: string, data: Buffer}[], temperature?: number, maxTokens?: number, fast?: boolean}} req
 * @returns {Promise<{json: object, model: string, usage: object}>}
 */
async function generateJson({ system, text, images = [], temperature = 0.4, maxTokens = 4000, fast = false }) {
  const c = config();
  // fast: simple jobs (reading the chat) try the quick, cheap model first, then the normal list.
  if (fast && c.fastModel) c.models = [c.fastModel, ...c.models.filter((m) => m !== c.fastModel)];
  if (!c.key) {
    throw new LlmError("No AI key is set on the server (GEMINI_API_KEY or an OpenRouter key).", { code: "LLM_NOT_CONFIGURED", status: 503, retry: false });
  }
  const call = c.provider === "gemini" ? callGemini : callOpenRouter;
  let lastErr;
  for (const [i, model] of c.models.entries()) {
    const timeoutMs = i === c.models.length - 1 ? TIMEOUT_MS : Math.min(FAST_TIMEOUT_MS, TIMEOUT_MS);
    // "Busy" answers (503 / 500 / 429) are usually short spikes: try the same model once more first.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await call(c, model, { system, text, images, temperature, maxTokens, timeoutMs });
        return { json: parseJson(r.raw), model, usage: r.usage };
      } catch (err) {
        lastErr = err instanceof LlmError ? err : new LlmError(err.message || "AI error");
        console.warn(`[SalesChat] ${c.provider}/${model} failed (${lastErr.code}): ${String(lastErr.message).slice(0, 200)}`);
        if (!lastErr.retry) throw lastErr;
        const busy = ["LLM_HTTP_503", "LLM_HTTP_500", "LLM_RATE_LIMIT"].includes(lastErr.code);
        if (!busy || attempt === 2) break;
        await new Promise((r) => setTimeout(r, BUSY_RETRY_MS));
      }
    }
  }
  throw lastErr;
}

module.exports = { generateJson, describe, parseJson, LlmError, config };
