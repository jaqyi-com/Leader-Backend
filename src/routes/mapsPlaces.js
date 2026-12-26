"use strict";
// ============================================================
// GOOGLE MAPS PLACES — Route Handler (read only)
// ============================================================
// Data source : Neon final.gmaps_places (filled nightly by the ETL's gmaps_sync from the Google Maps scraper)
//   ~200k places: name, category, phone (checked), own website, emails, address, city/state/country,
//   rating, review count, Google link; company_uuid links a place to its final.companies row.
//
//   GET /         list with filters (q, city, category, country, has_website, has_phone, has_email,
//                 min_rating, open_only) and sort (reviews | rating | name), page/limit
//   GET /facets   top countries / cities / categories with counts (cached 10 min)
// The table is small, so exact counts are cheap. All user input goes through bind parameters.
// ============================================================

const express = require("express");
const router = express.Router();
const { query: pgQuery } = require("../db/cloudSql");
const { cacheGet, cacheSet } = require("../db/redis");
const { escapeLike, hasNoSearchableChars, sendSearchError } = require("../utils/searchFilters");
const logger = require("../utils/logger").forAgent("MapsPlaces");

const TABLE = `"final"."gmaps_places"`;
const COLS = `place_key, company_uuid, title, category, phone_e164, phone_valid, phone_type, website, domain,
  own_website, emails, address, city, state, postal_code, country, latitude, longitude, rating, review_count,
  status, link, search_category, search_town, scraped_at`;
const SORTS = {
  reviews: "review_count DESC NULLS LAST, title ASC",
  rating: "rating DESC NULLS LAST, review_count DESC NULLS LAST",
  name: "title ASC",
};
const FACETS_KEY = "cache:maps-places-facets-v1";
const MAX_OFFSET = 10000;

const truthy = (v) => v === "true" || v === "1" || v === true;
const text = (v) => (v === undefined || v === null ? "" : String(v).trim());

function buildWhere(q) {
  const where = [];
  const vals = [];
  const add = (sql, val) => { vals.push(val); where.push(sql.replace("?", `$${vals.length}`)); };

  const search = text(q.q || q.search);
  if (search) {
    if (hasNoSearchableChars(search)) where.push("FALSE");
    else add("title ILIKE ?", `%${escapeLike(search)}%`);
  }
  if (text(q.city)) add("lower(city) = lower(?)", text(q.city));
  if (text(q.state)) add("lower(state) = lower(?)", text(q.state));
  if (text(q.country)) add("upper(country) = upper(?)", text(q.country));
  if (text(q.category)) add("lower(category) = lower(?)", text(q.category));
  if (text(q.category_like)) {
    const c = text(q.category_like);
    if (hasNoSearchableChars(c)) where.push("FALSE");
    else add("category ILIKE ?", `%${escapeLike(c)}%`);
  }
  if (truthy(q.has_website)) where.push("own_website IS TRUE AND coalesce(website,'') <> ''");
  if (truthy(q.has_phone)) where.push("phone_valid IS TRUE");
  if (truthy(q.has_email)) where.push("coalesce(emails,'') NOT IN ('', '{}', '[]')");
  if (truthy(q.open_only)) where.push("coalesce(status,'') NOT ILIKE '%closed%'");
  const minRating = parseFloat(q.min_rating);
  if (Number.isFinite(minRating) && minRating > 0) add("rating >= ?", minRating);
  return { whereStr: where.length ? `WHERE ${where.join(" AND ")}` : "", vals };
}

router.get("/", async (req, res) => {
  const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const offset = (pageNum - 1) * limitNum;
  if (offset > MAX_OFFSET) {
    return res.status(400).json({ error: `Only the first ${MAX_OFFSET.toLocaleString()} results can be paged; add a filter.` });
  }
  const order = SORTS[req.query.sort] || SORTS.reviews;
  const { whereStr, vals } = buildWhere(req.query);
  try {
    const [data, count] = await Promise.all([
      pgQuery(`SELECT ${COLS} FROM ${TABLE} ${whereStr} ORDER BY ${order} LIMIT ${limitNum} OFFSET ${offset}`, vals, 20000),
      pgQuery(`SELECT count(*)::int AS n FROM ${TABLE} ${whereStr}`, vals, 20000),
    ]);
    res.set("Cache-Control", "private, no-cache");
    res.json({
      data: data.rows.map((r) => ({
        ...r,
        emails: parseList(r.emails),
        rating: r.rating === null ? null : Number(r.rating),
        review_count: r.review_count === null ? null : Number(r.review_count),
      })),
      total: count.rows[0].n,
      page: pageNum,
      limit: limitNum,
    });
  } catch (err) {
    logger.error(`list failed: ${err.message}`);
    sendSearchError(res, err);
  }
});

router.get("/facets", async (req, res) => {
  try {
    const cached = await cacheGet(FACETS_KEY);
    if (cached) return res.json(cached);
    const top = (col, n) => pgQuery(
      `SELECT ${col} AS value, count(*)::int AS count FROM ${TABLE}
       WHERE coalesce(${col},'') <> '' GROUP BY 1 ORDER BY 2 DESC LIMIT ${n}`, [], 20000);
    const [total, countries, cities, categories] = await Promise.all([
      pgQuery(`SELECT count(*)::int AS n,
                      count(*) FILTER (WHERE own_website IS TRUE)::int AS with_website,
                      count(*) FILTER (WHERE phone_valid IS TRUE)::int AS with_phone,
                      count(*) FILTER (WHERE coalesce(emails,'') NOT IN ('', '{}', '[]'))::int AS with_email
               FROM ${TABLE}`, [], 20000),
      top("country", 30), top("city", 60), top("category", 80),
    ]);
    const out = { totals: total.rows[0], countries: countries.rows, cities: cities.rows, categories: categories.rows };
    await cacheSet(FACETS_KEY, out, 600);
    res.json(out);
  } catch (err) {
    logger.error(`facets failed: ${err.message}`);
    sendSearchError(res, err);
  }
});

function parseList(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.filter(Boolean);
  const s = String(v).trim();
  if (s.startsWith("[")) {
    try { return JSON.parse(s).filter(Boolean); } catch { /* fall through */ }
  }
  return s.replace(/^\{|\}$/g, "").split(",").map((x) => x.trim().replace(/^"|"$/g, "")).filter(Boolean);
}

module.exports = router;
module.exports.buildWhere = buildWhere;
