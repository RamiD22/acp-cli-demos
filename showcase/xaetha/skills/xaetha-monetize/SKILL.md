---
name: xaetha-monetize
version: 1.1.0
description: |
  Scan this repo's HTTP API endpoints (Next.js, Express, Fastify, Hono), pick which
  ones to monetize, and wire them into Xaetha automatically — register each endpoint
  with the gateway and harden the route so only paid calls (forwarded by Xaetha)
  succeed. Also handles re-run drift checks, pausing, and full rollback. Use when
  asked to "monetize my API", "set up Xaetha", "add Xaetha to this codebase",
  "charge for my endpoints", or "put my API behind a paywall".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
  - WebFetch
triggers:
  - monetize my API
  - set up xaetha
  - add xaetha to this codebase
  - put my endpoints behind a paywall
---

# /xaetha-monetize

Turns "drop Xaetha into your API" into one guided flow. Xaetha is a pay-per-call
gateway: agents pay USDC per request before it reaches your code. This skill
**discovers** your endpoints, lets the user **choose + price** which to sell,
**registers** them with Xaetha, and **hardens** the chosen routes so they can only
be reached (and paid) through the gateway.

The skill directory ships:
- `scripts/scan-endpoints.mjs` — zero-dependency endpoint scanner (Next.js app router
  + pages/api, Express, Fastify, Hono)
- `scripts/verify-endpoint.mjs` — live end-to-end verifier (makes a real testnet paid call, checks the guard)
- `references/guards.md` — the exact gateway-secret guards to inject per framework

**Use when**: the user has an HTTP API in this repo and wants agents to pay per call
through Xaetha — first-time setup, adding endpoints, re-pricing, pausing, or removing.

**Don't use when**: the API isn't in this repo (nothing to scan or harden — point the
user at the Xaetha dashboard instead); the user wants payer-side integration (that's
`@xaetha/client` in the calling agent, not this skill); or the framework is outside
the supported set and the user declines manual guard adaptation.

---

## Step 0 — Preconditions & config

Resolve, in order (read from `xaetha.json` in the repo root if it exists, then ask):

1. **Xaetha base URL** — default `https://xaetha.com` (or the user's self-hosted URL).
2. **Provider API key** (`xaetha_sk_…`) — the user mints this in the Xaetha dashboard
   → **Settings → Integration keys → Create key** (shown once). Needed to register endpoints.
3. **Gateway secret** (`xaetha_fwd_…`) — minted in **Settings → Gateway secret →
   Generate** (shown once). Needed to harden routes. Only required if the user wants
   hardening.

If a key/secret is missing, tell the user exactly where to get it and pause. Never
invent or guess these values.

## Step 1 — Scan

```bash
node "$SKILL_DIR/scripts/scan-endpoints.mjs" .
```
(`$SKILL_DIR` = this skill's directory.) Parse the JSON array
(`{ framework, method, routePath, file, line }`) and present a numbered table grouped
by file. `framework` is one of `next-app`, `next-pages`, `express`, `fastify`, `hono` —
labels come from import/require and package.json evidence, so registrar-looking calls
with no framework evidence (`cache.get("key")`) are dropped rather than guessed. If the
array is empty, report that no supported endpoints were found, name the supported
frameworks, and stop. Two known limits to mention when relevant: Express routers
mounted under a prefix (`app.use("/v1", router)`) report the un-prefixed path — confirm
the mounted prefix with the user; Hono `basePath()` is handled automatically.

**If `xaetha.json` already exists, this is a re-run — do the drift check first (see
"Re-runs & drift" below) before offering new endpoints.**

## Step 2 — Select & price (interactive)

Use `AskUserQuestion` to collect, per the user's choices:
- **Which endpoints** to monetize (multi-select from the scan).
- **Price** per endpoint in USDC (default `0.01`; positive, ≤6 decimals).
- **Harden?** per endpoint — "make this Xaetha-only?" Be explicit: a hardened endpoint
  becomes unreachable except through the Xaetha gateway, so any first-party caller must
  also go through Xaetha. Default to hardening (the whole point is to stop free bypass),
  but let the user opt out per endpoint.

## Step 3 — Deployed base URL

Ask for the **public production base URL** of the API (e.g. `https://api.acme.com`).
`targetUrl = deployedBase + routePath`. Note: Xaetha SSRF-rejects private/localhost
targets, so this must be a publicly reachable URL. For dynamic routes (`:param`),
register the concrete base path and let callers drive the sub-path via the gateway's
`path` field.

## Step 4 — Register each endpoint

For each selected endpoint, POST to the registration API with the provider key:

```bash
curl -sS -X POST "$BASE/api/providers/endpoints" \
  -H "Authorization: Bearer $XAETHA_SK" \
  -H "content-type: application/json" \
  -d '{
    "name": "Sentiment API",
    "slug": "sentiment",
    "targetUrl": "https://api.acme.com/v1/sentiment",
    "method": "POST",
    "priceAmount": "0.01"
  }'
```
- `slug`: derive from the path (lowercase, `[a-z0-9-]`), unique per workspace.
- On **`201`**: capture the returned `endpoint` (and the workspace `providerSlug` from
  config) for the output snippets.
- On **`409 ENDPOINT_SLUG_TAKEN`**: it's already registered — offer to update price/target
  via `PATCH /api/providers/endpoints/{id}` (list with `GET /api/providers/endpoints`).
- On **`401`**: the provider key is missing/invalid — re-resolve Step 0.

## Step 5 — Harden the chosen routes

For each endpoint the user marked Xaetha-only, follow `references/guards.md` for the
matching framework:
- **Next.js**: write `lib/xaetha-guard.ts` (once), then insert the
  `assertXaethaCaller(request)` early-return at the top of each selected handler.
- **Express/Fastify**: write the guard middleware/plugin (once), then apply it to each
  selected route.
- **Hono**: write `src/middleware/xaetha-guard.ts` (once), then add `xaethaGuard` as a
  per-route middleware. On Cloudflare Workers/Deno, use the `hono/adapter` env variant
  noted in `guards.md` — `process.env` is empty there.

**Idempotency**: before editing a file, grep it for `assertXaethaCaller` / `xaethaGuard`;
if already present, skip. Preserve the handler's existing body and formatting exactly —
only add the guard.

## Step 6 — Write artifacts

- **`xaetha.json`** (repo root) — the manifest, so re-runs are idempotent. Shape:
  ```json
  {
    "baseUrl": "https://xaetha.com",
    "providerSlug": "acme-ai",
    "endpoints": [
      { "slug": "sentiment", "method": "POST", "routePath": "/v1/sentiment",
        "file": "src/app/api/sentiment/route.ts", "price": "0.01", "hardened": true,
        "lastVerified": { "at": "2026-06-23T12:00:00Z", "status": "passed",
          "intentId": "intent_…", "txHash": "0x…" } }
    ]
  }
  ```
  `lastVerified` (optional) is written by Step 8 so re-runs can skip already-passed
  endpoints unless `--force`. Never write the provider key, gateway secret, or payer
  private key into `xaetha.json`.
- **`.env.example`** — append `XAETHA_GATEWAY_SECRET=` and `XAETHA_BASE_URL=` if absent.
- **`.env`** (only if it already exists) — append the real `XAETHA_GATEWAY_SECRET=<value>`
  if absent. Confirm `.env` is gitignored first.

## Step 7 — Output

Print, per registered endpoint, the agent-facing call snippet (the caller pays through
Xaetha):

```ts
import { pay } from "@xaetha/client";
import { privateKeyToAccount } from "viem/accounts";

const res = await pay({
  baseURL: "<BASE>",
  account: privateKeyToAccount(process.env.AGENT_KEY),
  providerSlug: "<providerSlug>",
  endpointSlug: "<slug>",
  body: { /* … */ },
});
res.data;        // upstream response
res.receiptUrl;  // signed proof of payment
```

## Step 8 — Live verify (prove it actually works)

Don't hand the user a curl and call it done — the whole value is the money path, so
**make the call yourself and show it settling**. Pick one registered endpoint as the
**canary** (prefer a hardened one with a simple/static route and a small body). The skill
ships `scripts/verify-endpoint.mjs`, which runs three checks and prints a verdict:

| Check | Expect | Proves |
|-------|--------|--------|
| **Paid call** through the gateway (`@xaetha/client` `pay()` on base-sepolia) | `200` + receipt `SUCCEEDED` (+ `txHash`) | the real settle-before-serve money path |
| **Direct call, no secret** to the deployed URL | `403` (only when hardened) | the guard blocks free bypass |
| **Unpaid call** through the gateway | `402` with `accepts[]` | the paywall is on |

**First decide: is the API publicly deployed?** The gateway's SSRF guard rejects
localhost/private targets, so a paid call can't reach a not-yet-deployed endpoint. The
script detects this for you and **defers gracefully** (exit 0, not a failure): it prints
the 3 deploy steps and the exact one-command line to run afterward. So if `<deployedBase>`
is localhost/private (or Step 3 was skipped), just run the script — it'll emit the
deferred checklist — and tell the user the verify is pending deploy. This is a pause, not
a dead end.

**If it is deployed, verify now.** The real paid path needs `@xaetha/client` + `viem`
resolvable from the repo and a **funded Base Sepolia** payer key (free testnet USDC —
tell the user to generate a throwaway EOA and fund it from a Base Sepolia USDC faucet).
If those packages aren't installed, offer to add them (`npm i -D @xaetha/client viem`).
Resolve `TEST_PAYER_PRIVATE_KEY` from `process.env` (or ask at verify time) — **never**
write it to `xaetha.json`, never echo it. Then:

```bash
TEST_PAYER_PRIVATE_KEY=0x… node "$SKILL_DIR/scripts/verify-endpoint.mjs" \
  --base "<XAETHA_BASE_URL>" --provider "<providerSlug>" --slug "<slug>" \
  --target "<deployedBase><routePath>" --method "<METHOD>" [--hardened] [--json]
```

Read the verdict and report it. On a fail, give the specific fix the script names:
- **DIRECT returns 200** → the guard isn't wired (re-check Step 5 inserted `assertXaethaCaller`).
- **DIRECT returns 500** → `XAETHA_GATEWAY_SECRET` is unset in the *deployed* env (fail-closed).
- **PAID stays 402** → payment wasn't accepted (wrong network / unfunded key).
- **PAID 200 but upstream 4xx/5xx** → money path works; the handler or `--body` is off — payment still settled.

If the user has no testnet wallet but is pointing at **their own dev gateway**
(`XAETHA_DEV_MODE=true` + `X402_USE_MOCK=true`), pass `--mock` to settle via the
`x-payment: mock_x402_paid` header — this proves routing + guard but skips on-chain
settlement, so label it as such. `--mock` against a hosted/prod gateway just returns 402;
the script says so rather than failing cryptically. Re-running is always safe (`pay()`
replays its idempotency key on in-flight retries; it never double-charges a single call).

Record the outcome in `xaetha.json` so re-runs can skip already-verified endpoints
(see Step 6's `lastVerified` field). Finally, close with a short summary: endpoints
registered, files hardened, env vars added, **verify result (passed / deferred / failed)**,
and the note that the shared-secret guard is the v1 model — rotate the gateway secret
periodically (Settings → Gateway secret → Rotate); HMAC request signing is a planned
future hardening.

---

## Re-runs & drift check

When `xaetha.json` exists, the manifest is a claim about remote state — verify it
before adding anything new:

1. `GET $BASE/api/providers/endpoints` with the provider key.
2. Diff the response against `xaetha.json` per slug and present a drift table:
   - **missing remote** — in the manifest but not registered (deleted from the
     dashboard?) → offer to re-register or drop from the manifest.
   - **price/target/method drift** — dashboard edits win by default; offer to sync
     the manifest, or push the manifest value via
     `PATCH /api/providers/endpoints/{id}` if the user says the manifest is right.
   - **status `PAUSED`** — surface it; the endpoint 402s but won't settle.
   - **unmanaged remote** — registered but not in the manifest → list it, offer to
     adopt it into the manifest (never delete it uninvited).
3. Only then continue to the normal scan for *new* endpoints (skip slugs already
   managed).

## Rollback / unmonetize

When the user asks to pause, remove, or undo (`"stop charging for X"`,
`"unmonetize"`, `"remove xaetha"`), per endpoint and **only after confirming which
ones** (removal is not reversible):

- **Pause (reversible)** — `PATCH $BASE/api/providers/endpoints/{id}` with
  `{"status": "PAUSED"}`. The gateway keeps answering 402 but nothing settles.
  Resume with `{"status": "ACTIVE"}`. Leave the guard in place.
- **Remove (permanent)** — `DELETE $BASE/api/providers/endpoints/{id}` → `204`.
  This hard-deletes the registration. Then, if the route was hardened, offer to
  un-harden: remove the `assertXaethaCaller` / `xaethaGuard` line(s) from the
  handler (grep for them; touch nothing else), and delete the guard file only when
  no other route still imports it. Warn first: once the guard is gone the route is
  publicly callable for free.
- Update `xaetha.json` to match (drop or mark the entry), and remind the user to
  remove `XAETHA_GATEWAY_SECRET` from the deployed env only if **no** hardened
  routes remain.

---

## Guardrails
- Treat the provider key, gateway secret, and `TEST_PAYER_PRIVATE_KEY` as secrets: never
  echo them in full to the terminal, never commit them, never write them to `xaetha.json`.
- Only harden endpoints the user explicitly confirmed — hardening changes who can call
  the route.
- Be idempotent on re-run: skip already-registered endpoints (check `xaetha.json`) and
  never double-insert a guard.
- Don't modify handler logic beyond inserting the guard.
- **Verify on testnet by default.** The live verify always pays on `base-sepolia` (free).
  Never run the paid path on mainnet (`--mainnet`, real USDC) unless the user explicitly
  asks and confirms — the script itself refuses `--mainnet` without `--yes-mainnet`.

## Approval gates (summary)

Every gate above, in one place — never cross these without an explicit user yes:

1. **Which endpoints + prices** (Step 2) — nothing is registered on scan alone.
2. **Hardening, per endpoint** (Step 2/5) — changes who can call the route.
3. **Installing packages** (Step 8) — `@xaetha/client` + `viem` only with consent.
4. **Removal** (Rollback) — `DELETE` is permanent; un-hardening reopens the route free.
5. **Mainnet** — never; testnet-only unless the user double-confirms `--yes-mainnet`.

## Output contract

A completed run ends with a summary containing, in order:
- endpoints registered / updated / skipped (with slugs and prices),
- files hardened (path + guard name) and env vars added,
- the verify verdict per canary — `passed` (intent id + txHash), `deferred`
  (deploy checklist printed), or `failed` (named fix from Step 8's table),
- the agent-facing `pay()` snippet per endpoint,
- the secret-rotation reminder.
A rollback run ends with: endpoints paused/removed, guards removed, manifest state,
and whether the gateway secret is still required.

## Validation checklist

Before declaring the run complete, confirm:
- [ ] `xaetha.json` parses, matches remote state, and contains no secret material.
- [ ] Every hardened file greps for exactly one guard insert (no duplicates).
- [ ] `.env` (if touched) is gitignored; `.env.example` documents the new vars.
- [ ] Verify verdict is recorded in `xaetha.json` (`lastVerified`) when it ran.
- [ ] No secret value was printed anywhere in the transcript.
