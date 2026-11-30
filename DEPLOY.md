# Deploy the Merchant Intel backend

Goal: get an HTTPS URL you can paste into the tool's **⚙ Backend URL** field.
Pick **one** path below. ~5 minutes either way.

Before you start: put the `backend/` folder in a GitHub repo (it can be the repo root,
or a subfolder — both paths below assume the **backend folder is the repo root**; if it's
a subfolder, set the service's root directory to `backend` in the dashboard).

---

## Option A — Render (uses render.yaml, simplest)

1. Push the backend folder to a GitHub repo.
2. Render dashboard → **New → Blueprint** → connect the repo.
3. Render reads `render.yaml` and proposes the service. Click **Apply**.
4. It asks for the secret env vars — paste your keys:
   - `ANTHROPIC_API_KEY` (required for risk/fit)
   - `SIMILARWEB_API_KEY`, `BUILTWITH_API_KEY`, `HUNTER_API_KEY` (each optional — missing ones are skipped)
5. Deploy finishes → you get a URL like `https://merchant-intel.onrender.com`.
6. Verify: open `https://merchant-intel.onrender.com/api/health` — it lists which keys loaded.
7. In the tool: ⚙ → paste the base URL (`https://merchant-intel.onrender.com`, **no** `/api/health`).

> Free plan note: the service sleeps after ~15 min idle, so the **first** scan after a quiet
> spell takes ~50s to wake. Scans after that are fast. Upgrade to a paid instance to remove the sleep.

---

## Option B — Railway (uses Dockerfile)

1. Push the backend folder to a GitHub repo.
2. Railway → **New Project → Deploy from GitHub repo** → pick it. Railway detects the `Dockerfile`.
3. Project → **Variables** → add: `ANTHROPIC_API_KEY`, `SIMILARWEB_API_KEY`, `BUILTWITH_API_KEY`,
   `HUNTER_API_KEY`, and `ALLOWED_ORIGINS=*`.
4. **Settings → Networking → Generate Domain** → you get `https://<name>.up.railway.app`.
5. Verify `…/api/health`, then paste the base URL into the tool's ⚙ field.

---

## After it's live

- The merchant you're researching always goes in the **top bar**. The **⚙ Backend URL** is set
  **once** to your server and left alone. (Common slip: pasting the merchant's URL into the backend field.)
- Health check `…/api/health` is the quickest way to confirm the server is up and which vendor keys are active.

## Lock it down for real use

`ALLOWED_ORIGINS=*` is fine for testing. Once you settle on where the front end lives
(a hosted URL, or `http://localhost:8080` if you serve the HTML locally), set
`ALLOWED_ORIGINS` to exactly that origin so random sites can't call your server and burn your API quota.

## Cost guard

Each scan = up to 4 SimilarWeb + 1 BuiltWith + 2 Hunter + 1 Claude call. Before a team leans on it,
add a 24h per-domain cache in `server.js` (noted in README) so repeat lookups don't re-bill every vendor.

## Updating an existing deploy to v3

1. In the GitHub repo, **Add file → Upload files** and upload `server.js`, `checks.js`,
   `checks.test.js`, `package.json`, `README.md`, `DEPLOY.md` and `.env.example`. Commit to `main`.
2. Render auto-deploys from `main`. Open `…/api/health` — it should show `"version":"3.0.0"`.
3. Optional, in Render → **Environment**: add `OPENCORPORATES_API_TOKEN`. Add
   `DEAL_DESK_TOKEN` only after the frontend sends the `x-deal-desk-token` header,
   otherwise every scan returns 401.
4. Rollback: Render → Deploys → previous deploy → **Rollback**.

## Updating to v3.1

1. Upload `server.js`, `checks.js`, `verticals.js`, `checks.test.js`, `package.json`,
   `README.md`, `DEPLOY.md` and `merchant-intel.html` to the repo and commit to `main`.
   `verticals.js` is new — without it the service will not start.
2. Render auto-deploys. `…/api/health` should report `"version":"3.1.0"`.
3. Replace your local `merchant-intel.html` with the new one.
4. No environment variables change in this release.

### Changing an underwriting guideline later

Edit `verticals.js` and commit. Each pack has `floor`, `reserve` and `items`, with a `source`
line of either "Corepay guideline" or "Drafted — confirm with Underwriting" that the report
shows beside the pack name. Run `npm test` before pushing if you have Node locally; otherwise
upload and watch the Render deploy log.

## Updating to v3.2

1. In the GitHub repo (`tso-jedi/webintel`), **Add file → Upload files** and upload all nine:
   `server.js`, `checks.js`, `verticals.js`, `checks.test.js`, `package.json`, `render.yaml`,
   `README.md`, `DEPLOY.md`, `merchant-intel.html`. Add `.gitignore` too if you can (it keeps a local
   `negative-db.json` out of the public repo). Commit to `main`. No new files are required to start.
2. Render auto-deploys. `…/api/health` should report `"version":"3.2.0"`, plus two new lines:
   `traffic_fallback` and `negative_db`.
3. Replace your local `merchant-intel.html` with the new one (and republish the shared artifact copy).
4. Optional environment variables, Render → **Environment**:
   - `NEGATIVE_DB_JSON` — the declined-merchants list as a JSON array (format in README). Without it
     every report shows the negative-database check as NOT RUN.
   - `CLOUDFLARE_API_TOKEN` — a free Cloudflare token with Radar read access, for a second rank source.
     Tranco needs no key and works without this.
5. First scan after deploying: check the "Website & traffic intel" card. If "free source" shows a
   lookup failure for Tranco or Cloudflare Radar, send the message — those two calls could not be
   exercised against the live services before release.
6. Rollback: Render → Deploys → previous deploy → **Rollback**.

### Changing a Corepay rule or the registered-agent list

- Thresholds ($50k minimum, peptide and adult history, blocked countries): `COREPAY_RULES` near the
  bottom of `verticals.js`.
- Registered-agent addresses: `REGISTERED_AGENT_ADDRESSES` in `checks.js` — one line per address,
  lower case, abbreviated (`30 n gould st`, city `sheridan`).

## Updating to v3.2.1

Upload `server.js`, `checks.js`, `verticals.js`, `checks.test.js`, `package.json`, `README.md`,
`DEPLOY.md` and `merchant-intel.html`, commit to `main`, and confirm `…/api/health` reports
`"version":"3.2.1"`. Replace your local `merchant-intel.html`. No environment variables change.
Scans are cached for 24 hours: use "Scan again, skip cache" to re-run a domain scanned on v3.2.
