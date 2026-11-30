// =============================================================================
// checks.js — Deal Desk v3.2 deterministic layer
// -----------------------------------------------------------------------------
// Everything in this file is pure (no network). It exists so that:
//   1. the application being underwritten (declared business) is compared with
//      what is actually observed online,
//   2. hard gates (site not live, entity unverified, declared-vs-observed
//      mismatch) can never be overridden by the Claude judgment layer,
//   3. name collisions are filtered before sources/flags reach the report,
//   4. confidence is calibrated from what was actually verified.
// Unit tests: checks.test.js  (npm test)
// =============================================================================

export const VERSION = "3.2.1";

// ---- generic helpers --------------------------------------------------------
export const norm = (s) =>
  String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

const uniq = (arr) => [...new Set(arr.filter(Boolean))];

export function dedupeText(arr) {
  const seen = new Set();
  const out = [];
  for (const s of arr || []) {
    if (!s) continue;
    const k = norm(s).slice(0, 80);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

export function parseMoney(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).toLowerCase().replace(/usd|eur|gbp|[,$€£\s]/g, "").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)(k|m)?$/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : 1);
}

function toBool(v) {
  if (typeof v === "boolean") return v;
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (["yes", "y", "true", "1"].includes(s)) return true;
  if (["no", "n", "false", "0"].includes(s)) return false;
  return null;
}

const fmtUsd = (n) => (n == null ? "?" : "$" + Math.round(n).toLocaleString("en-US"));

// ---- domain / query parsing -------------------------------------------------
// Fixes the v2 bug where "https://example.com/" was passed through unchanged as
// the "domain", which silently broke DNS, RDAP, Hunter and the HTTP fetch.
export function cleanDomain(input) {
  let s = String(input || "").trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "");
  s = s.split(/[/?#\s]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null;
}

const KEY_ALIASES = {
  legal_name: ["entity", "legal", "legal_name", "company"],
  dba: ["dba"],
  entity_state: ["state", "inc_state", "jurisdiction"],
  incorporation_date: ["incorporated", "inc_date", "formed", "incorporation_date"],
  declared_vertical: ["vertical", "goods", "services", "type", "product", "business"],
  principals: ["principal", "principals", "owner", "owners", "ubo"],
  avg_ticket: ["ticket", "aov", "avg_ticket"],
  monthly_volume: ["volume", "monthly_volume", "vol"],
  monthly_txn_count: ["txns", "transactions", "count", "txn_count"],
  currencies: ["currency", "currencies"],
  current_processor: ["processor", "current_processor"],
  current_mcc: ["mcc"],
  previously_accepted_cards: ["history", "prior_processing", "accepted_cards"],
  referral_partner: ["referred", "referral", "partner", "iso"],
  linked_companies: ["linked", "linked_companies", "associated"],
  notes: ["notes", "note"],
  country: ["country"],
  address: ["address", "addr", "business_address"],
  processing_history_months: ["history_months", "months", "processing_months", "months_processing"],
};

// Top-bar syntax, so context works before the frontend gets dedicated fields:
//   inspire2shine.com | vertical: Travel Membership | volume: 140000 | ticket: 140
//   | txns: 1000 | entity: Inspire 2 Shine, LLC | state: FL
//   | principals: Ron and Adriana Sacka | linked: YTB; Vida Divina | referred: Marc Lefebvre
export function parseQuery(raw) {
  const parts = String(raw || "").split("|").map((s) => s.trim()).filter(Boolean);
  const head = parts.shift() || "";
  const app = {};
  for (const p of parts) {
    const i = p.indexOf(":");
    if (i < 1) continue;
    const k = p.slice(0, i).trim().toLowerCase().replace(/[\s-]+/g, "_");
    const v = p.slice(i + 1).trim();
    for (const [field, aliases] of Object.entries(KEY_ALIASES)) {
      if (aliases.includes(k)) { app[field] = v; break; }
    }
  }
  return { head, application: Object.keys(app).length ? app : null };
}

export function splitPrincipals(v) {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : String(v).split(/;|\n/);
  const out = [];
  for (let item of arr) {
    item = String(item || "").trim();
    if (!item) continue;
    // "Ron and Adriana Sacka" -> "Ron Sacka", "Adriana Sacka"
    const m = item.match(/^([\p{L}'.-]+)\s+(?:and|&)\s+([\p{L}'.-]+)\s+([\p{L}'.\- ]+)$/iu);
    if (m) { out.push(`${m[1]} ${m[3]}`.trim(), `${m[2]} ${m[3]}`.trim()); continue; }
    out.push(...item.split(/\s+(?:and|&)\s+|,\s*/i).map((s) => s.trim()).filter(Boolean));
  }
  return uniq(out);
}

const splitList = (v) =>
  !v ? [] : uniq((Array.isArray(v) ? v : String(v).split(/;|\n|,/)).map((s) => String(s).trim()));

export function normalizeApplication(a) {
  if (!a || typeof a !== "object") return null;
  const n = {
    legal_name: a.legal_name || a.entity || null,
    dba: a.dba || null,
    entity_state: a.entity_state || a.state || null,
    incorporation_date: a.incorporation_date || null,
    declared_vertical: a.declared_vertical || a.vertical || null,
    principals: splitPrincipals(a.principals),
    avg_ticket: parseMoney(a.avg_ticket),
    monthly_volume: parseMoney(a.monthly_volume),
    monthly_txn_count: parseMoney(a.monthly_txn_count),
    currencies: a.currencies || null,
    current_processor: a.current_processor || null,
    current_mcc: a.current_mcc || null,
    previously_accepted_cards: toBool(a.previously_accepted_cards),
    referral_partner: a.referral_partner || null,
    linked_companies: splitList(a.linked_companies),
    notes: a.notes || null,
    country: a.country || null,
    address: a.address || null,
    processing_history_months: parseMoney(a.processing_history_months),
  };
  const has = Object.values(n).some((v) => (Array.isArray(v) ? v.length : v != null));
  return has ? n : null;
}

const LEGAL_SUFFIX = /\b(l\.?l\.?c|inc|incorporated|corp|corporation|co|company|ltd|limited|gmbh|b\.?v|s\.?r\.?o|plc|s\.?a|srl|oy|ab|ag|pte|pty|sia|ou|oü|llp|lp)\b\.?/giu;
export const coreName = (s) => norm(String(s || "").replace(LEGAL_SUFFIX, " "));

const US_STATES = { AL:"alabama",AK:"alaska",AZ:"arizona",AR:"arkansas",CA:"california",CO:"colorado",CT:"connecticut",DE:"delaware",DC:"district of columbia",FL:"florida",GA:"georgia",HI:"hawaii",ID:"idaho",IL:"illinois",IN:"indiana",IA:"iowa",KS:"kansas",KY:"kentucky",LA:"louisiana",ME:"maine",MD:"maryland",MA:"massachusetts",MI:"michigan",MN:"minnesota",MS:"mississippi",MO:"missouri",MT:"montana",NE:"nebraska",NV:"nevada",NH:"new hampshire",NJ:"new jersey",NM:"new mexico",NY:"new york",NC:"north carolina",ND:"north dakota",OH:"ohio",OK:"oklahoma",OR:"oregon",PA:"pennsylvania",RI:"rhode island",SC:"south carolina",SD:"south dakota",TN:"tennessee",TX:"texas",UT:"utah",VT:"vermont",VA:"virginia",WA:"washington",WV:"west virginia",WI:"wisconsin",WY:"wyoming" };
export function stateToJurisdiction(state) {
  if (!state) return null;
  const s = String(state).trim();
  if (/^[a-z]{2}$/i.test(s) && US_STATES[s.toUpperCase()]) return "us_" + s.toLowerCase();
  const hit = Object.entries(US_STATES).find(([, name]) => name === s.toLowerCase());
  return hit ? "us_" + hit[0].toLowerCase() : null;
}

// ---- WHOIS field parsing ----------------------------------------------------
// Anchored at line start on purpose: an unanchored /Registrar\s*:/ matches the
// "Registrar WHOIS Server:" and "Registrar URL:" lines that come first in most
// records, which is how a registrar came back as "whois.webcentralgroup.com.au".
const BAD_REGISTRAR = /^(whois|https?:|www\.|-+$|n\/a|not available|redacted)/i;
export function parseWhoisField(text, labels) {
  if (!text) return null;
  for (const l of labels) {
    const m = String(text).match(new RegExp("^[ \\t]*" + l + "[ \\t]*:[ \\t]*([^\\r\\n]+)", "im"));
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}
export function parseRegistrar(text) {
  const v = parseWhoisField(text, ["Registrar", "Sponsoring Registrar", "Registrar Name"]);
  return v && !BAD_REGISTRAR.test(v) ? v : null;
}

// ---- HTML helpers -----------------------------------------------------------
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };
export function htmlToText(html) {
  return String(html || "")
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}
export function htmlTitle(html) {
  const m = String(html || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? htmlToText(m[1]).slice(0, 200) : "";
}
export function extractLinks(html, baseUrl) {
  const out = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ""))) && out.length < 400) {
    try {
      const href = new URL(m[1], baseUrl).toString();
      if (!/^https?:/i.test(href)) continue;
      out.push({ href, text: htmlToText(m[2]).slice(0, 80) });
    } catch {}
  }
  return out;
}
export function detectPlatform(html) {
  const h = String(html || "");
  if (/cdn\.shopify\.com|Shopify\.theme|myshopify\.com/i.test(h)) return "Shopify";
  if (/woocommerce/i.test(h)) return "WooCommerce";
  if (/wixstatic\.com|_wixCIDX|wix-code/i.test(h)) return "Wix";
  if (/squarespace\.com|static1\.squarespace/i.test(h)) return "Squarespace";
  if (/bigcommerce/i.test(h)) return "BigCommerce";
  if (/webflow\.(com|io)/i.test(h)) return "Webflow";
  if (/wp-content|wp-includes/i.test(h)) return "WordPress";
  return null;
}

const POLICY_PATTERNS = {
  refund: /refund|returns?\b/i,
  terms: /terms|conditions|tos\b/i,
  privacy: /privacy/i,
  cancellation: /cancel/i,
  faq: /\bfaqs?\b|frequently asked|help cent(er|re)/i,
  shipping: /shipping|delivery/i,
  contact: /contact|support/i,
};
export function policyLinks(links) {
  const out = {};
  for (const [k, re] of Object.entries(POLICY_PATTERNS)) {
    const hit = (links || []).find((l) => re.test(l.text) || re.test(new URL(l.href).pathname));
    out[k] = hit ? hit.href : null;
  }
  return out;
}

const FOLLOW_RE = /affiliate|opportunit|compensation|income-?disclosure|join|membership|pricing|plans|about|how-it-works|back-?office|travel|become/i;
export function pickFollowLinks(links, domain, max = 4) {
  const out = [];
  for (const l of links || []) {
    let u;
    try { u = new URL(l.href); } catch { continue; }
    const host = u.hostname.replace(/^www\./, "");
    if (!(host === domain || host.endsWith("." + domain))) continue;
    if (/\.(jpg|jpeg|png|gif|webp|svg|pdf|css|js|ico)$/i.test(u.pathname)) continue;
    if (u.pathname === "/" || u.pathname === "") continue;
    if (!(FOLLOW_RE.test(u.pathname) || FOLLOW_RE.test(l.text))) continue;
    const key = u.origin + u.pathname;
    if (out.includes(key)) continue;
    out.push(key);
    if (out.length >= max) break;
  }
  return out;
}

// ---- site status classification (hard gate input) ---------------------------
export const GATING_STATUSES = new Set([
  "unreachable", "maintenance", "password_protected", "coming_soon", "parked", "suspended", "not_found", "server_error",
]);
const RE_BLOCK = /cf-browser-verification|challenge-platform|just a moment\.\.\.|attention required! \| cloudflare|verify you are human|captcha|access denied/i;
const RE_PASSWORD = /template-password|enter (the )?store using password|password-page|this store is password protected/i;
const RE_PARKED = /domain (is )?for sale|buy this domain|parked free|sedoparking|this domain may be for sale|domain has expired/i;
const RE_SUSPENDED = /account (has been )?suspended|(site|website) has been suspended|this store (is )?(currently )?unavailable|this store does not exist|shop is currently unavailable/i;
const RE_MAINT = /under maintenance|down for maintenance|scheduled maintenance|maintenance mode|we['’]?ll be back soon|site is being updated/i;
const RE_COMING = /coming soon|launching soon|under construction|opening soon/i;

function snippet(text, re) {
  const m = String(text || "").match(re);
  if (!m) return null;
  const i = Math.max(0, m.index - 40);
  return text.slice(i, m.index + m[0].length + 40).trim();
}

export function classifySite({ inputDomain, httpStatus, finalUrl, html, error }) {
  const base = { status: "live", http_status: httpStatus ?? null, final_url: finalUrl || null, title: null, evidence: null, redirect_off_domain: false, text_length: 0 };
  if (error || httpStatus == null) {
    return { ...base, status: "unreachable", evidence: String(error || "no response").slice(0, 160), gating: true };
  }
  const text = htmlToText(html);
  const title = htmlTitle(html);
  const hay = `${title} ${text.slice(0, 5000)}`;
  const raw = String(html || "").slice(0, 300000);
  const thin = text.length < 1500;
  const res = { ...base, title, text_length: text.length };

  const finalHost = cleanDomain(finalUrl || "");
  if (finalHost && inputDomain && !(finalHost === inputDomain || finalHost.endsWith("." + inputDomain) || inputDomain.endsWith("." + finalHost))) {
    res.redirect_off_domain = true;
  }
  let path = "";
  try { path = new URL(finalUrl).pathname; } catch {}

  const set = (status, ev) => ({ ...res, status, evidence: ev || null, gating: GATING_STATUSES.has(status) });

  if (RE_BLOCK.test(raw) && ([403, 429, 503].includes(httpStatus) || thin)) return set("blocked", snippet(hay, RE_BLOCK) || `HTTP ${httpStatus}`);
  if (/^\/password\/?$/.test(path) || RE_PASSWORD.test(raw)) return set("password_protected", snippet(hay, RE_PASSWORD) || path);
  if (RE_PARKED.test(hay)) return set("parked", snippet(hay, RE_PARKED));
  if (RE_SUSPENDED.test(hay) && thin) return set("suspended", snippet(hay, RE_SUSPENDED));
  if (RE_MAINT.test(hay) && (thin || httpStatus === 503)) return set("maintenance", snippet(hay, RE_MAINT));
  if (RE_COMING.test(hay) && thin) return set("coming_soon", snippet(hay, RE_COMING));
  if (httpStatus === 404 || httpStatus === 410) return set("not_found", `HTTP ${httpStatus}`);
  if (httpStatus === 401) return set("password_protected", "HTTP 401");
  if (httpStatus === 403 || httpStatus === 429) return set("blocked", `HTTP ${httpStatus}`);
  if (httpStatus >= 500) return set("server_error", `HTTP ${httpStatus}`);
  return set("live", null);
}

// ---- content signal families --------------------------------------------------
// strong = 2 points, weak = 1 point. Families with score >= 2 count as "observed".
const FAMILIES = {
  affiliate_mlm: {
    strong: [/back[\s-]?office/i, /compensation plan|comp plan/i, /income disclosure/i, /\bdownline\b/i, /rank advancement/i, /\b(binary|unilevel|matrix) (plan|compensation)/i, /independent business owner/i, /business opportunity/i, /residual income/i],
    weak: [/\baffiliates?\b/i, /\bambassadors?\b/i, /\bdistributors?\b/i, /become an? (affiliate|ambassador|partner)/i, /join (our|the) team/i, /earn commissions?/i, /refer (and|&) earn/i],
  },
  recurring_billing: {
    strong: [/auto[\s-]?renew/i, /recurring (billing|charge|payment)/i, /free trial/i, /billed (monthly|annually|yearly)/i],
    weak: [/subscription/i, /\bmembership\b/i, /cancel any ?time/i, /per month|\/\s?mo\b/i],
  },
  travel: {
    strong: [/booking engine/i, /travel club/i, /vacation club/i, /discount(ed)? travel/i, /wholesale travel/i, /travel membership/i, /travel agen(cy|cies|ts?)\b/i, /airline tickets?/i, /\bairfares?\b/i, /vacation packages?/i, /flight (deals|bookings?|tickets)/i, /\biata\b/i],
    weak: [/\btravel\b/i, /vacations?\b/i, /\bresorts?\b/i, /\bcruises?\b/i, /\bhotels?\b/i, /\bflights?\b/i],
  },
  jewelry_fashion: {
    strong: [/gold[\s-]?(plated|filled)/i, /\bjewel(le)?ry\b/i, /\bnecklaces?\b/i, /\bbracelets?\b/i, /\bearrings?\b/i],
    weak: [/\baccessories\b/i, /\brings?\b/i, /\bpendants?\b/i, /\bhoops?\b/i],
  },
  nutra: {
    strong: [/dietary supplement/i, /nutraceutical/i, /weight loss (pill|supplement|formula)/i],
    weak: [/\bsupplements?\b/i, /\bcapsules?\b/i, /\bgummies\b/i, /\bdetox\b/i],
  },
  telehealth_pharma: {
    strong: [/telehealth|telemedicine/i, /\bprescription\b/i, /\bglp-?1\b/i, /semaglutide|tirzepatide/i, /online pharmacy/i],
    weak: [/\bpharmacy\b/i, /\bclinician\b/i, /\bprovider\b/i],
  },
  peptides: { strong: [/research use only/i, /\bpeptides?\b/i, /\bbpc-?157\b/i], weak: [/certificate of analysis|\bcoa\b/i] },
  crypto_trading: { strong: [/\bcrypto(currency)?\b/i, /prop(rietary)? trading/i, /\bforex\b/i], weak: [/\btrading\b/i, /\bbitcoin\b/i] },
  gambling: { strong: [/\bcasino\b/i, /sports ?betting/i, /\bsweepstakes\b/i], weak: [/\bslots\b/i, /\bwager/i] },
  adult: { strong: [/\badult content\b/i, /\b18\+/i, /\bnsfw\b/i, /2257/i], weak: [/\bexplicit\b/i] },
  dating: { strong: [/\bdating\b/i, /hook ?up/i], weak: [/\bsingles\b/i, /\bmatches\b/i] },
  // Membership / club wording. The travel CLUB pack (MCC 5962) needs a strong hit
  // here; a site that only sells tickets or packages is a travel AGENCY (4722).
  travel_club: {
    strong: [/travel club/i, /vacation club/i, /travel membership/i, /members?[- ]only (rates|pricing|prices|deals|fares|travel|savings)/i, /discount(ed)? travel (club|membership)/i, /\btimeshares?\b/i, /wholesale travel/i, /club (members?|membership)/i],
    weak: [/membership (fee|dues|plan|levels?|tiers?)/i, /join (the|our) club/i, /become a member/i],
  },
  // Phone-led selling: the sale closes on a call, so volume is MOTO and will not
  // show up as web traffic or as an online checkout.
  phone_sales: {
    strong: [/call (us )?(now|today)\b/i, /toll[- ]?free/i, /\b1?[-.\s(]*8(?:00|33|44|55|66|77|88)\)?[-.\s]\d{3}[-.\s]\d{4}\b/, /call to (book|order|reserve|speak)/i, /speak (to|with) an? (live )?(agent|expert|specialist|representative|advisor)/i, /book(ings?)? (by|over the) phone/i, /phone[- ]only (deals|fares|offers)/i, /unpublished (fares|deals|rates)/i],
    weak: [/\bcall us\b/i, /24\s?\/\s?7/i, /live agents?/i, /call for (a )?(quote|pricing|price|details)/i],
  },
  ai_generation: { strong: [/ai (companion|girlfriend|image generator|video generator)/i, /face ?swap/i], weak: [/\bai[- ]generated\b/i, /\bgenerate\b/i] },
};
const CONTENT_FAMILIES = ["travel", "jewelry_fashion", "nutra", "telehealth_pharma", "peptides", "crypto_trading", "gambling", "adult", "dating", "ai_generation"];

export function scanSignals(texts) {
  const joined = (texts || []).join(" \n ").slice(0, 400000);
  const out = {};
  for (const [fam, { strong, weak }] of Object.entries(FAMILIES)) {
    const s = uniq(strong.map((re) => (joined.match(re) || [])[0]?.toLowerCase()));
    const w = uniq(weak.map((re) => (joined.match(re) || [])[0]?.toLowerCase()));
    const score = s.length * 2 + w.length;
    if (score) out[fam] = { score, strong: s.slice(0, 6), weak: w.slice(0, 6) };
  }
  return out;
}
export const observedFamilies = (signals, min = 2) =>
  CONTENT_FAMILIES.filter((f) => (signals?.[f]?.score || 0) >= min);

// ---- relevance / name-collision filter ----------------------------------------
export function buildNeedles({ domain, application }) {
  const long = new Set();
  const short = new Set();
  const add = (s) => {
    const n = norm(s);
    if (n.length >= 5) long.add(n);
    else if (n.length >= 3) short.add(String(s).trim().toLowerCase());
  };
  if (domain) { long.add(norm(domain)); add(domain.split(".")[0]); }
  if (application) {
    add(coreName(application.legal_name));
    add(coreName(application.dba));
    for (const p of application.principals || []) { const n = norm(p); if (n.length >= 6) long.add(n); }
    for (const c of application.linked_companies || []) add(c);
  }
  return { long: [...long], short: [...short] };
}

export function matchNeedle(text, needles) {
  const raw = String(text || "").toLowerCase();
  const n = norm(text);
  for (const x of needles.long) if (n.includes(x)) return x;
  for (const x of needles.short) {
    const esc = x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, "i").test(raw)) return x;
  }
  return null;
}

export function splitCitations(citations, needles) {
  const relevant = [];
  const discarded = [];
  for (const c of citations || []) {
    const hit = matchNeedle(`${c.title} ${c.url}`, needles);
    (hit ? relevant : discarded).push(hit ? { ...c, matched: hit } : c);
  }
  return { relevant, discarded };
}

const normUrl = (u) => {
  try { const x = new URL(u); return (x.hostname.replace(/^www\./, "") + x.pathname.replace(/\/$/, "")).toLowerCase(); } catch { return null; }
};
const ALLOWED_BASIS = new Set(["domain", "legal_name", "dba", "principal", "linked_company", "registry"]);
const SEVERITIES = new Set(["high", "medium", "low"]);

// Registered agents, filing agents and formation services appear as "officers" on
// registry records. They are not related parties, so screening them adds a row
// that says nothing. Exclude them from screening and from officer cross-checks.
const SERVICE_PROVIDER_RE = /(registered|resident|statutory) agent|\bagent services\b|incorp(orating|oration)? services|corporation service company|\bcsc\b|legalzoom|zenbusiness|harbor compliance|cogency global|ct corporation|national registered agents|united states corporation agents|vcorp|incfile|bizfilings|registered agents inc/i;
export const isServiceProvider = (name) => SERVICE_PROVIDER_RE.test(String(name || ""));

// A "flag" is only adverse media when it reports something a third party said or
// did about the merchant. Observations about the merchant's own setup — new
// entity, missing policies, which gateway it uses — are structural risk, and
// filing them as adverse media turns a clean record red.
const STRUCTURAL_RE = /new(ly)? (entity|formed|company|domain|registered)|no (prior |public |verifiable )?(operating|processing|trading) (history|record)|zero processing|fewer than \d+ months|less than \d+ months|no (refund|cancellation|shipping|return)|missing polic|policy suite|no .{0,24}polic(y|ies) (present|detected|found|published)|crypto[- ]?(primary|only|gateway|payment)|no (public |verifiable )?(social|professional) (footprint|presence)|site title|default .{0,20}wordpress|early[- ]stage|minimally developed|age[- ]gate is|click[- ]through|registered agent address|no (verified |physical )?(commercial|physical|business) address|requires (card[- ])?scheme registration|high[- ]brand[- ]risk|single (named )?member|sole[- ]control|no secondary beneficial owner/i;

function classifyFlagKind(f, urlVerified) {
  const k = String(f.kind || f.type || "").toLowerCase();
  if (k === "structural_risk" || k === "structural") return "structural";
  if (k === "third_party_adverse" || k === "adverse") return "adverse";
  // Backstop: an unsourced claim about the merchant's own setup is structural.
  if (!urlVerified && STRUCTURAL_RE.test(String(f.claim || ""))) return "structural";
  return "adverse";
}

export function filterFlags(flags, citations) {
  const cited = new Set((citations || []).map((c) => normUrl(c.url)).filter(Boolean));
  const kept = [];
  const structural = [];
  let dropped = 0;
  for (const f of Array.isArray(flags) ? flags : []) {
    if (!f || !f.claim) continue;
    const basis = String(f.match_basis || "").toLowerCase();
    if (!ALLOWED_BASIS.has(basis)) { dropped++; continue; }
    const u = f.url && cited.has(normUrl(f.url)) ? f.url : "";
    const item = {
      claim: f.subject && !String(f.claim).startsWith("[") ? `[${f.subject}] ${f.claim}` : f.claim,
      url: u,
      subject: f.subject || "",
      match_basis: basis,
      severity: SEVERITIES.has(f.severity) ? f.severity : "medium",
      url_verified: !!u,
    };
    (classifyFlagKind(f, !!u) === "structural" ? structural : kept).push(item);
  }
  return { flags: kept, structural, dropped };
}

export function cleanScreening(list, citations) {
  const cited = new Set((citations || []).map((c) => normUrl(c.url)).filter(Boolean));
  return (Array.isArray(list) ? list : []).filter((x) => x && x.subject && !isServiceProvider(x.subject)).map((x) => ({
    subject: x.subject,
    type: x.type === "linked_company" ? "linked_company" : "principal",
    summary: x.summary || "",
    findings: (Array.isArray(x.findings) ? x.findings : []).filter((f) => f && f.claim).map((f) => {
      const u = f.url && cited.has(normUrl(f.url)) ? f.url : "";
      return { claim: f.claim, severity: SEVERITIES.has(f.severity) ? f.severity : "medium", url: u, url_verified: !!u };
    }),
  }));
}

// Material screening findings are folded into adverse_media.flags so the
// existing frontend renders them without changes.
export function foldScreeningIntoFlags(flags, screening) {
  const out = [...flags];
  const seen = new Set(out.map((f) => norm(f.claim).slice(0, 60)));
  for (const s of screening) {
    for (const f of s.findings) {
      if (f.severity === "low") continue;
      // Only something a third party said or did is adverse media. "No owners
      // are published" or "could not be confirmed" is a gap, not a finding.
      if (!isAdverseClaim(f.claim)) continue;
      const claim = `[${s.subject}] ${f.claim}`;
      const k = norm(claim).slice(0, 60);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ claim, url: f.url, subject: s.subject, match_basis: s.type, severity: f.severity, url_verified: f.url_verified });
    }
  }
  return out;
}

// ---- entity verification --------------------------------------------------------
export function mergeEntity({ registry, claude, citations, application }) {
  if (registry?.verified) return { ...registry };
  const cited = new Set((citations || []).map((c) => normUrl(c.url)).filter(Boolean));
  const c = claude || {};
  const grounded = !!(c.found && c.source_url && cited.has(normUrl(c.source_url)));
  const nameOk = !application?.legal_name || (c.legal_name && coreName(c.legal_name) === coreName(application.legal_name));
  // A trade-name / DBA filing names the entity but is not the entity's own record:
  // it proves neither formation date nor good standing.
  const tradeNameOnly = TRADE_NAME_RE.test(`${c.status || ""} ${c.registry_id_type || ""}`);
  return {
    verified: grounded && nameOk && !tradeNameOnly,
    trade_name_only: tradeNameOnly,
    source: grounded ? "Claude+web (registry record)" : registry?.source || null,
    legal_name: c.legal_name || null,
    registry_id: c.registry_id || null,
    jurisdiction: c.jurisdiction || null,
    status: c.status || null,
    formation_date: tradeNameOnly ? null : c.formation_date || null,
    filing_date: tradeNameOnly ? c.formation_date || null : null,
    officers: Array.isArray(c.officers) ? c.officers : [],
    registered_address_type: c.registered_address_type || "unknown",
    source_url: grounded ? c.source_url : "",
    note: tradeNameOnly ? "Only a trade-name filing was found — the entity's own registry record (formation date, standing, managers) is not confirmed" : !c.found ? "No registry record found" : !grounded ? "Registry claim not backed by a cited source" : !nameOk ? "Registry name does not match declared legal name" : null,
    registry_error: registry?.error || null,
  };
}

export function entityMismatches({ entity, application }) {
  const m = [];
  if (!application || !entity?.verified) return m;
  const officers = (entity.officers || []).map((o) => (typeof o === "string" ? o : o.name || "")).filter((n) => !isServiceProvider(n)).join(" ");
  if (officers && application.principals?.length) {
    const on = norm(officers);
    for (const p of application.principals) {
      const surname = norm(p.split(/\s+/).pop());
      if (surname.length >= 3 && !on.includes(surname)) {
        m.push({ field: "principal_not_in_registry", declared: p, observed: `registry officers: ${officers.slice(0, 120)}`, severity: "medium", note: "Declared principal not listed among registry officers/managers" });
      }
    }
  }
  if (application.incorporation_date && entity.formation_date) {
    const a = new Date(application.incorporation_date);
    const b = new Date(entity.formation_date);
    if (!isNaN(a) && !isNaN(b) && Math.abs(a - b) > 3 * 864e5) {
      m.push({ field: "incorporation_date", declared: application.incorporation_date, observed: entity.formation_date, severity: "medium", note: "Declared incorporation date differs from registry" });
    }
  }
  if (entity.status && !/active|good standing/i.test(entity.status)) {
    m.push({ field: "entity_status", declared: "active entity", observed: entity.status, severity: "high", note: "Registry status is not active" });
  }
  return m;
}

// ---- declared vs observed ---------------------------------------------------------
export function deterministicMismatches({ application, site, signals, trafficVisits, domainCreated, traffic, now }) {
  const m = [];
  if (!application) return m;
  const { avg_ticket: t, monthly_volume: v, monthly_txn_count: c } = application;

  if (t && v && c) {
    const implied = t * c;
    if (Math.abs(implied - v) / v > 0.2) {
      m.push({ field: "volume_math", declared: `${fmtUsd(v)}/mo`, observed: `${c.toLocaleString("en-US")} txns × ${fmtUsd(t)} = ${fmtUsd(implied)}`, severity: "medium", note: "Ticket × count does not reconcile with declared volume" });
    }
  }
  if (c && trafficVisits != null) {
    if (trafficVisits < c) m.push({ field: "traffic_vs_transactions", declared: `${c.toLocaleString("en-US")} txns/mo`, observed: `${trafficVisits.toLocaleString("en-US")} visits/mo`, severity: "high", note: "Fewer site visits than declared transactions" });
    else if (c / trafficVisits > 0.2) m.push({ field: "traffic_vs_transactions", declared: `${c.toLocaleString("en-US")} txns/mo`, observed: `${trafficVisits.toLocaleString("en-US")} visits/mo`, severity: "medium", note: "Implied conversion above 20% — confirm traffic source (affiliate/offline sales?)" });
  }
  // Claimed volume with nothing measurable behind it. "Not ranked" is a finding;
  // "no source answered" is a gap. Both are shown, worded differently.
  if ((v || c) && trafficVisits == null && traffic && traffic.rank == null) {
    const claimed = v ? `${fmtUsd(v)}/mo` : `${c.toLocaleString("en-US")} txns/mo`;
    const phone = phoneSelling(signals).phone_led;
    m.push({
      field: "volume_vs_no_traffic",
      declared: claimed,
      observed: traffic.unranked ? "no SimilarWeb data and not in the Tranco top 1M — minimal measurable web traffic" : "no traffic data from any source",
      severity: "medium",
      note: (traffic.unranked ? "Declared volume is not supported by web traffic" : "Declared volume could not be checked against traffic") +
        " — ask where sales originate (phone, affiliates, other domains, marketplaces)" + (phone ? ". Phone-led selling signals are present, so volume may be MOTO" : "") +
        (traffic.similarweb_reason ? `. SimilarWeb: ${traffic.similarweb_reason}` : ""),
    });
  }
  if (site && GATING_STATUSES.has(site.status)) {
    m.push({ field: "website_status", declared: "processing URL live", observed: `site ${site.status}${site.evidence ? ` — "${site.evidence.slice(0, 90)}"` : ""}`, severity: "high", note: "Checkout, pricing, product and policies cannot be reviewed" });
  }
  if (site?.redirect_off_domain) {
    m.push({ field: "redirect", declared: "processing URL", observed: `redirects to ${site.final_url}`, severity: "medium", note: "Declared URL redirects to a different domain" });
  }
  if (application.declared_vertical && site?.status === "live") {
    const declared = observedFamilies(scanSignals([application.declared_vertical]), 1);
    const observed = observedFamilies(signals);
    const missing = declared.filter((f) => !observed.includes(f));
    if (declared.length && missing.length) {
      m.push({
        field: "vertical",
        declared: application.declared_vertical,
        observed: observed.length ? `site content signals: ${observed.join(", ")}` : "no matching product signals on site",
        severity: observed.length ? "high" : "medium",
        note: "Declared business not evidenced on the website",
      });
    }
  }
  if (signals?.affiliate_mlm?.strong?.length && application.declared_vertical && !/affiliat|mlm|network marketing|direct sell/i.test(`${application.declared_vertical} ${application.notes || ""}`)) {
    m.push({ field: "undisclosed_affiliate_model", declared: application.declared_vertical, observed: `site shows ${signals.affiliate_mlm.strong.join(", ")}`, severity: "medium", note: "Affiliate/MLM structure not disclosed on the application" });
  }
  if (application.previously_accepted_cards === true && domainCreated) {
    const ageDays = ((now || Date.now()) - new Date(domainCreated)) / 864e5;
    if (!isNaN(ageDays) && ageDays < 180) m.push({ field: "history_vs_domain_age", declared: "previously accepted cards", observed: `domain registered ${String(domainCreated).slice(0, 10)}`, severity: "medium", note: "Processing history claimed on a young domain — confirm which URL processed" });
  }
  return m;
}

const SEV_RANK = { low: 0, medium: 1, high: 2 };
// With no application there is nothing declared, so a "mismatch" cannot exist.
// The model sometimes still produces one (declared: "N/A — no application");
// those are demoted to observations rather than driving gates and conditions.
export function mergeMismatches(det, claude, opts) {
  const hasApplication = !opts || opts.hasApplication !== false;
  const demoted = [];
  const byField = new Map();
  const push = (x, origin) => {
    if (!x || !x.field) return;
    const field = String(x.field).toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const sev = SEVERITIES.has(x.severity) ? x.severity : "medium";
    const item = { field, declared: String(x.declared ?? ""), observed: String(x.observed ?? ""), severity: sev, note: x.note || "", origin };
    const prev = byField.get(field);
    if (!prev || SEV_RANK[sev] > SEV_RANK[prev.severity]) byField.set(field, prev && prev.origin !== origin ? { ...item, origin: "both" } : item);
  };
  (det || []).forEach((x) => push(x, "deterministic"));
  (Array.isArray(claude) ? claude : []).forEach((x) => {
    if (!x || !x.field) return;
    if (!hasApplication) { if (x.observed) demoted.push(String(x.observed)); return; }
    push(x, "claude");
  });
  const mismatches = [...byField.values()].sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity]);
  return { mismatches, demoted };
}

// ---- gates ------------------------------------------------------------------------
export function evaluateGates({ application, site, mismatches, entity, synthOk, prohibited, rules }) {
  const g = [];
  if (site && GATING_STATUSES.has(site.status)) {
    g.push({ code: "SITE_NOT_LIVE", level: "blocking", message: `Website not live (${site.status.replace(/_/g, " ")}) — hold until the processing URL is live with product, pricing, checkout and policies reviewable` });
  } else if (site?.status === "blocked") {
    g.push({ code: "SITE_UNVERIFIED", level: "major", message: "Website blocks automated review — manual browser check required before underwriting" });
  } else if (site?.content_readable === false) {
    g.push({ code: "SITE_UNVERIFIED", level: "major", message: "Website content could not be read (JavaScript-rendered) — policies, pricing, checkout and phone numbers were NOT reviewed; manual browser check required before underwriting" });
  }
  const high = (mismatches || []).filter((x) => x.severity === "high" && x.field !== "website_status");
  if (high.length) {
    g.push({ code: "DECLARED_VS_OBSERVED", level: "major", message: `Application does not match what is observed (${high.map((h) => h.field.replace(/_/g, " ")).join(", ")}) — written explanation required` });
  }
  if (application?.legal_name && !entity?.verified) {
    g.push({ code: "ENTITY_UNVERIFIED", level: "major", message: `Legal entity "${application.legal_name}" not verified against a registry` });
  }
  if (!synthOk) {
    g.push({ code: "NO_JUDGMENT_LAYER", level: "major", message: "Judgment layer failed — risk, fit and adverse media not assessed" });
  }
  for (const p of prohibited || []) {
    g.push({ code: "VERTICAL_PROHIBITED", level: "blocking", message: `${p.label}: ${p.message}${p.matched ? ` (matched on "${p.matched}")` : ""}` });
  }
  // Corepay rules that failed are knock-outs: blocking, held for a human decision.
  for (const r of rules || []) {
    if (r.status === "fail") g.push({ code: `COREPAY_RULE_${String(r.id).toUpperCase()}`, level: "blocking", message: `Corepay rule — ${r.message}` });
  }
  return g;
}

// ---- scheme / risk guards -------------------------------------------------------------
export const VISA_HBR = {
  "5962": { label: "Direct Marketing – Travel-Related Arrangement Services", floor: "High" },
  "5966": { label: "Direct Marketing – Outbound Telemarketing", floor: "High" },
  "5967": { label: "Direct Marketing – Inbound Teleservices", floor: "High" },
  "7273": { label: "Dating Services", floor: "High" },
  "7995": { label: "Betting / Gambling", floor: "High" },
  "5122": { label: "Drugs, Drug Proprietaries (card-absent)", floor: "High" },
  "5912": { label: "Drug Stores / Pharmacies (card-absent)", floor: "High" },
  "5993": { label: "Cigar Stores (card-absent tobacco)", floor: "Medium" },
  "4816": { label: "Computer Network Services (cyberlockers only)", floor: "Medium" },
  "5816": { label: "Digital Goods – Games (skill games only)", floor: "Medium" },
};
const RISK_ORDER = ["Low", "Medium", "High", "Prohibited"];
const maxRisk = (a, b) => (RISK_ORDER.indexOf(b) > RISK_ORDER.indexOf(a) ? b : a);

const codesIn = (...parts) => uniq((parts.filter(Boolean).join(" ").match(/\b\d{4}\b/g) || []));

// The MCC the file would actually board under drives the scheme floor.
// mcc_candidates are alternatives the analyst is weighing, not facts about this
// merchant, so they never raise the risk class or add a registration flag.
export function primaryMccs(pr, application) {
  return codesIn(pr?.mcc_guess, application?.current_mcc);
}
export function candidateMccs(pr, application) {
  const primary = new Set(primaryMccs(pr, application));
  const cands = Array.isArray(pr?.mcc_candidates) ? pr.mcc_candidates.map((c) => c?.mcc) : [];
  return codesIn(cands.join(" ")).filter((c) => !primary.has(c));
}
export function collectMccs(pr, application) {
  return uniq([...primaryMccs(pr, application), ...candidateMccs(pr, application)]);
}

export function buildRoutingHeader({ gates, mismatches, application, pr, verticals }) {
  const lines = [];
  if (gates.length) lines.push(`DEAL DESK GATES: ${gates.map((g) => `${g.code} (${g.level})`).join("; ")}`);
  if (application) {
    const d = [
      application.declared_vertical,
      application.monthly_volume != null && `${fmtUsd(application.monthly_volume)}/mo`,
      application.monthly_txn_count != null && `${application.monthly_txn_count.toLocaleString("en-US")} txns`,
      application.avg_ticket != null && `${fmtUsd(application.avg_ticket)} AOV`,
      application.principals?.length && `principals ${application.principals.join(", ")}`,
      application.referral_partner && `referred by ${application.referral_partner}`,
    ].filter(Boolean);
    if (d.length) lines.push(`DECLARED: ${d.join(" · ")}`);
  }
  const mm = (mismatches || []).filter((x) => x.severity !== "low");
  if (mm.length) lines.push(`MISMATCHES: ${mm.map((x) => `${x.field} (${x.severity})`).join("; ")}`);
  const primary = primaryMccs(pr, application);
  const cands = candidateMccs(pr, application);
  lines.push(
    `RISK: ${pr.classification}` +
      (primary.length ? ` · MCC ${primary.join("/")}` : "") +
      (cands.length ? ` (candidates: ${cands.join(", ")})` : "")
  );
  for (const v of verticals || []) {
    lines.push(`${v.label.toUpperCase()} REQUIREMENTS (${v.source}): ${v.items.length} items — see report`);
    if (v.reserve) lines.push(`  RESERVE/TERMS (${/^Corepay/.test(v.source) ? "guideline" : "DRAFT pack — not ratified"}): ${v.reserve}`);
  }
  return lines.join("\n");
}

export function applyGuards({ synth, gates, mismatches, signals, application, verticals, observations, rules }) {
  const pr = { classification: "Medium", mcc_guess: "", mcc_candidates: [], vertical_flags: [], chargeback_risk: "", rationale: "", ...(synth?.payment_risk || {}) };
  const bd = { verdict: "", rationale: "", conditions: [], routing_note: "", ...(synth?.boardability || {}) };
  const fit = { score: 0, verdict: "Not scored", reasons: [], watchouts: [], ...(synth?.corepay_fit || {}) };
  let outreach = { angle: "", possible_contacts: [], ...(synth?.outreach || {}) };
  for (const k of ["vertical_flags"]) pr[k] = Array.isArray(pr[k]) ? pr[k] : [];
  if (!Array.isArray(pr.mcc_candidates)) pr.mcc_candidates = [];
  bd.conditions = Array.isArray(bd.conditions) ? bd.conditions : [];
  fit.reasons = Array.isArray(fit.reasons) ? fit.reasons : [];
  fit.watchouts = Array.isArray(fit.watchouts) ? fit.watchouts : [];
  if (!RISK_ORDER.includes(pr.classification)) pr.classification = "Medium";
  if (typeof fit.score !== "number") fit.score = Number(fit.score) || 0;

  const adjustments = [];
  const addFlag = (s) => pr.vertical_flags.push(s);

  // 1. Scheme registration floors — PRIMARY MCC only. Candidates are alternatives
  //    under consideration, so they inform but never raise the risk class.
  let floor = "Low";
  const primary = primaryMccs(pr, application);
  const cands = candidateMccs(pr, application);
  const hbr = primary.filter((c) => VISA_HBR[c]).map((c) => ({ mcc: c, ...VISA_HBR[c] }));
  const hbrCands = cands.filter((c) => VISA_HBR[c]);
  // Drop the model's own wording for the same point; one canonical line each.
  pr.vertical_flags = pr.vertical_flags.filter(
    (f) => !(/high[- ]brand[- ]risk|scheme registration|hbr\b/i.test(String(f)) && [...primary, ...cands].some((c) => String(f).includes(c)))
  );
  for (const h of hbr) {
    floor = maxRisk(floor, h.floor);
    addFlag(`Visa high-brand-risk MCC ${h.mcc} (${h.label}) — scheme registration required before card volume`);
  }
  if (!hbr.length && hbrCands.length) {
    addFlag(`Final MCC not settled: candidate ${hbrCands.join("/")} is Visa high-brand-risk and would require registration`);
  }
  pr.scheme_registration = hbr.map((h) => ({ mcc: h.mcc, program: "Visa High-Brand Risk registration", label: h.label, note: "Confirm Mastercard registration requirements for the final MCC" }));

  // 2. Affiliate / MLM and recurring billing signals
  const mlm = signals?.affiliate_mlm;
  if (mlm?.strong?.length) {
    floor = maxRisk(floor, "Medium");
    addFlag(`Affiliate/MLM signals on site (${mlm.strong.slice(0, 3).join(", ")}) — review comp plan, income disclosure, earnings claims`);
  } else if (mlm?.weak?.length) {
    addFlag(`Affiliate program signals (${mlm.weak.slice(0, 3).join(", ")}) — confirm commission structure`);
  }
  const ph = phoneSelling(signals);
  if (ph.phone_led) addFlag(`Phone-led selling (${ph.evidence.slice(0, 3).join(", ")}) — likely phone/MOTO sales; confirm phone vs online split`);
  if (signals?.recurring_billing?.strong?.length) {
    addFlag(`Recurring-billing signals (${signals.recurring_billing.strong.slice(0, 3).join(", ")}) — verify cancellation flow and dispute exposure`);
  }

  // 3. Vertical floor — the declared business decides the class even when the
  //    site currently shows something else (a travel membership file does not
  //    become low risk because the domain still serves a jewelry store).
  for (const v of verticals || []) {
    if (v.floor) {
      floor = maxRisk(floor, v.floor);
      if (RISK_ORDER.indexOf(v.floor) >= RISK_ORDER.indexOf("High")) addFlag(`${v.label} (${v.matched_on.join("; ")}) — ${v.source}`);
    }
  }

  // 3b. Declared-vs-observed mismatch floor
  if ((mismatches || []).some((x) => x.severity === "high" && x.field !== "website_status")) floor = maxRisk(floor, "Medium");

  if (pr.classification !== "Prohibited" && RISK_ORDER.indexOf(floor) > RISK_ORDER.indexOf(pr.classification)) {
    adjustments.push(`risk ${pr.classification} → ${floor}`);
    pr.classification = floor;
  }
  pr.vertical_flags = dedupeText(pr.vertical_flags).slice(0, 8);

  // 4. Verdict guards
  const blocking = gates.filter((g) => g.level === "blocking");
  const major = gates.filter((g) => g.level === "major");
  const original = bd.verdict;
  if (bd.verdict !== "DECLINE") {
    if (blocking.length) bd.verdict = "HOLD";
    else if (gates.some((g) => g.code === "DECLARED_VS_OBSERVED") && ["PRE-CHECK PASS", "CONDITIONAL", ""].includes(bd.verdict)) bd.verdict = "ESCALATE";
    else if (major.length && ["PRE-CHECK PASS", ""].includes(bd.verdict)) bd.verdict = "CONDITIONAL";
  }
  if (bd.verdict !== original) adjustments.push(`verdict ${original || "none"} → ${bd.verdict}`);

  // 5. Conditions & watchouts led by gates, mismatches and vertical guidelines
  const gateConds = gates.map((g) => `${g.level === "blocking" ? "BLOCKING" : "REQUIRED"}: ${g.message}`);
  const mmConds = (mismatches || [])
    .filter((x) => x.severity !== "low" && x.field !== "website_status")
    .map((x) => `Explain ${x.field.replace(/_/g, " ")}: declared "${x.declared}" vs observed "${x.observed}"`);
  // Reserve and cap have ONE source: the vertical guideline. Whatever the model
  // suggested for reserve, cap, holdback or settlement delay is pulled out of the
  // conditions and shown separately as a draft, so two numbers never compete.
  const vertConds = [];
  const reserveTerms = [];
  for (const v of verticals || []) {
    if (v.reserve) {
      const ratified = /^Corepay/.test(v.source || "");
      reserveTerms.push({ pack: v.id, label: v.label, source: v.source, ratified, text: v.reserve });
      vertConds.push(ratified ? `REQUIRED (${v.label}, ${v.source}): ${v.reserve}` : `DRAFT (${v.label} — drafted pack, confirm with Underwriting): ${v.reserve}`);
    }
    vertConds.push(`REQUIRED (${v.label}): ${v.items.length} vertical requirements listed in the report must be satisfied before boarding`);
  }
  const split = splitReserveConditions(bd.conditions);
  bd.conditions = split.kept;
  bd.reserve_terms = reserveTerms;
  bd.draft_suggestions = split.drafts.map((c) => `DRAFT — model suggestion, not a Corepay guideline: ${c}`);
  if (split.drafts.length) adjustments.push(`${split.drafts.length} model reserve/cap suggestion(s) moved to drafts`);
  if (!reserveTerms.length) vertConds.push("Reserve and cap: no vertical guideline matched — to be set by Underwriting");
  bd.routing_note = String(bd.routing_note || "").split("\n").map((l) => (RESERVE_CAP_RE.test(l) ? `[DRAFT — model] ${l}` : l)).join("\n");
  const ruleConds = (rules || [])
    .filter((r) => ["unknown", "review", "not_run"].includes(r.status))
    .map((r) => `REQUIRED (Corepay rule): ${r.message}`);
  bd.conditions = dedupeText([...gateConds, ...vertConds, ...ruleConds, ...mmConds, ...bd.conditions]).slice(0, 18);
  fit.watchouts = dedupeText([...gates.map((g) => g.message), ...(observations || []), ...fit.watchouts]).slice(0, 8);

  // 6. Fit cap
  const cap = blocking.length ? 40 : major.length ? 65 : 100;
  if (fit.score > cap) { adjustments.push(`fit ${fit.score} → ${cap}`); fit.score = cap; }
  if (gates.length) fit.verdict = bd.verdict;

  // 7. Partner-referred files: no direct outreach
  if (application?.referral_partner) {
    outreach = {
      angle: `Referred by ${application.referral_partner} — route all merchant communication through the partner; no direct outreach.`,
      possible_contacts: [`Via referral partner: ${application.referral_partner}`],
      suppressed: true,
    };
  }

  // 8. Routing note header (deterministic, cannot be softened by the model)
  bd.routing_note = [buildRoutingHeader({ gates, mismatches, application, pr, verticals }), bd.routing_note].filter(Boolean).join("\n");
  if (adjustments.length) bd.rationale = `${bd.rationale ? bd.rationale + " " : ""}[Deal Desk guards applied: ${adjustments.join("; ")}]`;

  return { payment_risk: pr, boardability: bd, corepay_fit: fit, outreach, adjustments };
}

// ---- confidence calibration ------------------------------------------------------------
export function computeConfidence({ synthOk, site, trafficVisits, trafficRank, trafficUnranked, entity, application, relevantSources, principalsScreened, mismatches, negativeDbConfigured }) {
  let score = 100;
  const reasons = [];
  const dock = (n, r) => { score -= n; reasons.push(r); };
  if (!synthOk) dock(40, "Judgment layer failed");
  if (!site || site.status === "unreachable") dock(15, "Website could not be fetched");
  else if (GATING_STATUSES.has(site.status)) dock(20, `Website not live (${site.status.replace(/_/g, " ")}) — product, pricing and policies unreviewed`);
  else if (site.status === "blocked") dock(15, "Website blocks automated review");
  else if (site.content_readable === false) dock(15, "Website is JavaScript-rendered — its content, policies and phone numbers were not read");
  if (trafficVisits == null && trafficRank == null) dock(trafficUnranked ? 5 : 10, trafficUnranked ? "No visit data — domain is outside the top 1M sites" : "No traffic data from any source");
  if (negativeDbConfigured === false) dock(5, "Negative database not connected — declined-merchant check not run");
  if (!entity?.verified) dock(application?.legal_name ? 15 : 10, application?.legal_name ? "Declared legal entity not verified" : "No legal entity identified");
  if (!application) dock(10, "Domain-only scan — no application context, declared-vs-observed checks skipped");
  else if (application.principals?.length && !principalsScreened) dock(10, "Principals named but not screened");
  if ((relevantSources || 0) < 2) dock(10, `Only ${relevantSources || 0} source(s) directly about this merchant`);
  if ((mismatches || []).some((x) => x.severity === "high")) dock(10, "High-severity inconsistencies unresolved");
  score = Math.max(0, score);
  // Without application context the tool never ran its main check, so the report
  // cannot be "high confidence" however clean the vendor data looks.
  const ceiling = application ? 100 : 74;
  return { level: Math.min(score, ceiling) >= 75 ? "high" : score >= 45 ? "medium" : "low", score, reasons };
}

// =============================================================================
// v3.2 additions — every one of these came out of the travelagentforyou.com scan
// =============================================================================

// ---- age logic ----------------------------------------------------------------
// Ages are worked out here, from the dates against today, and handed to the model
// as facts. The model is never asked to do date arithmetic: v3.1 printed "under
// 6 months old" next to a June 2025 registration date.
export function ageInfo(dateStr, now = Date.now()) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  const n = new Date(now);
  if (isNaN(d) || d > n) return null;
  let months = (n.getUTCFullYear() - d.getUTCFullYear()) * 12 + (n.getUTCMonth() - d.getUTCMonth());
  if (n.getUTCDate() < d.getUTCDate()) months--;
  const days = Math.floor((n - d) / 864e5);
  const y = Math.floor(months / 12);
  const mo = months % 12;
  const label = months < 1 ? `${days}d` : y ? `${y}y${mo ? ` ${mo}mo` : ""}` : `${mo}mo`;
  return { date: d.toISOString().slice(0, 10), days, months, label, under_6_months: months < 6, under_12_months: months < 12 };
}

export function buildAges({ domainCreated, entityFormation, declaredIncorporation, now = Date.now() }) {
  const entity = ageInfo(entityFormation, now) || ageInfo(declaredIncorporation, now);
  return {
    as_of: new Date(now).toISOString().slice(0, 10),
    domain: ageInfo(domainCreated, now),
    entity: entity ? { ...entity, basis: ageInfo(entityFormation, now) ? "registry" : "declared on application" } : null,
  };
}

const AGE_CLAIM_RE = /(?:under|fewer than|less than|younger than|not yet|<)\s*(\d+)\s*[- ]?(months?|mos?\b|years?|yrs?)/i;
const AGE_DOMAIN_RE = /\bdomain\b|\bwebsite\b|\bsite\b|\burl\b/i;
const AGE_ENTITY_RE = /\bentity\b|\bcompany\b|\bllc\b|\binc\b|\bltd\b|incorporat|\bformed\b|formation|\bbusiness\b/i;
const AGE_OTHER_RE = /processing|history|statements?|trading|reserve|review|within|cap\b/i;

// "true" | "false" | "unverifiable" | null (the text makes no age claim)
export function checkAgeClaim(text, ages) {
  const t = String(text || "");
  const m = t.match(AGE_CLAIM_RE);
  if (!m) return null;
  const limit = Number(m[1]) * (/^y/i.test(m[2]) ? 12 : 1);
  const dom = AGE_DOMAIN_RE.test(t);
  const ent = AGE_ENTITY_RE.test(t);
  if (!dom && !ent && (AGE_OTHER_RE.test(t) || !/\bold\b|\bage\b|\byoung|\bnew/i.test(t))) return null;
  const subjects = [];
  if (dom || !ent) subjects.push(ages?.domain);
  if (ent || !dom) subjects.push(ages?.entity);
  const known = subjects.filter(Boolean);
  if (!known.length) return "unverifiable";
  return known.every((a) => a.months < limit) ? "true" : "false";
}

/** Drop list items whose age claim contradicts the computed ages. */
export function scrubAgeClaims(items, ages) {
  const kept = [];
  const removed = [];
  for (const it of Array.isArray(items) ? items : []) {
    const text = typeof it === "string" ? it : it?.claim || it?.note || it?.observed || "";
    (checkAgeClaim(text, ages) === "false" ? removed : kept).push(it);
  }
  return { kept, removed };
}

/** Same for prose: sentences carrying a false age claim are removed. */
export function scrubAgeProse(text, ages) {
  if (!text) return { text: text || "", removed: 0 };
  const parts = String(text).split(/(?<=[.!?])\s+/);
  const kept = parts.filter((p) => checkAgeClaim(p, ages) !== "false");
  return { text: kept.join(" "), removed: parts.length - kept.length };
}

/** The only place an "under 6 months" observation is created. */
export function ageObservations(ages) {
  const out = [];
  if (ages?.domain?.under_6_months) out.push({ claim: `Domain is under 6 months old (registered ${ages.domain.date}, ${ages.domain.label} as of ${ages.as_of})`, severity: "medium" });
  if (ages?.entity?.under_6_months) out.push({ claim: `Legal entity is under 6 months old (formed ${ages.entity.date}, ${ages.entity.label} as of ${ages.as_of}; ${ages.entity.basis})`, severity: "medium" });
  return out;
}

// ---- social profiles ------------------------------------------------------------
// Hunter returns social handles as objects ({ handle, ... }) for some companies;
// string-templating one printed "[object Object]". Everything goes through here.
const SOCIAL_SITES = [
  { re: /(^|\.)instagram\.com$/, name: "Instagram" },
  { re: /(^|\.)(twitter|x)\.com$/, name: "Twitter/X" },
  { re: /(^|\.)(facebook|fb)\.com$/, name: "Facebook" },
  { re: /(^|\.)linkedin\.com$/, name: "LinkedIn" },
  { re: /(^|\.)youtube\.com$/, name: "YouTube" },
  { re: /(^|\.)tiktok\.com$/, name: "TikTok" },
  { re: /(^|\.)pinterest\.[a-z.]+$/, name: "Pinterest" },
  { re: /(^|\.)threads\.(net|com)$/, name: "Threads" },
  { re: /(^|\.)t\.me$/, name: "Telegram" },
];
const SOCIAL_SKIP = /^\/?(sharer|share|intent|hashtag|plugins|dialog|home|login|signup|tr|privacy|policy|policies|help|about|watch|embed|search|explore)(\b|\/|\.|$)/i;
const handleOf = (v) => {
  if (v == null) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "object") return handleOf(v.handle ?? v.username ?? v.url ?? v.link ?? v.href ?? v.id ?? null);
  return String(v);
};

export function socialToText(x) {
  if (x == null) return null;
  if (typeof x === "string") { const t = x.trim(); return t && !/\[object Object\]/.test(t) ? t : null; }
  if (typeof x !== "object") return String(x);
  const platform = handleOf(x.platform ?? x.network ?? x.name ?? x.type ?? x.site);
  const handle = handleOf(x.handle ?? x.username);
  const url = handleOf(x.url ?? x.link ?? x.href);
  const id = handle ? (/^https?:/i.test(handle) ? handle : "@" + handle.replace(/^@/, "")) : url;
  if (!id) return null;
  return platform ? `${platform}: ${id}` : id;
}

export function hunterSocial(d) {
  const out = [];
  for (const [key, name] of [["twitter", "Twitter/X"], ["linkedin", "LinkedIn"], ["facebook", "Facebook"], ["instagram", "Instagram"], ["youtube", "YouTube"]]) {
    const h = handleOf(d?.[key]);
    if (h) out.push(`${name}: ${/^https?:/i.test(h) ? h : "@" + h.replace(/^@/, "")}`);
  }
  return out;
}

export function socialFromLinks(links) {
  const out = [];
  for (const l of links || []) {
    let u;
    try { u = new URL(l.href); } catch { continue; }
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const site = SOCIAL_SITES.find((s) => s.re.test(host));
    if (!site) continue;
    const path = u.pathname.replace(/^\/+|\/+$/g, "");
    if (!path || SOCIAL_SKIP.test(path)) continue;
    const segs = path.split("/");
    const handle = /^(company|in|channel|c|user|school|showcase|pages|groups|profile\.php)$/i.test(segs[0]) && segs[1] ? `${segs[0]}/${segs[1]}` : segs[0];
    out.push(`${site.name}: ${handle.includes("/") || handle.includes(".php") ? u.origin + "/" + path : "@" + handle.replace(/^@/, "")}`);
  }
  return out;
}

export function mergeSocial(...lists) {
  const seen = new Set();
  const out = [];
  for (const x of lists.flat()) {
    const t = socialToText(x);
    if (!t) continue;
    const k = norm(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out.slice(0, 10);
}

// ---- policy pages -------------------------------------------------------------------
// A policy is "found" only when its page was fetched and loaded. Candidates come
// from every link on the homepage (footer included) and then from the usual paths.
export const POLICY_PATHS = {
  terms: ["/terms", "/terms-of-service", "/terms-and-conditions", "/policies/terms-of-service"],
  privacy: ["/privacy", "/privacy-policy", "/policies/privacy-policy"],
  refund: ["/refund-policy", "/refund", "/refunds", "/policies/refund-policy"],
  cancellation: ["/cancellation", "/cancellation-policy"],
  faq: ["/faq", "/faqs"],
  contact: ["/contact", "/contact-us"],
  shipping: [],
};
const POLICY_CONTENT = {
  terms: /terms|conditions|agreement/i,
  privacy: /privacy|personal (data|information)/i,
  refund: /refund/i,
  cancellation: /cancel/i,
  faq: /faq|frequently asked|questions/i,
  contact: /contact|e-?mail|phone|address/i,
  shipping: /shipping|delivery/i,
};
const SOFT_404 = /page (was |could )?not (be )?found|\b404\b|doesn.?t exist|does not exist|no longer available|nothing (was )?found/i;

export function policyCandidates(links, baseUrl) {
  let origin = "";
  try { origin = new URL(baseUrl).origin; } catch {}
  const out = {};
  for (const [key, re] of Object.entries(POLICY_PATTERNS)) {
    const seen = new Set();
    const list = [];
    for (const l of links || []) {
      let path = "";
      try { path = new URL(l.href).pathname; } catch { continue; }
      if (!(re.test(l.text) || re.test(path))) continue;
      const k = l.href.replace(/[#?].*$/, "").replace(/\/$/, "");
      if (seen.has(k)) continue;
      seen.add(k);
      list.push({ url: l.href, via: "link" });
      if (list.length >= 2) break;
    }
    for (const p of POLICY_PATHS[key] || []) {
      if (!origin) break;
      const k = origin + p;
      if (seen.has(k)) continue;
      seen.add(k);
      list.push({ url: k, via: "path" });
    }
    out[key] = list;
  }
  return out;
}

export function judgePolicyPage({ key, via, requestedUrl, page, homeText }) {
  const base = { key, url: requestedUrl, via, http_status: page?.httpStatus ?? null };
  if (!page || page.error || page.httpStatus == null) return { ...base, found: false, state: "not_loaded", reason: String(page?.error || "no response").slice(0, 80) };
  if (page.httpStatus >= 400) return { ...base, found: false, state: "not_loaded", reason: `HTTP ${page.httpStatus}` };
  const text = htmlToText(page.html);
  const title = htmlTitle(page.html);
  let reqPath = "", finalPath = "";
  try { reqPath = new URL(requestedUrl).pathname; finalPath = new URL(page.finalUrl || requestedUrl).pathname; } catch {}
  if (reqPath.replace(/\/$/, "") && !finalPath.replace(/\/$/, "")) return { ...base, found: false, state: "not_loaded", reason: "redirects to the homepage" };
  if (SOFT_404.test(title) || (text.length < 800 && SOFT_404.test(text))) return { ...base, found: false, state: "not_loaded", reason: "page says not found" };
  if (RE_BLOCK.test(String(page.html || "").slice(0, 300000)) && text.length < 1500) return { ...base, found: false, state: "check_manually", reason: "blocks automated review" };
  if (homeText && text.length > 200 && text.slice(0, 400) === String(homeText).slice(0, 400) && Math.abs(text.length - homeText.length) < 200) {
    return { ...base, found: false, state: via === "link" ? "check_manually" : "not_loaded", reason: "same content as the homepage" };
  }
  if (text.length < 250) return { ...base, found: false, state: via === "link" ? "check_manually" : "not_loaded", reason: "loads but has no readable text (JavaScript-rendered?)" };
  if (via === "path" && !POLICY_CONTENT[key].test(`${title} ${text.slice(0, 20000)}`)) return { ...base, found: false, state: "not_loaded", reason: `path loads but is not a ${key} page` };
  return { ...base, url: page.finalUrl || requestedUrl, found: true, state: "found", reason: via === "link" ? "linked on the homepage, page loads" : "not linked on the homepage, found at the usual path", text_length: text.length };
}

/** A cancellation or refund section inside a loaded terms/refund page counts. */
export function fillPolicyFromSections(detail, texts) {
  const out = { ...detail };
  const tryFill = (key, hosts, re) => {
    if (out[key]?.found) return;
    for (const h of hosts) {
      if (out[h]?.found && re.test(String(texts?.[h] || ""))) {
        out[key] = { key, url: out[h].url, via: "section", http_status: out[h].http_status, found: true, state: "found", reason: `covered inside the ${h} page` };
        return;
      }
    }
  };
  tryFill("cancellation", ["refund", "terms", "faq"], /cancell?ation|cancel (your|a|an|the)/i);
  tryFill("refund", ["cancellation", "terms"], /refund/i);
  return out;
}

// ---- phone-led selling ----------------------------------------------------------------
const TOLL_FREE_RE = /\b1?[-.\s(]*8(?:00|33|44|55|66|77|88)\)?[-.\s]\d{3}[-.\s]\d{4}\b/g;
export function tollFreeNumbers(texts) {
  const joined = (Array.isArray(texts) ? texts.join(" ") : String(texts || "")).slice(0, 400000);
  return uniq((joined.match(TOLL_FREE_RE) || []).map((x) => x.replace(/\D/g, "").replace(/^1/, "")).map((d) => `1-${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`)).slice(0, 5);
}
export function phoneSelling(signals) {
  const p = signals?.phone_sales;
  const evidence = [...(p?.strong || []), ...(p?.weak || [])];
  return { phone_led: (p?.score || 0) >= 3, score: p?.score || 0, evidence };
}

// ---- operator statements ("operated by X LLC") ---------------------------------------------
export function extractOperators(text) {
  const out = [];
  const re = /(?:operated|owned|managed|powered|provided) by\s+([A-Z][\w&.,'’ -]{1,60}?\b(?:LLC|L\.L\.C\.|Inc\.?|Ltd\.?|Limited|Corp\.?|Corporation|GmbH|B\.V\.|S\.A\.))|©\s*(?:\d{4}\s*)?([A-Z][\w&.,'’ -]{1,60}?\b(?:LLC|L\.L\.C\.|Inc\.?|Ltd\.?|Limited|Corp\.?|Corporation|GmbH))/g;
  let m;
  const t = String(text || "").slice(0, 400000);
  while ((m = re.exec(t)) && out.length < 5) out.push((m[1] || m[2]).trim().replace(/[.,]$/, ""));
  return uniq(out);
}

// ---- known registered-agent / virtual-office addresses --------------------------------------------
// An address on this list says where the paperwork is filed, not where the business
// operates. EDIT THIS LIST as new ones turn up. street + city, already normalised
// (n/s/e/w, st, ave, rd, dr, hwy — see normAddr).
export const REGISTERED_AGENT_ADDRESSES = [
  { street: "30 n gould st", city: "sheridan", region: "WY" },
  { street: "1309 coffeen ave", city: "sheridan", region: "WY" },
  { street: "8 the green", city: "dover", region: "DE" },
  { street: "1603 capitol ave", city: "cheyenne", region: "WY" },
  { street: "1712 pioneer ave", city: "cheyenne", region: "WY" },
  { street: "5830 e 2nd st", city: "casper", region: "WY" },
  { street: "1209 orange st", city: "wilmington", region: "DE" },
  { street: "1007 n orange st", city: "wilmington", region: "DE" },
  { street: "251 little falls dr", city: "wilmington", region: "DE" },
  { street: "2810 n church st", city: "wilmington", region: "DE" },
  { street: "919 n market st", city: "wilmington", region: "DE" },
  { street: "300 delaware ave", city: "wilmington", region: "DE" },
  { street: "108 w 13th st", city: "wilmington", region: "DE" },
  { street: "1013 centre rd", city: "wilmington", region: "DE" },
  { street: "3411 silverside rd", city: "wilmington", region: "DE" },
  { street: "16192 coastal hwy", city: "lewes", region: "DE" },
  { street: "3500 s dupont hwy", city: "dover", region: "DE" },
  { street: "611 s dupont hwy", city: "dover", region: "DE" },
  { street: "850 new burton rd", city: "dover", region: "DE" },
  { street: "651 n broad st", city: "middletown", region: "DE" },
  { street: "131 continental dr", city: "newark", region: "DE" },
  { street: "2035 sunset lake rd", city: "newark", region: "DE" },
  { street: "7901 4th st n", city: "st petersburg", region: "FL" },
  { street: "1401 21st st", city: "sacramento", region: "CA" },
  { street: "5900 balcones dr", city: "austin", region: "TX" },
  { street: "401 ryland st", city: "reno", region: "NV" },
  { street: "418 broadway", city: "albany", region: "NY" },
  { street: "100 n howard st", city: "spokane", region: "WA" },
  { street: "1001 s main st", city: "kalispell", region: "MT" },
  { street: "71-75 shelton st", city: "london", region: "UK" },
  { street: "20-22 wenlock rd", city: "london", region: "UK" },
  { street: "128 city rd", city: "london", region: "UK" },
  { street: "27 old gloucester st", city: "london", region: "UK" },
  { street: "167-169 great portland st", city: "london", region: "UK" },
];
const ADDR_SUBS = [[/\bnorth\b/g, "n"], [/\bsouth\b/g, "s"], [/\beast\b/g, "e"], [/\bwest\b/g, "w"], [/\bstreet\b/g, "st"], [/\bavenue\b/g, "ave"], [/\broad\b/g, "rd"], [/\bdrive\b/g, "dr"], [/\bhighway\b/g, "hwy"], [/\bboulevard\b/g, "blvd"], [/\bsaint\b/g, "st"], [/\bsecond\b/g, "2nd"], [/\bfourth\b/g, "4th"]];
export function normAddr(s) {
  let t = String(s || "").toLowerCase().replace(/[‐-―]/g, "-").replace(/[.,#]/g, " ");
  for (const [re, to] of ADDR_SUBS) t = t.replace(re, to);
  return t.replace(/\s+/g, " ").trim();
}
export function matchAgentAddress(...texts) {
  const hits = [];
  for (const raw of texts.flat()) {
    if (!raw) continue;
    const t = normAddr(String(raw).slice(0, 400000));
    for (const a of REGISTERED_AGENT_ADDRESSES) {
      let i = -1;
      while ((i = t.indexOf(a.street, i + 1)) !== -1) {
        if (i > 0 && /[0-9a-z-]/.test(t[i - 1])) continue;
        if (!t.slice(i + a.street.length, i + a.street.length + 80).includes(a.city)) continue;
        const address = `${a.street}, ${a.city} ${a.region}`.replace(/\b[a-z]/g, (c) => c.toUpperCase());
        if (!hits.some((h) => h.address === address)) hits.push({ address, region: a.region });
        break;
      }
    }
  }
  return hits;
}

// ---- sister brands -------------------------------------------------------------------------------
const BRAND_BASIS = new Set(["same_owner", "same_address", "same_phone", "same_entity", "stated_on_site"]);
export function cleanRelatedBrands(list, { citations, siteLinks, domain } = {}) {
  const cited = new Set((citations || []).map((c) => normUrl(c.url)).filter(Boolean));
  const linked = new Set((siteLinks || []).map((l) => cleanDomain(l.href)).filter(Boolean));
  const out = [];
  const seen = new Set();
  for (const b of Array.isArray(list) ? list : []) {
    if (!b || !(b.name || b.domain)) continue;
    const d = cleanDomain(b.domain || "");
    if (d && domain && (d === domain || d.endsWith("." + domain))) continue;
    if (isServiceProvider(b.name)) continue;
    const key = d || norm(b.name);
    if (seen.has(key)) continue;
    seen.add(key);
    const url = b.url && cited.has(normUrl(b.url)) ? b.url : "";
    const onSite = !!(d && linked.has(d));
    out.push({
      name: b.name || d, domain: d || "", link_basis: BRAND_BASIS.has(b.link_basis) ? b.link_basis : "same_owner",
      evidence: String(b.evidence || "").slice(0, 240), url, url_verified: !!url, linked_from_site: onSite, verified: !!url || onSite,
    });
  }
  return out.slice(0, 8);
}

// ---- reserve / cap: one source ---------------------------------------------------------------------
export const RESERVE_CAP_RE = /\breserves?\b|\bholdback\b|\bcap(s|ped)?\b|volume (limit|ceiling)|(monthly|processing|volume) limit|\b(fixed|security) deposit\b|delayed settlement|settlement delay|\bT\s?\+\s?\d/i;
export function splitReserveConditions(conditions) {
  const kept = [];
  const drafts = [];
  for (const c of Array.isArray(conditions) ? conditions : []) (RESERVE_CAP_RE.test(String(c)) ? drafts : kept).push(c);
  return { kept, drafts };
}

// ---- traffic: why SimilarWeb was empty, and the free rank fallback ------------------------------------
export function similarwebReason({ hasKey, errors, gotVisits }) {
  if (gotVisits) return null;
  if (!hasKey) return "no SimilarWeb API key on the backend (SIMILARWEB_API_KEY not set)";
  const e = (errors || []).join(" | ");
  if (/\b(401|403)\b/.test(e)) return "SimilarWeb rejected the request (HTTP 401/403) — key invalid, expired, or the plan does not include this endpoint";
  if (/\b404\b/.test(e)) return "SimilarWeb has no data for this domain (HTTP 404) — usually too little traffic to be in its panel";
  if (/\b429\b/.test(e)) return "SimilarWeb rate limit or monthly credits exhausted (HTTP 429)";
  if (/timeout|aborted/i.test(e)) return "SimilarWeb did not answer in time";
  if (e) return `SimilarWeb error: ${e.slice(0, 120)}`;
  return "SimilarWeb answered but had no visit figures for this domain";
}
export function rankTier(rank, unranked) {
  if (rank == null) return unranked ? "Minimal — outside the top 1M sites" : "unknown";
  if (rank <= 1e3) return "Very high (top 1K sites)";
  if (rank <= 1e4) return "High (top 10K sites)";
  if (rank <= 1e5) return "Mid (top 100K sites)";
  return "Low-mid (top 1M sites)";
}

// ---- negative database (declined merchants) -------------------------------------------------------------
const listOf = (v) => (Array.isArray(v) ? v : String(v || "").split(/[;|]/)).map((x) => String(x).trim()).filter(Boolean);
function csvRows(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  const t = String(text || "");
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && t[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.some((x) => x.trim())) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}
/** Accepts a JSON array, or CSV with a header row (name, aliases, domains, principals, reason, date). */
export function parseNegativeDb(raw) {
  if (!raw) return [];
  let items = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("[") || t.startsWith("{")) { const j = JSON.parse(t); items = Array.isArray(j) ? j : j.entries || j.merchants || []; }
    else {
      const rows = csvRows(t);
      const head = (rows.shift() || []).map((h) => norm(h));
      const col = (...names) => head.findIndex((h) => names.some((n) => h.includes(n)));
      const ix = { name: col("legalname", "merchant", "name", "company"), aliases: col("alias", "brand", "dba"), domains: col("domain", "website", "url"), principals: col("principal", "owner", "ubo", "director"), reason: col("reason", "why", "note"), date: col("date", "declined") };
      items = rows.map((r) => Object.fromEntries(Object.entries(ix).map(([k, i]) => [k, i >= 0 ? r[i] || "" : ""])));
    }
  }
  return (Array.isArray(items) ? items : []).map((e) => ({
    name: String(e.name || e.legal_name || e.merchant || "").trim(),
    aliases: listOf(e.aliases || e.brands || e.dba),
    domains: listOf(e.domains || e.domain || e.website).map((d) => cleanDomain(d)).filter(Boolean),
    principals: listOf(e.principals || e.owners),
    reason: String(e.reason || "").trim(),
    date: String(e.date || "").trim(),
  })).filter((e) => e.name || e.domains.length || e.aliases.length);
}

export function matchNegativeDb(entries, { domain, application, entity, relatedBrands, brand } = {}) {
  const domains = uniq([domain, ...(relatedBrands || []).map((b) => b.domain)].map((d) => cleanDomain(d || "")));
  const names = uniq([application?.legal_name, application?.dba, entity?.legal_name, brand, ...(relatedBrands || []).map((b) => b.name)].map((n) => coreName(n)).filter((n) => n.length >= 4));
  const labels = uniq(domains.map((d) => norm(d.split(".")[0])).filter((n) => n.length >= 4));
  const people = uniq((application?.principals || []).map((p) => norm(p)).filter((n) => n.length >= 6));
  const hits = [];
  for (const e of entries || []) {
    const eNames = uniq([e.name, ...e.aliases].map((n) => coreName(n)).filter((n) => n.length >= 4));
    let on = null;
    const d = e.domains.find((x) => domains.includes(x));
    if (d) on = `domain ${d}`;
    else if (eNames.some((n) => names.includes(n))) on = "entity / brand name";
    else if (eNames.some((n) => labels.includes(n))) on = "brand name matches the domain";
    else { const p = e.principals.find((x) => people.includes(norm(x))); if (p) on = `principal ${p}`; }
    if (on) hits.push({ name: e.name || e.aliases[0] || e.domains[0], matched_on: on, reason: e.reason, date: e.date });
  }
  return hits;
}


// =============================================================================
// v3.2.1 — from the first live travelagentforyou.com scan on v3.2
// =============================================================================
const TRADE_NAME_RE = /trade[- ]?name|fictitious (business )?name|\bdba (filing|registration)\b|assumed name/i;
const ADVERSE_RE = /lawsuit|\bsued\b|\bsuit\b|settle(d|ment)|enforcement action|\bftc\b|\bsec\b|attorney general|\bfraud|\bscam|complaints?\b|\bfined?\b|penalt|sanction|convict|indict|\bcharged\b|bankrupt|match list|\btmf\b|pyramid|ponzi|cease[- ]and[- ]desist|injunction|warning letter|consent (order|decree)|class action|revoked|\bbanned\b|chargeback (monitoring|program)|data breach|money laundering/i;
const NOT_ADVERSE_RE = /^no (regulatory|enforcement|adverse|sanction|lawsuit|complaint)|\bno (regulatory actions?|enforcement|adverse (media|findings?)|sanctions|lawsuits?|complaints?)\b[^.]{0,60}(found|identified|located)|similar name only|cannot be (confirmed|linked)|unconfirmed/i;
/** True only for something a third party reported or did. */
export const isAdverseClaim = (claim) => ADVERSE_RE.test(String(claim || "")) && !NOT_ADVERSE_RE.test(String(claim || ""));

/**
 * The merchant's own entity is not a "linked company". Split it out of the
 * screening list; its non-adverse findings become structural observations.
 */
export function splitSelfScreening(list, { domain, application, entity } = {}) {
  const self = new Set([application?.legal_name, application?.dba, entity?.legal_name].map((n) => coreName(String(n || "").replace(/\([^)]*\)/g, ""))).filter((n) => n.length >= 3));
  if (domain) { self.add(norm(domain)); self.add(norm(domain.split(".")[0])); }
  const others = [];
  const observations = [];
  for (const x of list || []) {
    const n = coreName(String(x.subject || "").replace(/\([^)]*\)/g, ""));
    if (!self.has(n) && !self.has(norm(x.subject))) { others.push(x); continue; }
    for (const f of x.findings || []) {
      if (isAdverseClaim(f.claim) || /similar name only/i.test(f.claim)) continue; // adverse ones are folded into flags elsewhere
      observations.push({ claim: f.claim, url: f.url, subject: x.subject, match_basis: "legal_name", severity: f.severity, url_verified: f.url_verified });
    }
  }
  return { others, self: (list || []).filter((x) => !others.includes(x)), observations };
}

/** Text a JavaScript-rendered page still carries in its raw HTML: meta tags and JSON-LD. */
export function embeddedText(html) {
  const h = String(html || "").slice(0, 1500000);
  const out = [];
  let m;
  const meta = /<meta\b[^>]*\bcontent\s*=\s*["']([^"']{3,400})["'][^>]*>/gi;
  while ((m = meta.exec(h)) && out.length < 40) out.push(m[1]);
  const ld = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  while ((m = ld.exec(h)) && out.length < 60) out.push(m[1].replace(/[{}\[\]"\\]/g, " ").slice(0, 4000));
  const tel = /href\s*=\s*["']tel:([^"']{7,20})["']/gi;
  while ((m = tel.exec(h)) && out.length < 70) out.push(`phone ${m[1]}`);
  return out.join(" . ").replace(/\s+/g, " ").slice(0, 20000);
}

/** Homepage answered 200 but carried almost no text: nothing below it can be trusted as "absent". */
export const READABLE_MIN_CHARS = 400;
export function markUnreadablePolicies(detail) {
  const out = {};
  for (const [k, v] of Object.entries(detail || {})) {
    out[k] = v.found ? v : { ...v, state: "check_manually", reason: "site is JavaScript-rendered — this page could not be read; check it in a browser" };
  }
  return out;
}
