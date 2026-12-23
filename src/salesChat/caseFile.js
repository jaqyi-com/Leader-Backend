"use strict";
// The case file of a lead (what the sales assistant knows about one WhatsApp conversation) and the
// cleaning of what the AI returns. No database or network here, so it is easy to test.

const prompts = require("./prompts");

const str = (v, n) => String(v ?? "").replace(/\u0000/g, "").trim().slice(0, n);
const strList = (v, n, each = 200) => (Array.isArray(v) ? v : []).map((x) => str(x, each)).filter(Boolean).slice(0, n);
const oneOf = (v, list, dflt) => (list.includes(v) ? v : dflt);

function cleanTranscript(list) {
  return (Array.isArray(list) ? list : []).slice(-60).map((m) => ({
    from: m?.from === "us" ? "us" : "lead", text: str(m?.text, 1500), time: str(m?.time, 40),
  })).filter((m) => m.text);
}

/** Merge step 1's answer into the case file: new non-empty values win, the transcript is replaced only when given. */
function mergeState(old, j) {
  const o = old || {};
  const lead = j?.lead || {};
  const ol = o.lead || {};
  const pick = (k, n) => str(lead[k], n) || ol[k] || "";
  const transcript = Array.isArray(j?.transcript) ? cleanTranscript(j.transcript) : (o.transcript || []);
  return {
    lead: {
      name: pick("name", 80), business: pick("business", 120), city: pick("city", 60), country: pick("country", 40),
      language: oneOf(lead.language, ["english", "hinglish", "hindi", "other"], ol.language || "english"),
      phone: str(lead.phone, 20).replace(/\D/g, "") || ol.phone || "",
    },
    transcript,
    last_from: transcript.length ? oneOf(j?.last_from, ["lead", "us"], transcript[transcript.length - 1].from) : "",
    summary: str(j?.summary, 500) || o.summary || "",
    intent: str(j?.intent, 200) || o.intent || "",
    wants: str(j?.wants, 300) || o.wants || "",
    stage: oneOf(j?.stage, prompts.STAGES, o.stage || "new"),
    temperature: oneOf(j?.temperature, ["hot", "warm", "cold"], o.temperature || "warm"),
    objections: Array.isArray(j?.objections) ? strList(j.objections, 6, 80) : (o.objections || []),
    open_questions: Array.isArray(j?.open_questions) ? strList(j.open_questions, 6, 300) : (o.open_questions || []),
    waiting: str(j?.waiting, 60),
    ...(o.custom_title ? { custom_title: true } : {}),
  };
}

function cleanAnswer(j) {
  return {
    message: str(j?.message, 2500),
    replies: (Array.isArray(j?.replies) ? j.replies : [])
      .map((r, i) => ({ label: str(r?.label, 40) || ["Recommended", "Shorter", "Another angle"][i] || "Option", text: str(r?.text, 2500) }))
      .filter((r) => r.text)
      .slice(0, 4),
    next_step: str(j?.next_step, 500),
    follow_up: { after: str(j?.follow_up?.after, 60), text: str(j?.follow_up?.text, 1500) },
    warnings: strList(j?.warnings, 6, 300),
    facts_used: strList(j?.facts_used, 10, 300),
    suggestions: strList(j?.suggestions, 3, 80),
  };
}

module.exports = { str, strList, oneOf, cleanTranscript, mergeState, cleanAnswer };
