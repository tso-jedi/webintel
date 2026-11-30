// =============================================================================
// verticals.js — Corepay vertical requirement packs (Deal Desk v3.2)
// -----------------------------------------------------------------------------
// Turns Corepay's own underwriting guidelines into the conditions the pre-check
// produces, instead of generic reserve/cap numbers invented per scan.
//
// EDIT THIS FILE when a guideline changes. Each pack carries:
//   id, label
//   source     "Corepay guideline"  = taken from Corepay's own underwriting docs
//              "Drafted"            = assembled from scheme rules + case practice,
//                                     NOT yet ratified by Underwriting — review it
//   kind       "primary" (the vertical itself) or "overlay" (applies on top)
//   match      how it is detected (signals / MCC / declared text)
//   floor      minimum card-acceptance risk class for this vertical
//   reserve    headline reserve + pricing guidance shown in the routing note
//   items      the documents / controls Underwriting will ask for
//   prohibited rules that force a stop rather than a condition
// =============================================================================

export const PACK_VERSION = "3.2.1";

const CLUB_WORDING = /travel (club|membership)|vacation club|timeshare|discount(ed)? travel (club|membership)|members?[- ]only|membership[- ]based travel|club membership/i;

const S = {
  COREPAY: "Corepay guideline",
  DRAFTED: "Drafted — confirm with Underwriting",
};

export const PACKS = {
  // ---------------------------------------------------------------- adult ----
  adult: {
    id: "adult",
    label: "Adult content",
    floor: "High",
    kind: "primary",
    source: S.COREPAY,
    mcc: ["5967"],
    signals: ["adult"],
    declared: /adult|porn|nsfw|explicit|cam\b|camming|onlyfans|creator content|fan ?club/i,
    reserve:
      "Under 12 months processing: 20% rolling reserve for 180 days, or a minimum EUR 50,000 fixed deposit. Mandatory high-risk scheme registration.",
    items: [
      "Mandatory high-risk scheme registration (Visa HBR and Mastercard MRP) before any card volume",
      "Operational age and ID verification at sign-up for ALL users, with the provider agreement — a click-through 18+ gate does not satisfy this",
      "18 U.S.C. § 2257 compliance: named Custodian of Records, records location, and the consent/release process for every person depicted",
      "Confirmation of who produces the content, and whether the operator appears in it personally",
      "Content moderation policy covering both AI and human review layers, with pre-publication review described",
      "Published website policy suite: AUP, age/ID verification, anti-human-trafficking, content moderation, complaints/takedown/appeals, § 2257 (or § 2257-exempt statement for purely synthetic content)",
      "Complaint and takedown responses within 7 days, with a published appeal process",
      "Incident notification to Corepay within 24–48 hours",
      "6 months financials and processing history (or the reserve above in their absence)",
      "Business licence where required in the operating jurisdiction",
    ],
    startup_items: [
      "Third-party guardrail attestation (Aether Labs or equivalent)",
      "Proof of funding for 1–2 years of operation",
      "Business plan and management CVs evidencing experienced key personnel",
    ],
  },

  // AI overlay on adult files
  adult_ai: {
    id: "adult_ai",
    label: "AI-generated adult content",
    kind: "overlay",
    source: S.COREPAY,
    signals: ["ai_generation"],
    requires: ["adult"],
    reserve: "Minimum USD 50,000 reserve, reviewed after 3 months. EU/UK routing preferred where 50%+ of traffic is from regulated markets.",
    items: [
      "Guardrail documentation plus working test logins with conversation history, so reviewers can test generation directly",
      "Hard-block coverage evidenced for: CSAM including fictional minors, deepfake/NCII, incest, bestiality, rape/non-consensual, trafficking facilitation",
      "Quarterly guardrail testing attestation",
      "§ 2257-exempt statement published, where content is purely synthetic with no human performers",
    ],
    prohibited: {
      // Internal rule agreed 4 Sep 2026 (Plamen/Assen/Jose, cc Jonathan)
      test: /face ?swap|nudif|undress|deepfake|swap (?:a |the )?face|real[- ]person likeness|celebrity likeness/i,
      message:
        "Corepay rule (agreed 4 Sep 2026): altering a real person's photo, face or body is a no-go because consent cannot be verified. Fully synthetic content with no real person is treated normally. Anything in between goes to joint review before proceeding.",
    },
  },

  // ------------------------------------------------------------- peptides ----
  peptides: {
    id: "peptides",
    label: "Research peptides (US)",
    floor: "High",
    kind: "primary",
    source: S.COREPAY,
    signals: ["peptides"],
    declared: /peptide|research chemical|\bruo\b|research use only/i,
    reserve:
      "Visa only — Mastercard blocked. Minimum pricing IC+4.00%. Upfront reserve (volume-dependent) plus 10% rolling. T+3 settlement.",
    items: [
      "Research-use-only disclaimer on every product page",
      "Researcher confirmation step at checkout",
      "No health claims, dosage guidance, or needles sold alongside",
      "Certificates of analysis visible on the site, issued by an unaffiliated accredited laboratory",
      "No human-consumption marketing on social channels",
      "Merchant must hold a US entity with an SSB bank account",
      "3 months bank statements and 3 months processing statements",
    ],
  },

  // --------------------------------------------------- telehealth / pharma ----
  telehealth: {
    id: "telehealth",
    label: "Telehealth / online pharmacy (US)",
    floor: "High",
    kind: "primary",
    source: S.COREPAY,
    mcc: ["5912", "5122"],
    signals: ["telehealth_pharma"],
    declared: /telehealth|telemedicine|online pharmacy|prescription|glp-?1/i,
    reserve: "Standard US high-risk terms; LegitScript certification expected (Corepay is a certified partner and can submit at a discount).",
    items: [
      "Proof of current licensing for all medical providers (confirm whether every prescriber's licence is required or the Chief Medical Director's alone)",
      "Pharmacy partner agreements",
      "LegitScript certification, or evidence the application is in progress",
      "Full product catalogue with any controlled substances identified by DEA schedule",
      "Documented telehealth prescribing compliance: state-specific licensed clinician, DEA registration, video visit evidence",
      "Clinical-need/differentiation statement for any compounded product",
    ],
  },

  // --------------------------------------------------------------- travel ----
  // Two different businesses. An AGENCY (4722) sells tickets and packages. A CLUB
  // (5962) sells a membership. The club pack applies only when membership or club
  // wording is actually found — an MCC guess of 5962 alone is not enough.
  travel_agency: {
    id: "travel_agency",
    label: "Travel agency",
    floor: "Medium",
    kind: "primary",
    source: S.DRAFTED,
    mcc: ["4722"],
    signals: ["travel"],
    signalMin: 3,
    declared: /travel agen|airline|airfare|flight|tour operator|\bota\b|vacation package|cruise|ticketing/i,
    yieldsTo: ["travel_club"],
    reserve:
      "No ratified Corepay figure for travel agencies. Underwriting sets reserve and cap against forward-delivery exposure: the time between booking and travel, multiplied by monthly volume.",
    items: [
      "IATA or ARC accreditation number, or the consolidator / host agency the merchant tickets through, with that agreement",
      "Seller of Travel registrations: California, Florida, Washington, Hawaii and Iowa, plus the home state where it requires one",
      "Time between booking and travel: average and maximum lead time, and the share of volume travelling more than 30, 60 and 90 days after payment",
      "Phone versus online sales split (MOTO share), with call scripts and call recordings where sales are closed by phone",
      "Service-fee disclosure: who is merchant of record for the ticket and for the fee, how the fee is disclosed before the charge, and which descriptor each charge carries",
      "Refund and cancellation policy that distinguishes the agency's own fee from the supplier's fare rules",
    ],
  },

  travel_club: {
    id: "travel_club",
    label: "Travel club / membership",
    floor: "High",
    kind: "primary",
    source: S.DRAFTED,
    mcc: ["5962"],
    // Custom detection: membership / club wording must be present.
    detect: ({ signals, text, primaryMccs }) => {
      const on = [];
      const strong = signals?.travel_club?.strong || [];
      if (strong.length) on.push(`site wording: ${strong.slice(0, 3).join(", ")}`);
      if (text && CLUB_WORDING.test(text)) on.push("declared business");
      if (on.length && (primaryMccs || []).includes("5962")) on.push("MCC 5962");
      return on;
    },
    reserve:
      "Visa high-brand-risk MCC 5962 — registration mandatory before processing. No ratified Corepay reserve figure: expect a starting monthly cap with step-ups after 90 days clean, plus a rolling reserve sized to forward delivery.",
    items: [
      "Seller of Travel registration for the home state and every state requiring one (Florida, California, Washington, Hawaii, Iowa)",
      "Membership agreement, refund and cancellation policy, and the in-product cancellation path",
      "Who supplies the booking engine, and whether the merchant is merchant of record for bookings or only for the membership fee",
      "Treatment of forward delivery: how long members hold unused benefits, and the exposure if the merchant stops trading",
      "Proof of supplier contracts behind the advertised discounts",
    ],
  },

  // ------------------------------------------------------- overlays ----------
  mlm: {
    id: "mlm",
    label: "Affiliate / MLM business opportunity",
    floor: "Medium",
    kind: "overlay",
    source: S.DRAFTED,
    signals: ["affiliate_mlm"],
    reserve: "Affiliate-fee transactions are a separate chargeback pool from retail sales — consider segmenting them on their own MID and descriptor.",
    items: [
      "Compensation plan, and whether commissions are paid on retail sales only or also on enrolments",
      "Income disclosure statement and the policy governing earnings claims",
      "Affiliate agreement and marketing-compliance policy, with the enforcement process",
      "Whether affiliates pay any fee by card (starter kit, back office, monthly) and the refund terms on those fees",
      "Split between retail customers and affiliate/participant customers",
      "FTC exposure review where the company or its principals have prior regulatory history",
    ],
  },

  recurring: {
    id: "recurring",
    label: "Recurring / negative-option billing",
    floor: "Medium",
    kind: "overlay",
    source: S.DRAFTED,
    signals: ["recurring_billing"],
    reserve: "Rebill exposure sits in the reserve: size it against the forward-billing book, not just the monthly run rate.",
    items: [
      "Clear disclosure of price, frequency and renewal date before checkout (ROSCA / negative-option rules)",
      "Express informed consent captured and retained for each subscriber",
      "Online cancellation that is as simple as sign-up, with the cancellation path demonstrated",
      "Trial-to-rebill terms stated on the checkout page, if a trial is offered",
      "Billing descriptor that the cardholder will recognise, with a support contact",
      "Pre-dispute alert coverage (Ethoca / Verifi RDR) at go-live",
    ],
  },
};

const has = (sig, fam, min = 2) => (sig?.[fam]?.score || 0) >= min;

/**
 * Decide which packs apply. Detection is deliberately conservative:
 * a pack matches on a primary MCC, a strong-enough content signal, or the
 * declared vertical text — never on a speculative MCC candidate alone.
 */
export function detectPacks({ signals, primaryMccs, application, businessModelText }) {
  const text = [application?.declared_vertical, application?.notes, businessModelText].filter(Boolean).join(" ");
  const matched = [];
  for (const p of Object.values(PACKS)) {
    let on = [];
    if (p.detect) on = p.detect({ signals, text, primaryMccs, application }) || [];
    else {
      if (p.mcc && (primaryMccs || []).some((m) => p.mcc.includes(m))) on.push(`MCC ${(primaryMccs || []).filter((m) => p.mcc.includes(m)).join("/")}`);
      for (const fam of p.signals || []) if (has(signals, fam, p.signalMin || 2)) on.push(`site signals: ${fam.replace(/_/g, " ")}`);
      if (p.declared && text && p.declared.test(text)) on.push("declared business");
    }
    if (on.length) matched.push({ ...p, matched_on: on });
  }
  const ids = new Set(matched.map((m) => m.id));
  return matched
    // Overlays that need a base pack (adult_ai without adult) are dropped.
    .filter((m) => !m.requires || m.requires.every((r) => ids.has(r)))
    // A pack that yields to a more specific one (agency -> club) steps aside.
    .filter((m) => !m.yieldsTo || !m.yieldsTo.some((r) => ids.has(r)));
}

/**
 * Travel MCC: 5962 only stands when membership / club wording (or outbound
 * telemarketing) is evidenced. Otherwise the model's 5962 becomes a candidate
 * and 4722 is the working MCC. A declared current MCC is never overridden.
 */
export function settleTravelMcc(pr, { signals, application, text } = {}) {
  if (!pr || !/\b5962\b/.test(String(pr.mcc_guess || ""))) return null;
  if (/\b5962\b/.test(String(application?.current_mcc || ""))) return null;
  const hay = [text, application?.declared_vertical, application?.notes].filter(Boolean).join(" ");
  const club = (signals?.travel_club?.strong || []).length || CLUB_WORDING.test(hay) || /outbound tele(marketing|sales)/i.test(hay);
  if (club) return null;
  const cands = Array.isArray(pr.mcc_candidates) ? pr.mcc_candidates.filter((c) => String(c?.mcc) !== "4722") : [];
  cands.unshift({ mcc: "5962", description: "Direct marketing – travel-related arrangement services", when: "only if membership / club wording or outbound telemarketing is evidenced" });
  pr.mcc_candidates = cands;
  pr.mcc_guess = "4722";
  return "MCC 5962 → 4722 (no membership or club wording found; 5962 kept as a candidate)";
}

// =============================================================================
// Corepay house rules — knock-outs checked on every file. EDIT THE NUMBERS HERE.
// Source: stated by T. Atanasov, 30 Nov 2026; nominee and RUO rules also in the
// Merchant Risk Check summary (§2).
// =============================================================================
export const COREPAY_RULES = {
  min_monthly_volume: 50000,
  ruo_peptides: { min_monthly_volume: 250000, min_history_months: 6 },
  adult: { min_history_months: 3 },
  blocked_jurisdictions: [{ code: "HK", label: "Hong Kong", re: /\bhong\s?kong\b|\bhksar\b/i }],
};

const usd = (n) => "$" + Math.round(n).toLocaleString("en-US");
const US_HINT = /^us(_|$)|united states|\busa\b/i;
const US_STATE_NAMES = /\b(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|district of columbia|florida|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming)\b/i;
// "Georgia" is left out on purpose: it is also a country. A Georgia (US) file is caught by its state code or address.
const US_ADDRESS = /\b[A-Z]{2}\s+\d{5}(-\d{4})?\b/;
const US_STATE_CODES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "));

function historyMonths(application) {
  if (!application) return null;
  if (typeof application.processing_history_months === "number") return application.processing_history_months;
  if (application.previously_accepted_cards === false) return 0;
  return null;
}

/**
 * Returns one line per rule: status is pass | fail | unknown | review | not_run.
 * "fail" becomes a blocking gate (held for a human). "unknown", "review" and
 * "not_run" become REQUIRED conditions. Nothing passes silently on missing data.
 */
export function evaluateCorepayRules({ application, packIds, entity, region, hqText, siteText, domain, negative, nomineeSignals, agentAddresses, mismatches } = {}) {
  const R = COREPAY_RULES;
  const ids = new Set(packIds || []);
  const out = [];
  const vol = application?.monthly_volume ?? null;
  const hist = historyMonths(application);
  const histClaimed = application?.previously_accepted_cards === true && hist == null;

  // 1. Minimum volume
  if (vol == null) out.push({ id: "min_volume", label: `${usd(R.min_monthly_volume)}/month minimum`, status: "unknown", message: `confirm monthly volume — Corepay minimum is ${usd(R.min_monthly_volume)}/month` });
  else if (vol < R.min_monthly_volume) out.push({ id: "min_volume", label: `${usd(R.min_monthly_volume)}/month minimum`, status: "fail", message: `declared ${usd(vol)}/month is below the ${usd(R.min_monthly_volume)}/month minimum — not a processing fit; a standalone product (Dispu, NetValve gateway) may still fit` });
  else out.push({ id: "min_volume", label: `${usd(R.min_monthly_volume)}/month minimum`, status: "pass", message: `declared ${usd(vol)}/month` });

  // 2. Research-use peptides
  if (ids.has("peptides")) {
    const p = R.ruo_peptides;
    const label = `Research-use peptides: ${usd(p.min_monthly_volume)}/month and ${p.min_history_months} months of history`;
    const fails = [];
    const asks = [];
    if (vol == null) asks.push("monthly volume"); else if (vol < p.min_monthly_volume) fails.push(`declared ${usd(vol)}/month is below ${usd(p.min_monthly_volume)}/month`);
    if (hist == null) asks.push(histClaimed ? "how many months of processing history (statements)" : "processing history"); else if (hist < p.min_history_months) fails.push(`${hist} months of processing history, ${p.min_history_months} required`);
    if (fails.length) out.push({ id: "ruo_peptides", label, status: "fail", message: `research-use peptides need ${usd(p.min_monthly_volume)}/month and ${p.min_history_months} months of history — ${fails.join("; ")}` });
    else if (asks.length) out.push({ id: "ruo_peptides", label, status: "unknown", message: `research-use peptides need ${usd(p.min_monthly_volume)}/month and ${p.min_history_months} months of history — confirm ${asks.join(" and ")}. Do not treat a telehealth or wellness merchant as RUO without checking the model` });
    else out.push({ id: "ruo_peptides", label, status: "pass", message: `${usd(vol)}/month, ${hist} months of history declared — verify with statements` });
  }

  // 3. Adult
  if (ids.has("adult")) {
    const need = R.adult.min_history_months;
    const label = `Adult: ${need} months of processing history`;
    if (hist == null) out.push({ id: "adult_history", label, status: "unknown", message: `adult needs ${need} months of processing history — confirm ${histClaimed ? "how many months, with statements" : "whether the merchant has processed before"}` });
    else if (hist < need) out.push({ id: "adult_history", label, status: "fail", message: `adult needs ${need} months of processing history — ${hist ? hist + " months declared" : "none declared"}` });
    else out.push({ id: "adult_history", label, status: "pass", message: `${hist} months declared — verify with statements` });
  }

  // 4. Blocked jurisdictions (Hong Kong)
  for (const j of R.blocked_jurisdictions) {
    const isJ = (v) => !!v && (new RegExp(`^${j.code}(_|$)`, "i").test(String(v).trim()) || j.re.test(String(v)));
    const hard = [["application", application?.entity_state], ["application", application?.country], ["application address", application?.address], ["registry", entity?.jurisdiction], ["registered address", entity?.registered_address]].find(([, v]) => isJ(v));
    const soft = [["HQ", hqText], ["website text", siteText]].find(([, v]) => v && j.re.test(String(v))) || (domain && domain.endsWith("." + j.code.toLowerCase()) ? ["domain", domain] : null);
    const known = application?.entity_state || application?.country || entity?.jurisdiction;
    const id = `no_${j.code.toLowerCase()}`;
    if (hard) out.push({ id, label: `No ${j.label} merchants`, status: "fail", message: `no ${j.label} merchants — ${j.label} entity per ${hard[0]}` });
    else if (soft) out.push({ id, label: `No ${j.label} merchants`, status: "review", message: `no ${j.label} merchants — ${j.label} appears in the ${soft[0]}; confirm where the contracting entity is incorporated` });
    else if (!known) out.push({ id, label: `No ${j.label} merchants`, status: "unknown", message: `entity jurisdiction not established — confirm the contracting entity is not a ${j.label} company` });
    else out.push({ id, label: `No ${j.label} merchants`, status: "pass", message: `entity jurisdiction: ${known}` });
  }

  // 5. Nominee director (US acquiring)
  const st = String(application?.entity_state || "").trim();
  const jur = String(entity?.jurisdiction || "").trim();
  const addr = `${entity?.registered_address || ""} ${application?.address || ""}`;
  const isUS = region === "US" || US_STATE_CODES.has(st.toUpperCase()) || US_HINT.test(st) || US_STATE_NAMES.test(st) || US_HINT.test(String(application?.country || "")) ||
    US_HINT.test(jur) || US_STATE_NAMES.test(jur) || US_STATE_CODES.has(jur.toUpperCase()) || US_HINT.test(addr) || US_ADDRESS.test(addr) || (agentAddresses || []).some((a) => a.region && a.region !== "UK");
  if (isUS) {
    const sig = [];
    if (/nominee/i.test(String(application?.notes || ""))) sig.push("nominee mentioned in the application notes");
    for (const x of nomineeSignals || []) if (x) sig.push(String(x).slice(0, 140));
    if ((agentAddresses || []).length) sig.push(`only a registered-agent address found (${agentAddresses[0].address})`);
    if ((mismatches || []).some((m) => m.field === "principal_not_in_registry")) sig.push("declared principal is not among the registry officers");
    if (entity?.legal_name && !(application?.principals || []).length && !(entity?.officers || []).some((o) => o && !/agent/i.test(typeof o === "string" ? o : o.name || ""))) sig.push("no owner, manager or director is named anywhere on the public record");
    const msg = "US acquiring — a nominee director who only lends a name and SSN is not acceptable";
    if (sig.length) out.push({ id: "nominee_director", label: "Nominee-director rule (US)", status: "review", message: `${msg}. Signals: ${sig.slice(0, 3).join("; ")}. Confirm the US director's real role: ownership, day-to-day involvement, signatory on the settlement account`, signals: sig });
    else out.push({ id: "nominee_director", label: "Nominee-director rule (US)", status: "pass", message: "no nominee signals found — still confirm the US director's real role at onboarding" });
  }

  // 6. Negative database
  const n = negative || { configured: false };
  if ((n.hits || []).length) out.push({ id: "negative_db", label: "Negative-database check", status: "fail", hits: n.hits, message: `negative database hit — ${n.hits.map((h) => `${h.name} (matched on ${h.matched_on}${h.date ? ", declined " + h.date : ""}${h.reason ? ": " + String(h.reason).slice(0, 160) : ""})`).join("; ")}` });
  else if (!n.configured) out.push({ id: "negative_db", label: "Negative-database check", status: "not_run", message: `negative database not connected to the tool${n.error ? ` (${n.error})` : ""} — check the Declined Merchants sheet by hand` });
  else out.push({ id: "negative_db", label: "Negative-database check", status: "pass", message: `no match in ${n.entries} declined-merchant record${n.entries === 1 ? "" : "s"}` });

  return out;
}

/** Startup extras apply when there is no processing history to lean on. */
export function isStartupFile({ application, site, entityFormationDate, domainCreated }) {
  if (application?.previously_accepted_cards === true) return false;
  const young = (d) => {
    const t = new Date(d);
    return !isNaN(t) && (Date.now() - t) / 864e5 < 365;
  };
  return !!(young(entityFormationDate) || young(domainCreated) || site?.status !== "live");
}

/** Build the report block: one entry per matched pack. */
export function buildVerticalRequirements(packs, { startup } = {}) {
  return packs.map((p) => ({
    id: p.id,
    label: p.label,
    kind: p.kind,
    source: p.source,
    floor: p.floor || "",
    matched_on: p.matched_on,
    reserve: p.reserve || "",
    items: startup && p.startup_items ? [...p.items, ...p.startup_items] : [...p.items],
  }));
}

/** Prohibited-content rules that should stop a file rather than condition it. */
export function checkProhibited(packs, haystack) {
  const out = [];
  for (const p of packs) {
    if (p.prohibited && p.prohibited.test.test(String(haystack || ""))) {
      out.push({ pack: p.id, label: p.label, message: p.prohibited.message, matched: (String(haystack).match(p.prohibited.test) || [])[0] || "" });
    }
  }
  return out;
}
