# Gateway-secret guards (reference snippets)

These are the exact guards the skill writes into a customer's repo when an endpoint
is chosen to be **Xaetha-only** (hardened). They reject any request that did not
arrive through the Xaetha gateway — the gateway attaches
`x-xaetha-forwarded-secret` (equal to the provider's gateway secret) on every paid
call, and direct/unpaid callers don't have it.

The customer stores the same secret as `XAETHA_GATEWAY_SECRET` in their app env.
All guards **fail closed**: if `XAETHA_GATEWAY_SECRET` is unset, the route returns
500 rather than silently serving for free.

> ⚠️ Hardening makes the route reachable **only** through Xaetha. Any first-party
> client (your own frontend, internal jobs) that called it directly must now go
> through the gateway too. Only harden endpoints the user explicitly confirms.

---

## Next.js (app router) — `lib/xaetha-guard.ts`

Write this file once:

```ts
import { NextRequest, NextResponse } from "next/server";

/**
 * Reject any request that did not arrive through the Xaetha gateway. Returns a
 * 403 response to return early, or null to continue. Set XAETHA_GATEWAY_SECRET
 * to the gateway secret from your Xaetha dashboard (Settings → Gateway secret).
 */
export function assertXaethaCaller(request: NextRequest): NextResponse | null {
  const expected = process.env.XAETHA_GATEWAY_SECRET;
  if (!expected) {
    return NextResponse.json(
      { error: "XAETHA_GATEWAY_SECRET not configured" },
      { status: 500 }
    );
  }
  const provided = request.headers.get("x-xaetha-forwarded-secret") ?? "";
  if (!constantTimeEqual(provided, expected)) {
    return NextResponse.json({ error: "Payment required via Xaetha" }, { status: 403 });
  }
  return null;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
```

Then insert at the **top of each hardened handler** (after imports, add the import
of `assertXaethaCaller` from the correct relative path):

```ts
export async function POST(request: NextRequest) {
  const denied = assertXaethaCaller(request);
  if (denied) return denied;
  // …existing handler body unchanged…
}
```

Idempotency: before inserting, grep the file for `assertXaethaCaller` — if present,
skip it.

---

## Express — `middleware/xaetha-guard.js`

```js
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/** Express middleware: only allow calls forwarded by the Xaetha gateway. */
function xaethaGuard(req, res, next) {
  const expected = process.env.XAETHA_GATEWAY_SECRET;
  if (!expected) {
    return res.status(500).json({ error: "XAETHA_GATEWAY_SECRET not configured" });
  }
  const provided = req.get("x-xaetha-forwarded-secret") || "";
  if (!constantTimeEqual(provided, expected)) {
    return res.status(403).json({ error: "Payment required via Xaetha" });
  }
  next();
}

module.exports = { xaethaGuard };
```

Apply it to each hardened route as a per-route middleware:

```js
const { xaethaGuard } = require("./middleware/xaetha-guard");

app.post("/v1/sentiment", xaethaGuard, sentimentHandler);
```

(For ESM repos, write `xaetha-guard.mjs` with `export { xaethaGuard }` and adjust
the import.)

---

## Fastify — `plugins/xaetha-guard.js`

```js
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function xaethaGuard(request, reply) {
  const expected = process.env.XAETHA_GATEWAY_SECRET;
  if (!expected) {
    return reply.code(500).send({ error: "XAETHA_GATEWAY_SECRET not configured" });
  }
  const provided = request.headers["x-xaetha-forwarded-secret"] || "";
  if (!constantTimeEqual(provided, expected)) {
    return reply.code(403).send({ error: "Payment required via Xaetha" });
  }
}

module.exports = { xaethaGuard };
```

Apply via `preHandler`:

```js
fastify.post("/v1/sentiment", { preHandler: xaethaGuard }, sentimentHandler);
```

---

## Hono — `src/middleware/xaetha-guard.ts`

```ts
import { createMiddleware } from "hono/factory";

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/** Hono middleware: only allow calls forwarded by the Xaetha gateway. */
export const xaethaGuard = createMiddleware(async (c, next) => {
  const expected = process.env.XAETHA_GATEWAY_SECRET;
  if (!expected) {
    return c.json({ error: "XAETHA_GATEWAY_SECRET not configured" }, 500);
  }
  const provided = c.req.header("x-xaetha-forwarded-secret") ?? "";
  if (!constantTimeEqual(provided, expected)) {
    return c.json({ error: "Payment required via Xaetha" }, 403);
  }
  await next();
});
```

Apply it per route:

```ts
import { xaethaGuard } from "./middleware/xaetha-guard";

app.post("/v1/sentiment", xaethaGuard, sentimentHandler);
```

> **Cloudflare Workers / Deno:** `process.env` is not populated there. Use Hono's
> env adapter instead: `import { env } from "hono/adapter"` and read
> `env<{ XAETHA_GATEWAY_SECRET: string }>(c).XAETHA_GATEWAY_SECRET` inside the
> middleware (which then needs `c` at read time — keep the fail-closed 500 branch).

---

## Verifying the guard

Once the guard is deployed, you can see it working by observing two responses — this is
exactly what Step 8's `scripts/verify-endpoint.mjs` automates:

- **A direct call (no `x-xaetha-forwarded-secret`) returns `403`.** The route refused a
  request that didn't come through Xaetha. This is the proof the guard is wired.
- **A paid call through the gateway returns `200`.** The gateway attached the secret on
  the forwarded request, the guard let it through, and your handler ran.

Two failure signatures to recognize:

- **Direct call returns `200`** → the guard isn't actually running on that route (the
  `assertXaethaCaller` / `xaethaGuard` insert didn't land, or it's on the wrong handler).
- **Direct call returns `500`** → the guard is running but `XAETHA_GATEWAY_SECRET` is
  unset in the *deployed* environment. The guards fail closed on purpose: an unconfigured
  secret returns 500 rather than silently serving for free. Set the env var and redeploy.

No secret value is ever printed during verification — the script reads it from the
environment and only reports HTTP status codes, the intent id, and the txHash.
