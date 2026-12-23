// Doott Sales Assistant (chat.doott.jaqyi.com). Works like a chat with Claude: one chat per lead.
// The salesperson pastes WhatsApp screenshots or types what the lead said / asks something; the
// assistant answers with coaching and ready-to-paste WhatsApp replies. Chats are saved (text only;
// screenshots are never stored).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp, Check, ChevronDown, ClipboardList, Copy, Database, Lightbulb, Loader2, LogOut, Menu,
  MessageCircle, Paperclip, Pencil, Plus, Search, Trash2, TriangleAlert, X,
} from "lucide-react";
import logo from "../assets/doott-logo.png";
import * as api from "./api.js";

const MAX_IMAGES = 8;
const LANGUAGES = [["auto", "Auto language"], ["english", "English"], ["hinglish", "Hinglish"], ["hindi", "हिंदी"]];
const GOALS = [
  ["auto", "Auto goal"], ["answer", "Answer & qualify"], ["close", "Push to buy"],
  ["objection", "Handle objection"], ["follow_up", "Follow up"],
];
const STARTERS = [
  "Write an opening message for a new Instagram ad lead",
  "Lead asked: is this B2B or B2C data?",
  "Lead wants a sample before paying",
  "Lead says he already uses another data provider",
];
const STAGE_TEXT = {
  reading: "Reading the screenshots…", thinking: "Understanding…", checking: "Checking Doott data…", writing: "Writing replies…",
};
const STAGE_LABEL = {
  new: "New lead", asking_questions: "Asking questions", interested: "Interested", price_objection: "Price objection",
  trust_objection: "Trust objection", ready_to_buy: "Ready to buy", paid_customer: "Paid customer",
  support_issue: "Support issue", not_interested: "Not interested", gone_quiet: "Gone quiet",
};
const TEMP_DOT = { hot: "bg-red-500", warm: "bg-amber-500", cold: "bg-sky-500" };
const TEMP_CHIP = {
  hot: "bg-red-500/15 text-red-600 dark:text-red-400",
  warm: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  cold: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
};

const fmt = (n) => Number(n || 0).toLocaleString("en-IN");
const isTouch = () => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
const threadIdFromPath = () => (window.location.pathname.match(/^\/c\/([0-9a-f]{24})$/i) || [])[1] || "";

// ── Tiny formatter: *bold* / **bold**, "- " bullets, line breaks. No HTML injection. ──
function Rich({ text, className = "" }) {
  const inline = (line, key) => line.split(/(\*\*[^*]+\*\*|\*[^*\n]+\*)/g).map((part, i) =>
    /^\*\*?[^*]+\*\*?$/.test(part) && part.length > 2
      ? <strong key={`${key}-${i}`} className="font-semibold text-text">{part.replace(/^\*\*?|\*\*?$/g, "")}</strong>
      : part);
  const blocks = [];
  let bullets = [];
  const flush = () => { if (bullets.length) { blocks.push(<ul key={`u${blocks.length}`} className="my-1 list-disc space-y-0.5 pl-5">{bullets}</ul>); bullets = []; } };
  String(text || "").split("\n").forEach((line, i) => {
    const m = line.match(/^\s*[-•]\s+(.*)$/);
    if (m) bullets.push(<li key={i}>{inline(m[1], i)}</li>);
    else { flush(); if (line.trim()) blocks.push(<p key={i} className="my-1">{inline(line, i)}</p>); }
  });
  flush();
  return <div className={className}>{blocks}</div>;
}

function CopyButton({ text, label = "Copy", className = "" }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button"
      onClick={async () => { if (await api.copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1600); } }}
      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${className || "border border-border bg-surface text-text hover:bg-surface-2"}`}>
      {done ? <Check size={14} /> : <Copy size={14} />} {done ? "Copied" : label}
    </button>
  );
}

// ── Sign-in and sign-up (same accounts and registration password as doott.jaqyi.com) ──
const inputCls = "mb-4 w-full rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-text outline-none focus:border-accent";
const labelCls = "mb-1 block text-sm font-medium text-text-2";

function strengthOf(pw) {
  if (!pw) return null;
  const score = [pw.length >= 8, /[A-Z]/.test(pw) && /[a-z]/.test(pw), /\d/.test(pw), /[^A-Za-z0-9]/.test(pw)].filter(Boolean).length;
  return [null, ["Weak", "text-red-600"], ["Fair", "text-amber-600"], ["Good", "text-sky-600"], ["Strong", "text-green-600"]][score];
}

function Login({ onDone }) {
  const [tab, setTab] = useState("signin");          // signin | code | details
  const [f, setF] = useState({ email: "", password: "", name: "", inviteCode: "" });
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const go = (t) => { setTab(t); setError(""); };
  const strength = strengthOf(f.password);

  async function submit(e) {
    e.preventDefault();
    setError("");
    if (tab === "code") { if (f.inviteCode.trim()) go("details"); return; }
    setBusy(true);
    try {
      const r = tab === "signin"
        ? await api.login(f.email.trim(), f.password)
        : await api.register({ name: f.name.trim(), email: f.email.trim(), password: f.password, inviteCode: f.inviteCode });
      api.setToken(r.token);
      onDone();
    } catch (err) {
      if (err.code === "INVALID_INVITE_CODE") { setTab("code"); setF((x) => ({ ...x, inviteCode: "" })); }
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const signup = tab !== "signin";
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-8">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 shadow-sm">
        <div className="mb-5 flex items-center gap-2.5">
          <img src={logo} alt="" className="h-9 w-9 rounded-lg" />
          <div>
            <p className="text-lg font-bold text-text">Sales Assistant</p>
            <p className="text-xs text-text-3">Doott sales team only</p>
          </div>
        </div>
        <div className="mb-5 flex rounded-lg border border-border bg-surface-2 p-0.5" role="tablist">
          {[["signin", "Sign in"], ["code", "Create account"]].map(([t, l]) => (
            <button key={t} type="button" role="tab" aria-selected={t === "signin" ? !signup : signup} onClick={() => go(t)}
              className={`flex-1 rounded-md py-1.5 text-sm font-semibold ${(t === "signin" ? !signup : signup) ? "bg-surface text-text shadow-sm" : "text-text-3"}`}>
              {l}
            </button>
          ))}
        </div>

        {tab === "code" && (
          <>
            <p className="mb-4 text-sm text-text-2">Enter the registration password you got from the admin. It is the same one used on doott.jaqyi.com.</p>
            <label className={labelCls} htmlFor="invite">Registration password</label>
            <input id="invite" type="password" autoComplete="off" required autoFocus value={f.inviteCode} onChange={set("inviteCode")} className={inputCls} />
          </>
        )}

        {tab === "details" && (
          <>
            <button type="button" onClick={() => go("code")} className="mb-3 text-xs font-semibold text-text-3 hover:text-text">← Registration password</button>
            <label className={labelCls} htmlFor="name">Full name</label>
            <input id="name" autoComplete="name" required autoFocus value={f.name} onChange={set("name")} className={inputCls} />
          </>
        )}

        {tab !== "code" && (
          <>
            <label className={labelCls} htmlFor="email">{signup ? "Email" : "Doott email"}</label>
            <input id="email" type="email" autoComplete="username" required value={f.email} onChange={set("email")} className={inputCls} />
            <label className={labelCls} htmlFor="password">Password</label>
            <div className="relative mb-1">
              <input id="password" type={show ? "text" : "password"} autoComplete={signup ? "new-password" : "current-password"} required
                minLength={signup ? 8 : undefined} value={f.password} onChange={set("password")} className={`${inputCls} mb-0 pr-14`} />
              <button type="button" onClick={() => setShow((v) => !v)} className="absolute right-2 top-1/2 -translate-y-1/2 px-1.5 text-xs font-semibold text-text-3 hover:text-text">
                {show ? "Hide" : "Show"}
              </button>
            </div>
            <div className="mb-4 flex justify-between text-xs">
              {signup
                ? <span className={strength ? strength[1] : "text-text-3"}>{strength ? `${strength[0]} password` : "At least 8 characters"}</span>
                : <a href="https://doott.jaqyi.com/forgot-password" target="_blank" rel="noreferrer" className="font-semibold text-text-3 hover:text-text">Forgot password?</a>}
            </div>
          </>
        )}

        {error && <p role="alert" className="mb-3 rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
        <button disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-lg bg-accent py-2.5 font-semibold text-white disabled:opacity-60">
          {busy ? <Loader2 size={16} className="animate-spin" /> : null} {tab === "signin" ? "Sign in" : tab === "code" ? "Continue" : "Create account"}
        </button>
        {signup && <p className="mt-3 text-center text-xs text-text-3">Already have a Doott account? Use it here: it joins the sales team.</p>}
      </form>
    </div>
  );
}

// ── Sidebar: chats ──────────────────────────────────────────────────────────
function Sidebar({ threads, activeId, onSelect, onNew, onDelete, email, onSignOut, open, onClose }) {
  const [q, setQ] = useState("");
  const [confirm, setConfirm] = useState("");
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? threads.filter((t) => `${t.title} ${t.lead?.city || ""} ${t.lead?.business || ""}`.toLowerCase().includes(s)) : threads;
  }, [threads, q]);
  return (
    <>
      {open && <div className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={onClose} aria-hidden="true" />}
      <aside className={`fixed inset-y-0 left-0 z-40 flex w-72 flex-col border-r border-border bg-surface transition-transform md:static md:translate-x-0 ${open ? "translate-x-0" : "-translate-x-full"}`}
        aria-label="Chats">
        <div className="flex items-center gap-2 px-3 pb-2 pt-3">
          <img src={logo} alt="" className="h-8 w-8 rounded-lg" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-bold text-text">Doott Sales Assistant</p>
            <p className="text-[11px] text-text-3">Internal · sales team</p>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-text-2 hover:bg-surface-2 md:hidden" aria-label="Close menu"><X size={18} /></button>
        </div>
        <div className="px-3">
          <button onClick={onNew} className="flex w-full items-center gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2.5 text-sm font-semibold text-text hover:bg-surface-3">
            <Plus size={16} /> New chat
          </button>
          <label className="mt-2 flex items-center gap-2 rounded-lg px-2 py-1.5 text-text-3 focus-within:bg-surface-2">
            <Search size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" aria-label="Search chats"
              className="w-full bg-transparent text-sm text-text outline-none placeholder:text-text-3" />
          </label>
        </div>
        <nav className="mt-1 flex-1 overflow-y-auto px-2 pb-2">
          {!shown.length && <p className="px-3 py-4 text-xs text-text-3">{threads.length ? "No chat matches." : "Your chats with leads will appear here."}</p>}
          {shown.map((t) => (
            <div key={t.id} className={`group relative mb-0.5 rounded-lg ${t.id === activeId ? "bg-surface-2" : "hover:bg-surface-2"}`}>
              {confirm === t.id ? (
                <div className="flex items-center gap-1 px-2 py-2 text-xs">
                  <span className="flex-1 truncate text-text-2">Delete this chat?</span>
                  <button onClick={() => { setConfirm(""); onDelete(t.id); }} className="rounded-md bg-red-600 px-2 py-1 font-semibold text-white">Delete</button>
                  <button onClick={() => setConfirm("")} className="rounded-md px-2 py-1 font-semibold text-text-2 hover:bg-surface-3">Cancel</button>
                </div>
              ) : (
                <>
                  <button onClick={() => onSelect(t.id)} className="flex w-full items-center gap-2 px-3 py-2 pr-9 text-left" data-testid="thread-item">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${TEMP_DOT[t.temperature] || "bg-text-3"}`} title={t.temperature} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-text">{t.title}</span>
                      <span className="block truncate text-[11px] text-text-3">{STAGE_LABEL[t.stage] || "New lead"}{t.lead?.city ? ` · ${t.lead.city}` : ""}</span>
                    </span>
                  </button>
                  <button onClick={() => setConfirm(t.id)} aria-label={`Delete ${t.title}`}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-text-3 opacity-100 hover:bg-surface-3 hover:text-red-600 md:opacity-0 md:group-hover:opacity-100">
                    <Trash2 size={14} />
                  </button>
                </>
              )}
            </div>
          ))}
        </nav>
        <div className="flex items-center gap-2 border-t border-border px-3 py-2.5">
          <span className="min-w-0 flex-1 truncate text-xs text-text-3">{email}</span>
          <button onClick={onSignOut} aria-label="Sign out" className="rounded-lg p-1.5 text-text-2 hover:bg-surface-2"><LogOut size={16} /></button>
        </div>
      </aside>
    </>
  );
}

// ── Messages ────────────────────────────────────────────────────────────────
function UserMessage({ m, urls }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] space-y-2">
        {urls?.length ? (
          <div className="flex flex-wrap justify-end gap-1.5">
            {urls.map((u, i) => <img key={u} src={u} alt={`Screenshot ${i + 1}`} className="h-28 w-auto rounded-lg border border-border object-cover" />)}
          </div>
        ) : m.images ? (
          <p className="text-right text-xs text-text-3"><Paperclip size={12} className="mr-1 inline" />{m.images} screenshot{m.images > 1 ? "s" : ""}</p>
        ) : null}
        {m.text && <div className="whitespace-pre-wrap rounded-2xl rounded-br-md bg-surface-2 px-4 py-2.5 text-[15px] text-text">{m.text}</div>}
      </div>
    </div>
  );
}

function ReplyCard({ r, phone, first }) {
  return (
    <div className={`rounded-xl border p-3 ${first ? "border-green-600/40 bg-green-500/5" : "border-border bg-surface"}`}>
      <p className="mb-1.5 text-[11px] font-bold uppercase tracking-wide text-text-3">{r.label}</p>
      <p className="whitespace-pre-wrap text-[15px] leading-relaxed text-text" data-testid="reply-text">{r.text}</p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <CopyButton text={r.text} className={first ? "bg-accent text-white hover:opacity-90" : ""} />
        <a href={api.whatsappLink(phone, r.text)} target="_blank" rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-semibold text-text hover:bg-surface-2">
          <MessageCircle size={14} /> WhatsApp
        </a>
      </div>
    </div>
  );
}

function DataChecks({ checks }) {
  if (!checks?.length) return null;
  return (
    <div className="space-y-2 text-sm">
      {checks.map((c, i) => (
        <div key={i}>
          {c.categories?.length > 0 && (
            <p className="text-text-2">{c.kind === "people" ? "Job titles" : "Categories"} ({c.countryLabel}): {c.categories.map((x) => `${x.name} ${fmt(x.count)}`).join(" · ")}</p>
          )}
          {c.cityCard && <p className="text-text-2">{c.cityCard.name}: {fmt(c.cityCard.count)} {c.kind}</p>}
          {(c.searches || []).map((s, j) => (
            <p key={j} className="font-medium text-text">{s.label}: {s.error ? <span className="text-text-3">could not check</span> : <>{s.exact ? "" : "about "}{fmt(s.total)}</>}</p>
          ))}
        </div>
      ))}
    </div>
  );
}

function AssistantMessage({ m, phone, last, onSuggest, busy }) {
  const d = m.data || {};
  const [open, setOpen] = useState(false);
  const cost = d.usage?.cost_usd != null ? ` · ≈₹${(d.usage.cost_usd * 85).toFixed(2)}` : "";
  const hasDetails = d.next_step || d.follow_up?.text || d.checks?.length || d.facts_used?.length;
  return (
    <div className="flex gap-3" data-testid="assistant-message">
      <img src={logo} alt="" className="mt-0.5 h-7 w-7 shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1 space-y-3">
        {m.text && <Rich text={m.text} className="text-[15px] leading-relaxed text-text-2" />}
        {d.warnings?.length > 0 && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
            {d.warnings.map((w, i) => <p key={i} className="flex gap-2"><TriangleAlert size={15} className="mt-0.5 shrink-0" /> {w}</p>)}
          </div>
        )}
        {d.replies?.length > 0 && (
          <div className="space-y-2">
            {d.replies.map((r, i) => <ReplyCard key={i} r={r} phone={phone} first={i === 0} />)}
          </div>
        )}
        {hasDetails && (
          <div>
            <button onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1 text-xs font-semibold text-text-3 hover:text-text">
              <ChevronDown size={14} className={open ? "rotate-180" : ""} /> Next step, follow-up and data
            </button>
            {open && (
              <div className="mt-2 space-y-3 rounded-xl border border-border bg-surface p-3 text-sm">
                {d.next_step && <p className="text-text-2"><b className="text-text">Next step:</b> {d.next_step}</p>}
                {d.follow_up?.text && (
                  <div>
                    <p className="mb-1 text-text"><b>Follow-up</b>{d.follow_up.after ? ` (${d.follow_up.after})` : ""}</p>
                    <p className="mb-2 whitespace-pre-wrap rounded-lg bg-surface-2 p-2.5 text-text">{d.follow_up.text}</p>
                    <CopyButton text={d.follow_up.text} label="Copy follow-up" />
                  </div>
                )}
                {d.checks?.length > 0 && <div><p className="mb-1 flex items-center gap-1.5 font-semibold text-text"><Database size={14} /> Doott data</p><DataChecks checks={d.checks} /></div>}
                {d.facts_used?.length > 0 && (
                  <div><p className="mb-1 font-semibold text-text">Facts used</p>
                    <ul className="list-disc space-y-0.5 pl-5 text-text-2">{d.facts_used.map((f, i) => <li key={i}>{f}</li>)}</ul></div>
                )}
              </div>
            )}
          </div>
        )}
        <p className="text-[11px] text-text-3">{[d.model, d.ms ? `${Math.round(d.ms / 1000)} s` : ""].filter(Boolean).join(" · ")}{cost}</p>
        {last && d.suggestions?.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {d.suggestions.map((s) => (
              <button key={s} disabled={busy} onClick={() => onSuggest(s)}
                className="rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-text-2 hover:bg-surface-2 hover:text-text disabled:opacity-50">
                {s}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Pending({ stage }) {
  return (
    <div className="flex gap-3" aria-live="polite">
      <img src={logo} alt="" className="mt-0.5 h-7 w-7 shrink-0 rounded-lg" />
      <p className="flex items-center gap-2 pt-1 text-sm text-text-2"><Loader2 size={15} className="animate-spin text-accent" /> {STAGE_TEXT[stage] || "Thinking…"}</p>
    </div>
  );
}

// ── Case file panel ─────────────────────────────────────────────────────────
function CaseFile({ thread, onClose }) {
  const s = thread?.state || {};
  const l = s.lead || {};
  return (
    <aside className="fixed inset-y-0 right-0 z-40 flex w-full max-w-sm flex-col border-l border-border bg-surface shadow-xl lg:static lg:shadow-none" aria-label="Case file">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <ClipboardList size={17} className="text-text-2" />
        <p className="flex-1 font-semibold text-text">Case file</p>
        <button onClick={onClose} aria-label="Close case file" className="rounded-lg p-1.5 text-text-2 hover:bg-surface-2"><X size={17} /></button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-4 text-sm">
        <div>
          <p className="font-semibold text-text">{[l.name, l.business].filter(Boolean).join(" · ") || "Unknown lead"}</p>
          <p className="text-text-3">{[l.city, l.country, l.phone ? `+${l.phone}` : "", l.language].filter(Boolean).join(" · ")}</p>
        </div>
        {s.summary && <p className="text-text-2">{s.summary}</p>}
        <div className="flex flex-wrap gap-1.5">
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs font-semibold text-text-2">{STAGE_LABEL[s.stage] || "New lead"}</span>
          {s.temperature && <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${TEMP_CHIP[s.temperature]}`}>{s.temperature}</span>}
          {(s.objections || []).map((o) => <span key={o} className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-text-2">{o}</span>)}
        </div>
        {s.open_questions?.length > 0 && (
          <div><p className="mb-1 font-semibold text-text">Open questions</p><ul className="list-disc space-y-0.5 pl-5 text-text-2">{s.open_questions.map((q) => <li key={q}>{q}</li>)}</ul></div>
        )}
        {thread?.checks?.length > 0 && <div><p className="mb-1 flex items-center gap-1.5 font-semibold text-text"><Database size={14} /> Doott data</p><DataChecks checks={thread.checks} /></div>}
        <div>
          <p className="mb-2 font-semibold text-text">WhatsApp chat ({(s.transcript || []).length} messages)</p>
          <div className="space-y-1.5">
            {(s.transcript || []).map((t, i) => (
              <div key={i} className={`flex ${t.from === "us" ? "justify-end" : ""}`}>
                <p className={`max-w-[85%] whitespace-pre-wrap rounded-lg px-2.5 py-1.5 text-[13px] ${t.from === "us" ? "bg-green-500/15 text-text" : "bg-surface-2 text-text"}`}>
                  {t.text}{t.time && <span className="ml-2 text-[10px] text-text-3">{t.time}</span>}
                </p>
              </div>
            ))}
            {!(s.transcript || []).length && <p className="text-text-3">No WhatsApp messages yet. Paste screenshots of the chat.</p>}
          </div>
        </div>
      </div>
    </aside>
  );
}

// ── Composer ────────────────────────────────────────────────────────────────
function Composer({ text, setText, files, setFiles, language, setLanguage, goal, setGoal, onSend, busy }) {
  const input = useRef(null);
  const area = useRef(null);
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((x) => URL.revokeObjectURL(x)), [urls]);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);
  const canSend = !busy && (text.trim() || files.length);
  const add = async (list) => {
    const imgs = [...list].filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) return;
    const small = await Promise.all(imgs.map(api.shrinkImage));
    setFiles((cur) => [...cur, ...small].slice(0, MAX_IMAGES));
  };
  return (
    <div className="rounded-2xl border border-border bg-surface shadow-sm focus-within:border-text-3">
      {files.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3">
          {urls.map((u, i) => (
            <div key={u} className="relative">
              <img src={u} alt={`Screenshot ${i + 1}`} className="h-16 w-16 rounded-lg border border-border object-cover" />
              <button type="button" onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))} aria-label={`Remove screenshot ${i + 1}`}
                className="absolute -right-1.5 -top-1.5 rounded-full bg-text p-0.5 text-surface"><X size={12} /></button>
            </div>
          ))}
        </div>
      )}
      <textarea ref={area} rows={1} value={text} onChange={(e) => setText(e.target.value)} aria-label="Message"
        placeholder={files.length ? "Add a note (optional)…" : "Paste WhatsApp screenshots, or type what the lead said…"}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !isTouch()) { e.preventDefault(); if (canSend) onSend(); } }}
        className="block max-h-56 w-full resize-none bg-transparent px-4 pb-1 pt-3 text-[15px] text-text outline-none placeholder:text-text-3" />
      <div className="flex items-center gap-1.5 px-2 pb-2">
        <input ref={input} type="file" accept="image/*" multiple hidden data-testid="file-input"
          onChange={(e) => { add(e.target.files || []); e.target.value = ""; }} />
        <button type="button" onClick={() => input.current?.click()} disabled={busy || files.length >= MAX_IMAGES} aria-label="Add screenshots"
          className="rounded-lg p-2 text-text-2 hover:bg-surface-2 disabled:opacity-40"><Paperclip size={18} /></button>
        <select value={language} onChange={(e) => setLanguage(e.target.value)} aria-label="Reply language"
          className="max-w-[8.5rem] rounded-lg bg-transparent px-1.5 py-1.5 text-xs font-semibold text-text-2 outline-none hover:bg-surface-2">
          {LANGUAGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select value={goal} onChange={(e) => setGoal(e.target.value)} aria-label="Goal"
          className="max-w-[8.5rem] rounded-lg bg-transparent px-1.5 py-1.5 text-xs font-semibold text-text-2 outline-none hover:bg-surface-2">
          {GOALS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <button type="button" onClick={onSend} disabled={!canSend} aria-label="Send"
          className="ml-auto flex h-9 w-9 items-center justify-center rounded-xl bg-accent text-white transition hover:opacity-90 disabled:opacity-35">
          {busy ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={18} />}
        </button>
      </div>
    </div>
  );
}

// ── App ─────────────────────────────────────────────────────────────────────
export default function SalesChatApp() {
  const [session, setSession] = useState({ status: api.getToken() ? "checking" : "login", me: null, error: "" });

  // Only async callbacks set state here (the initial status already says "login" without a token).
  const loadMe = useCallback(() => api.me().then(
    (me) => setSession({ status: me.allowed ? "ready" : "denied", me, error: "" }),
    (err) => setSession({ status: err.status === 401 ? "login" : "error", me: null, error: err.message }),
  ), []);
  useEffect(() => { if (api.getToken()) loadMe(); }, [loadMe]);

  const signOut = () => { api.setToken(""); setSession({ status: "login", me: null, error: "" }); window.history.replaceState(null, "", "/"); };

  if (session.status === "checking") return <div className="flex min-h-dvh items-center justify-center bg-background"><Loader2 className="animate-spin text-text-3" /></div>;
  if (session.status === "login") return <Login onDone={loadMe} />;
  if (session.status !== "ready") {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background px-4">
        <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 text-center">
          <img src={logo} alt="" className="mx-auto mb-3 h-10 w-10 rounded-lg" />
          <p className="mb-1 font-semibold text-text">{session.status === "denied" ? "This tool is only for the Doott sales team." : "Could not connect."}</p>
          <p className="mb-4 text-sm text-text-3">{session.status === "denied" ? `Signed in as ${session.me?.email}. Sign out and use "Create account" with the registration password to join.` : session.error}</p>
          <div className="flex justify-center gap-2">
            {session.status === "error" && <button onClick={loadMe} className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white">Try again</button>}
            <button onClick={signOut} className="rounded-lg border border-border px-4 py-2 text-sm font-semibold text-text">Sign out</button>
          </div>
        </div>
      </div>
    );
  }
  return <Chat me={session.me} onSignOut={signOut} onExpired={() => setSession({ status: "login", me: null, error: "" })} />;
}

function Chat({ me, onSignOut, onExpired }) {
  const [threads, setThreads] = useState([]);
  const [activeId, setActiveId] = useState(threadIdFromPath());
  const [current, setCurrent] = useState(null);      // { thread, messages }
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState("");
  const [files, setFiles] = useState([]);
  const [language, setLanguage] = useState("auto");
  const [goal, setGoal] = useState("auto");
  const [pending, setPending] = useState(null);      // { text, urls, images, stage }
  const [error, setError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [caseOpen, setCaseOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const localImages = useRef(new Map());              // message id → object URLs (this session only)
  const bottom = useRef(null);
  const busy = Boolean(pending);

  const handleErr = useCallback((err) => { if (err?.status === 401) onExpired(); else setError(err.message); }, [onExpired]);

  const refreshThreads = useCallback(async () => {
    try { setThreads((await api.threads()).threads || []); } catch (err) { handleErr(err); }
  }, [handleErr]);
  useEffect(() => { refreshThreads(); }, [refreshThreads]);

  // Load the open chat when it changes (not right after we created it ourselves).
  useEffect(() => {
    if (!activeId) { setCurrent(null); return; }
    if (current?.thread?.id === activeId) return;
    let stale = false;
    setLoading(true);
    api.thread(activeId)
      .then((r) => { if (!stale) setCurrent(r); })
      .catch((err) => { if (!stale) { handleErr(err); setActiveId(""); window.history.replaceState(null, "", "/"); } })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [activeId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onPop = () => setActiveId(threadIdFromPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [current?.messages?.length, pending]);

  // Paste screenshots anywhere on the page.
  const addFiles = useCallback(async (list) => {
    const imgs = [...list].filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) return;
    const small = await Promise.all(imgs.map(api.shrinkImage));
    setFiles((cur) => [...cur, ...small].slice(0, MAX_IMAGES));
  }, []);
  useEffect(() => {
    const onPaste = (e) => {
      if (busy) return;
      const pasted = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
      if (pasted.length) { e.preventDefault(); addFiles(pasted); }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [addFiles, busy]);

  const go = (id) => {
    setMenuOpen(false);
    setError("");
    if (id === activeId) return;
    window.history.pushState(null, "", id ? `/c/${id}` : "/");
    setActiveId(id);
    if (!id) setCurrent(null);
  };

  async function send(overrideText) {
    const body = (overrideText ?? text).trim();
    if (busy || (!body && !files.length)) return;
    const sendFiles = overrideText ? [] : files;
    const urls = sendFiles.map((f) => URL.createObjectURL(f));
    const form = new FormData();
    if (current?.thread?.id) form.append("thread_id", current.thread.id);
    for (const f of sendFiles) form.append("images", f, f.name);
    form.append("text", body);
    form.append("language", language);
    form.append("goal", goal);
    setError("");
    setPending({ text: body, urls, images: sendFiles.length, stage: sendFiles.length ? "reading" : "thinking" });
    if (!overrideText) { setText(""); setFiles([]); }
    try {
      const done = await api.chat(form, (stage) => setPending((p) => (p ? { ...p, stage } : p)));
      const [userMsg] = done.messages;
      if (userMsg && urls.length) localImages.current.set(userMsg.id, urls);
      setCurrent((cur) => ({ thread: done.thread, messages: [...(cur?.thread?.id === done.thread.id ? cur.messages : []), ...done.messages] }));
      if (!activeId || activeId !== done.thread.id) {
        window.history.pushState(null, "", `/c/${done.thread.id}`);
        setActiveId(done.thread.id);
      }
      refreshThreads();
    } catch (err) {
      urls.forEach((u) => URL.revokeObjectURL(u));
      // Put the turn back in the composer so nothing is lost.
      if (!overrideText) { setText(body); setFiles(sendFiles); }
      handleErr(err);
    } finally {
      setPending(null);
    }
  }

  async function remove(id) {
    try {
      await api.deleteThread(id);
      setThreads((ts) => ts.filter((t) => t.id !== id));
      if (id === activeId) go("");
    } catch (err) { handleErr(err); }
  }

  async function rename(title) {
    setEditingTitle(null);
    const t = title.trim();
    if (!t || !current?.thread || t === current.thread.title) return;
    try {
      await api.renameThread(current.thread.id, t);
      setCurrent((c) => ({ ...c, thread: { ...c.thread, title: t } }));
      setThreads((ts) => ts.map((x) => (x.id === current.thread.id ? { ...x, title: t } : x)));
    } catch (err) { handleErr(err); }
  }

  const thread = current?.thread;
  const messages = current?.messages || [];
  const lead = thread?.state?.lead || {};
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const empty = !thread && !pending && !loading;

  return (
    <div className="flex h-dvh overflow-hidden bg-background text-text">
      <Sidebar threads={threads} activeId={activeId} onSelect={go} onNew={() => go("")} onDelete={remove}
        email={me?.email} onSignOut={onSignOut} open={menuOpen} onClose={() => setMenuOpen(false)} />

      <main className="relative flex min-w-0 flex-1 flex-col"
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!busy) addFiles(e.dataTransfer.files); }}>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
          <button onClick={() => setMenuOpen(true)} aria-label="Open menu" className="rounded-lg p-2 text-text-2 hover:bg-surface-2 md:hidden"><Menu size={19} /></button>
          {thread ? (
            editingTitle !== null ? (
              <input autoFocus value={editingTitle} onChange={(e) => setEditingTitle(e.target.value)} aria-label="Chat title" maxLength={80}
                onBlur={() => rename(editingTitle)} onKeyDown={(e) => { if (e.key === "Enter") rename(editingTitle); if (e.key === "Escape") setEditingTitle(null); }}
                className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 py-1 text-sm font-semibold outline-none" />
            ) : (
              <button onClick={() => setEditingTitle(thread.title)} className="group flex min-w-0 items-center gap-1.5 text-left" title="Rename">
                <span className="truncate font-semibold" data-testid="chat-title">{thread.title}</span>
                <Pencil size={13} className="shrink-0 text-text-3 opacity-0 group-hover:opacity-100" />
              </button>
            )
          ) : <span className="font-semibold text-text-2">New chat</span>}
          {thread && (
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {thread.state?.temperature && <span className={`hidden rounded-full px-2.5 py-1 text-xs font-semibold sm:inline ${TEMP_CHIP[thread.state.temperature]}`}>{thread.state.temperature}</span>}
              <span className="hidden rounded-full bg-surface-2 px-2.5 py-1 text-xs font-semibold text-text-2 sm:inline">{STAGE_LABEL[thread.state?.stage] || "New lead"}</span>
              <button onClick={() => setCaseOpen((o) => !o)} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-semibold text-text hover:bg-surface-2">
                <ClipboardList size={14} /> Case file
              </button>
            </div>
          )}
          {!me?.ai?.configured && <span className="ml-auto rounded-full bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-600">AI key missing</span>}
        </header>

        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl px-4 py-6">
            {loading && <p className="flex items-center justify-center gap-2 py-10 text-sm text-text-3"><Loader2 size={16} className="animate-spin" /> Loading chat…</p>}
            {empty && (
              <div className="py-8 text-center sm:py-16">
                <img src={logo} alt="" className="mx-auto mb-4 h-12 w-12 rounded-xl" />
                <h1 className="mb-2 text-2xl font-bold text-text">Which lead are we working on?</h1>
                <p className="mx-auto mb-6 max-w-md text-sm text-text-3">
                  Paste WhatsApp screenshots (Ctrl+V), drop them here or tap <Paperclip size={13} className="inline" />, or just type what the lead said.
                  I'll read the chat, check Doott's live data and write replies you can copy.
                </p>
                <div className="mx-auto grid max-w-xl gap-2 sm:grid-cols-2">
                  {STARTERS.map((s) => (
                    <button key={s} onClick={() => send(s)} className="flex items-start gap-2 rounded-xl border border-border bg-surface px-3 py-2.5 text-left text-sm text-text-2 hover:bg-surface-2 hover:text-text">
                      <Lightbulb size={15} className="mt-0.5 shrink-0 text-amber-500" /> {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="space-y-6">
              {messages.map((m) => (m.role === "user"
                ? <UserMessage key={m.id} m={m} urls={localImages.current.get(m.id)} />
                : <AssistantMessage key={m.id} m={m} phone={lead.phone} last={m === lastAssistant && !pending} onSuggest={(s) => send(s)} busy={busy} />))}
              {pending && (
                <>
                  <UserMessage m={{ text: pending.text, images: pending.images }} urls={pending.urls} />
                  <Pending stage={pending.stage} />
                </>
              )}
            </div>
            {error && (
              <p role="alert" className="mt-6 flex gap-2 rounded-xl bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
                <TriangleAlert size={16} className="mt-0.5 shrink-0" /> {error}
              </p>
            )}
            <div ref={bottom} />
          </div>
        </div>

        <div className="shrink-0 px-3 pb-3 pt-1 sm:px-4">
          <div className="mx-auto w-full max-w-3xl">
            <Composer text={text} setText={setText} files={files} setFiles={setFiles} language={language} setLanguage={setLanguage}
              goal={goal} setGoal={setGoal} onSend={() => send()} busy={busy} />
            <p className="mt-1.5 text-center text-[11px] text-text-3">Check every reply before sending. Screenshots are not stored.</p>
          </div>
        </div>
        {dragOver && <div className="pointer-events-none absolute inset-0 z-20 m-3 rounded-2xl border-2 border-dashed border-accent bg-[#E23744]/5" />}
      </main>

      {caseOpen && thread && <CaseFile thread={thread} onClose={() => setCaseOpen(false)} />}
    </div>
  );
}
