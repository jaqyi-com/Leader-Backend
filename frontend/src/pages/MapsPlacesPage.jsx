import { useState, useEffect, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { MapPinned, Search, Phone, Globe, Mail, Star, ExternalLink, X } from "lucide-react";
import toast from "react-hot-toast";
import { mpGetPlaces, mpGetFacets } from "../api";

// Google Maps listings (Neon final.gmaps_places): businesses found by the Maps scraper, with checked
// phone numbers, their own website and the emails on it, address, rating and the Google link.
const FILTER_KEYS = ["q", "country", "city", "category", "has_website", "has_phone", "has_email", "min_rating", "sort"];
const fmt = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString());

function Toggle({ on, onClick, icon: Icon, label }) {
  return (
    <button onClick={onClick} className={on ? "btn-primary text-xs gap-1.5" : "btn-ghost text-xs gap-1.5"}>
      <Icon size={12} />{label}
    </button>
  );
}

export default function MapsPlacesPage() {
  const [params, setParams] = useSearchParams();
  const [facets, setFacets] = useState(null);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [searchText, setSearchText] = useState(params.get("q") || "");
  const page = Math.max(1, parseInt(params.get("page"), 10) || 1);
  const limit = 50;

  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) || ""]));
  const setFilter = (k, v) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v); else next.delete(k);
    next.delete("page");
    setParams(next);
  };
  const setPage = (p) => {
    const next = new URLSearchParams(params);
    next.set("page", String(p));
    setParams(next);
  };

  useEffect(() => {
    mpGetFacets().then((r) => setFacets(r.data)).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q = { page, limit };
      for (const k of FILTER_KEYS) if (params.get(k)) q[k] = params.get(k);
      const r = await mpGetPlaces(q);
      setRows(r.data.data || []);
      setTotal(r.data.total || 0);
    } catch (e) {
      toast.error(e?.response?.data?.error || "Could not load Maps places");
    } finally {
      setLoading(false);
    }
  }, [params, page]);

  useEffect(() => { load(); }, [load]);

  // search box: apply 400 ms after typing stops
  useEffect(() => {
    const t = setTimeout(() => { if ((params.get("q") || "") !== searchText.trim()) setFilter("q", searchText.trim()); }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchText]);

  const pages = Math.max(1, Math.ceil(Math.min(total, 10000) / limit));
  const t = facets?.totals;
  const anyFilter = FILTER_KEYS.some((k) => k !== "sort" && filters[k]);

  return (
    <div className="flex flex-col gap-5 h-full">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-bold text-[var(--text)] flex items-center gap-2">
            <MapPinned size={22} className="text-cyan-400" /> Maps places
          </h2>
          <p className="text-sm text-[var(--text-3)] mt-0.5">Businesses listed on Google Maps: checked phone numbers, own website, address and rating.</p>
        </div>
      </div>

      {t && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[["Places", t.n], ["With own website", t.with_website], ["With checked phone", t.with_phone], ["With email", t.with_email]].map(([label, v]) => (
            <div key={label} className="card p-4">
              <p className="text-xs text-[var(--text-3)]">{label}</p>
              <p className="text-xl font-bold text-[var(--text)]">{fmt(v)}</p>
            </div>
          ))}
        </div>
      )}

      <div className="card p-4 flex flex-col gap-3">
        <div className="flex flex-wrap gap-2 items-center">
          <div className="relative flex-1 min-w-[220px]">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
            <input className="input pl-9 w-full text-sm" placeholder="Search business name…" value={searchText}
                   onChange={(e) => setSearchText(e.target.value)} />
          </div>
          <select className="input text-sm" value={filters.country} onChange={(e) => setFilter("country", e.target.value)}>
            <option value="">All countries</option>
            {(facets?.countries || []).map((c) => <option key={c.value} value={c.value}>{c.value} ({fmt(c.count)})</option>)}
          </select>
          <select className="input text-sm" value={filters.city} onChange={(e) => setFilter("city", e.target.value)}>
            <option value="">All cities</option>
            {(facets?.cities || []).map((c) => <option key={c.value} value={c.value}>{c.value} ({fmt(c.count)})</option>)}
          </select>
          <select className="input text-sm" value={filters.category} onChange={(e) => setFilter("category", e.target.value)}>
            <option value="">All categories</option>
            {(facets?.categories || []).map((c) => <option key={c.value} value={c.value}>{c.value} ({fmt(c.count)})</option>)}
          </select>
          <select className="input text-sm" value={filters.sort} onChange={(e) => setFilter("sort", e.target.value)}>
            <option value="">Most reviews</option>
            <option value="rating">Highest rating</option>
            <option value="name">Name A–Z</option>
          </select>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <Toggle on={!!filters.has_website} onClick={() => setFilter("has_website", filters.has_website ? "" : "true")} icon={Globe} label="Has website" />
          <Toggle on={!!filters.has_phone} onClick={() => setFilter("has_phone", filters.has_phone ? "" : "true")} icon={Phone} label="Checked phone" />
          <Toggle on={!!filters.has_email} onClick={() => setFilter("has_email", filters.has_email ? "" : "true")} icon={Mail} label="Has email" />
          <Toggle on={filters.min_rating === "4"} onClick={() => setFilter("min_rating", filters.min_rating === "4" ? "" : "4")} icon={Star} label="Rating 4+" />
          {anyFilter && (
            <button className="btn-ghost text-xs gap-1" onClick={() => { setSearchText(""); setParams(new URLSearchParams()); }}>
              <X size={12} />Clear
            </button>
          )}
          <span className="ml-auto text-xs text-[var(--text-3)]">{loading ? "Loading…" : `${fmt(total)} places`}</span>
        </div>
      </div>

      <div className="card overflow-auto flex-1">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-[var(--surface)]">
            <tr className="text-left text-[var(--text-3)]">
              {["Business", "Category", "Phone", "Website / email", "Address", "Rating", ""].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.place_key} className="border-t border-[var(--border)] align-top">
                <td className="px-3 py-2">
                  <p className="font-semibold text-[var(--text)]">{r.title || "—"}</p>
                  {r.status && /closed/i.test(r.status) && <span className="text-[10px] text-red-400">{r.status}</span>}
                </td>
                <td className="px-3 py-2 text-[var(--text-2)]">{r.category || "—"}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  {r.phone_e164 ? (
                    <a href={`tel:${r.phone_e164}`} className="text-[var(--text-2)] hover:text-blue-400">
                      {r.phone_e164}{r.phone_valid ? "" : " (unchecked)"}
                    </a>
                  ) : <span className="text-[var(--text-3)]">—</span>}
                </td>
                <td className="px-3 py-2 max-w-[240px]">
                  {r.own_website && r.website ? (
                    <a href={r.website} target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:underline truncate block">{r.domain || r.website}</a>
                  ) : <span className="text-[var(--text-3)]">—</span>}
                  {r.emails.slice(0, 2).map((e) => <p key={e} className="text-[var(--text-3)] truncate">{e}</p>)}
                </td>
                <td className="px-3 py-2 text-[var(--text-3)] max-w-[260px]">
                  <p className="truncate" title={r.address}>{r.address || "—"}</p>
                  <p>{[r.city, r.state, r.country].filter(Boolean).join(", ")}</p>
                </td>
                <td className="px-3 py-2 whitespace-nowrap text-[var(--text-2)]">
                  {r.rating ? <>★ {r.rating.toFixed(1)} <span className="text-[var(--text-3)]">({fmt(r.review_count)})</span></> : "—"}
                </td>
                <td className="px-3 py-2">
                  {r.link && (
                    <a href={r.link} target="_blank" rel="noopener noreferrer" title="Open in Google Maps" className="text-[var(--text-3)] hover:text-blue-400">
                      <ExternalLink size={13} />
                    </a>
                  )}
                </td>
              </tr>
            ))}
            {!loading && rows.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-10 text-center text-[var(--text-3)]">No places match these filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-end gap-2 text-xs">
        <button className="btn-ghost text-xs" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>Previous</button>
        <span className="text-[var(--text-3)]">Page {page} of {fmt(pages)}</span>
        <button className="btn-ghost text-xs" disabled={page >= pages || loading} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </div>
  );
}
