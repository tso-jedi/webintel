# Merchant Intel — backend (Deal Desk v3.2.1)

Pulls **real** website/lead data and hands it to the Deal Desk frontend. Vendors and
direct checks supply the facts; Claude supplies the judgment layer (card-acceptance
risk, Corepay/Dispu fit, business model, adverse media). **Deterministic rules in
`checks.js` sit on top of Claude**, so a hard gate can never be talked out of by the model.

| Field group | Source |
|---|---|
| Website status (live / maintenance / password / coming soon / parked / suspended / blocked), platform, **policy pages (fetched, found only if they load)**, phone-led selling, social links, affiliate/MLM + recurring-billing signals | **Direct site check** (homepage, up to 4 internal pages, every policy candidate) |
| Traffic tier, monthly visits, top geographies, channels, global rank | **SimilarWeb** REST API → free **Tranco** / **Cloudflare Radar** rank when SimilarWeb has no visits |
| Corepay rules, registered-agent addresses, ages, negative database | **Deterministic** (`checks.js`, `verticals.js`) |
| Tech-stack signals | **BuiltWith** Domain API v21 (falls back to detected platform) |
| Company enrichment + contacts + social | **Hunter.io** v2 |
| Legal entity: status, formation date, officers | **OpenCorporates** (optional key) → otherwise grounded Claude registry search |
| Domain age, DNS, email provider, SSL | RDAP / WHOIS / DNS / TLS (free) |
| Risk classification, MCC candidates, fit, business model, principal + linked-company screening, consistency check | **Claude + web_search** |

Every source degrades gracefully — a missing key or failed call drops that section, the
rest still returns, and `_meta.sources_used` reports what actually returned data.

## What changed in v3.2.1

Four fixes from the first live scan on v3.2 (travelagentforyou.com, 30 Nov 2026).

1. **JavaScript-rendered sites are reported as unread, not as missing policies.** When the homepage
   answers with almost no text, `site_check.content_readable` is false, every unconfirmed policy shows
   "check by hand", a major `SITE_UNVERIFIED` gate is raised and confidence drops 15. Meta tags, JSON-LD
   and `tel:` links are still read, so a phone number or address in them is picked up. The tool does not
   run a browser; a person still has to open such a site.
2. **Nominee-director rule recognises state names.** "Wyoming" or a US address now counts as a US file,
   not only "WY". An entity with no owner, manager or director on the public record is itself a signal.
3. **Screening gaps are not adverse media.** Only something a third party said or did is folded into
   `adverse_media.flags`. "No owners published" goes to structural observations, and the merchant's own
   entity is no longer screened as a "linked company".
4. **A trade-name filing does not verify the entity.** It is shown as NOT VERIFIED with the filing date,
   and no formation date or entity age is derived from it.

## What changed in v3.2

Eight changes, all from the travelagentforyou.com scan of 30 Nov 2026.

1. **Policy check loads the pages.** Every homepage link (footer included) is a candidate, then the
   usual paths (`/terms`, `/privacy`, `/refund-policy`, `/cancellation`, `/faq` and close variants).
   A policy is **found only if its page loads**: a 404, a redirect to the homepage, a "not found"
   page or a catch-all route does not count. A linked page with no readable text (JavaScript-rendered)
   is shown as "check by hand", not as missing. A cancellation or refund section inside a loaded
   terms page counts and says so. Detail in `site_check.policy_detail`.
2. **Ages are computed, not guessed.** Domain and entity age come from their dates against today
   (`ages`), are given to the model as facts, and any model text claiming "under N months" that the
   dates contradict is removed (`guard_adjustments` records it). "Under 6 months" is only ever
   raised by the tool itself, when true.
3. **Social profiles.** Hunter returns handles as objects for some companies; they were string-templated
   into "[object Object]". Handles are now extracted, merged with social links found on the site, and
   an empty result reads "none found".
4. **Travel agency pack (MCC 4722)** — IATA/ARC or consolidator, Seller of Travel registrations
   (CA, FL, WA, HI, IA), booking-to-travel lead time, phone vs online split, service-fee disclosure.
   The **travel club pack (5962) applies only when membership or club wording is found**; a 5962 guess
   without it is moved to candidates and 4722 becomes the working MCC (a declared MCC is never overridden).
5. **One reserve source.** Reserve and cap come from the vertical guideline only
   (`boardability.reserve_terms`). Anything the model suggests for reserve, cap, holdback or settlement
   delay is taken out of the conditions and listed in `boardability.draft_suggestions`, marked DRAFT.
   Terms from a "Drafted" pack are labelled DRAFT too, not REQUIRED.
6. **New flags.** Claimed volume vs no traffic data (`volume_vs_no_traffic`); phone-led selling
   ("Call us now", toll-free numbers); sister brands on the same owner, address or phone
   (`related_brands`, source-checked); and a known registered-agent address list
   (`REGISTERED_AGENT_ADDRESSES` in `checks.js` — edit it as new ones turn up).
7. **Corepay rules** (`corepay_rules`, numbers in `COREPAY_RULES` in `verticals.js`): $50k/month minimum;
   research-use peptides $250k/month and 6 months of history; adult 3 months of history; no Hong Kong
   merchants; the nominee-director rule for US acquiring; a negative-database check. A failed rule is a
   **blocking** gate (HOLD for a human). Missing data is asked for as a REQUIRED condition — never passed.
8. **Free traffic fallback.** When SimilarWeb returns no visits, the report says why
   (`web_intel.similarweb_status`) and falls back to a Tranco rank (no key) and, if
   `CLOUDFLARE_API_TOKEN` is set, a Cloudflare Radar rank. A rank is popularity, not visits, and is
   labelled that way. "Not in the top 1M" is reported as a finding.

### Negative database

The repo is public, so the declined-merchant list is **not a file in it**. Set one of:

- `NEGATIVE_DB_JSON` — a JSON array pasted into a Render environment variable:
  `[{"name":"Legal Name LLC","aliases":["Brand"],"domains":["brand.com"],"principals":["Jane Roe"],"reason":"…","date":"2026-11"}]`
- `NEGATIVE_DB_URL` (+ optional `NEGATIVE_DB_TOKEN`) — a private URL returning that JSON, or CSV with a
  header row (name, aliases/brands, domains/website, principals, reason, date; lists split by `;`).

Matching is on domain, legal/brand name, a brand name that equals the scanned domain, a principal, and
every sister brand found. Until one is set the report shows the check as **NOT RUN** and adds a
condition to check the sheet by hand. `/api/health` shows whether it is connected and how many records loaded.

New application keys for the top bar / JSON body: `country`, `address`, `months` (months of processing history).

## What changed in v3.1

Seven fixes, all found by the boppythots scan, plus vertical requirement packs.

1. **No application context, no mismatches.** With nothing declared, a declared-vs-observed
   mismatch cannot exist. The model's `declared: "N/A — no application"` rows are demoted to
   watchouts instead of driving gates and conditions.
2. **MCC candidates no longer act like facts.** Only `mcc_guess` (plus a declared `current_mcc`)
   sets the scheme floor and produces a registration flag. Candidates are listed as alternatives;
   a high-brand-risk candidate under a non-HBR primary gets one soft "final MCC not settled" note.
   The model's own wording for the same registration point is de-duplicated.
3. **Structural risk is split from adverse media.** `adverse_media.flags` now holds only
   third-party findings (regulator, court, scheme, press). Observations about the merchant's own
   setup — new entity, missing policies, which gateway it uses — go to the new `risk_observations`.
   A merchant with a clean record no longer shows FLAGS FOUND in red.
4. **Evidence citations survive the name filter.** A source that evidenced the registry record or a
   kept finding is about this merchant by definition, even when its page title never says the name,
   so the registry record is no longer discarded and no longer docks confidence.
5. **Registrar parsing fixed.** `Registrar:` is matched at line start, so "Registrar WHOIS Server:"
   and "Registrar URL:" no longer win; a hostname or REDACTED value is dropped rather than shown.
6. **DNS provider fixed.** NS1 is only reported for nsone.net, not for any generic `ns1.<host>`.
7. **Registered agents are not screened.** Northwest Registered Agent, CSC, LegalZoom and the like
   are service providers, not related parties — excluded from screening and officer cross-checks.

Also: the vertical floor comes from the **declared** business, so a travel-membership file stays
high risk even while its domain still serves a jewelry store; a guideline reserve replaces any
reserve percentage the model invented; and a domain-only scan can no longer report high confidence,
because the tool's main check never ran.

### Vertical requirement packs (`verticals.js`)

Conditions now come from Corepay's own guidelines instead of generic numbers. Each pack carries a
risk floor, reserve/pricing terms, and the documents Underwriting will ask for. They land in the
report as `vertical_requirements`, in the routing note, and in the PDF and CSV.

| Pack | Kind | Source |
|---|---|---|
| Adult content | primary | Corepay guideline |
| AI-generated adult content | overlay on adult | Corepay guideline |
| Research peptides (US) | primary | Corepay guideline |
| Telehealth / online pharmacy (US) | primary | Corepay guideline |
| Travel agency (4722) | primary | Drafted — confirm with Underwriting |
| Travel club / membership (5962) — only with membership/club wording | primary | Drafted — confirm with Underwriting |
| Affiliate / MLM business opportunity | overlay | Drafted — confirm with Underwriting |
| Recurring / negative-option billing | overlay | Drafted — confirm with Underwriting |

Packs marked **Drafted** are assembled from scheme rules and case practice, not from a ratified
Corepay document — the UI labels them so nobody quotes them as policy by accident. **Edit
`verticals.js` to change any pack**; the file is plain data with comments and needs no other change.

Startup extras (guardrail attestation, funding proof, business plan, management CVs) fold in
automatically when there is no processing history to lean on.

The adult-AI pack also carries a prohibition: altering a real person's photo, face or body is a
no-go (internal rule, 4 Sep 2026). Matching content raises a **blocking** `VERTICAL_PROHIBITED`
gate so a human decides, rather than an automatic decline that a false positive could trigger.

## What changed in v3

1. **Application context.** Send what the merchant *declared* (precheck form) and the
   scan compares it with what is *observed*. Risk and MCC are classified on the declared
   business, because that is what will be processed.
2. **Hard gates** (`gates[]`):
   - `SITE_NOT_LIVE` (blocking) → verdict forced to **HOLD**, fit capped at 40.
   - `DECLARED_VS_OBSERVED` (major) → verdict at least **ESCALATE**.
   - `ENTITY_UNVERIFIED`, `SITE_UNVERIFIED`, `NO_JUDGMENT_LAYER` (major) → never PRE-CHECK PASS, fit capped at 65.
   - `DECLINE` from the model is never softened.
3. **Principal and linked-company screening** (`principal_screening[]`), with material
   findings also folded into `adverse_media.flags` so the current UI shows them.
4. **Name-collision filter.** Sources are kept only if they match the domain, legal/DBA
   name, a principal or a linked company (`adverse_media.sources_discarded` counts the
   rest). Flags marked `similar_name_only` are dropped, and any flag URL that did not
   come back from a real web_search result is blanked (`url_verified: false`).
5. **Scheme floors.** Visa high-brand-risk MCCs (5962, 5966, 5967, 7273, 7995, 5122,
   5912; 5993/4816/5816 conditional) raise the risk class and add a registration flag.
   Strong affiliate/MLM signals raise it to at least Medium.
6. **Outreach suppressed** for partner-referred files (`referral_partner`).
7. **Calibrated confidence** (`confidence_detail` = score + reasons) instead of "high
   whenever two vendors answered".
8. **Fixes.** A URL like `https://example.com/` in the top bar was previously used as
   the "domain", which silently broke DNS, RDAP, Hunter and the HTTP check. Vendors are
   only marked as sources when they returned data. 24h report cache. Optional access token.

## Sending application context

**Option A — top bar (works with the current frontend, no UI change):**

```
inspire2shine.com | vertical: Travel Membership | volume: 140000 | ticket: 140 | txns: 1000 | entity: Inspire 2 Shine, LLC | state: FL | principals: Ron and Adriana Sacka | linked: YTB; Vida Divina | referred: Marc Lefebvre
```

Keys (aliases in brackets): `entity` [legal, company], `dba`, `state`, `incorporated`,
`vertical` [goods, services, type], `principals` [owner, ubo], `ticket` [aov],
`volume`, `txns` [transactions, count], `currency`, `processor`, `mcc`,
`history` (yes/no — previously accepted cards), `linked` (prior employers/affiliated
companies, `;`-separated), `referred` [referral, partner, iso], `notes`.

**Option B — JSON body:**

```bash
curl -X POST https://merchant-intel.onrender.com/api/enrich \
  -H 'content-type: application/json' \
  -H 'x-deal-desk-token: <token if DEAL_DESK_TOKEN is set>' \
  -d '{
    "query": "inspire2shine.com",
    "region": "US",
    "refresh": false,
    "application": {
      "legal_name": "Inspire 2 Shine, LLC", "entity_state": "FL", "incorporation_date": "2024-04-04",
      "declared_vertical": "Travel Membership", "avg_ticket": 140, "monthly_volume": 140000, "monthly_txn_count": 1000,
      "principals": ["Ron Sacka", "Adriana Sacka"], "linked_companies": ["YTB", "Vida Divina"],
      "previously_accepted_cards": true, "current_processor": "Maverick", "referral_partner": "Marc Lefebvre"
    }
  }'
```

## New response fields

All v2 fields keep their shape. Added: `site_check`, `application`, `consistency`
(`mismatches[]`), `gates[]`, `entity_verification`, `principal_screening[]`,
`guard_adjustments[]`, `confidence_detail`, `risk_observations[]`, `vertical_requirements[]`,
`payment_risk.mcc_candidates[]`,
`payment_risk.scheme_registration[]`, `adverse_media.sources_discarded`,
`adverse_media.flags_discarded_similar_name`, `outreach.suppressed`, `_meta.version`,
`_meta.cache`. `boardability.verdict` can now also be **`HOLD`**.

Until the frontend has dedicated panels, the key points are folded into fields it
already renders: gates and mismatches lead `boardability.conditions`,
`corepay_fit.watchouts` and the `routing_note` header; the verified entity appears in
`company.founded`; screening findings appear in `adverse_media.flags`.

## Files

| File | What it is |
|---|---|
| `server.js` | HTTP layer, vendor calls, website check, the Claude prompt |
| `checks.js` | Deterministic rules — gates, mismatches, filters, guards. The model cannot override these |
| `verticals.js` | **Corepay's underwriting guidelines as data. Edit this when a guideline changes** |
| `checks.test.js` | 39 tests, including replays of the Inspire 2 Shine, boppythots and travelagentforyou scans |
| `merchant-intel.html` | The Deal Desk front end |

## Setup

```bash
npm install
cp .env.example .env      # paste your keys
npm test                  # unit tests + end-to-end replay (network mocked)
npm start                 # -> http://localhost:3001
curl http://localhost:3001/api/health
```

## Environment

| Var | Required | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Judgment layer |
| `ANTHROPIC_MODEL` | no | default `claude-sonnet-4-6` |
| `SIMILARWEB_API_KEY`, `BUILTWITH_API_KEY`, `HUNTER_API_KEY` | no | skipped if missing |
| `OPENCORPORATES_API_TOKEN` | no | registry lookup; without it Claude searches registries and must cite the record |
| `CLOUDFLARE_API_TOKEN` | no | free token; adds Cloudflare Radar rank beside Tranco |
| `NEGATIVE_DB_JSON` or `NEGATIVE_DB_URL` (+ `NEGATIVE_DB_TOKEN`) | no | declined-merchant list; without it the check shows NOT RUN |
| `DEAL_DESK_TOKEN` | no | if set, `/api/enrich` requires `x-deal-desk-token`. **Only set once the frontend sends it.** |
| `WEB_SEARCH_MAX_USES` | no | default 10 searches per scan |
| `CACHE_TTL_HOURS` | no | default 24; send `"refresh": true` to bypass |
| `SITE_CHECK_USER_AGENT` | no | UA for the website check |
| `ALLOWED_ORIGINS` | no | default `*` |

## Notes

- **Cost per uncached scan:** up to 4 SimilarWeb + 1 BuiltWith + 2 Hunter + 2 OpenCorporates
  + 1 Claude call with up to `WEB_SEARCH_MAX_USES` searches, plus ≤5 page fetches and up to ~25 short policy-page fetches. The free rank lookups run only when SimilarWeb has no visits.
- **SimilarWeb response shapes vary by plan** — adjust `similarweb()` if your envelope differs.
- **Not in flow of funds / no PII storage** — the in-memory cache holds report JSON only
  and is cleared on restart.
