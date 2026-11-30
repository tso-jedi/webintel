// =============================================================================
// Merchant Intel backend  (v3.2 — application context, hard gates, principal
// screening, name-collision filtering, calibrated confidence)
// -----------------------------------------------------------------------------
// POST /api/enrich  { query, region, application?, refresh? }  -> unified intel report
//
// v3 changes (see README "What changed in v3"):
//   - Optional APPLICATION CONTEXT (declared vertical, volume, entity, principals,
//     linked companies, referral partner) via JSON body or top-bar "|" syntax.
//   - Direct website check: live / maintenance / password / coming soon / parked /
//     suspended / blocked. Not-live is a hard gate (verdict HOLD).
//   - Declared-vs-observed mismatch checks, entity verification (OpenCorporates
//     optional + grounded Claude registry lookup), principal + linked-company screening.
//   - Name-collision filter on sources and adverse flags; flag URLs must come from
//     real web_search results.
//   - Affiliate/MLM and recurring-billing signal detection from site content;
//     Visa high-brand-risk MCC floors.
//   - Outreach suppressed for partner-referred files.
//   - Confidence computed from what was actually verified, with reasons.
//   - Fixes: "https://domain/" input no longer breaks DNS/RDAP/Hunter; vendor
//     "sources_used" only true when data came back. 24h cache. Optional access token.
//
// Deterministic rules live in checks.js so the model can never override a gate.
// Requires Node >= 18.
// =============================================================================

import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import tls from "node:tls";
import net from "node:net";
import "dotenv/config";
import {
  VERSION, cleanDomain, parseQuery, normalizeApplication, coreName, stateToJurisdiction,
  htmlToText, htmlTitle, extractLinks, detectPlatform, policyLinks, pickFollowLinks,
  classifySite, scanSignals, buildNeedles, splitCitations, filterFlags, cleanScreening,
  foldScreeningIntoFlags, mergeEntity, entityMismatches, deterministicMismatches,
  mergeMismatches, evaluateGates, applyGuards, computeConfidence, primaryMccs,
  parseWhoisField, parseRegistrar,
  ageInfo, buildAges, scrubAgeClaims, scrubAgeProse, ageObservations, hunterSocial, socialFromLinks, mergeSocial,
  policyCandidates, judgePolicyPage, fillPolicyFromSections, tollFreeNumbers, phoneSelling, extractOperators,
  matchAgentAddress, cleanRelatedBrands, similarwebReason, rankTier, parseNegativeDb, matchNegativeDb,
  splitSelfScreening, embeddedText, markUnreadablePolicies, READABLE_MIN_CHARS,
} from "./checks.js";
import fs from "node:fs";
import { PACK_VERSION, detectPacks, isStartupFile, buildVerticalRequirements, checkProhibited, settleTravelMcc, evaluateCorepayRules } from "./verticals.js";

const {
  ANTHROPIC_API_KEY,
  ANTHROPIC_MODEL = "claude-sonnet-4-6",
  SIMILARWEB_API_KEY,
  BUILTWITH_API_KEY,
  HUNTER_API_KEY,
  OPENCORPORATES_API_TOKEN,
  DEAL_DESK_TOKEN,
  CLOUDFLARE_API_TOKEN,
  NEGATIVE_DB_JSON,
  NEGATIVE_DB_URL,
  NEGATIVE_DB_TOKEN,
  CACHE_TTL_HOURS = "24",
  WEB_SEARCH_MAX_USES = "10",
  SITE_CHECK_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  PORT = 3001,
  ALLOWED_ORIGINS = "*",
} = process.env;

const app = express();
app.use(express.json({ limit: "256kb" }));
app.use(cors({ origin: ALLOWED_ORIGINS === "*" ? true : ALLOWED_ORIGINS.split(",").map((s) => s.trim()) }));

const ok = (r) => r && r.ok;
const num = (n) => (typeof n === "number" ? n.toLocaleString("en-US") : null);

function trafficTier(v) {
  if (v == null) return "unknown";
  if (v >= 50e6) return "Very high (50M+/mo)";
  if (v >= 10e6) return "High (10-50M/mo)";
  if (v >= 1e6) return "Mid (1-10M/mo)";
  if (v >= 1e5) return "Low-mid (100K-1M/mo)";
  if (v >= 1e4) return "Low (10-100K/mo)";
  return "Minimal (<10K/mo)";
}

const ISO = {4:"Afghanistan",32:"Argentina",36:"Australia",40:"Austria",56:"Belgium",76:"Brazil",100:"Bulgaria",124:"Canada",152:"Chile",156:"China",170:"Colombia",191:"Croatia",196:"Cyprus",203:"Czechia",208:"Denmark",233:"Estonia",246:"Finland",250:"France",276:"Germany",300:"Greece",344:"Hong Kong",348:"Hungary",356:"India",360:"Indonesia",372:"Ireland",376:"Israel",380:"Italy",392:"Japan",410:"South Korea",428:"Latvia",440:"Lithuania",442:"Luxembourg",458:"Malaysia",484:"Mexico",528:"Netherlands",554:"New Zealand",578:"Norway",586:"Pakistan",604:"Peru",608:"Philippines",616:"Poland",620:"Portugal",642:"Romania",643:"Russia",682:"Saudi Arabia",688:"Serbia",702:"Singapore",703:"Slovakia",705:"Slovenia",710:"South Africa",724:"Spain",752:"Sweden",756:"Switzerland",764:"Thailand",792:"Turkey",804:"Ukraine",784:"UAE",826:"United Kingdom",840:"United States",704:"Vietnam"};
const countryName = (c) => ISO[c] || `Country ${c}`;

function dateWindow() {
  const d = new Date(); d.setMonth(d.getMonth() - 1);
  const end = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  d.setMonth(d.getMonth() - 2);
  const start = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  return { start, end };
}
async function jsonFetch(url, opts) {
  const r = await fetch(url, { signal: AbortSignal.timeout(12000), ...opts });
  if (!ok(r)) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}

// ---- optional access token ----------------------------------------------------
// The repo is public and the Render URL is guessable. If DEAL_DESK_TOKEN is set,
// /api/enrich requires header  x-deal-desk-token: <token>  (or Authorization: Bearer).
function requireToken(req, res, next) {
  if (!DEAL_DESK_TOKEN) return next();
  const got = req.get("x-deal-desk-token") || (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(String(got || ""));
  const b = Buffer.from(DEAL_DESK_TOKEN);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  return res.status(401).json({ error: "unauthorized — set the Deal Desk token" });
}

// ---- 24h report cache (report JSON only, no raw contact dumps) -------------------
const cache = new Map();
const TTL = Number(CACHE_TTL_HOURS) * 3600e3;
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > TTL) { cache.delete(key); return null; }
  return hit.v;
}
function cacheSet(key, v) {
  cache.set(key, { t: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
}

// ---- resolve name -> domain ------------------------------------------------
async function resolveDomain(query) {
  const cleaned = cleanDomain(query);
  if (cleaned) return cleaned;
  try {
    const arr = await jsonFetch(`https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(query.trim())}`);
    if (Array.isArray(arr) && arr[0]?.domain) return arr[0].domain.toLowerCase();
  } catch {}
  return null;
}

// ---- FREE: domain age (RDAP first, WHOIS fallback) -------------------------
async function rdap(domain) {
  try {
    const r = await fetch(`https://rdap.org/domain/${domain}`, { signal: AbortSignal.timeout(8000) });
    if (!ok(r)) return null;
    const j = await r.json();
    const ev = j.events || [];
    const created = ev.find((e) => e.eventAction === "registration")?.eventDate || null;
    const changed = ev.find((e) => e.eventAction === "last changed")?.eventDate || null;
    let registrar = null;
    for (const e of j.entities || []) {
      if ((e.roles || []).includes("registrar")) {
        const vc = e.vcardArray?.[1] || [];
        const fn = vc.find((x) => x[0] === "fn");
        registrar = fn ? fn[3] : null;
      }
    }
    return { created, changed, registrar };
  } catch { return null; }
}
function whoisQuery(server, query) {
  return new Promise((resolve) => {
    let data = "";
    const sock = net.connect(43, server, () => sock.write(query + "\r\n"));
    sock.setTimeout(6000);
    sock.on("data", (d) => (data += d.toString()));
    sock.on("close", () => resolve(data));
    sock.on("timeout", () => { sock.destroy(); resolve(data); });
    sock.on("error", () => resolve(data));
  });
}
async function whoisLookup(domain) {
  try {
    const tld = domain.split(".").pop();
    const iana = await whoisQuery("whois.iana.org", tld);
    const m = iana.match(/whois:\s*(\S+)/i);
    if (!m) return null;
    return await whoisQuery(m[1].trim(), domain);
  } catch { return null; }
}
const parseField = parseWhoisField; // WHOIS field parsing lives in checks.js (tested there)
async function domainAge(domain) {
  let created = null, registrar = null, changed = null, source = null;
  const rd = await rdap(domain);
  if (rd && rd.created) { created = rd.created; registrar = rd.registrar; changed = rd.changed; source = "RDAP"; }
  else {
    const w = await whoisLookup(domain);
    created = parseField(w, ["Creation Date", "Created On", "created", "Registered On", "Registration Date", "Registered"]);
    registrar = parseRegistrar(w);
    source = created ? "WHOIS" : null;
  }
  const age = ageInfo(created)?.label || null; // worked out from the date against today
  return { created, changed, registrar, age, source };
}

// ---- FREE: DNS fingerprint -------------------------------------------------
function nsProvider(ns) {
  if (!ns || !ns.length) return null;
  const s = ns.join(" ").toLowerCase();
  if (s.includes("cloudflare")) return "Cloudflare";
  if (s.includes("awsdns")) return "AWS Route 53";
  if (s.includes("domaincontrol")) return "GoDaddy";
  if (s.includes("googledomains") || s.includes("google.com")) return "Google";
  if (s.includes("nsone.net")) return "NS1";
  if (s.includes("akam")) return "Akamai";
  if (s.includes("azure-dns")) return "Azure DNS";
  if (s.includes("dnsimple")) return "DNSimple";
  if (s.includes("digitalocean")) return "DigitalOcean";
  return ns[0];
}
function mxProvider(mx) {
  if (!mx || !mx.length) return null;
  const s = mx.join(" ").toLowerCase();
  if (s.includes("google")) return "Google Workspace";
  if (s.includes("outlook") || s.includes("protection.outlook")) return "Microsoft 365";
  if (s.includes("pphosted") || s.includes("proofpoint")) return "Proofpoint";
  if (s.includes("mimecast")) return "Mimecast";
  if (s.includes("zoho")) return "Zoho";
  if (s.includes("proton")) return "Proton";
  if (s.includes("sendgrid")) return "SendGrid";
  if (s.includes("mailgun")) return "Mailgun";
  if (s.includes("amazonses") || s.includes("amazonaws")) return "Amazon SES";
  return mx[0];
}
async function dnsIntel(domain) {
  const out = {};
  await Promise.all([
    dns.resolveNs(domain).then((x) => (out.ns = x)).catch(() => {}),
    dns.resolveMx(domain).then((x) => (out.mx = x.sort((a, b) => a.priority - b.priority).map((m) => m.exchange))).catch(() => {}),
    dns.resolve4(domain).then((x) => (out.a = x)).catch(() => {}),
    dns.resolveTxt(domain).then((x) => (out.txt = x.map((t) => t.join("")))).catch(() => {}),
  ]);
  out.spf = (out.txt || []).find((t) => /^v=spf1/i.test(t)) || null;
  if (out.a && out.a[0]) { try { const p = await dns.reverse(out.a[0]); out.ptr = p && p[0]; } catch {} }
  return out;
}

// ---- FREE: TLS cert issuer -------------------------------------------------
function sslIntel(domain) {
  return new Promise((resolve) => {
    try {
      const s = tls.connect({ host: domain, port: 443, servername: domain, timeout: 6000, rejectUnauthorized: false }, () => {
        const c = s.getPeerCertificate();
        resolve({ issuer: (c.issuer && (c.issuer.O || c.issuer.CN)) || null, valid_from: c.valid_from || null, valid_to: c.valid_to || null });
        s.end();
      });
      s.on("error", () => resolve(null));
      s.on("timeout", () => { s.destroy(); resolve(null); });
    } catch { resolve(null); }
  });
}

async function domainIntel(domain) {
  const [age, dnsd, ssl] = await Promise.all([
    domainAge(domain).catch(() => null),
    dnsIntel(domain).catch(() => null),
    sslIntel(domain).catch(() => null),
  ]);
  return { age, dns: dnsd, http: null, ssl };
}

// ---- Website check: status, content signals, policies, platform ---------------
async function fetchPage(url, timeoutMs = 9000) {
  try {
    const r = await fetch(url, {
      redirect: "follow",
      headers: { "user-agent": SITE_CHECK_USER_AGENT, accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const type = r.headers.get("content-type") || "";
    const html = !type || /html|text/i.test(type) ? (await r.text()).slice(0, 1_500_000) : "";
    return { httpStatus: r.status, finalUrl: r.url, html, headers: r.headers };
  } catch (e) {
    return { error: e?.name === "TimeoutError" ? "timeout" : e?.cause?.code || e?.message || "fetch failed" };
  }
}

function headerIntel(page) {
  const h = page?.headers;
  if (!h) return null;
  let cdn = null;
  if (h.get("cf-ray")) cdn = "Cloudflare";
  else if (h.get("x-amz-cf-id")) cdn = "Amazon CloudFront";
  else if ((h.get("x-served-by") || "").includes("cache") || (h.get("via") || "").includes("varnish")) cdn = "Fastly/Varnish";
  else if (h.get("x-akamai-transformed")) cdn = "Akamai";
  return { final_url: page.finalUrl, server: h.get("server"), cdn, powered: h.get("x-powered-by") };
}

// Fetch every policy candidate (homepage links first, then the usual paths) and
// mark a policy found only when its page actually loads.
async function checkPolicies(links, base, homeText) {
  const cands = policyCandidates(links, base);
  const detail = {};
  const texts = {};
  await Promise.all(Object.entries(cands).map(async ([key, list]) => {
    let best = null;
    for (const c of list.slice(0, 5)) {
      const page = await fetchPage(c.url, 6000);
      const v = judgePolicyPage({ key, via: c.via, requestedUrl: c.url, page, homeText });
      if (v.found) { best = v; texts[key] = htmlToText(page.html).slice(0, 30000); break; }
      if (!best || (v.state === "check_manually" && best.state !== "check_manually") || (v.via === "link" && best.via !== "link" && best.state !== "check_manually")) best = v;
    }
    detail[key] = best || { key, found: false, state: "not_loaded", reason: "no link on the homepage and no usual path", via: null, url: null };
    detail[key].tried = list.slice(0, 5).length;
  }));
  return { detail: fillPolicyFromSections(detail, texts), texts };
}

async function siteCheck(domain) {
  let page = await fetchPage(`https://${domain}`);
  if (page.error) {
    const alt = await fetchPage(`http://${domain}`);
    if (!alt.error) page = alt;
  }
  const site = classifySite({ inputDomain: domain, ...page });
  // A page that answers 200 with almost no text is rendered in the browser by
  // JavaScript. Nothing was read, so nothing may be reported as "missing".
  site.content_readable = !(site.status === "live" && (site.text_length || 0) < READABLE_MIN_CHARS);
  const texts = [];
  const excerpts = [];
  const followed = [];
  let policies = {};
  let policy_detail = {};
  let platform = null;
  let links = [];
  if (page.html) {
    const base = page.finalUrl || `https://${domain}`;
    links = extractLinks(page.html, base);
    const homeText = `${htmlTitle(page.html)} ${htmlToText(page.html)}`;
    texts.push(homeText);
    excerpts.push(homeText.slice(0, 2500));
    if (!site.content_readable) { const emb = embeddedText(page.html); if (emb) { texts.push(emb); excerpts.push(`[meta tags / structured data] ${emb.slice(0, 1200)}`); } }
    platform = detectPlatform(page.html);
    if (site.status === "live") {
      const targets = pickFollowLinks(links, domain, 4);
      const [pages, pol] = await Promise.all([
        Promise.all(targets.map((u) => fetchPage(u, 6000))),
        checkPolicies(links, base, htmlToText(page.html)).catch(() => ({ detail: {}, texts: {} })),
      ]);
      pages.forEach((p, i) => {
        if (p.html && p.httpStatus < 400) {
          const t = htmlToText(p.html);
          texts.push(t);
          excerpts.push(`[${targets[i]}] ${t.slice(0, 600)}`);
          followed.push(targets[i]);
        }
      });
      policy_detail = site.content_readable ? pol.detail : markUnreadablePolicies(pol.detail);
      for (const [k, t] of Object.entries(pol.texts)) { texts.push(t); excerpts.push(`[${k} policy] ${t.slice(0, 400)}`); }
      // `policies` keeps its v3 shape (url or null) but is now only set when the page loaded.
      policies = Object.fromEntries(Object.entries(policy_detail).map(([k, v]) => [k, v.found ? v.url : null]));
    }
  }
  const signals = scanSignals(texts);
  const allText = texts.join(" \n ");
  const phone = { ...phoneSelling(signals), toll_free_numbers: tollFreeNumbers(texts), tel_links: (String(page.html || "").match(/href\s*=\s*["']tel:/gi) || []).length };
  return {
    site: { ...site, platform, policies, policy_detail, policies_checked: site.status === "live" && !!page.html, pages_scanned: texts.length, followed, phone, operators: extractOperators(allText) },
    signals,
    links,
    social: socialFromLinks(links),
    text: allText.slice(0, 200000),
    excerpt: excerpts.join("\n").slice(0, 5000),
    http: headerIntel(page),
  };
}

// ---- Registry: OpenCorporates (optional key) -------------------------------------
async function registryLookup(application) {
  if (!OPENCORPORATES_API_TOKEN || !application?.legal_name) return null;
  const params = new URLSearchParams({ q: application.legal_name, api_token: OPENCORPORATES_API_TOKEN, per_page: "5" });
  const jur = stateToJurisdiction(application.entity_state);
  if (jur) params.set("jurisdiction_code", jur);
  try {
    const j = await jsonFetch(`https://api.opencorporates.com/v0.4/companies/search?${params}`);
    const list = (j.results?.companies || []).map((x) => x.company).filter(Boolean);
    const want = coreName(application.legal_name);
    const hit = list.find((c) => coreName(c.name) === want);
    if (!hit) return { verified: false, source: "OpenCorporates", candidates: list.slice(0, 3).map((c) => c.name) };
    let officers = [];
    try {
      const d = await jsonFetch(`https://api.opencorporates.com/v0.4/companies/${hit.jurisdiction_code}/${encodeURIComponent(hit.company_number)}?api_token=${OPENCORPORATES_API_TOKEN}`);
      officers = (d.results?.company?.officers || []).map((o) => o.officer).filter(Boolean)
        .map((o) => ({ name: o.name, position: o.position, inactive: !!o.inactive }));
    } catch {}
    return {
      verified: true, source: "OpenCorporates", legal_name: hit.name, registry_id: hit.company_number,
      jurisdiction: hit.jurisdiction_code, status: hit.current_status, formation_date: hit.incorporation_date,
      company_type: hit.company_type, registered_address: hit.registered_address_in_full || null,
      officers, source_url: hit.opencorporates_url, registered_address_type: "unknown",
    };
  } catch (e) {
    return { verified: false, source: "OpenCorporates", error: e.message };
  }
}

// ---- SimilarWeb ------------------------------------------------------------
// Returns the data AND why it was empty, so the report can say so.
async function similarweb(domain) {
  const errors = [];
  const out = {};
  if (SIMILARWEB_API_KEY) {
    const { start, end } = dateWindow();
    const SW = "https://api.similarweb.com/v1/website";
    const base = `api_key=${SIMILARWEB_API_KEY}&format=json&main_domain_only=false`;
    const grab = async (label, url, fn) => { try { fn(await jsonFetch(url)); } catch (e) { errors.push(`${label}: ${e?.name === "TimeoutError" ? "timeout" : e.message}`); } };
    await grab("visits", `${SW}/${domain}/total-traffic-and-engagement/visits?${base}&start_date=${start}&end_date=${end}&country=world&granularity=monthly`, (j) => { const s = j.visits || []; out.visits = s.length ? s[s.length - 1].visits : null; });
    await grab("geo", `${SW}/${domain}/geo/traffic-by-country?${base}&start_date=${start}&end_date=${end}`, (j) => { out.geo = (j.records || []).sort((a, b) => b.share - a.share).slice(0, 4).map((r) => `${countryName(r.country)} (${Math.round(r.share * 100)}%)`); });
    await grab("channels", `${SW}/${domain}/traffic-sources/overview-share?${base}&start_date=${start}&end_date=${end}&country=world&granularity=monthly`, (j) => { const arr = j.visits || j.overview || j.records || (Array.isArray(j) ? j : []); out.channels = (arr || []).map((x) => { const l = x.source_type || x.source || x.channel || x.name; const sh = x.share ?? x.value; return l && sh != null ? `${l} (${Math.round(sh * 100)}%)` : null; }).filter(Boolean).slice(0, 5); });
    await grab("rank", `${SW}/${domain}/global-rank/global-rank?${base}`, (j) => { out.rank = j.global_rank?.rank ?? j.rank ?? null; });
  }
  out.reason = similarwebReason({ hasKey: !!SIMILARWEB_API_KEY, errors, gotVisits: out.visits != null });
  return out;
}

// ---- Free traffic fallback: Tranco, then Cloudflare Radar ----------------------------
// Both give a popularity RANK, not visits. Used only when SimilarWeb has no visits.
async function tranco(domain) {
  try {
    const j = await jsonFetch(`https://tranco-list.eu/api/ranks/domain/${encodeURIComponent(domain)}`);
    const ranks = (Array.isArray(j?.ranks) ? j.ranks : []).filter((r) => r && typeof r.rank === "number");
    if (!ranks.length) return { ok: true, rank: null, unranked: true };
    ranks.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return { ok: true, rank: ranks[0].rank, date: ranks[0].date, unranked: false };
  } catch (e) { return { ok: false, error: e?.name === "TimeoutError" ? "timeout" : e.message }; }
}
async function cloudflareRadar(domain) {
  if (!CLOUDFLARE_API_TOKEN) return { ok: false, error: "CLOUDFLARE_API_TOKEN not set" };
  try {
    const j = await jsonFetch(`https://api.cloudflare.com/client/v4/radar/ranking/domain/${encodeURIComponent(domain)}`, { headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` } });
    const d = j?.result?.details_0 || (Array.isArray(j?.result?.details) ? j.result.details[0] : null) || j?.result || {};
    const rank = typeof d.rank === "number" ? d.rank : null;
    const bucket = d.bucket != null ? String(d.bucket) : null;
    return { ok: true, rank, bucket, unranked: rank == null && !bucket, geo: (d.top_locations || []).slice(0, 4).map((l) => l.locationName || l.locationCode).filter(Boolean) };
  } catch (e) {
    if (/\b404\b/.test(e.message)) return { ok: true, rank: null, bucket: null, unranked: true };
    return { ok: false, error: e?.name === "TimeoutError" ? "timeout" : e.message };
  }
}
async function trafficIntel(domain) {
  const sw = await similarweb(domain).catch((e) => ({ reason: `SimilarWeb error: ${e.message}` }));
  const t = { source: null, visits: sw.visits ?? null, rank: sw.rank ?? null, bucket: null, unranked: false, rank_source: sw.rank ? "SimilarWeb" : null, similarweb_reason: sw.reason || null, notes: [], geo: sw.geo || [], channels: sw.channels || [] };
  if (t.visits != null) { t.source = "SimilarWeb"; return { sw, traffic: t }; }
  const [tr, cf] = await Promise.all([tranco(domain), cloudflareRadar(domain)]);
  if (tr.ok && tr.rank != null) { t.source = "Tranco"; t.rank = tr.rank; t.rank_source = "Tranco"; t.notes.push(`Tranco rank #${tr.rank.toLocaleString("en-US")}${tr.date ? ` (${tr.date})` : ""}`); }
  if (cf.ok && (cf.rank != null || cf.bucket)) {
    if (!t.source) { t.source = "Cloudflare Radar"; t.rank = cf.rank; t.rank_source = "Cloudflare Radar"; }
    t.bucket = cf.bucket;
    t.notes.push(`Cloudflare Radar ${cf.rank != null ? `rank #${cf.rank.toLocaleString("en-US")}` : `top ${Number(cf.bucket).toLocaleString("en-US")} bucket`}`);
    if (!t.geo.length && cf.geo?.length) t.geo = cf.geo;
  }
  if (!t.source) {
    const answered = [tr.ok && "Tranco", cf.ok && "Cloudflare Radar"].filter(Boolean);
    if (answered.length) { t.unranked = true; t.source = answered.join(" + "); t.notes.push(`Not ranked by ${answered.join(" or ")} — outside the top 1M sites`); }
    if (!tr.ok) t.notes.push(`Tranco lookup failed: ${tr.error}`);
    if (!cf.ok && CLOUDFLARE_API_TOKEN) t.notes.push(`Cloudflare Radar lookup failed: ${cf.error}`);
  }
  return { sw, traffic: t };
}

// ---- Negative database (declined merchants) ---------------------------------------------
// Kept OUT of the repo on purpose (the repo is public). Sources, first one that is set:
//   NEGATIVE_DB_URL   a private URL returning JSON or CSV (optional NEGATIVE_DB_TOKEN bearer)
//   NEGATIVE_DB_JSON  the JSON array pasted into a Render environment variable
//   ./negative-db.json  local file, for running on your own machine only
let negCache = null;
async function loadNegativeDb() {
  if (negCache && Date.now() - negCache.t < 15 * 60e3) return negCache.v;
  let v = { configured: false, entries: [], source: null, error: null };
  try {
    if (NEGATIVE_DB_URL) {
      const r = await fetch(NEGATIVE_DB_URL, { headers: NEGATIVE_DB_TOKEN ? { authorization: `Bearer ${NEGATIVE_DB_TOKEN}` } : {}, signal: AbortSignal.timeout(10000) });
      if (!ok(r)) throw new Error(`negative database URL returned ${r.status}`);
      v = { configured: true, entries: parseNegativeDb(await r.text()), source: "NEGATIVE_DB_URL", error: null };
    } else if (NEGATIVE_DB_JSON) {
      v = { configured: true, entries: parseNegativeDb(NEGATIVE_DB_JSON), source: "NEGATIVE_DB_JSON", error: null };
    } else if (fs.existsSync(new URL("./negative-db.json", import.meta.url))) {
      v = { configured: true, entries: parseNegativeDb(fs.readFileSync(new URL("./negative-db.json", import.meta.url), "utf8")), source: "negative-db.json", error: null };
    }
  } catch (e) { v = { configured: false, entries: [], source: null, error: `could not load: ${e.message}` }; }
  negCache = { t: Date.now(), v };
  return v;
}

// ---- BuiltWith -------------------------------------------------------------
async function builtwith(domain) {
  if (!BUILTWITH_API_KEY) return null;
  try {
    const j = await jsonFetch(`https://api.builtwith.com/v21/api.json?KEY=${BUILTWITH_API_KEY}&LOOKUP=${domain}`);
    const paths = j.Results?.[0]?.Result?.Paths || [];
    const names = new Set(); const pri = []; const rest = [];
    const P = new Set(["payment", "analytics", "ecommerce", "framework", "cms", "javascript", "cdn", "hosting", "ssl", "tag-management", "advertising", "widgets"]);
    for (const p of paths) for (const t of p.Technologies || []) { if (!t.Name || names.has(t.Name)) continue; names.add(t.Name); (P.has((t.Tag || "").toLowerCase()) ? pri : rest).push(t.Name); }
    return { tech: [...pri, ...rest].slice(0, 10) };
  } catch { return null; }
}

// ---- Hunter ----------------------------------------------------------------
async function hunter(domain) {
  if (!HUNTER_API_KEY) return null;
  const out = {};
  try {
    const j = await jsonFetch(`https://api.hunter.io/v2/domain-search?domain=${domain}&api_key=${HUNTER_API_KEY}&limit=10`);
    out.contacts = (j.data?.emails || []).filter((e) => e.first_name || e.position).slice(0, 5).map((e) => [[e.first_name, e.last_name].filter(Boolean).join(" "), e.position, e.value].filter(Boolean).join(" - "));
    out.org = j.data?.organization || null;
  } catch {}
  try {
    const j = await jsonFetch(`https://api.hunter.io/v2/companies/find?domain=${domain}&api_key=${HUNTER_API_KEY}`);
    const d = j.data || {};
    out.company = { name: d.name || out.org || null, industry: d.category?.industry || null, employees: d.metrics?.employees || d.metrics?.employeesRange || null, founded: d.foundedYear ? String(d.foundedYear) : null, hq: [d.geo?.city, d.geo?.state, d.geo?.country].filter(Boolean).join(", ") || null, description: d.description || null };
    out.social = hunterSocial(d); // handles arrive as strings OR objects — never template them directly
  } catch {}
  const has = out.contacts?.length || out.org || out.company?.name || out.company?.description || out.social?.length;
  return has ? out : null;
}

// ---- Claude judgment layer ----------------------------------------------------------
const SCHEMA =
  "{" +
  '"business_model":{"type":string,"monetization":string,"products":string[]},' +
  '"payment_risk":{"classification":"Low"|"Medium"|"High"|"Prohibited","mcc_guess":string,"mcc_candidates":[{"mcc":string,"description":string,"when":string}],"vertical_flags":string[],"chargeback_risk":string,"rationale":string},' +
  '"corepay_fit":{"score":number,"verdict":string,"reasons":string[],"watchouts":string[]},' +
  '"boardability":{"verdict":"PRE-CHECK PASS"|"CONDITIONAL"|"DECLINE"|"ESCALATE","rationale":string,"conditions":string[],"routing_note":string},' +
  '"outreach":{"angle":string,"possible_contacts":string[]},' +
  '"adverse_media":{"flags":[{"subject":string,"match_basis":"domain"|"legal_name"|"dba"|"principal"|"linked_company"|"registry"|"similar_name_only","kind":"third_party_adverse"|"structural_risk","claim":string,"severity":"high"|"medium"|"low","url":string}],"summary":string,"regulatory":string},' +
  '"entity_verification":{"found":boolean,"legal_name":string,"registry_id":string,"jurisdiction":string,"status":string,"formation_date":string,"officers":string[],"registered_address":string,"registered_address_type":"residential"|"commercial"|"virtual_office"|"registered_agent"|"unknown","source_url":string},' +
  '"related_brands":[{"name":string,"domain":string,"link_basis":"same_owner"|"same_address"|"same_phone"|"same_entity"|"stated_on_site","evidence":string,"url":string}],' +
  '"nominee_signals":string[],' +
  '"principal_screening":[{"subject":string,"type":"principal"|"linked_company","summary":string,"findings":[{"claim":string,"severity":"high"|"medium"|"low","url":string}]}],' +
  '"consistency_check":{"summary":string,"mismatches":[{"field":string,"declared":string,"observed":string,"severity":"high"|"medium"|"low","note":string}]},' +
  '"company_fill":{"summary":string,"industry":string,"founded":string,"app_presence":string,"hq":string,"business_address":string}}';

const SYSTEM = [
  "You are a merchant-intelligence analyst for Corepay (a global high-risk PSP and US acquirer) and Dispu (its chargeback/dispute platform). Research with web_search and return an underwriting PRE-CHECK as JSON.",
  "RULES:",
  "1. There are two businesses to consider: the OBSERVED business (domain, the deterministic site_check you are given, your web research) and, when application context is provided, the DECLARED business from the precheck form. When application context exists, classify payment_risk and MCC on the DECLARED business, because that is what will be processed. Never lower risk because the current website looks benign. Record every inconsistency between declared and observed in consistency_check.mismatches (e.g. vertical, volume vs footprint, entity, principals, processing history, website status).",
  "2. site_check was run directly against the website. If its status is not 'live', do not describe the storefront as trading and do not claim it is live.",
  "3. Screening scope: (a) the domain/brand; (b) the legal entity in its state or national business registry - search the official registry or reliable registry mirrors for status, formation date, officers/managers and registered address, and report it in entity_verification with the exact source URL; (c) each named principal by full name plus location; (d) each linked company named in the application or notes (prior employers, affiliated businesses) for regulatory actions, lawsuits, pyramid-scheme or earnings-claim enforcement, card-scheme problems. Put person and linked-company results in principal_screening, and repeat material ones in adverse_media.flags.",
  "4a. adverse_media.flags carries two different things, and kind separates them. kind 'third_party_adverse' is reserved for something a third party reported or did about this merchant: regulatory action, lawsuit, enforcement, card-scheme listing, sanctions, breach, documented complaint pattern. Everything you observe about the merchant's own setup - new entity, young domain, no processing history, missing policies, which payment gateway it uses, thin site, sole control - is kind 'structural_risk'. Do not report structural observations as adverse media; if no third-party adverse record exists, say so plainly in summary and let the structural items carry kind 'structural_risk'.",
  "4b. Do not screen registered agents, filing agents or formation services (for example Northwest Registered Agent, CSC, LegalZoom). They appear on registry records but are service providers, not related parties. Note a registered-agent-only address as a structural_risk flag instead.",
  "4. Name collisions: only report a finding when it is tied to the subject by the exact domain, the exact legal or DBA name, a named principal with matching context (location, company), or a named linked company. Unrelated companies with similar names must be excluded; if all you have is a similar name, set match_basis to 'similar_name_only'. Never fabricate. If nothing is found, say so plainly.",
  "5. Every url must be copied exactly from your web_search results. If unsure, use an empty string. Never invent a URL.",
  "6. Affiliate/MLM: if the site, test logins or notes indicate affiliates, a back office, a compensation plan, recruitment or income claims, treat it as a business-opportunity/MLM model (FTC earnings-claims exposure, affiliate-fee chargebacks) and require the comp plan and income disclosure in conditions.",
  "7. MCC: mcc_guess is the single code this merchant would actually board under, and it alone drives the scheme floor. Put genuine alternatives in mcc_candidates - they are options being weighed, not facts about this merchant, so do not write a scheme-registration flag for a candidate. State each registration point once. Give mcc_guess and mcc_candidates with when each applies (e.g. 4722 travel agency vs 5962 travel sold via direct marketing or clubs). Visa high-brand-risk MCCs (5122, 5912, 5962, 5966, 5967, 5993, 7273, 7995, and 4816/5816 in certain cases) require scheme registration.",
  "8. boardability.verdict is one of 'PRE-CHECK PASS', 'CONDITIONAL', 'DECLINE', 'ESCALATE'. Conditions must be concrete (reserve %, caps, documents, licences such as Seller of Travel, age verification, descriptor). routing_note is factual and structured with no marketing tone: merchant, domain, declared vs observed business, MCC, risk class, top flags with subject, conditions, next step.",
  "9. If referral_partner is provided, outreach.angle must state that communication goes through the partner and possible_contacts must be empty.",
  "10. corepay_fit.score (0-100) reflects fit AND evidence quality; do not exceed 60 when the site is not live or the declared business cannot be observed.",
  "11. Ages: the context gives `ages`, computed from the registration and formation dates against today's date (`ages.as_of`). Use those figures as given. Never call a domain or entity 'under', 'less than' or 'fewer than' N months old unless `ages` says so, and do not do your own date arithmetic.",
  "12. Travel MCC: a business that sells tickets, flights, hotels, cruises or packages - including by inbound phone - is a travel agency, MCC 4722. Use 5962 only where membership or club wording, or outbound telemarketing, is actually evidenced on the site or the application, and say where.",
  "13. Reserve and cap: Corepay takes reserve and cap from its vertical guideline only. Do not present a reserve percentage, cap or settlement delay as a Corepay term; anything you suggest is shown to the user as a draft.",
  "14. Sister brands: look for other brands or websites run by the same owner, legal entity, phone number or address (site_check gives you the phone numbers, operator statements and outbound links found on the site). Report each in related_brands with the basis, a one-line evidence statement and the exact source URL. Do not guess from a similar name.",
  "15. nominee_signals: for a US entity, list concrete observations suggesting the named US director or manager is only nominal (operators evidently based abroad with a single US officer who has no footprint in the business, an officer who fronts many unrelated companies). Empty array when there is nothing concrete.",
  "16. Addresses: give the registered address in entity_verification.registered_address and the operating address in company_fill.business_address when you find them, exactly as published.",
  "17. Entity record: a trade-name, DBA or fictitious-name filing is not the entity's own record. If that is all you found, say so in entity_verification.status (start it with 'Trade name filing only'), leave formation_date empty, and do not describe the entity as newly formed on the strength of the filing date. Do not put the merchant's own legal entity in principal_screening; that list is for people and for OTHER companies.",
  "18. If site_check says content_readable is false, the tool could not read the site (JavaScript-rendered). Report what you can see through web_search, including any phone numbers and policy pages, and say plainly which of it you verified yourself.",
  "Respond with ONLY valid JSON, no markdown, no fences. Keep arrays to 3-6 short items. Schema: " + SCHEMA,
].join("\n");

async function synthesize({ query, region, domain, vendor, di, application, sc, registry, detMismatches, ages, traffic }) {
  if (!ANTHROPIC_API_KEY) return null;
  const ctx = {
    vendor,
    domain_registered: di?.age?.created || null,
    dns: di?.dns ? { provider: nsProvider(di.dns.ns), email: mxProvider(di.dns.mx) } : null,
    site_check: {
      status: sc.site.status, http_status: sc.site.http_status, final_url: sc.site.final_url, title: sc.site.title,
      evidence: sc.site.evidence, platform: sc.site.platform, signals: sc.signals, content_readable: sc.site.content_readable,
      policy_pages: Object.fromEntries(Object.entries(sc.site.policy_detail || {}).map(([k, v]) => [k, v.found ? `found: ${v.url}` : `${v.state === "check_manually" ? "could not be verified" : "NOT found"} (${v.reason})`])),
      phone: sc.site.phone, operator_statements: sc.site.operators, social_links_on_site: sc.social,
      outbound_domains: [...new Set((sc.links || []).map((l) => cleanDomain(l.href)).filter((d) => d && d !== domain && !d.endsWith("." + domain)))].slice(0, 25),
      text_excerpt: sc.excerpt,
    },
    ages,
    traffic: traffic ? { source: traffic.source, visits: traffic.visits, rank: traffic.rank, unranked: traffic.unranked, similarweb: traffic.similarweb_reason } : null,
    application: application || null,
    registry_lookup: registry || null,
    deterministic_mismatches: detMismatches,
  };
  const user =
    `Target: ${query} (domain: ${domain})` + (region ? `, focus region ${region}` : "") +
    `.\nContext data:\n${JSON.stringify(ctx, null, 2)}\n` +
    (application ? "Application context IS provided: assess the declared business, verify the entity and screen the principals and linked companies.\n" : "No application context: domain-only scan.\n") +
    "Research with web_search, then return the JSON object only.";
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 8000,
      system: SYSTEM,
      messages: [{ role: "user", content: user }],
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: Number(WEB_SEARCH_MAX_USES) || 10 }],
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!ok(r)) throw new Error(`Anthropic ${r.status}`);
  const data = await r.json();
  // REAL urls the web search returned (ground truth, not model-claimed)
  const cites = [];
  for (const b of data.content || []) {
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const x of b.content) if (x && x.url) cites.push({ title: x.title || x.url, url: x.url });
    }
  }
  const seen = new Set();
  const citations = cites.filter((c) => !seen.has(c.url) && seen.add(c.url));
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const raw = text.replace(/```json|```/g, "").trim();
  const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  return { data: parsed, citations };
}

// ---- assemble --------------------------------------------------------------
app.post("/api/enrich", requireToken, async (req, res) => {
  try {
    const body = req.body || {};
    const { head, application: inline } = parseQuery(body.query);
    if (!head) return res.status(400).json({ error: "query is required" });
    const application = normalizeApplication({ ...(inline || {}), ...(body.application || {}) });
    const domain = await resolveDomain(head);
    if (!domain) return res.status(400).json({ error: `could not resolve a domain from "${head}"` });

    const cacheKey = crypto.createHash("sha256").update(JSON.stringify([domain, body.region || "", application])).digest("hex");
    if (!body.refresh) {
      const hit = cacheGet(cacheKey);
      if (hit) return res.json({ ...hit, _meta: { ...hit._meta, cache: "hit" } });
    }

    const [ti, bw, hu, di, sc, registry, negDb] = await Promise.all([
      trafficIntel(domain),
      builtwith(domain).catch(() => null),
      hunter(domain).catch(() => null),
      domainIntel(domain).catch(() => null),
      siteCheck(domain),
      registryLookup(application).catch(() => null),
      loadNegativeDb(),
    ]);
    const { sw, traffic } = ti;
    if (di) di.http = sc.http;
    const swHas = !!(sw && (sw.visits != null || sw.geo?.length || sw.channels?.length || sw.rank));
    const bwHas = !!(bw && bw.tech?.length);
    const vendor = { similarweb: swHas ? { visits: sw.visits, geo: sw.geo, channels: sw.channels, rank: sw.rank } : null, builtwith: bwHas ? bw : null, hunter: hu ? { company: hu.company, social: hu.social, contacts: hu.contacts } : null };

    const detMismatches = deterministicMismatches({
      application, site: sc.site, signals: sc.signals, trafficVisits: sw?.visits ?? null, domainCreated: di?.age?.created || null, traffic,
    });

    // Ages known before the judgment layer runs (registry date may refine them after).
    const preAges = buildAges({ domainCreated: di?.age?.created, entityFormation: registry?.verified ? registry.formation_date : null, declaredIncorporation: application?.incorporation_date });

    let synth = null;
    let citations = [];
    try {
      const s = await synthesize({ query: head, region: body.region, domain, vendor, di, application, sc, registry, detMismatches, ages: preAges, traffic });
      if (s) { synth = s.data; citations = s.citations || []; }
    } catch (e) { console.error("synthesize failed:", e.message); }
    const fill = synth?.company_fill || {};

    // entity first: its formation date fixes the ages every later check uses
    const entity = mergeEntity({ registry, claude: synth?.entity_verification, citations, application });
    if (entity && !entity.registered_address && synth?.entity_verification?.registered_address) entity.registered_address = synth.entity_verification.registered_address;
    const ages = buildAges({ domainCreated: di?.age?.created, entityFormation: entity?.verified ? entity.formation_date : null, declaredIncorporation: application?.incorporation_date });
    const ageFixes = [];
    const scrubList = (arr, where) => { const r = scrubAgeClaims(arr, ages); if (r.removed.length) ageFixes.push(`${r.removed.length} false age claim(s) removed from ${where}`); return r.kept; };
    const scrubText = (t, where) => { const r = scrubAgeProse(t, ages); if (r.removed) ageFixes.push(`false age claim removed from ${where}`); return r.text; };
    if (synth) {
      if (synth.adverse_media) { synth.adverse_media.flags = scrubList(synth.adverse_media.flags, "flags"); synth.adverse_media.summary = scrubText(synth.adverse_media.summary, "adverse-media summary"); }
      if (synth.payment_risk) { synth.payment_risk.vertical_flags = scrubList(synth.payment_risk.vertical_flags, "vertical flags"); synth.payment_risk.rationale = scrubText(synth.payment_risk.rationale, "risk rationale"); }
      if (synth.corepay_fit) { synth.corepay_fit.watchouts = scrubList(synth.corepay_fit.watchouts, "watchouts"); synth.corepay_fit.reasons = scrubList(synth.corepay_fit.reasons, "fit reasons"); }
      if (synth.boardability) { synth.boardability.conditions = scrubList(synth.boardability.conditions, "conditions"); synth.boardability.rationale = scrubText(synth.boardability.rationale, "boardability rationale"); synth.boardability.routing_note = String(synth.boardability.routing_note || "").split("\n").map((l) => scrubAgeProse(l, ages).text).join("\n"); }
      if (synth.consistency_check) synth.consistency_check.mismatches = scrubList(synth.consistency_check.mismatches, "mismatches");
      if (fill.summary) fill.summary = scrubText(fill.summary, "company summary");
    }

    // adverse vs structural, screening
    const { flags, structural, dropped } = filterFlags(synth?.adverse_media?.flags, citations);
    const screenedAll = cleanScreening(synth?.principal_screening, citations);
    // The merchant's own entity is not a linked company: keep it out of the screening card.
    const selfSplit = splitSelfScreening(screenedAll, { domain, application, entity });
    const principal_screening = selfSplit.others;
    const allFlags = foldScreeningIntoFlags(flags, screenedAll);
    const related_brands = cleanRelatedBrands(synth?.related_brands, { citations, siteLinks: sc.links, domain });

    // Name-collision filter, with one exemption: a citation that evidenced the
    // registry record or a kept finding is about this merchant by definition,
    // even when its page title never says the merchant's name.
    const needles = buildNeedles({ domain, application });
    const { relevant, discarded } = splitCitations(citations, needles);
    const evidenceUrls = new Set(
      [entity?.source_url, ...allFlags.map((f) => f.url), ...principal_screening.flatMap((p) => p.findings.map((f) => f.url)), ...related_brands.map((b) => b.url)].filter(Boolean)
    );
    const relevantUrls = new Set(relevant.map((c) => c.url));
    const rescued = discarded.filter((c) => evidenceUrls.has(c.url) && !relevantUrls.has(c.url)).map((c) => ({ ...c, matched: "used as evidence" }));
    const relevantSources = [...relevant, ...rescued];
    const discardedCount = discarded.length - rescued.length;

    // consistency + vertical packs + Corepay rules + gates + guards
    const { mismatches, demoted } = mergeMismatches(
      [...detMismatches, ...entityMismatches({ entity, application })],
      synth?.consistency_check?.mismatches,
      { hasApplication: !!application }
    );
    const businessModelText = [synth?.business_model?.type, synth?.business_model?.monetization, (synth?.business_model?.products || []).join(" ")].filter(Boolean).join(" ");
    const mccFix = settleTravelMcc(synth?.payment_risk, { signals: sc.signals, application, text: businessModelText });
    const packs = detectPacks({ signals: sc.signals, primaryMccs: primaryMccs(synth?.payment_risk, application), application, businessModelText });
    const startup = isStartupFile({ application, site: sc.site, entityFormationDate: entity?.formation_date, domainCreated: di?.age?.created });
    const vertical_requirements = buildVerticalRequirements(packs, { startup });
    const prohibited = checkProhibited(packs, [sc.excerpt, JSON.stringify(sc.signals || {}), synth?.business_model?.type, (synth?.business_model?.products || []).join(" ")].filter(Boolean).join(" "));

    const agentAddresses = matchAgentAddress(sc.text, entity?.registered_address, application?.address, fill.business_address, fill.hq, hu?.company?.hq);
    if (agentAddresses.length && entity && (!entity.registered_address_type || entity.registered_address_type === "unknown")) entity.registered_address_type = "registered_agent";
    const negHits = negDb.configured ? matchNegativeDb(negDb.entries, { domain, application, entity, relatedBrands: related_brands, brand: hu?.company?.name || hu?.org }) : [];
    const corepay_rules = evaluateCorepayRules({
      application, packIds: packs.map((p) => p.id), entity, region: body.region, hqText: [fill.hq, fill.business_address, hu?.company?.hq].filter(Boolean).join(" "),
      siteText: sc.text, domain, negative: { configured: negDb.configured, entries: negDb.entries.length, hits: negHits, error: negDb.error },
      nomineeSignals: Array.isArray(synth?.nominee_signals) ? synth.nominee_signals : [], agentAddresses, mismatches,
    });

    const gates = evaluateGates({ application, site: sc.site, mismatches, entity, synthOk: !!synth, prohibited, rules: corepay_rules });
    const guarded = applyGuards({
      synth, gates, mismatches, signals: sc.signals, application,
      verticals: vertical_requirements, rules: corepay_rules,
      observations: demoted.map((d) => `Observed (no application to compare against): ${d}`),
    });
    if (mccFix) guarded.adjustments.push(mccFix);
    guarded.adjustments.push(...ageFixes);
    const confidence = computeConfidence({
      synthOk: !!synth, site: sc.site, trafficVisits: sw?.visits ?? null, trafficRank: traffic.rank, trafficUnranked: traffic.unranked, entity, application,
      relevantSources: relevantSources.length, principalsScreened: principal_screening.some((p) => p.type === "principal"), mismatches, negativeDbConfigured: negDb.configured,
    });

    // Deal Desk's own observations (deterministic — not from the model)
    const det = (claim, severity = "medium") => ({ claim, url: "", subject: domain, match_basis: "deal_desk_check", severity, deterministic: true });
    const ownObservations = [
      ...ageObservations(ages).map((o) => det(o.claim, o.severity)),
      ...agentAddresses.map((a) => det(`Address ${a.address} is a known registered-agent / virtual-office address — it shows where the paperwork is filed, not where the business operates. Ask for the operating address`)),
      ...(sc.site.phone.phone_led ? [det(`Phone-led selling: ${sc.site.phone.evidence.slice(0, 4).join(", ")}${sc.site.phone.toll_free_numbers.length ? ` · toll-free ${sc.site.phone.toll_free_numbers.join(", ")}` : ""} — sales are likely closed by phone (MOTO); confirm the phone vs online split`)] : []),
      ...(related_brands.length ? [det(`${related_brands.length} sister brand${related_brands.length > 1 ? "s" : ""} linked by owner, address or phone number (${related_brands.map((b) => b.domain || b.name).slice(0, 4).join(", ")}) — underwrite as a group and ask for processing history on each`)] : []),
      ...(!application?.monthly_volume && traffic.unranked ? [det("No measurable web traffic (not in the top 1M sites) — any volume claim will need another explanation: phone sales, affiliates or other domains", "low")] : []),
    ];
    if (sc.site.content_readable === false) ownObservations.unshift(det(`Website is JavaScript-rendered: only ${sc.site.text_length} characters of text could be read. Policies, pricing, checkout and phone-led selling were not reviewed — open the site in a browser`, "high"));
    const seenObs = new Set();
    const risk_observations = [...ownObservations, ...structural, ...selfSplit.observations].filter((o) => { const k = String(o.claim).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 70); return seenObs.has(k) ? false : seenObs.add(k); });

    const regDate = ages.domain?.date || null;
    const entityLine = entity?.verified
      ? [entity.jurisdiction, entity.registry_id, entity.formation_date && `formed ${String(entity.formation_date).slice(0, 10)}`, entity.status].filter(Boolean).join(" · ") + " (registry)"
      : null;
    const social = mergeSocial(hu?.social || [], sc.social);
    const rankNote = traffic.rank != null ? `${traffic.rank_source} rank #${num(traffic.rank)}` : "";

    const report = {
      company: {
        name: entity?.verified && entity.legal_name ? entity.legal_name : hu?.company?.name || hu?.org || application?.legal_name || head,
        domain,
        hq: hu?.company?.hq || fill.hq || "",
        founded: entityLine || fill.founded || hu?.company?.founded || (regDate ? `Domain reg. ${regDate}` : ""),
        summary: fill.summary || hu?.company?.description || "",
        industry: hu?.company?.industry || fill.industry || "",
        employees_estimate: hu?.company?.employees ? String(hu.company.employees) : "",
      },
      business_model: synth?.business_model || { type: "", monetization: "", products: [] },
      web_intel: {
        traffic_tier: sw?.visits != null ? trafficTier(sw.visits) : rankTier(traffic.rank, traffic.unranked),
        monthly_visits_estimate: sw?.visits != null ? `${num(sw.visits)} (SimilarWeb, latest mo.)` : traffic.rank != null ? `n/a — rank only (${rankNote})` : "n/a",
        traffic_source: traffic.source || "none",
        rank: traffic.rank,
        rank_source: traffic.rank_source,
        unranked: traffic.unranked,
        similarweb_status: traffic.similarweb_reason ? `No SimilarWeb visits: ${traffic.similarweb_reason}` : "SimilarWeb returned visits",
        fallback_notes: traffic.notes,
        top_geographies: traffic.geo || [],
        primary_channels: sw?.channels || [],
        tech_signals: bw?.tech?.length ? bw.tech : sc.site.platform ? [sc.site.platform] : [],
        notable: [rankNote, traffic.source && traffic.source !== "SimilarWeb" && traffic.rank != null ? "a rank measures popularity, not visits" : ""].filter(Boolean).join(" — "),
      },
      infrastructure: {
        domain_age: ages.domain ? `${ages.domain.label} (registered ${ages.domain.date})` : "",
        registrar: di?.age?.registrar || "",
        dns_provider: nsProvider(di?.dns?.ns) || "",
        email_provider: mxProvider(di?.dns?.mx) || "",
        hosting: sc.http?.server || di?.dns?.ptr || "",
        cdn: sc.http?.cdn || "",
        ssl_issuer: di?.ssl?.issuer || "",
        ssl_expiry: di?.ssl?.valid_to || "",
        spf: di?.dns?.spf ? "present" : di?.dns?.txt ? "none" : "",
      },
      ages,
      digital_presence: { social, social_status: social.length ? "found" : "none found", app_presence: fill.app_presence || "" },
      payment_risk: guarded.payment_risk,
      boardability: guarded.boardability,
      corepay_fit: guarded.corepay_fit,
      corepay_rules,
      related_brands,
      adverse_media: {
        flags: allFlags,
        summary: synth?.adverse_media?.summary || "",
        regulatory: synth?.adverse_media?.regulatory || "",
        sources: relevantSources.slice(0, 12),
        sources_discarded: discardedCount,
        flags_discarded_similar_name: dropped,
      },
      // Observations about the merchant's own setup. Kept apart from adverse
      // media so a clean third-party record is not shown as a red flag.
      risk_observations,
      outreach: {
        ...guarded.outreach,
        possible_contacts: guarded.outreach.suppressed
          ? guarded.outreach.possible_contacts
          : hu?.contacts?.length ? hu.contacts : guarded.outreach.possible_contacts || [],
      },

      site_check: { ...sc.site, signals: sc.signals, registered_agent_addresses: agentAddresses },
      application: application,
      consistency: { mismatches, summary: scrubAgeProse(synth?.consistency_check?.summary || "", ages).text },
      gates,
      entity_verification: entity,
      principal_screening,
      vertical_requirements,
      guard_adjustments: guarded.adjustments,
      confidence_detail: confidence,

      sources: [swHas && "SimilarWeb", traffic.source && traffic.source !== "SimilarWeb" && traffic.source, bwHas && "BuiltWith", hu && "Hunter", di && "Domain/DNS", "Site check", registry?.verified && "OpenCorporates", negDb.configured && "Negative database", synth && "Claude+web"].filter(Boolean),
      confidence: confidence.level,
      _meta: {
        version: VERSION,
        packs: PACK_VERSION,
        resolved_domain: domain,
        cache: "miss",
        application_context: !!application,
        sources_used: { similarweb: swHas, free_rank: !!(traffic.source && traffic.source !== "SimilarWeb"), builtwith: bwHas, hunter: !!hu, domain: !!di, site_check: true, opencorporates: !!registry?.verified, negative_db: negDb.configured, claude: !!synth },
      },
    };
    cacheSet(cacheKey, report);
    res.json(report);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || "enrichment failed" });
  }
});

app.get("/api/health", async (_req, res) => {
  const neg = await loadNegativeDb();
  res.json({
    ok: true,
    version: VERSION,
    token_required: !!DEAL_DESK_TOKEN,
    keys: { anthropic: !!ANTHROPIC_API_KEY, similarweb: !!SIMILARWEB_API_KEY, cloudflare_radar: !!CLOUDFLARE_API_TOKEN, builtwith: !!BUILTWITH_API_KEY, hunter: !!HUNTER_API_KEY, opencorporates: !!OPENCORPORATES_API_TOKEN },
    traffic_fallback: CLOUDFLARE_API_TOKEN ? "Tranco + Cloudflare Radar" : "Tranco",
    negative_db: { connected: neg.configured, records: neg.entries.length, source: neg.source, error: neg.error },
  });
});

if (process.env.NODE_ENV !== "test") app.listen(PORT, () => console.log(`Merchant Intel backend v${VERSION} on :${PORT}`));
export default app;
