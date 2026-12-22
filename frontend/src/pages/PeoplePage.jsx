import { useState, useEffect, useCallback, Fragment, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Users, Search, Filter, Download, RefreshCw,
  Phone, Mail, MapPin, X,
  Globe, Building2, Database, Linkedin, Navigation,
} from "lucide-react";
import { fpGetDatabase, fpGetStats, fpGetColumns, fpRefresh } from "../api";
import toast from "react-hot-toast";
import useRowSelection from "../useRowSelection";
import { ExportMenu, SelectionBar, SelectAllCheckbox, RowCheckbox, selectedRowStyle } from "../components/RowSelection";
import { CheckHeader, CheckCell, withoutCheckCols } from "../components/CheckBadges";
import QueryBuilder, { qbFiltersToParams, paramsToQbFilters } from "../components/QueryBuilder";
import QuickFilters, { NO_QUICK_FILTERS, quickFilterParams } from "../components/QuickFilters";
import CountryPicker from "../components/CountryPicker";
import CountryNote from "../components/CountryNote";
import { countryFromUrl, withoutCountryFilters, rememberCountry, rememberedCountry } from "../countryState";

// ── Parse PostgreSQL text array literal "{a,b,c}" → ["a","b","c"] ──
const parsePgArray = (v) => {
  if (!v || v === "{}") return [];
  if (Array.isArray(v)) return v.filter(Boolean);
  return v.replace(/^\{|\}$/g, "").split(",").map(s => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
};

// ── Click-to-expand cell: shows first value + "+N" badge → popover on click ──
function MultiValueCell({ values, hrefFn, Icon, color }) {
  const [open, setOpen] = useState(false);
  if (!values || values.length === 0) return <span style={{ color: "var(--text-3)" }}>—</span>;
  return (
    <div style={{ position: "relative", display: "inline-flex", alignItems: "center", gap: 4 }}>
      <a
        href={hrefFn(values[0])}
        style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color, textDecoration: "none", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        title={values[0]}
        onMouseEnter={e => e.currentTarget.style.textDecoration = "underline"}
        onMouseLeave={e => e.currentTarget.style.textDecoration = "none"}
      >
        <Icon size={9} style={{ flexShrink: 0 }} />
        {values[0]}
      </a>
      {values.length > 1 && (
        <button
          onClick={e => { e.stopPropagation(); setOpen(o => !o); }}
          title={`Show all ${values.length}`}
          style={{
            background: "rgba(99,102,241,0.15)", border: "1px solid rgba(99,102,241,0.35)",
            borderRadius: 4, padding: "1px 6px", fontSize: 10, cursor: "pointer",
            color: "#818cf8", fontWeight: 700, lineHeight: 1.5, flexShrink: 0,
          }}
        >+{values.length - 1}</button>
      )}
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
          <div style={{
            position: "absolute", top: "110%", left: 0, zIndex: 50,
            background: "var(--surface)", border: "1px solid var(--border)",
            borderRadius: 10, padding: "10px 14px",
            minWidth: 250, maxWidth: 340,
            boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
            display: "flex", flexDirection: "column", gap: 7,
          }}>
            <div style={{ fontSize: 10, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase", letterSpacing: "0.05em" }}>
              All {values.length}
            </div>
            {values.map((v, i) => (
              <a key={i} href={hrefFn(v)}
                style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color, textDecoration: "none", wordBreak: "break-all" }}
                onMouseEnter={e => e.currentTarget.style.textDecoration = "underline"}
                onMouseLeave={e => e.currentTarget.style.textDecoration = "none"}
              >
                <Icon size={11} style={{ flexShrink: 0 }} />{v}
              </a>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export default function PeoplePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const lastUrlSearchRef = useRef(searchParams.toString());
  const [records, setRecords] = useState([]);
  const [total, setTotal] = useState(0);
  const [totalExact, setTotalExact] = useState(true);
  const [sortNotice, setSortNotice] = useState("");
  const [stats, setStats] = useState(null);
  const [cols, setCols] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(50);
  const [sortBy, setSortBy] = useState("");
  const [sortDir, setSortDir] = useState("asc");
  const [search, setSearch] = useState("");
  
  // One-click "Verified email" / "Valid mobile" filters
  const [quick, setQuick] = useState(NO_QUICK_FILTERS);
  // Country picker: from the URL (?country=, or f_country= from category links), else the last one used
  const [country, setCountry] = useState(() => countryFromUrl(searchParams) ?? rememberedCountry());
  // Dynamic QueryBuilder Filters (initialized from URL params; country is handled by the picker)
  const [filters, setFilters] = useState(() => {
    return withoutCountryFilters(paramsToQbFilters(searchParams));
  });

  // ── Column discovery ────
  const loadColumns = useCallback(async () => {
    try {
      const { data } = await fpGetColumns();
      if (data?.columns?.length) {
        const columns = data.columns.map(k => ({
          key: k,
          label: k.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase()),
          type: k === "has_email" || k === "has_phone" ? "bool" : "text"
        }));
        setCols(columns);
      }
    } catch {
      // fallback
    }
  }, []);

  const [hasError, setHasError] = useState(false);

  // ── Load records ──────────────────────────────────────────
  // Each load gets a number; only the newest one may update the table (older, slower answers are dropped).
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const reqId = ++loadSeq.current;
    setLoading(true);
    setHasError(false);
    try {
      const filterParams = qbFiltersToParams(filters);
      const { data } = await fpGetDatabase({
        page, limit,
        sort_by: sortBy, sort_dir: sortDir,
        search,
        ...filterParams,
        ...quickFilterParams(quick),
        ...(country ? { country } : {}),
      });
      if (reqId !== loadSeq.current) return; // replaced by a newer request
      const recordsData = data.records || [];
      if (!sortBy) {
        recordsData.sort((a, b) => {
          const getScore = (r) => {
            let score = 0;
            if (r.full_name && String(r.full_name).trim() !== "") score += 2;
            if (r.emails) {
              if (Array.isArray(r.emails) && r.emails.length > 0) score += 3;
              else if (typeof r.emails === "string" && r.emails.trim() !== "") score += 3;
            }
            if (r.phones) {
              if (Array.isArray(r.phones) && r.phones.length > 0) score += 3;
              else if (typeof r.phones === "string" && r.phones.trim() !== "") score += 3;
            }
            if (r.job_title && String(r.job_title).trim() !== "") score += 2;
            if (r.linked_url && String(r.linked_url).trim() !== "") score += 1;
            if (r.city && String(r.city).trim() !== "") score += 1;
            return score;
          };
          return getScore(b) - getScore(a);
        });
      }
      setRecords(recordsData);
      setTotal(data.total || 0);
      setTotalExact(data.total_exact !== false);
      setSortNotice(data.sort_applied === false ? (data.sort_notice || "Sorting skipped for this large result set.") : "");
      setHasError(false);
    } catch (err) {
      if (reqId !== loadSeq.current) return;
      setRecords([]);
      setTotal(0);
      setHasError(true);
      toast.error(err?.userMessage || "Failed to load People data.", { id: "people-load-error" });
    } finally {
      if (reqId === loadSeq.current) setLoading(false);
    }
  }, [page, limit, sortBy, sortDir, search, filters, quick, country]);

  useEffect(() => { loadColumns(); }, [loadColumns]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    fpGetStats().then(({ data }) => setStats(data)).catch(() => { });
  }, []);

  // Sync URL search params when navigated from Category/City Explorer or external navigation
  useEffect(() => {
    const currentSearch = searchParams.toString();
    if (currentSearch !== lastUrlSearchRef.current) {
      lastUrlSearchRef.current = currentSearch;
      const parsedFilters = withoutCountryFilters(paramsToQbFilters(searchParams));
      setFilters(parsedFilters);
      const urlCountry = countryFromUrl(searchParams);
      if (urlCountry !== null) setCountry(urlCountry);
      setPage(1);
    }
  }, [searchParams]);

  // Handle QueryBuilder filter edits (updates state and URL)
  const syncUrl = useCallback((newFilters, newCountry) => {
    const params = { ...qbFiltersToParams(newFilters), ...(newCountry ? { country: newCountry } : {}) };
    lastUrlSearchRef.current = new URLSearchParams(params).toString();
    setSearchParams(params, { replace: true });
  }, [setSearchParams]);

  const handleCountryChange = useCallback((code) => {
    setCountry(code);
    setPage(1);
    rememberCountry(code);
    syncUrl(filters, code);
  }, [filters, syncUrl]);

  const handleFiltersChange = useCallback((newFilters) => {
    setFilters(newFilters);
    setPage(1);
    const params = { ...qbFiltersToParams(newFilters), ...(country ? { country } : {}) };
    const newSearchStr = new URLSearchParams(params).toString();
    lastUrlSearchRef.current = newSearchStr;
    setSearchParams(params, { replace: true });
  }, [setSearchParams, country]);

  const handleSort = col => {
    if (sortBy === col) setSortDir(d => d === "asc" ? "desc" : "asc");
    else { setSortBy(col); setSortDir("asc"); }
    setPage(1);
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await fpRefresh();
      await Promise.all([
        loadColumns(),
        load(),
        fpGetStats().then(({ data }) => setStats(data)),
      ]);
      toast.success("Cache refreshed!");
    } catch { toast.error("Refresh failed"); }
    finally { setRefreshing(false); }
  };

  const clearAll = () => {
    setSearch("");
    setQuick(NO_QUICK_FILTERS);
    setCountry("");
    rememberCountry("");
    setFilters([]);
    syncUrl([], "");
    setPage(1);
  };

  // Selected rows (kept across pages and filters) for "Export selected"
  const selection = useRowSelection();

  const pages = Math.ceil(total / limit);
  const statRows = stats ? [
    { label: "Total People", val: stats.total, icon: Users, color: "#E23744" },
  ] : [];

  // Show all columns to ensure consistent layout and prevent columns from hiding dynamically
  const visibleCols = cols;
  const tableCols = withoutCheckCols(visibleCols);

  // ── Smart cell renderer ───────────────────────────────────
  const renderCell = (col, val) => {
    if (!val) return <span className="text-[var(--text-3)]">—</span>;
    const key = col.key.toLowerCase();

    if (key.includes("email")) {
      const emails = parsePgArray(val);
      return <MultiValueCell values={emails} hrefFn={em => `mailto:${em}`} Icon={Mail} color="#60a5fa" />;
    }

    if (key.includes("phone") || key === "mobile" || key === "contact") {
      const phones = parsePgArray(val);
      return <MultiValueCell values={phones} hrefFn={ph => `tel:${ph}`} Icon={Phone} color="#34d399" />;
    }

    if (key.includes("website") || key === "url" || key === "web" || key.includes("linkedin")) return (
      <a href={val.startsWith("http") ? val : `https://${val}`} target="_blank" rel="noreferrer"
        className="text-[var(--text-3)] hover:text-blue-400 flex items-center gap-1">
        <Globe size={10} />Visit
      </a>
    );

    if (key.includes("address") || key === "location" || key === "city" || key === "state") return (
      <span className="flex items-start gap-1 text-[var(--text-3)]">
        <MapPin size={10} className="mt-0.5 flex-shrink-0" />{val}
      </span>
    );

    if (key.includes("company") || key === "organization" || key === "employer") return (
      <span className="flex items-center gap-1 text-[var(--text-2)]">
        <Building2 size={9} className="text-purple-400 flex-shrink-0" />
        <span className="truncate max-w-[140px]" title={val}>{val}</span>
      </span>
    );

    if (key.includes("name") || key === "first_name" || key === "last_name" || key === "full_name") return (
      <p className="font-semibold text-[var(--text)]">{val}</p>
    );

    if (key.includes("industry") || key.includes("category") || key.includes("sector") || key.includes("title") || key.includes("job")) return (
      <span className="text-[var(--text-2)] truncate max-w-[180px] block" title={val}>{val}</span>
    );

    if (key === "lat" || key === "latitude") {
      const lat = parseFloat(val);
      if (isNaN(lat)) return <span className="text-[var(--text-3)]">—</span>;
      return <span className="font-mono text-[10px] text-[var(--text-3)]">{lat.toFixed(6)}</span>;
    }

    if (key === "long" || key === "lng" || key === "longitude") {
      const lng = parseFloat(val);
      if (isNaN(lng)) return <span className="text-[var(--text-3)]">—</span>;
      return <span className="font-mono text-[10px] text-[var(--text-3)]">{lng.toFixed(6)}</span>;
    }

    return (
      <span className="text-[var(--text-2)] truncate max-w-[180px] block" title={val}>{val}</span>
    );
  };

  return (
    <div className="flex flex-col gap-5 h-full">

      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-bold text-[var(--text)] flex items-center gap-2">
            <Users size={22} className="text-[var(--accent)]" />
            People
          </h2>
          {/* <p className="text-sm text-[var(--text-3)] mt-0.5">
            {total.toLocaleString()} records {" "}
            <span className="font-mono text-[11px] opacity-60">final_people</span>
          </p> */}
        </div>
        <div className="flex gap-2 flex-wrap">
          <ExportMenu selection={selection} cols={cols} pageRows={records} base={"people"} />
          <button onClick={handleRefresh} disabled={refreshing || loading} className="btn-ghost text-xs gap-1.5">
            <RefreshCw size={13} className={refreshing || loading ? "animate-spin" : ""} />
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {/* Stats */}
      {statRows.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {statRows.map(s => (
            <div key={s.label} className="card p-4 flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0"
                style={{ background: `${s.color}22` }}>
                <s.icon size={16} style={{ color: s.color }} />
              </div>
              <div>
                <p className="text-xl font-bold text-[var(--text)]">{s.val?.toLocaleString() ?? "—"}</p>
                <p className="text-[10px] text-[var(--text-3)] uppercase tracking-wide">{s.label}</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Controls: Search & Rows per page */}
      <div className="flex flex-col sm:flex-row gap-3 items-end flex-wrap">
        {/* Country */}
        <div>
          <label className="text-[9px] font-semibold uppercase tracking-widest text-[var(--text-3)] mb-1 block">Country</label>
          <CountryPicker kind="people" value={country} onChange={handleCountryChange} />
        </div>

        {/* Name search */}
        <div className="relative w-full sm:w-72">
          <label className="text-[9px] font-semibold uppercase tracking-widest text-[var(--text-3)] mb-1 block">Name Search</label>
          <div className="relative">
            <Search size={10} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
            <input className="input pl-7 text-xs w-full" placeholder="Full name…"
              value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} />
          </div>
        </div>

        {/* Rows per page */}
        <div className="w-full sm:w-32">
          <label className="text-[9px] font-semibold uppercase tracking-widest text-[var(--text-3)] mb-1 block">Rows / Page</label>
          <select className="input text-xs w-full" value={limit} onChange={e => { setLimit(Number(e.target.value)); setPage(1); }}>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100</option>
            <option value={250}>250</option>
            <option value={500}>500</option>
          </select>
        </div>

        {/* Quick filters (right side) */}
        <QuickFilters busy={loading} className="sm:ml-auto" value={quick} onChange={(q) => { setQuick(q); setPage(1); }} />
      </div>

      <CountryNote country={country} kind="people" total={total} totalExact={totalExact} loading={loading} noun="people" />

      {/* Supabase/Airtable style filter query builder */}
      <QueryBuilder
        country={country}
        columns={cols}
        filters={filters}
        onChange={handleFiltersChange}
      />

      <SelectionBar selection={selection} cols={cols} pageRows={records} base={"people"} />

      {/* Table */}
      <div className="card overflow-hidden flex-1">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] bg-[var(--surface-2)]">
                <SelectAllCheckbox selection={selection} pageRows={records} />
                <CheckHeader />
                {tableCols.map(c => (
                  <Fragment key={c.key}>
                    <th onClick={() => handleSort(c.key)}
                      className="text-left px-3 py-3 text-[var(--text-3)] font-semibold uppercase tracking-wider text-[10px] whitespace-nowrap cursor-pointer hover:text-[var(--text-2)] select-none">
                      {c.label}{sortBy === c.key ? (sortDir === "asc" ? " ↑" : " ↓") : ""}
                    </th>
                    {(c.key === "long" || c.key === "lng" || c.key === "longitude") && (
                      <th className="text-left px-3 py-3 text-[var(--text-3)] font-semibold uppercase tracking-wider text-[10px] whitespace-nowrap">
                        <span className="flex items-center gap-1"><Navigation size={10} />Maps</span>
                      </th>
                    )}
                  </Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={`skel-${idx}`} className="border-b border-[var(--border)] animate-pulse">
                    <td className="w-9" /><td />
                    {(tableCols.length > 0 ? tableCols : Array.from({ length: 6 })).map((_, ci) => (
                      <td key={ci} className="px-3 py-3">
                        <div className="h-4 bg-[var(--surface-2)] rounded" style={{ width: `${55 + (ci * 19) % 60}px` }} />
                      </td>
                    ))}
                  </tr>
                ))
              ) : hasError ? (
                <tr>
                  <td colSpan={tableCols.length + 2} className="py-16 text-center text-[var(--text-3)]">
                    <RefreshCw size={32} className="mx-auto mb-3 opacity-50 text-red-400" />
                    <p className="text-sm font-semibold text-red-400">Failed to load records after automatic retries</p>
                    <p className="text-[11px] mt-1 opacity-60">The server took too long to respond. Click below to try again.</p>
                    <button
                      onClick={load}
                      className="mt-4 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs rounded-lg transition-colors inline-flex items-center gap-2"
                    >
                      <RefreshCw size={12} /> Retry Loading
                    </button>
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={tableCols.length + 2} className="py-16 text-center text-[var(--text-3)]">
                    <Database size={32} className="mx-auto mb-3 opacity-30" />
                    <p>No records found.</p>
                    <p className="text-[10px] mt-1 opacity-60">Try adjusting your search or clearing filters.</p>
                  </td>
                </tr>
              ) : records.map((r, i) => (
                <tr key={i} className="border-b border-[var(--border)] hover:bg-[var(--surface-2)] transition-colors" style={selectedRowStyle(selection, r)}>
                  <RowCheckbox selection={selection} pageRows={records} index={i} />
                  <CheckCell row={r} />
                  {tableCols.map(c => (
                    <Fragment key={c.key}>
                      <td className="px-3 py-2.5">
                        {renderCell(c, r[c.key])}
                      </td>
                      {(c.key === "long" || c.key === "lng" || c.key === "longitude") && (
                        <td className="px-3 py-2.5">
                          {r.lat && r.long ? (
                            <a
                              href={`https://www.google.com/maps?q=${r.lat},${r.long}`}
                              target="_blank"
                              rel="noreferrer"
                              title={`Open in Google Maps (${r.lat}, ${r.long})`}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-semibold transition-all"
                              style={{
                                background: "rgba(66,133,244,0.12)",
                                color: "#4285f4",
                                border: "1px solid rgba(66,133,244,0.25)",
                                whiteSpace: "nowrap",
                              }}
                              onMouseEnter={e => { e.currentTarget.style.background = "rgba(66,133,244,0.22)"; }}
                              onMouseLeave={e => { e.currentTarget.style.background = "rgba(66,133,244,0.12)"; }}
                            >
                              <Navigation size={10} />
                              View Map
                            </a>
                          ) : (
                            <span className="text-[var(--text-3)] text-[10px]">—</span>
                          )}
                        </td>
                      )}
                    </Fragment>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {sortNotice && (
          <div className="px-4 py-2 text-xs text-[var(--text-3)] border-t border-[var(--border)]">
            Showing unsorted results. {sortNotice}
          </div>
        )}
        {/* Pagination */}
        {pages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-[var(--border)]">
            <span className="text-xs text-[var(--text-3)]">
              Page {page} of {pages} · {totalExact ? "" : "about "}{total.toLocaleString()} total records
            </span>
            <div className="flex gap-1">
              <button onClick={() => setPage(1)} disabled={page === 1} className="btn-ghost text-xs px-2 py-1 disabled:opacity-40">«</button>
              <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="btn-ghost text-xs px-2 py-1 disabled:opacity-40">‹ Prev</button>
              <button onClick={() => setPage(p => Math.min(pages, p + 1))} disabled={page === pages} className="btn-ghost text-xs px-2 py-1 disabled:opacity-40">Next ›</button>
              <button onClick={() => setPage(pages)} disabled={page === pages} className="btn-ghost text-xs px-2 py-1 disabled:opacity-40">»</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
