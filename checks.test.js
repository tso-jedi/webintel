// Run: npm test
// Unit tests for checks.js plus an end-to-end replay of the Inspire 2 Shine scan
// (the case that exposed the v2 gaps) with the website and Claude mocked.
process.env.NODE_ENV = "test";
process.env.HUNTER_API_KEY = "test-hunter";
process.env.NEGATIVE_DB_JSON = JSON.stringify([{ name: "Declined Travel Holdings LLC", aliases: ["FlyCheapDesk"], domains: ["flycheapdesk.example"], principals: [], reason: "excessive chargebacks at prior acquirer", date: "2026-09" }]);
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanDomain, parseQuery, splitPrincipals, normalizeApplication, classifySite, scanSignals,
  buildNeedles, splitCitations, filterFlags, deterministicMismatches, mergeMismatches,
  evaluateGates, applyGuards, computeConfidence, mergeEntity, entityMismatches, stateToJurisdiction,
  primaryMccs, candidateMccs, isServiceProvider, cleanScreening, parseWhoisField, parseRegistrar,
  ageInfo, buildAges, checkAgeClaim, scrubAgeClaims, scrubAgeProse, ageObservations, socialToText, hunterSocial, socialFromLinks, mergeSocial,
  policyCandidates, judgePolicyPage, fillPolicyFromSections, extractLinks, phoneSelling, tollFreeNumbers, matchAgentAddress,
  cleanRelatedBrands, splitReserveConditions, similarwebReason, rankTier, parseNegativeDb, matchNegativeDb,
  isAdverseClaim, splitSelfScreening, embeddedText, markUnreadablePolicies, foldScreeningIntoFlags,
} from "./checks.js";
import { detectPacks, buildVerticalRequirements, checkProhibited, isStartupFile, settleTravelMcc, evaluateCorepayRules } from "./verticals.js";

const pad = (s) => s + " " + "Lorem ipsum dolor sit amet consectetur. ".repeat(60);

test("cleanDomain strips scheme, www, path (v2 bug)", () => {
  assert.equal(cleanDomain("https://inspire2shine.com/"), "inspire2shine.com");
  assert.equal(cleanDomain("http://www.Example.co.uk/shop?x=1"), "example.co.uk");
  assert.equal(cleanDomain("Inspire 2 Shine"), null);
});

test("top-bar context syntax", () => {
  const { head, application } = parseQuery("https://inspire2shine.com/ | vertical: Travel Membership | volume: 140000 | ticket: 140 | txns: 1000 | principals: Ron and Adriana Sacka | referred: Marc Lefebvre | linked: YTB; Vida Divina | state: FL | entity: Inspire 2 Shine, LLC");
  assert.equal(head, "https://inspire2shine.com/");
  const a = normalizeApplication(application);
  assert.deepEqual(a.principals, ["Ron Sacka", "Adriana Sacka"]);
  assert.equal(a.monthly_volume, 140000);
  assert.deepEqual(a.linked_companies, ["YTB", "Vida Divina"]);
  assert.equal(a.referral_partner, "Marc Lefebvre");
  assert.equal(stateToJurisdiction(a.entity_state), "us_fl");
});

test("splitPrincipals variants", () => {
  assert.deepEqual(splitPrincipals("Ron Sacka and Adriana Sacka"), ["Ron Sacka", "Adriana Sacka"]);
  assert.deepEqual(splitPrincipals(["Jane Doe"]), ["Jane Doe"]);
});

test("site classification", () => {
  const maint = classifySite({ inputDomain: "inspire2shine.com", httpStatus: 200, finalUrl: "https://inspire2shine.com/", html: "<title>Inspire 2 Shine</title><h1>Site under maintenance</h1><p>We'll be back soon.</p>" });
  assert.equal(maint.status, "maintenance");
  assert.equal(maint.gating, true);

  const pw = classifySite({ inputDomain: "x.com", httpStatus: 200, finalUrl: "https://x.com/password", html: "<body class='template-password'>Opening soon</body>" });
  assert.equal(pw.status, "password_protected");

  const cf = classifySite({ inputDomain: "x.com", httpStatus: 403, finalUrl: "https://x.com/", html: "<title>Just a moment...</title><div id='challenge-platform'></div>" });
  assert.equal(cf.status, "blocked");
  assert.equal(cf.gating, false);

  const rich = classifySite({ inputDomain: "x.com", httpStatus: 200, finalUrl: "https://x.com/", html: pad("<title>Shop</title><p>New collection coming soon!</p>") });
  assert.equal(rich.status, "live", "a 'coming soon' banner on a full page is not a gate");

  const down = classifySite({ inputDomain: "x.com", error: "ENOTFOUND" });
  assert.equal(down.status, "unreachable");
});

test("signal families: MLM strong vs jewelry", () => {
  const mlm = scanSignals(["Join our team! Log in to your Back Office. See the Compensation Plan and Income Disclosure."]);
  assert.ok(mlm.affiliate_mlm.strong.length >= 3);
  const shop = scanSignals(["18K gold plated bracelet, hoop earrings, necklaces. Free domestic shipping over $75."]);
  assert.ok(shop.jewelry_fashion.score >= 2);
  assert.equal(shop.travel, undefined);
});

test("declared vertical mismatch when site is live", () => {
  const application = normalizeApplication({ declared_vertical: "Travel Membership", avg_ticket: 140, monthly_volume: 140000, monthly_txn_count: 1000 });
  const signals = scanSignals(["18K gold plated bracelet, hoop earrings, necklaces"]);
  const m = deterministicMismatches({ application, site: { status: "live" }, signals, trafficVisits: 800 });
  const fields = m.map((x) => x.field);
  assert.ok(fields.includes("vertical"));
  assert.equal(m.find((x) => x.field === "vertical").severity, "high");
  assert.ok(fields.includes("traffic_vs_transactions"));
  assert.ok(!fields.includes("volume_math"), "140 × 1000 = 140000 reconciles");
});

test("name-collision filter on sources and flags", () => {
  const application = normalizeApplication({ legal_name: "Inspire 2 Shine, LLC", principals: "Ron and Adriana Sacka", linked_companies: "YTB; Vida Divina" });
  const needles = buildNeedles({ domain: "inspire2shine.com", application });
  const cites = [
    { title: "INSPIRE 2 SHINE / Accessories (@inspire2shine.i2s) • Instagram", url: "https://www.instagram.com/inspire2shine.i2s/" },
    { title: "Inspire Uplift LLC | BBB Complaints", url: "https://www.bbb.org/us/inspire-uplift" },
    { title: "Inspire Reviews | inspire.com", url: "https://www.trustpilot.com/review/inspire.com" },
    { title: "Ron Sacka - Inspire 2 Shine | LinkedIn", url: "https://www.linkedin.com/in/ron-sacka" },
    { title: "Brown Ends YTB's Online Travel Pyramid Scheme", url: "https://oag.ca.gov/news/ytb" },
  ];
  const { relevant, discarded } = splitCitations(cites, needles);
  assert.equal(relevant.length, 3);
  assert.equal(discarded.length, 2);

  const { flags, dropped } = filterFlags([
    { subject: "Inspire Uplift", match_basis: "similar_name_only", claim: "BBB complaints", url: "https://www.bbb.org/us/inspire-uplift", severity: "medium" },
    { subject: "YTB", match_basis: "linked_company", kind: "third_party_adverse", claim: "CA AG pyramid scheme settlement 2009", url: "https://oag.ca.gov/news/ytb", severity: "high" },
    { subject: "Vida Divina", match_basis: "linked_company", kind: "third_party_adverse", claim: "FTC notice", url: "https://made-up.example/url", severity: "medium" },
  ], cites);
  assert.equal(dropped, 1);
  assert.equal(flags.length, 2);
  assert.equal(flags[0].url_verified, true);
  assert.equal(flags[1].url, "", "URL not in real search results is blanked");
});

test("entity: grounded registry claim verifies, officers cross-checked", () => {
  const application = normalizeApplication({ legal_name: "Inspire 2 Shine, LLC", principals: "Ron and Adriana Sacka", incorporation_date: "2024-04-04" });
  const citations = [{ title: "Inspire 2 Shine LLC - filing information", url: "https://www.bizprofile.net/fl/north-palm-beach/inspire-2-shine-llc" }];
  const entity = mergeEntity({
    registry: null, citations, application,
    claude: { found: true, legal_name: "INSPIRE 2 SHINE LLC", registry_id: "L24000162168", jurisdiction: "us_fl", status: "Active", formation_date: "2024-04-04", officers: ["Sacka, Adriana C (MGR)", "Sacka, Stephen Ronald (AMBR)"], registered_address_type: "residential", source_url: "https://www.bizprofile.net/fl/north-palm-beach/inspire-2-shine-llc" },
  });
  assert.equal(entity.verified, true);
  assert.deepEqual(entityMismatches({ entity, application }), []);
  const ungrounded = mergeEntity({ registry: null, citations: [], application, claude: { found: true, legal_name: "Inspire 2 Shine LLC", source_url: "https://invented.example" } });
  assert.equal(ungrounded.verified, false);
});

test("guards: replay of the v2 Inspire 2 Shine verdict", () => {
  const application = normalizeApplication({ legal_name: "Inspire 2 Shine, LLC", declared_vertical: "Travel Membership", referral_partner: "Marc Lefebvre", principals: "Ron and Adriana Sacka" });
  const site = { status: "maintenance", evidence: "Site under maintenance" };
  const v2Synth = {
    payment_risk: { classification: "Low", mcc_guess: "5094 — Jewelry", mcc_candidates: [{ mcc: "5962", description: "Direct marketing travel", when: "if travel club sold via affiliates" }, { mcc: "4722", description: "Travel agency", when: "agency model" }], vertical_flags: [], chargeback_risk: "", rationale: "" },
    boardability: { verdict: "CONDITIONAL", rationale: "Clean vertical", conditions: ["Set initial cap $10,000"], routing_note: "RISK CLASS: Low" },
    corepay_fit: { score: 72, verdict: "CONDITIONAL", reasons: [], watchouts: [] },
    outreach: { angle: "Position Corepay as jewelry-friendly PSP", possible_contacts: ["Instagram DM: @inspire2shine.i2s"] },
  };
  const { mismatches } = mergeMismatches(deterministicMismatches({ application, site, signals: {} }), [
    { field: "vertical", declared: "Travel Membership", observed: "handmade jewelry DTC store", severity: "high", note: "" },
  ], { hasApplication: true });
  const gates = evaluateGates({ application, site, mismatches, entity: { verified: true }, synthOk: true });
  assert.deepEqual(gates.map((g) => g.code), ["SITE_NOT_LIVE", "DECLARED_VS_OBSERVED"]);

  const verticals = buildVerticalRequirements(detectPacks({ signals: {}, primaryMccs: ["5094"], application }));
  assert.deepEqual(verticals.map((v) => v.id), ["travel_club"], "declared travel membership selects the travel club pack");

  const g = applyGuards({ synth: v2Synth, gates, mismatches, signals: {}, application, verticals });
  assert.equal(g.boardability.verdict, "HOLD");
  assert.equal(g.payment_risk.classification, "High", "the declared travel vertical lifts the floor, not the 5962 candidate");
  assert.ok(g.corepay_fit.score <= 40);
  assert.ok(g.boardability.conditions[0].startsWith("BLOCKING"));
  assert.ok(g.boardability.routing_note.startsWith("DEAL DESK GATES: SITE_NOT_LIVE"));
  assert.equal(g.outreach.suppressed, true);
  assert.ok(!JSON.stringify(g.outreach).includes("Instagram"));
  assert.ok(!g.payment_risk.vertical_flags.some((f) => /registration required/i.test(f) && f.includes("5962")), "5962 is only a candidate here, so no registration flag");
  assert.ok(g.payment_risk.vertical_flags.some((f) => /Travel club/i.test(f)));
  assert.ok(g.boardability.routing_note.includes("MCC 5094 (candidates: 5962, 4722)"));
});

test("guards: DECLINE is never softened; major-only gates stop a PASS", () => {
  const gates = [{ code: "ENTITY_UNVERIFIED", level: "major", message: "x" }];
  assert.equal(applyGuards({ synth: { boardability: { verdict: "DECLINE" } }, gates, mismatches: [], signals: {} }).boardability.verdict, "DECLINE");
  assert.equal(applyGuards({ synth: { boardability: { verdict: "PRE-CHECK PASS" } }, gates, mismatches: [], signals: {} }).boardability.verdict, "CONDITIONAL");
});

test("confidence is not HIGH for a domain-only scan of an offline site", () => {
  const c = computeConfidence({ synthOk: true, site: { status: "maintenance" }, trafficVisits: null, entity: { verified: false }, application: null, relevantSources: 2, principalsScreened: false, mismatches: [] });
  assert.notEqual(c.level, "high");
  assert.ok(c.reasons.length >= 3);
});


// ---------------------------------------------------------------------------
// v3.1 regressions — every one of these was produced by the boppythots scan
// ---------------------------------------------------------------------------
test("no application context means no declared-vs-observed mismatch", () => {
  const claudeMm = [{ field: "payment_capability_vs_current_integration", declared: "N/A — no application", observed: "WooCommerce cart but join-now routes to NOWPayments crypto only", severity: "medium", note: "" }];
  const { mismatches, demoted } = mergeMismatches([], claudeMm, { hasApplication: false });
  assert.equal(mismatches.length, 0, "a mismatch cannot exist with nothing declared");
  assert.equal(demoted.length, 1, "the observation is kept, just not as a mismatch");
  const withApp = mergeMismatches([], claudeMm, { hasApplication: true });
  assert.equal(withApp.mismatches.length, 1);
});

test("MCC candidates never raise the floor or add a registration flag", () => {
  const pr = { mcc_guess: "5967", mcc_candidates: [{ mcc: "7273" }, { mcc: "5818" }] };
  assert.deepEqual(primaryMccs(pr, null), ["5967"]);
  assert.deepEqual(candidateMccs(pr, null), ["7273", "5818"]);
  const g = applyGuards({
    synth: { payment_risk: { classification: "High", ...pr, vertical_flags: ["Visa high-brand-risk MCC (5967) requires card-scheme registration before boarding"] }, boardability: { verdict: "CONDITIONAL" } },
    gates: [], mismatches: [], signals: {},
  });
  const regFlags = g.payment_risk.vertical_flags.filter((f) => /registration/i.test(f));
  assert.equal(regFlags.length, 1, "one registration line, not three: " + JSON.stringify(regFlags));
  assert.ok(regFlags[0].includes("5967"));
  assert.ok(!JSON.stringify(g.payment_risk.vertical_flags).includes("7273"), "dating MCC candidate must not appear as a scheme flag");
  assert.deepEqual(g.payment_risk.scheme_registration.map((x) => x.mcc), ["5967"]);
  assert.ok(g.boardability.routing_note.includes("MCC 5967 (candidates: 7273, 5818)"));
});

test("a non-high-brand-risk primary with an HBR candidate gets one soft note", () => {
  const g = applyGuards({
    synth: { payment_risk: { classification: "Medium", mcc_guess: "5399", mcc_candidates: [{ mcc: "5962" }], vertical_flags: [] } },
    gates: [], mismatches: [], signals: {},
  });
  assert.equal(g.payment_risk.classification, "Medium", "a candidate alone must not raise the class");
  assert.ok(g.payment_risk.vertical_flags.some((f) => /Final MCC not settled/.test(f)));
});

test("structural risk is separated from third-party adverse media", () => {
  const cites = [{ url: "https://oag.ca.gov/x", title: "AG action" }];
  const { flags, structural } = filterFlags([
    { subject: "boppythots.com", match_basis: "domain", claim: "Site integrates NOWPayments crypto gateway on the join-now page", severity: "medium" },
    { subject: "boppythots.com", match_basis: "domain", claim: "No refund or cancellation policy present on a subscription-billing site", severity: "medium" },
    { subject: "Boppythots LLC", match_basis: "legal_name", claim: "Entity and domain are both fewer than 6 months old; no operating history", severity: "medium" },
    { subject: "Acme", match_basis: "legal_name", kind: "third_party_adverse", claim: "State AG enforcement action", url: "https://oag.ca.gov/x", severity: "high" },
  ], cites);
  assert.equal(structural.length, 3, "setup observations are structural: " + JSON.stringify(structural.map((f) => f.claim)));
  assert.equal(flags.length, 1);
  assert.ok(flags[0].claim.includes("enforcement"));
  assert.equal(flags[0].url_verified, true);
});

test("an explicit kind from the model wins over the keyword backstop", () => {
  const { flags, structural } = filterFlags([
    { subject: "x.com", match_basis: "domain", kind: "structural_risk", claim: "Something with no keywords at all", severity: "low" },
    { subject: "x.com", match_basis: "domain", kind: "third_party_adverse", claim: "New entity named in an FTC complaint", severity: "high" },
  ], []);
  assert.equal(structural.length, 1);
  assert.equal(flags.length, 1);
  assert.ok(flags[0].claim.includes("FTC"));
});

test("registered agents are not screened and not cross-checked as officers", () => {
  assert.ok(isServiceProvider("Northwest Registered Agent LLC"));
  assert.ok(isServiceProvider("CT Corporation System"));
  assert.ok(!isServiceProvider("Corinthian Collier"));
  const cleaned = cleanScreening([
    { subject: "Corinthian Collier", type: "principal", summary: "No adverse findings", findings: [] },
    { subject: "Northwest Registered Agent LLC", type: "linked_company", summary: "Registered agent address only", findings: [{ claim: "agent address", severity: "low" }] },
  ], []);
  assert.deepEqual(cleaned.map((x) => x.subject), ["Corinthian Collier"]);
  const application = normalizeApplication({ legal_name: "Boppythots LLC", principals: "Corinthian Collier" });
  const entity = { verified: true, officers: ["Corinthian Collier", "Northwest Registered Agent LLC"] };
  assert.deepEqual(entityMismatches({ entity, application }), []);
});

test("vertical packs carry Corepay's own adult terms, not invented numbers", () => {
  const signals = scanSignals(["Explicit adult content. You must be 18+ to enter. Membership join now. 2257 compliance."]);
  const packs = detectPacks({ signals, primaryMccs: ["5967"], application: null, businessModelText: "Adult content subscription site" });
  assert.ok(packs.some((p) => p.id === "adult"));
  const reqs = buildVerticalRequirements(packs, { startup: true });
  const adult = reqs.find((r) => r.id === "adult");
  assert.match(adult.reserve, /20% rolling reserve for 180 days/);
  assert.match(adult.reserve, /EUR 50,000/);
  assert.equal(adult.source, "Corepay guideline");
  const joined = adult.items.join(" | ");
  assert.match(joined, /2257/);
  assert.match(joined, /anti-human-trafficking/i);
  assert.match(joined, /age and ID verification at sign-up/i);
  assert.match(joined, /Aether Labs/, "startup extras fold in when there is no processing history");

  const g = applyGuards({ synth: { boardability: { verdict: "CONDITIONAL" }, payment_risk: { classification: "High", mcc_guess: "5967" } }, gates: [], mismatches: [], signals, verticals: reqs });
  assert.ok(g.boardability.conditions.some((c) => /20% rolling reserve/.test(c)), JSON.stringify(g.boardability.conditions));
  assert.ok(g.boardability.routing_note.includes("ADULT CONTENT REQUIREMENTS"));
});

test("the AI overlay only applies on top of an adult file, and flags prohibited likeness editing", () => {
  const aiOnly = detectPacks({ signals: scanSignals(["AI image generator for marketing teams"]), primaryMccs: ["5818"], application: null });
  assert.ok(!aiOnly.some((p) => p.id === "adult_ai"), "no adult base pack, so no adult-AI overlay");

  const both = detectPacks({ signals: scanSignals(["Explicit adult content, 18+. AI girlfriend companion with face swap uploads."]), primaryMccs: ["5967"], application: null });
  assert.ok(both.some((p) => p.id === "adult") && both.some((p) => p.id === "adult_ai"));
  const prohibited = checkProhibited(both, "upload a photo and face swap it onto the model");
  assert.equal(prohibited.length, 1);
  assert.match(prohibited[0].message, /no-go/);
  const gates = evaluateGates({ application: null, site: { status: "live" }, mismatches: [], entity: {}, synthOk: true, prohibited });
  assert.ok(gates.some((g) => g.code === "VERTICAL_PROHIBITED" && g.level === "blocking"));
});

test("peptide and travel packs match their own verticals", () => {
  const pep = detectPacks({ signals: scanSignals(["Research use only peptides. BPC-157. Certificate of analysis."]), primaryMccs: [], application: null });
  const p = buildVerticalRequirements(pep).find((x) => x.id === "peptides");
  assert.match(p.reserve, /Visa only/);
  assert.match(p.items.join(" "), /SSB bank account/);

  const trav = detectPacks({ signals: {}, primaryMccs: ["5962"], application: normalizeApplication({ declared_vertical: "Travel membership" }) });
  const t = buildVerticalRequirements(trav).find((x) => x.id === "travel_club");
  assert.match(t.items.join(" "), /Seller of Travel/);
  assert.match(t.source, /^Drafted/, "travel pack is not from a ratified Corepay doc and says so");
});

test("isStartupFile keys off processing history, not just age", () => {
  assert.equal(isStartupFile({ application: normalizeApplication({ previously_accepted_cards: "yes" }), site: { status: "live" } }), false);
  assert.equal(isStartupFile({ application: null, site: { status: "live" }, domainCreated: "2026-05-29" }), true);
});


test("a guideline reserve replaces a reserve figure the model invented", () => {
  const verticals = buildVerticalRequirements(detectPacks({ signals: scanSignals(["explicit adult content 18+ membership"]), primaryMccs: ["5967"], application: null }), { startup: true });
  const g = applyGuards({
    synth: { boardability: { verdict: "CONDITIONAL", conditions: ["Rolling reserve: minimum 10% for 180 days", "Monthly volume cap of $15,000 for first 90 days"] }, payment_risk: { classification: "High", mcc_guess: "5967" } },
    gates: [], mismatches: [], signals: {}, verticals,
  });
  assert.ok(!g.boardability.conditions.some((c) => /10%/.test(c)), "the 10% figure must not sit under a 20% guideline");
  assert.ok(!g.boardability.conditions.some((c) => /\$15,000/.test(c)), "v3.2: a model cap is not a condition either");
  assert.equal(g.boardability.draft_suggestions.length, 2, "both model figures are kept, as drafts");
  assert.ok(g.boardability.draft_suggestions.every((d) => d.startsWith("DRAFT")));
  assert.ok(g.boardability.conditions.some((c) => /20% rolling reserve/.test(c)));
});

test("a domain-only scan never reports high confidence", () => {
  const c = computeConfidence({ synthOk: true, site: { status: "live" }, trafficVisits: 50000, entity: { verified: true }, application: null, relevantSources: 5, principalsScreened: true, mismatches: [] });
  assert.equal(c.level, "medium", "the declared-vs-observed check never ran, so the report is not high confidence");
  const withApp = computeConfidence({ synthOk: true, site: { status: "live" }, trafficVisits: 50000, entity: { verified: true }, application: { legal_name: "X" }, relevantSources: 5, principalsScreened: true, mismatches: [] });
  assert.equal(withApp.level, "high");
});


test("registrar is read from the Registrar line, not Registrar WHOIS Server", () => {
  // Shape of a real .com record: the decoy lines come first.
  const whois = [
    "   Domain Name: BOPPYTHOTS.COM",
    "   Registry Domain ID: 1234_DOMAIN_COM-VRSN",
    "   Registrar WHOIS Server: whois.webcentralgroup.com.au",
    "   Registrar URL: http://www.webcentralgroup.com.au",
    "   Creation Date: 2026-05-29T04:12:00Z",
    "   Registrar: Web Central Group Pty Ltd",
    "   Registrar IANA ID: 1234",
  ].join("\r\n");
  assert.equal(parseRegistrar(whois), "Web Central Group Pty Ltd");
  assert.equal(parseWhoisField(whois, ["Creation Date"]), "2026-05-29T04:12:00Z");
  // A record with only the decoy lines yields nothing rather than a hostname.
  assert.equal(parseRegistrar("Registrar WHOIS Server: whois.example.com\nRegistrar URL: https://example.com"), null);
  assert.equal(parseRegistrar("Registrar: REDACTED FOR PRIVACY"), null);
});

// ---- end-to-end: /api/enrich with mocked website + Claude --------------------------
test("e2e: /api/enrich returns HOLD for the Inspire 2 Shine file", async () => {
  process.env.ANTHROPIC_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const claudeJson = {
    business_model: { type: "Travel membership (declared) / jewelry DTC (observed)", monetization: "Membership fees", products: ["Travel membership"] },
    payment_risk: { classification: "Low", mcc_guess: "5094", mcc_candidates: [{ mcc: "5962", description: "Direct marketing – travel", when: "travel club sold via affiliates" }], vertical_flags: [], chargeback_risk: "", rationale: "" },
    corepay_fit: { score: 72, verdict: "CONDITIONAL", reasons: ["US entity"], watchouts: [] },
    boardability: { verdict: "CONDITIONAL", rationale: "", conditions: ["10% rolling reserve"], routing_note: "MERCHANT: Inspire 2 Shine" },
    outreach: { angle: "Instagram DM", possible_contacts: ["@inspire2shine.i2s"] },
    adverse_media: {
      flags: [
        { subject: "Inspire Uplift", match_basis: "similar_name_only", claim: "BBB complaints", url: "https://www.bbb.org/us/inspire-uplift", severity: "medium" },
        { subject: "YTB International", match_basis: "linked_company", claim: "California AG pyramid-scheme suit (2008), settled 2009", url: "https://oag.ca.gov/news/press-releases/brown-ends-ytbs-online-travel-pyramid-scheme", severity: "high" },
      ],
      summary: "", regulatory: "",
    },
    entity_verification: { found: true, legal_name: "Inspire 2 Shine LLC", registry_id: "L24000162168", jurisdiction: "us_fl", status: "Active", formation_date: "2024-04-04", officers: ["Sacka, Adriana C", "Sacka, Stephen Ronald"], registered_address_type: "residential", source_url: "https://www.bizprofile.net/fl/north-palm-beach/inspire-2-shine-llc" },
    principal_screening: [{ subject: "Vida Divina", type: "linked_company", summary: "", findings: [{ claim: "FTC Notice of Penalty Offenses recipient (Oct 2021)", severity: "medium", url: "https://truthinadvertising.org/brands/vida-divina/" }] }],
    consistency_check: { summary: "", mismatches: [{ field: "vertical", declared: "Travel Membership", observed: "handmade jewelry store", severity: "high", note: "" }] },
    company_fill: { summary: "Florida LLC", industry: "Travel", founded: "2024", app_presence: "", hq: "North Palm Beach, FL" },
  };
  const searchResults = [
    { url: "https://www.bbb.org/us/inspire-uplift", title: "Inspire Uplift LLC | BBB Complaints" },
    { url: "https://oag.ca.gov/news/press-releases/brown-ends-ytbs-online-travel-pyramid-scheme", title: "Brown Ends YTB's Online Travel Pyramid Scheme" },
    { url: "https://www.bizprofile.net/fl/north-palm-beach/inspire-2-shine-llc", title: "Inspire 2 Shine LLC North Palm Beach, FL - filing information" },
    { url: "https://truthinadvertising.org/brands/vida-divina/", title: "Vida Divina - Truth in Advertising" },
    { url: "https://www.instagram.com/inspire2shine.i2s/", title: "INSPIRE 2 SHINE / Accessories" },
  ];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
    if (u.startsWith("https://inspire2shine.com")) {
      return new Response("<title>Inspire 2 Shine</title><h1>Under maintenance</h1><p>We'll be back soon.</p>", { status: 200, headers: { "content-type": "text/html", server: "cloudflare", "cf-ray": "x" } });
    }
    if (u.startsWith("https://api.anthropic.com")) {
      return new Response(JSON.stringify({ content: [
        { type: "web_search_tool_result", content: searchResults },
        { type: "text", text: JSON.stringify(claudeJson) },
      ] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("network disabled in test");
  };
  const { default: app } = await import("./server.js");
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const r = await realFetch(`http://127.0.0.1:${port}/api/enrich`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "https://inspire2shine.com/ | vertical: Travel Membership | volume: 140000 | ticket: 140 | txns: 1000 | entity: Inspire 2 Shine, LLC | state: FL | principals: Ron and Adriana Sacka | linked: YTB; Vida Divina | referred: Marc Lefebvre" }),
    });
    const rep = await r.json();
    assert.equal(r.status, 200, JSON.stringify(rep));
    assert.equal(rep.company.domain, "inspire2shine.com");
    assert.equal(rep.site_check.status, "maintenance");
    assert.equal(rep.boardability.verdict, "HOLD");
    assert.equal(rep.payment_risk.classification, "High");
    assert.deepEqual(rep.vertical_requirements.map((v) => v.id), ["travel_club"]);
    assert.ok(rep.vertical_requirements[0].items.some((i) => /Seller of Travel/.test(i)));
    assert.ok(Array.isArray(rep.risk_observations));
    assert.ok(rep.corepay_fit.score <= 40);
    assert.equal(rep.entity_verification.verified, true);
    assert.ok(rep.company.founded.includes("L24000162168"));
    assert.equal(rep.adverse_media.flags_discarded_similar_name, 1);
    assert.ok(rep.adverse_media.flags.some((f) => f.claim.includes("YTB")));
    assert.ok(rep.adverse_media.flags.some((f) => f.claim.includes("Vida Divina")));
    assert.ok(!rep.adverse_media.sources.some((s) => s.url.includes("inspire-uplift")));
    assert.equal(rep.outreach.suppressed, true);
    assert.notEqual(rep.confidence, "high");
    assert.ok(rep.gates.some((g) => g.code === "SITE_NOT_LIVE"));
    console.log("\n--- routing note ---\n" + rep.boardability.routing_note + "\n--- confidence ---\n" + JSON.stringify(rep.confidence_detail));
  } finally {
    server.close();
    globalThis.fetch = realFetch;
  }
});


// ---------------------------------------------------------------------------
// v3.2 — every one of these was produced by the travelagentforyou.com scan
// ---------------------------------------------------------------------------
const NOW = Date.parse("2026-11-30T12:00:00Z");

test("ages are computed from the dates; June 2025 is not 'under 6 months' in Nov 2026", () => {
  const a = ageInfo("2025-06-10T00:00:00Z", NOW);
  assert.equal(a.months, 17);
  assert.equal(a.label, "1y 5mo");
  assert.equal(a.under_6_months, false);
  assert.equal(ageInfo("2026-08-15", NOW).under_6_months, true);
  assert.equal(ageInfo("2026-05-31", NOW).months, 5, "one day short of six months is still under");
  assert.equal(ageInfo("2026-05-30", NOW).under_6_months, false, "exactly six months is not under");
  assert.equal(ageInfo("not a date", NOW), null);
  assert.equal(ageInfo("2027-01-01", NOW), null, "a future date gives no age");

  const ages = buildAges({ domainCreated: "2025-06-10", entityFormation: "2025-06-02", now: NOW });
  assert.equal(checkAgeClaim("Entity and domain are both fewer than 6 months old; no operating history", ages), "false");
  assert.equal(checkAgeClaim("Domain is less than 2 years old", ages), "true");
  assert.equal(checkAgeClaim("Fewer than 6 months of processing history", ages), null, "processing history is not an age claim");
  assert.equal(checkAgeClaim("Monthly cap for under 3 months, then review", ages), null);
  assert.equal(checkAgeClaim("Entity is under 6 months old", buildAges({ domainCreated: "2025-06-10", now: NOW })), "unverifiable");
  const { kept, removed } = scrubAgeClaims(["Domain under 6 months old", { claim: "New entity, less than 6 months since formation" }, "Phone-led sales"], ages);
  assert.equal(removed.length, 2);
  assert.deepEqual(kept, ["Phone-led sales"]);
  assert.equal(scrubAgeProse("Travel agency. The domain is under 6 months old. Sells by phone.", ages).text, "Travel agency. Sells by phone.");
  assert.equal(ageObservations(ages).length, 0, "nothing to flag at 17 months");
  assert.equal(ageObservations(buildAges({ domainCreated: "2026-09-01", now: NOW })).length, 1, "flagged only when true");
});

test("social profiles never render as [object Object]", () => {
  const hs = hunterSocial({ twitter: { handle: "travelagent4u", followers: 12 }, facebook: { handle: "travelagentforyou" }, linkedin: { handle: null }, instagram: "ta4u", youtube: null });
  assert.deepEqual(hs, ["Twitter/X: @travelagent4u", "Facebook: @travelagentforyou", "Instagram: @ta4u"]);
  assert.equal(socialToText({ platform: "TikTok", url: "https://www.tiktok.com/@ta4u" }), "TikTok: https://www.tiktok.com/@ta4u");
  assert.equal(socialToText("[object Object]"), null);
  assert.equal(socialToText({}), null);
  const links = extractLinks('<a href="https://www.facebook.com/travelagentforyou/">fb</a><a href="https://www.facebook.com/sharer/sharer.php?u=x">share</a><a href="https://www.linkedin.com/company/ta4u">in</a><a href="https://twitter.com/intent/tweet">t</a>', "https://x.com/");
  assert.deepEqual(socialFromLinks(links), ["Facebook: @travelagentforyou", "LinkedIn: https://www.linkedin.com/company/ta4u"]);
  const merged = mergeSocial(hs, socialFromLinks(links), [{ handle: {} }]);
  assert.ok(!merged.some((x) => /object/i.test(x)));
  assert.equal(merged.filter((x) => /travelagentforyou/.test(x)).length, 1, "the same profile from two sources is listed once");
});

test("a policy is found only when its page loads", () => {
  const body = (t) => `<title>${t}</title><p>${t}. ` + "These terms govern your booking, refunds and cancellation of services. ".repeat(12) + "</p>";
  const links = extractLinks('<main><a href="/deals">Deals</a></main><footer><a href="/legal/terms">Terms &amp; Conditions</a><a href="/privacy-policy">Privacy</a></footer>', "https://ta.example/");
  const c = policyCandidates(links, "https://ta.example/");
  assert.equal(c.terms[0].via, "link", "footer links are candidates");
  assert.equal(c.terms[0].url, "https://ta.example/legal/terms");
  assert.ok(c.refund.every((x) => x.via === "path") && c.refund.some((x) => x.url === "https://ta.example/refund-policy"), "no link, so the usual paths are tried");
  assert.ok(c.faq.some((x) => x.url === "https://ta.example/faq") && c.cancellation.some((x) => x.url === "https://ta.example/cancellation"));

  const j = (o) => judgePolicyPage({ key: "terms", via: "link", requestedUrl: "https://ta.example/legal/terms", homeText: "Home page text", ...o });
  assert.equal(j({ page: { httpStatus: 200, finalUrl: "https://ta.example/legal/terms", html: body("Terms and Conditions") } }).found, true);
  assert.equal(j({ page: { httpStatus: 404, finalUrl: "https://ta.example/legal/terms", html: "nope" } }).found, false, "a link that 404s is not a policy");
  assert.equal(j({ page: { error: "timeout" } }).state, "not_loaded");
  assert.equal(j({ page: { httpStatus: 200, finalUrl: "https://ta.example/", html: body("Welcome") } }).reason, "redirects to the homepage");
  assert.equal(j({ page: { httpStatus: 200, finalUrl: "https://ta.example/legal/terms", html: "<title>Page not found</title>" + body("Oops") } }).found, false, "soft 404");
  assert.equal(j({ page: { httpStatus: 200, finalUrl: "https://ta.example/legal/terms", html: "<div id=root></div>" } }).state, "check_manually", "a linked page with no readable text is not called missing");
  const guessed = judgePolicyPage({ key: "privacy", via: "path", requestedUrl: "https://ta.example/privacy", page: { httpStatus: 200, finalUrl: "https://ta.example/privacy", html: "<title>Deals</title><p>" + "Cheap flights to Miami and Cancun today. ".repeat(20) + "</p>" } });
  assert.equal(guessed.found, false, "a catch-all route that answers 200 is not a privacy policy");

  const filled = fillPolicyFromSections({ terms: { found: true, url: "https://ta.example/legal/terms", http_status: 200 }, cancellation: { found: false, state: "not_loaded" } }, { terms: "Cancellation: you may cancel your booking within 24 hours." });
  assert.equal(filled.cancellation.found, true);
  assert.equal(filled.cancellation.via, "section");
});

test("travel agency (4722) vs travel club (5962)", () => {
  const agencySite = scanSignals(["Travel Agent For You — cheap airline tickets, flight deals and vacation packages. Hotels and cruises. Call us now toll-free 1-888-555-0142, speak with an agent 24/7."]);
  const agency = detectPacks({ signals: agencySite, primaryMccs: ["4722"], application: null, businessModelText: "Online travel agency selling airline tickets" });
  assert.deepEqual(agency.map((p) => p.id), ["travel_agency"]);
  const items = buildVerticalRequirements(agency)[0].items.join(" | ");
  for (const re of [/IATA or ARC/, /consolidator/, /California, Florida, Washington, Hawaii and Iowa/, /Time between booking and travel/, /Phone versus online/, /Service-fee disclosure/]) assert.match(items, re);

  // A 5962 guess with no membership or club wording does not pull in the club pack
  const guess5962 = detectPacks({ signals: agencySite, primaryMccs: ["5962"], application: null, businessModelText: "Online travel agency" });
  assert.deepEqual(guess5962.map((p) => p.id), ["travel_agency"]);
  const pr = { mcc_guess: "5962 — Direct marketing travel", mcc_candidates: [{ mcc: "4722", description: "Travel agencies" }] };
  assert.match(settleTravelMcc(pr, { signals: agencySite, application: null, text: "Online travel agency" }), /5962 → 4722/);
  assert.equal(pr.mcc_guess, "4722");
  assert.deepEqual(pr.mcc_candidates.map((c) => c.mcc), ["5962"]);

  const clubSite = scanSignals(["Join our travel club. Members-only rates on hotels, resorts and cruises. Membership fee billed monthly."]);
  const club = detectPacks({ signals: clubSite, primaryMccs: ["5962"], application: null, businessModelText: "" });
  assert.deepEqual(club.filter((p) => p.kind === "primary").map((p) => p.id), ["travel_club"], "club wording selects the club pack and the agency pack steps aside");
  const pr2 = { mcc_guess: "5962" };
  assert.equal(settleTravelMcc(pr2, { signals: clubSite }), null);
  assert.equal(pr2.mcc_guess, "5962");
  assert.equal(settleTravelMcc({ mcc_guess: "5962" }, { signals: {}, application: { current_mcc: "5962" } }), null, "a declared MCC is never overridden");
});

test("reserve and cap come from the guideline; model figures become drafts", () => {
  const { kept, drafts } = splitReserveConditions(["10% rolling reserve for 6 months", "Monthly volume cap of $25,000", "Provide IATA number", "T+7 settlement"]);
  assert.deepEqual(kept, ["Provide IATA number"]);
  assert.equal(drafts.length, 3);
  const verticals = buildVerticalRequirements(detectPacks({ signals: {}, primaryMccs: ["4722"], application: null, businessModelText: "travel agency" }));
  const g = applyGuards({ synth: { boardability: { verdict: "CONDITIONAL", conditions: ["10% rolling reserve for 6 months", "Provide IATA number"], routing_note: "MERCHANT: x\nRESERVE: 10% rolling" }, payment_risk: { classification: "Medium", mcc_guess: "4722" } }, gates: [], mismatches: [], signals: {}, verticals });
  assert.ok(!g.boardability.conditions.some((c) => /10%/.test(c)));
  assert.ok(g.boardability.conditions.some((c) => c.startsWith("DRAFT (Travel agency")), "a drafted pack's terms are labelled draft, not required");
  assert.match(g.boardability.draft_suggestions[0], /^DRAFT — model suggestion.*10% rolling/);
  assert.equal(g.boardability.reserve_terms[0].ratified, false);
  assert.match(g.boardability.routing_note, /\[DRAFT — model\] RESERVE: 10% rolling/);
  const none = applyGuards({ synth: { boardability: { verdict: "CONDITIONAL", conditions: ["5% reserve"] } }, gates: [], mismatches: [], signals: {} });
  assert.ok(none.boardability.conditions.some((c) => /no vertical guideline matched/.test(c)));
});

test("new flags: phone-led selling, registered-agent addresses, sister brands, volume vs no traffic", () => {
  const sig = scanSignals(["Call us now! Toll-free 1 (888) 555-0142. Speak with an agent."]);
  assert.equal(phoneSelling(sig).phone_led, true);
  assert.deepEqual(tollFreeNumbers(["Toll-free 1 (888) 555-0142 or 888.555.0142; office 307-555-0100"]), ["1-888-555-0142"]);
  assert.equal(phoneSelling(scanSignals(["Contact us by email. Support 24/7."])).phone_led, false);

  assert.equal(matchAgentAddress("30 North Gould Street, Suite R, Sheridan, WY 82801")[0].address, "30 N Gould St, Sheridan WY");
  assert.equal(matchAgentAddress("1309 Coffeen Avenue STE 1200 Sheridan Wyoming").length, 1);
  assert.equal(matchAgentAddress("8 The Green, Ste A, Dover, DE 19901").length, 1);
  assert.equal(matchAgentAddress("130 N Gould St, Sheridan WY").length, 0, "a different street number is not a match");
  assert.equal(matchAgentAddress("30 N Gould St, Springfield IL").length, 0, "same street in another city is not a match");

  const brands = cleanRelatedBrands([
    { name: "FlyCheapDesk", domain: "https://flycheapdesk.example/", link_basis: "same_phone", evidence: "same toll-free number", url: "https://search.example/a" },
    { name: "Self", domain: "ta.example", link_basis: "same_owner" },
    { name: "Northwest Registered Agent LLC", link_basis: "same_address" },
    { name: "Guess Co", domain: "guess.example", link_basis: "same_owner", url: "https://invented.example" },
  ], { citations: [{ url: "https://search.example/a" }], siteLinks: [], domain: "ta.example" });
  assert.deepEqual(brands.map((b) => [b.domain, b.verified]), [["flycheapdesk.example", true], ["guess.example", false]]);

  const application = normalizeApplication({ monthly_volume: 400000 });
  const unranked = deterministicMismatches({ application, site: { status: "live" }, signals: sig, trafficVisits: null, traffic: { rank: null, unranked: true, similarweb_reason: "no SimilarWeb API key on the backend (SIMILARWEB_API_KEY not set)" } });
  const mm = unranked.find((x) => x.field === "volume_vs_no_traffic");
  assert.ok(mm && /Tranco top 1M/.test(mm.observed) && /MOTO/.test(mm.note) && /SIMILARWEB_API_KEY/.test(mm.note));
  assert.ok(!deterministicMismatches({ application, site: { status: "live" }, signals: {}, trafficVisits: null, traffic: { rank: 84211 } }).some((x) => x.field === "volume_vs_no_traffic"), "a rank is traffic data");
});

test("traffic: SimilarWeb reasons and rank tiers", () => {
  assert.match(similarwebReason({ hasKey: false, errors: [] }), /not set/);
  assert.match(similarwebReason({ hasKey: true, errors: ["visits: 403 Forbidden"] }), /401\/403/);
  assert.match(similarwebReason({ hasKey: true, errors: ["visits: 404 Not Found"] }), /no data for this domain/);
  assert.match(similarwebReason({ hasKey: true, errors: [] }), /no visit figures/);
  assert.equal(similarwebReason({ hasKey: true, errors: [], gotVisits: true }), null);
  assert.match(rankTier(84211), /top 100K/);
  assert.match(rankTier(null, true), /outside the top 1M/);
  assert.equal(rankTier(null, false), "unknown");
  const c = computeConfidence({ synthOk: true, site: { status: "live" }, trafficVisits: null, trafficRank: 84211, entity: { verified: true }, application: { legal_name: "X" }, relevantSources: 5, principalsScreened: true, mismatches: [], negativeDbConfigured: true });
  assert.ok(!c.reasons.some((r) => /traffic/i.test(r)), "a free rank counts as traffic data");
});

test("Corepay rules", () => {
  const run = (o) => Object.fromEntries(evaluateCorepayRules({ negative: { configured: true, entries: 3, hits: [] }, ...o }).map((r) => [r.id, r]));
  const app = (o) => normalizeApplication({ legal_name: "X LLC", entity_state: "WY", ...o });

  assert.equal(run({ application: app({ monthly_volume: 30000 }) }).min_volume.status, "fail");
  assert.equal(run({ application: app({ monthly_volume: 50000 }) }).min_volume.status, "pass");
  assert.equal(run({ application: null }).min_volume.status, "unknown", "missing data is asked for, never passed");

  const pep = (o) => run({ application: app(o), packIds: ["peptides"] }).ruo_peptides;
  assert.equal(pep({ monthly_volume: 300000, processing_history_months: 8 }).status, "pass");
  assert.equal(pep({ monthly_volume: 200000, processing_history_months: 8 }).status, "fail");
  assert.equal(pep({ monthly_volume: 300000, processing_history_months: 4 }).status, "fail");
  assert.equal(pep({ monthly_volume: 300000, previously_accepted_cards: "no" }).status, "fail");
  assert.equal(pep({ monthly_volume: 300000 }).status, "unknown");
  assert.equal(run({ application: app({ monthly_volume: 300000 }) }).ruo_peptides, undefined, "only on peptide files");

  const adult = (o) => run({ application: app({ monthly_volume: 80000, ...o }), packIds: ["adult"] }).adult_history;
  assert.equal(adult({ processing_history_months: 2 }).status, "fail");
  assert.equal(adult({ processing_history_months: 3 }).status, "pass");
  assert.equal(adult({ previously_accepted_cards: "yes" }).status, "unknown", "history claimed but months not stated");

  assert.equal(run({ application: normalizeApplication({ legal_name: "X Ltd", country: "Hong Kong" }) }).no_hk.status, "fail");
  assert.equal(run({ application: normalizeApplication({ legal_name: "X Ltd", entity_state: "HK" }) }).no_hk.status, "fail");
  assert.equal(run({ application: null, entity: { jurisdiction: "hk" } }).no_hk.status, "fail");
  assert.equal(run({ application: app({}), hqText: "Kowloon, Hong Kong" }).no_hk.status, "review");
  assert.equal(run({ application: app({}) }).no_hk.status, "pass");
  assert.equal(run({ application: null }).no_hk.status, "unknown");

  assert.equal(run({ application: app({}), agentAddresses: [{ address: "30 N Gould St, Sheridan WY" }] }).nominee_director.status, "review");
  assert.equal(run({ application: app({}) }).nominee_director.status, "pass");
  assert.equal(run({ application: normalizeApplication({ legal_name: "X Ltd", country: "Cyprus" }) }).nominee_director, undefined, "US acquiring only");

  assert.equal(run({ application: app({}), negative: { configured: false } }).negative_db.status, "not_run");
  const hit = run({ application: app({}), negative: { configured: true, entries: 3, hits: [{ name: "Old Co", matched_on: "domain x.com", reason: "fraud", date: "2026-09" }] } }).negative_db;
  assert.equal(hit.status, "fail");

  const rules = evaluateCorepayRules({ application: app({ monthly_volume: 30000 }), negative: { configured: false } });
  const gates = evaluateGates({ application: null, site: { status: "live" }, mismatches: [], entity: {}, synthOk: true, rules });
  assert.deepEqual(gates.map((g) => [g.code, g.level]), [["COREPAY_RULE_MIN_VOLUME", "blocking"]]);
  const g = applyGuards({ synth: { boardability: { verdict: "PRE-CHECK PASS" }, corepay_fit: { score: 80 } }, gates, mismatches: [], signals: {}, rules });
  assert.equal(g.boardability.verdict, "HOLD");
  assert.ok(g.corepay_fit.score <= 40);
  assert.ok(g.boardability.conditions.some((c) => /REQUIRED \(Corepay rule\): negative database not connected/.test(c)));
});

test("negative database: JSON or CSV, matched on domain, name, brand or principal", () => {
  const csv = 'Merchant,Brands,Website,Principals,Reason,Date declined\r\n"Declined Travel Holdings, LLC",FlyCheapDesk; SkyDesk,https://www.flycheapdesk.example/,Jane Roe,"chargebacks, prior acquirer",2026-09\r\n';
  const db = parseNegativeDb(csv);
  assert.equal(db.length, 1);
  assert.deepEqual(db[0].domains, ["flycheapdesk.example"]);
  assert.deepEqual(db[0].aliases, ["FlyCheapDesk", "SkyDesk"]);
  assert.equal(matchNegativeDb(db, { domain: "flycheapdesk.example" })[0].matched_on, "domain flycheapdesk.example");
  assert.equal(matchNegativeDb(db, { domain: "other.example", application: { legal_name: "Declined Travel Holdings LLC" } }).length, 1);
  assert.equal(matchNegativeDb(db, { domain: "skydesk.com" })[0].matched_on, "brand name matches the domain");
  assert.equal(matchNegativeDb(db, { domain: "other.example", application: { principals: ["Jane Roe"] } }).length, 1);
  assert.equal(matchNegativeDb(db, { domain: "other.example", relatedBrands: [{ name: "x", domain: "flycheapdesk.example" }] }).length, 1, "a sister brand that was declined is a hit");
  assert.equal(matchNegativeDb(db, { domain: "clean.example", application: { legal_name: "Clean Co" } }).length, 0);
  assert.equal(parseNegativeDb('[{"name":"A Ltd","domains":["a.com"]}]').length, 1);
});

// ---------------------------------------------------------------------------
// v3.2.1 — from the first live travelagentforyou.com scan on v3.2
// ---------------------------------------------------------------------------
test("nominee rule runs when the registry says 'Wyoming', not only 'WY'", () => {
  const run = (o) => Object.fromEntries(evaluateCorepayRules({ negative: { configured: true, entries: 1, hits: [] }, ...o }).map((r) => [r.id, r]));
  const live = run({ application: null, entity: { legal_name: "Travel Fares LLC", jurisdiction: "Wyoming", officers: [], registered_address: "30 N Gould St #47732, Sheridan, WY 82801 USA" }, agentAddresses: [{ address: "30 N Gould St, Sheridan WY", region: "WY" }] });
  assert.equal(live.nominee_director.status, "review");
  assert.match(live.nominee_director.message, /registered-agent address/);
  assert.match(live.nominee_director.message, /no owner, manager or director is named/);
  assert.ok(run({ application: null, entity: { jurisdiction: "us_wy" } }).nominee_director);
  assert.ok(run({ application: normalizeApplication({ legal_name: "X LLC", entity_state: "Delaware" }) }).nominee_director);
  assert.ok(run({ application: null, agentAddresses: [{ address: "8 The Green, Dover DE", region: "DE" }] }).nominee_director, "a US registered-agent address alone makes it a US file");
  assert.equal(run({ application: null, entity: { jurisdiction: "Cyprus" } }).nominee_director, undefined);
});

test("a trade-name filing does not verify the entity or date it", () => {
  const citations = [{ url: "https://sos.wyo.example/tradenames", title: "STATE OF WYOMING" }];
  const e = mergeEntity({ registry: null, citations, application: null, claude: { found: true, legal_name: "Travel Fares LLC", registry_id: "2025-001771031", jurisdiction: "Wyoming", status: "Trade name filing active (filed 2025-08-13); underlying LLC entity status not independently confirmed", formation_date: "2025-08-13", source_url: "https://sos.wyo.example/tradenames" } });
  assert.equal(e.verified, false);
  assert.equal(e.trade_name_only, true);
  assert.equal(e.formation_date, null, "a filing date is not a formation date");
  assert.equal(e.filing_date, "2025-08-13");
  assert.match(e.note, /Only a trade-name filing/);
  assert.equal(buildAges({ domainCreated: "2025-06-05", entityFormation: e.verified ? e.formation_date : null, now: NOW }).entity, null, "no entity age is shown from it");
  const real = mergeEntity({ registry: null, citations, application: null, claude: { found: true, legal_name: "Travel Fares LLC", status: "Active", formation_date: "2025-05-01", source_url: "https://sos.wyo.example/tradenames" } });
  assert.equal(real.verified, true);
});

test("screening gaps are not adverse media, and the merchant is not its own linked company", () => {
  assert.equal(isAdverseClaim("No beneficial owners, managers or directors are publicly disclosed; Wyoming LLC statutes do not require publication"), false);
  assert.equal(isAdverseClaim("A 'Travel Fares LLC' in California is listed as Terminated; connection unconfirmed — similar name only."), false);
  assert.equal(isAdverseClaim("No regulatory actions or sanctions identified against the merchant"), false);
  assert.equal(isAdverseClaim("California AG pyramid-scheme suit (2008), settled 2009"), true);
  assert.equal(isAdverseClaim("FTC Notice of Penalty Offenses recipient (Oct 2021)"), true);
  const screening = [
    { subject: "Travel Fares LLC (Wyoming entity)", type: "linked_company", summary: "", findings: [
      { claim: "No beneficial owners, managers or directors are publicly disclosed", severity: "medium", url: "", url_verified: false },
      { claim: "A same-named California LLC is Terminated; connection unconfirmed — similar name only", severity: "medium", url: "", url_verified: false },
    ] },
    { subject: "Old Co", type: "linked_company", summary: "", findings: [{ claim: "State AG lawsuit over deceptive fares, settled 2023", severity: "high", url: "", url_verified: false }] },
  ];
  const flags = foldScreeningIntoFlags([], screening);
  assert.deepEqual(flags.map((f) => f.subject), ["Old Co"], "only the third-party finding is adverse media");
  const split = splitSelfScreening(screening, { domain: "travelagentforyou.com", entity: { legal_name: "Travel Fares LLC" } });
  assert.deepEqual(split.others.map((x) => x.subject), ["Old Co"]);
  assert.equal(split.observations.length, 1, "the ownership gap becomes a structural observation; the similar-name item is dropped");
});

test("a JavaScript-rendered site is 'could not read', never 'policies missing'", () => {
  const site = { status: "live", content_readable: false, text_length: 52 };
  const gates = evaluateGates({ application: null, site, mismatches: [], entity: {}, synthOk: true });
  assert.deepEqual(gates.map((g) => [g.code, g.level]), [["SITE_UNVERIFIED", "major"]]);
  const c = computeConfidence({ synthOk: true, site, trafficVisits: null, trafficRank: null, trafficUnranked: true, entity: { verified: false }, application: null, relevantSources: 8, principalsScreened: false, mismatches: [], negativeDbConfigured: false });
  assert.ok(c.reasons.some((r) => /JavaScript-rendered/.test(r)));
  assert.ok(c.score <= 55);
  const d = markUnreadablePolicies({ terms: { found: false, state: "not_loaded", reason: "loads but has no readable text" }, faq: { found: true, state: "found", url: "x" } });
  assert.equal(d.terms.state, "check_manually");
  assert.equal(d.faq.state, "found");
  const emb = embeddedText('<meta name="description" content="Book cheap flights. Call us now toll-free +1-833-709-1784"><script type="application/ld+json">{"telephone":"+1-833-709-1784","address":"30 N Gould St, Sheridan, WY"}</script><div id="root"></div><a href="tel:+18337091784">x</a>');
  assert.deepEqual(tollFreeNumbers([emb]), ["1-833-709-1784"]);
  assert.equal(phoneSelling(scanSignals([emb])).phone_led, true, "meta tags and structured data are still read");
  assert.equal(matchAgentAddress(emb).length, 1);
});

// ---- end-to-end: the travelagentforyou.com scan, replayed -------------------------------
test("e2e: travelagentforyou.com replay", async () => {
  process.env.ANTHROPIC_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const filler = "We book flights, hotels, cruises and vacation packages for travellers across the United States. ".repeat(25);
  const home = `<title>Travel Agent For You | Cheap airline tickets</title><main><h1>Call us now — toll-free 1-888-555-0142</h1><p>Speak with an agent 24/7 for unpublished fares. ${filler}</p></main>
    <footer><a href="/terms-conditions">Terms &amp; Conditions</a><a href="/privacy-policy">Privacy Policy</a><a href="https://www.facebook.com/travelagentforyou">Facebook</a>
    <p>© 2026 Sheridan Travel Group LLC, 30 N Gould St Ste R, Sheridan, WY 82801</p></footer>`;
  const page = (t, extra = "") => `<title>${t}</title><h1>${t}</h1><p>${extra} ${filler}</p>`;
  const html = (b, status = 200) => new Response(b, { status, headers: { "content-type": "text/html" } });
  const claudeJson = {
    business_model: { type: "Online travel agency selling airline tickets by phone", monetization: "Service fees on bookings", products: ["Flights", "Packages"] },
    payment_risk: { classification: "High", mcc_guess: "5962", mcc_candidates: [{ mcc: "4722", description: "Travel agencies", when: "agency model" }], vertical_flags: ["Domain under 6 months old"], chargeback_risk: "High", rationale: "Phone-sold travel. The domain is less than 6 months old." },
    corepay_fit: { score: 70, verdict: "CONDITIONAL", reasons: [], watchouts: ["New entity, under 6 months since formation"] },
    boardability: { verdict: "CONDITIONAL", rationale: "", conditions: ["10% rolling reserve for 180 days", "Monthly cap $50,000 for 90 days", "Provide Seller of Travel registrations"], routing_note: "MERCHANT: Travel Agent For You\nRESERVE: 10% rolling" },
    outreach: { angle: "", possible_contacts: [] },
    adverse_media: { flags: [{ subject: "travelagentforyou.com", match_basis: "domain", kind: "structural_risk", claim: "Entity and domain are both fewer than 6 months old", severity: "medium", url: "" }], summary: "No third-party adverse record found.", regulatory: "" },
    entity_verification: { found: true, legal_name: "Sheridan Travel Group LLC", registry_id: "", jurisdiction: "us_wy", status: "Active", formation_date: "2025-06-02", officers: ["Registered Agents Inc"], registered_address: "30 N Gould St Ste R, Sheridan, WY 82801", registered_address_type: "unknown", source_url: "https://wyobiz.example/sheridan-travel-group" },
    related_brands: [{ name: "FlyCheapDesk", domain: "flycheapdesk.example", link_basis: "same_phone", evidence: "Same toll-free number 1-888-555-0142", url: "https://search.example/flycheapdesk" }],
    nominee_signals: [],
    principal_screening: [],
    consistency_check: { summary: "", mismatches: [] },
    company_fill: { summary: "Phone-led online travel agency.", industry: "Travel", founded: "2025", app_presence: "", hq: "Sheridan, WY", business_address: "" },
  };
  const searchResults = [
    { url: "https://wyobiz.example/sheridan-travel-group", title: "Sheridan Travel Group LLC — Wyoming filing" },
    { url: "https://search.example/flycheapdesk", title: "FlyCheapDesk contact 1-888-555-0142" },
  ];
  const fetched = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
    fetched.push(u);
    if (u.startsWith("https://rdap.org/domain/travelagentforyou.com")) return new Response(JSON.stringify({ events: [{ eventAction: "registration", eventDate: "2025-06-10T08:00:00Z" }] }), { status: 200 });
    if (u.startsWith("https://tranco-list.eu/api/ranks/domain/travelagentforyou.com")) return new Response(JSON.stringify({ ranks: [] }), { status: 200 });
    if (u.startsWith("https://api.hunter.io/v2/companies/find")) return new Response(JSON.stringify({ data: { name: "Travel Agent For You", twitter: { handle: "travelagent4u" }, facebook: { handle: "travelagentforyou" }, linkedin: { handle: null } } }), { status: 200 });
    if (u.startsWith("https://api.hunter.io")) return new Response(JSON.stringify({ data: { emails: [] } }), { status: 200 });
    if (u.startsWith("https://api.anthropic.com")) {
      const sent = JSON.parse(opts.body).messages[0].content;
      assert.match(sent, /"under_6_months": false/, "the model is given the computed ages");
      return new Response(JSON.stringify({ content: [{ type: "web_search_tool_result", content: searchResults }, { type: "text", text: JSON.stringify(claudeJson) }] }), { status: 200 });
    }
    if (u.startsWith("https://travelagentforyou.com")) {
      const path = new URL(u).pathname;
      if (path === "/") return html(home);
      if (path === "/terms-conditions") return html(page("Terms and Conditions", "Cancellation: you may cancel a booking within 24 hours. Our service fee is non-refundable."));
      if (path === "/privacy-policy") return html("<title>Page not found</title>Not found", 404); // linked in the footer, but dead
      if (path === "/refund-policy") return html(page("Refund Policy", "Refunds follow the airline fare rules."));
      return html("<title>Page not found</title>Not found", 404);
    }
    throw new Error("network disabled in test");
  };
  const { default: app } = await import("./server.js");
  const server = app.listen(0);
  try {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}/api/enrich`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "travelagentforyou.com | volume: 400000 | entity: Sheridan Travel Group LLC | state: WY", region: "US" }),
    });
    const rep = await r.json();
    assert.equal(r.status, 200, JSON.stringify(rep));
    const all = JSON.stringify(rep);

    // 1. policies
    const pd = rep.site_check.policy_detail;
    assert.equal(pd.terms.found, true);
    assert.equal(pd.terms.via, "link");
    assert.equal(pd.privacy.found, false, "linked in the footer but the page does not load");
    assert.equal(rep.site_check.policies.privacy, null);
    assert.equal(pd.refund.found, true);
    assert.equal(pd.refund.via, "path", "found at /refund-policy without a homepage link");
    assert.equal(pd.cancellation.via, "section");
    assert.equal(pd.faq.found, false);
    assert.ok(fetched.includes("https://travelagentforyou.com/faq") && fetched.includes("https://travelagentforyou.com/privacy"));

    // 2. ages
    assert.equal(rep.ages.domain.date, "2025-06-10");
    assert.equal(rep.ages.domain.under_6_months, false);
    assert.equal(rep.ages.entity.under_6_months, false);
    assert.ok(!/(under|less than|fewer than) 6 months/i.test(all.replace(/"under_6_months"/g, "")), "no false age claim survives anywhere in the report");
    assert.ok(rep.guard_adjustments.some((a) => /false age claim/.test(a)));
    assert.match(rep.infrastructure.domain_age, /registered 2025-06-10/);

    // 3. social
    assert.ok(!all.includes("[object Object]"));
    assert.deepEqual(rep.digital_presence.social, ["Twitter/X: @travelagent4u", "Facebook: @travelagentforyou"]);

    // 4. packs + MCC
    assert.deepEqual(rep.vertical_requirements.map((v) => v.id), ["travel_agency"]);
    assert.equal(rep.payment_risk.mcc_guess, "4722");
    assert.ok(!rep.payment_risk.scheme_registration.length, "no 5962 registration line for an agency");

    // 5. reserve
    assert.ok(!rep.boardability.conditions.some((c) => /10%|\$50,000 for 90/.test(c)));
    assert.equal(rep.boardability.draft_suggestions.length, 2);
    assert.ok(rep.boardability.conditions.some((c) => /Seller of Travel/.test(c)), "non-reserve model conditions stay");

    // 6. flags
    const obs = rep.risk_observations.map((o) => o.claim).join(" | ");
    assert.match(obs, /Phone-led selling/);
    assert.match(obs, /30 N Gould St, Sheridan WY is a known registered-agent/);
    assert.match(obs, /1 sister brand linked by owner, address or phone/);
    assert.equal(rep.entity_verification.registered_address_type, "registered_agent");
    assert.ok(rep.consistency.mismatches.some((m) => m.field === "volume_vs_no_traffic"));
    assert.deepEqual(rep.site_check.phone.toll_free_numbers, ["1-888-555-0142"]);

    // 7. Corepay rules
    const rules = Object.fromEntries(rep.corepay_rules.map((x) => [x.id, x.status]));
    assert.deepEqual(rules, { min_volume: "pass", no_hk: "pass", nominee_director: "review", negative_db: "fail" });
    assert.ok(rep.gates.some((g) => g.code === "COREPAY_RULE_NEGATIVE_DB" && g.level === "blocking"), "the sister brand is in the negative database");
    assert.equal(rep.boardability.verdict, "HOLD");

    // 8. traffic
    assert.match(rep.web_intel.similarweb_status, /SIMILARWEB_API_KEY not set/);
    assert.equal(rep.web_intel.unranked, true);
    assert.match(rep.web_intel.traffic_tier, /outside the top 1M/);
    assert.equal(rep._meta.version, "3.2.1");
    console.log("\n--- travelagentforyou conditions ---\n" + rep.boardability.conditions.join("\n") + "\n--- drafts ---\n" + rep.boardability.draft_suggestions.join("\n") + "\n--- observations ---\n" + rep.risk_observations.map((o) => o.claim).join("\n"));
  } finally {
    server.close();
    globalThis.fetch = realFetch;
  }
});
