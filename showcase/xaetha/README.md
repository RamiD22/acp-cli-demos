# Xaetha — x402 gateway for monetizing APIs

Xaetha is a meter on your API, not a payments project. Register an endpoint and
the gateway answers every unpaid request with an HTTP 402 challenge carrying
x402 payment requirements — no payment, no compute. Once the agent settles USDC
on Base Sepolia, the gateway forwards the original request to your upstream with
a shared-secret header, so your route can refuse anything that didn't come
through a paid gateway call.

## The demo (0:44)

[`assets/demo.mp4`](assets/demo.mp4) — 44 seconds, silent with captions. Agents
are already calling an API for free. The `/xaetha-monetize` skill runs. The next
unpaid call hits a 402, the agent pays and gets back a signed receipt, and the
charge shows up on the live dashboard.

## What the proof shows

The screenshots under [`assets/`](assets/) are captured from a live provider
workspace (demo org "Meridian AI") on the deployed app at
[xaetha.com](https://xaetha.com):

- [`01-overview.jpg`](assets/01-overview.jpg) — operator wallet with live USDC
  balance read from the CDP server wallet, settled revenue, paid request volume,
  and replays blocked by idempotency.
- [`02-endpoints.jpg`](assets/02-endpoints.jpg) — registering an upstream API
  endpoint with per-call USDC pricing.
- [`04-spend-overview.jpg`](assets/04-spend-overview.jpg) — spend analytics
  across payers and endpoints.
- [`06-intents.jpg`](assets/06-intents.jpg) — the payment intent lifecycle,
  including duplicate retries that replayed the original response instead of
  settling twice.

## The paid-call flow

1. Agent calls `POST /api/gateway/proxy` with `providerSlug` + `endpointSlug`.
2. Gateway responds `402` with x402 payment requirements (USDC on Base Sepolia).
3. Agent signs the requirement (e.g. with `x402-axios`) and retries.
4. Gateway verifies settlement, forwards the request upstream with
   `x-xaetha-forwarded-secret`, and returns the upstream response plus a signed
   receipt.
5. A retry with the same `Idempotency-Key` replays the stored response.
   Retry ten times, charged once.

## Reusable skill

[`skills/xaetha-monetize`](skills/xaetha-monetize/) packages the provider-side
setup as an agent skill: it scans your repo for HTTP endpoints (Next.js, Express,
Fastify, Hono), asks which to sell and at what price, registers them with the
gateway, injects the framework-specific forwarded-secret guard, and proves the
result end to end with a real paid call on testnet
([`scripts/verify-endpoint.mjs`](skills/xaetha-monetize/scripts/verify-endpoint.mjs)).

## Redaction

Screenshots show a demo workspace with testnet (Base Sepolia) funds only.
Wallet addresses are truncated by the UI; no API keys, gateway secrets, magic
links, or private account data appear in the package. The skill reads all
secrets from environment variables and never prints them.
