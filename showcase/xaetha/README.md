# Xaetha — x402 gateway for monetizing APIs

Xaetha turns any HTTP API into an agent-payable service. A provider registers an
endpoint, and the gateway answers every unpaid request with an HTTP 402 challenge
carrying x402 payment requirements. Once the agent settles USDC on Base Sepolia,
the gateway forwards the original request to the provider's upstream with a
shared-secret header — so the upstream route can refuse anything that didn't come
through a paid gateway call.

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
- [`06-intents.jpg`](assets/06-intents.jpg) — payment intents lifecycle,
  including duplicate retries that replayed the original response instead of
  settling twice.

## The paid-call flow

1. Agent calls `POST /api/gateway/proxy` with `providerSlug` + `endpointSlug`.
2. Gateway responds `402` with x402 payment requirements (USDC on Base Sepolia).
3. Agent signs the requirement (e.g. with `x402-axios`) and retries.
4. Gateway verifies settlement, forwards the request upstream with
   `x-xaetha-forwarded-secret`, and returns the upstream response plus a signed
   receipt.
5. A retry with the same `Idempotency-Key` replays the stored response —
   no double charge.

## Reusable skill

[`skills/xaetha-monetize`](skills/xaetha-monetize/) packages the provider-side
setup as an agent skill: it scans a repo for HTTP endpoints (Next.js, Express,
Fastify), asks the builder which to sell and at what price, registers them with
the gateway, injects the framework-specific forwarded-secret guard, and verifies
the result end to end with a real testnet paid call
([`scripts/verify-endpoint.mjs`](skills/xaetha-monetize/scripts/verify-endpoint.mjs)).

## Redaction

Screenshots show a demo workspace with testnet (Base Sepolia) funds only.
Wallet addresses are truncated by the UI; no API keys, gateway secrets, magic
links, or private account data appear in the package. The skill reads all
secrets from environment variables and never prints them.
