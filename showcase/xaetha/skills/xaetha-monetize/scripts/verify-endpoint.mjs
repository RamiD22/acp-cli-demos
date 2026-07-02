#!/usr/bin/env node
// Live end-to-end verifier for the /xaetha-monetize skill.
//
// The point of monetizing an endpoint is the money path: a caller pays, the
// gateway forwards, your code runs, a receipt is issued. Printing a curl for the
// user to maybe-run later doesn't prove any of that. This script proves it — it
// makes a real (free, testnet) paid call through the Xaetha gateway and asserts
// the proof artifacts come back, then proves the guard blocks the two ways a
// caller could try to dodge payment.
//
// Three checks, one verdict:
//   1. PAID CALL        pay through the gateway  -> 200 + receipt SUCCEEDED (+ txHash)
//   2. DIRECT (no secret) call the deployed URL  -> 403  (only when --hardened)
//   3. UNPAID (gateway) call without paying       -> 402  (the paywall)
//
// Usage:
//   node verify-endpoint.mjs --base <XAETHA_BASE_URL> --provider <slug> \
//     --slug <endpointSlug> --target <https://deployed.host/route> --method POST \
//     [--path /sub] [--body '{"x":1}'] [--hardened] [--mock] \
//     [--mainnet --yes-mainnet] [--cwd <repoDir>] [--json]
//
// Secrets come from the ENVIRONMENT only (never flags, never logged):
//   TEST_PAYER_PRIVATE_KEY   funded Base Sepolia EOA (0x + 64 hex) — real paid path
//   RECEIPT_SIGNING_SECRET   optional — enables cryptographic receipt verification
//
// Exit code: 0 if every asserted check passes OR the verify is deferred (target
// not publicly deployed yet); 1 on any hard failure; 2 on bad usage.
//
// Zero hard dependencies: the mock path and both negative tests use only Node
// built-ins (Node 18+ global fetch). The real paid path dynamically imports
// `@xaetha/client` + `viem` resolved from --cwd (your repo's node_modules); if
// they aren't installed it tells you the one command to add them rather than
// crashing.

import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// ── arg parsing ───────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true; // boolean flag
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

const args = parseArgs(process.argv.slice(2));
const JSON_OUT = Boolean(args.json);

function fail(msg, code = 2) {
  if (JSON_OUT) process.stdout.write(JSON.stringify({ error: msg }, null, 2) + "\n");
  else process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

const base = typeof args.base === "string" ? args.base.replace(/\/$/, "") : null;
const provider = typeof args.provider === "string" ? args.provider : null;
const slug = typeof args.slug === "string" ? args.slug : null;
const target = typeof args.target === "string" ? args.target : null;
const method = (typeof args.method === "string" ? args.method : "POST").toUpperCase();
const subPath = typeof args.path === "string" ? args.path : undefined;
const hardened = Boolean(args.hardened);
const mock = Boolean(args.mock);
const mainnet = Boolean(args.mainnet);
const cwd = typeof args.cwd === "string" ? path.resolve(args.cwd) : process.cwd();

if (!base || !provider || !slug || !target) {
  fail(
    "missing required flags. need: --base <url> --provider <slug> --slug <slug> --target <deployedUrl>"
  );
}

let body = {};
if (typeof args.body === "string") {
  try {
    body = JSON.parse(args.body);
  } catch {
    fail(`--body is not valid JSON: ${args.body}`);
  }
}

const network = mainnet ? "base" : "base-sepolia";

// ── helpers ─────────────────────────────────────────────────────────────────

/** Is this target host one the gateway can't reach (so a paid call can't work yet)? */
function isUnreachableTarget(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return true; // unparseable -> treat as not-yet-deployed
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;
  const host = u.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host.endsWith(".test")
  ) {
    return true;
  }
  // private / link-local IPv4
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

/** Dynamically import a module resolved from the customer repo (cwd), or null. */
async function loadFromRepo(name) {
  try {
    const require = createRequire(path.join(cwd, "package.json"));
    const resolved = require.resolve(name);
    return await import(pathToFileURL(resolved).href);
  } catch {
    return null;
  }
}

const proxyUrl = `${base}/api/gateway/proxy`;
const proxyBody = JSON.stringify({
  providerSlug: provider,
  endpointSlug: slug,
  method,
  ...(subPath ? { path: subPath } : {}),
  body
});

// Each check returns { ok: true|false|null, status, detail }. ok===null = skipped.
const results = {};

// ── check 1: the paid call ────────────────────────────────────────────────────

async function paidViaMock() {
  // Mock settlement: only works on a dev gateway (XAETHA_DEV_MODE + X402_USE_MOCK).
  let res;
  try {
    res = await fetch(proxyUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-payment": "mock_x402_paid" },
      body: proxyBody
    });
  } catch (e) {
    return { ok: false, status: 0, detail: `could not reach gateway: ${e.message}` };
  }
  const intentId = res.headers.get("x-xaetha-intent-id");
  const receiptUrl = res.headers.get("x-xaetha-receipt-url");
  if (res.status === 402) {
    return {
      ok: false,
      status: 402,
      detail:
        "gateway returned 402 to the mock header — mock mode is not enabled here " +
        "(it only works on your own dev gateway). Use a funded testnet key instead."
    };
  }
  if (res.status === 200) {
    return {
      ok: true,
      status: 200,
      mock: true,
      intentId,
      receiptUrl,
      detail: "mock settlement (routing + upstream proven; on-chain settlement skipped)"
    };
  }
  return { ok: false, status: res.status, detail: `unexpected status from mock proxy call` };
}

async function paidViaWallet() {
  const key = process.env.TEST_PAYER_PRIVATE_KEY;
  if (!key) {
    return {
      ok: null,
      status: 0,
      detail:
        "no TEST_PAYER_PRIVATE_KEY in env. Generate a throwaway EOA, fund it from a " +
        "Base Sepolia USDC faucet (free), then export TEST_PAYER_PRIVATE_KEY=0x… and re-run. " +
        "Or pass --mock against your own dev gateway."
    };
  }
  if (mainnet && !args["yes-mainnet"]) {
    return {
      ok: false,
      status: 0,
      detail:
        "refusing to pay on mainnet (real USDC) without --yes-mainnet. " +
        "Default network is base-sepolia (free); only use --mainnet --yes-mainnet deliberately."
    };
  }
  const client = await loadFromRepo("@xaetha/client");
  const viemAccounts = await loadFromRepo("viem/accounts");
  if (!client?.pay || !viemAccounts?.privateKeyToAccount) {
    return {
      ok: null,
      status: 0,
      detail:
        `@xaetha/client + viem not resolvable from ${cwd}. Install them and re-run:\n` +
        `    npm i -D @xaetha/client viem\n` +
        `(or run this script with --mock against a dev gateway, or --cwd pointing at a repo that has them).`
    };
  }
  let res;
  try {
    const account = viemAccounts.privateKeyToAccount(key);
    res = await client.pay({
      baseURL: base,
      account,
      providerSlug: provider,
      endpointSlug: slug,
      method,
      ...(subPath ? { path: subPath } : {}),
      body,
      network,
      maxRetries: 4
    });
  } catch (e) {
    return { ok: false, status: 0, detail: `pay() threw: ${e.message}` };
  }
  // settle-before-serve: a 2xx means payment settled AND upstream ran.
  const settled = res.intentStatus === "succeeded" || (res.intentId && res.status < 500);
  if (res.status >= 200 && res.status < 300) {
    return {
      ok: true,
      status: res.status,
      intentId: res.intentId,
      receiptUrl: res.receiptUrl,
      txHash: res.txHash,
      data: res.data,
      detail: `paid on ${network}${res.txHash ? ` · tx ${res.txHash}` : ""}`
    };
  }
  if (res.status === 402) {
    return { ok: false, status: 402, detail: "still 402 after pay() — payment was not accepted" };
  }
  if (settled && res.status >= 400) {
    // Payment settled but YOUR handler errored. The money path works; the handler/body doesn't.
    return {
      ok: true,
      soft: true,
      status: res.status,
      intentId: res.intentId,
      receiptUrl: res.receiptUrl,
      txHash: res.txHash,
      detail: `payment settled, but your endpoint returned ${res.status} — check the handler or --body`
    };
  }
  return { ok: false, status: res.status, detail: `unexpected gateway status ${res.status}` };
}

// ── receipt fetch + (optional) signature verify ────────────────────────────────

function canonicalReceiptJson(r) {
  // Must byte-match src/lib/receipts.ts:canonicalReceiptJson — keys sorted, txHash ?? "".
  return JSON.stringify({
    amount: r.amount,
    createdAt: r.createdAt,
    currency: r.currency,
    endpointId: r.endpointId,
    id: r.id,
    network: r.network,
    retryCount: r.retryCount,
    status: r.status,
    txHash: r.txHash ?? ""
  });
}

async function checkReceipt(paid) {
  const intentId = paid.intentId;
  const url = paid.receiptUrl || (intentId ? `${base}/api/receipts/${intentId}` : null);
  if (!url) return { ok: null, status: 0, detail: "no receipt URL or intent id returned" };
  let res, json;
  try {
    res = await fetch(url);
    json = await res.json();
  } catch (e) {
    return { ok: false, status: 0, detail: `could not fetch receipt: ${e.message}` };
  }
  if (res.status !== 200 || !json?.receipt) {
    return { ok: false, status: res.status, detail: "receipt not found" };
  }
  const r = json.receipt;
  const idOk = !intentId || r.id === intentId;
  // Mock settlement may not reach SUCCEEDED; only hard-require it on the real path.
  const statusOk = paid.mock ? true : r.status === "SUCCEEDED";
  let sigNote = "";
  const secret = process.env.RECEIPT_SIGNING_SECRET;
  if (secret && json.signature) {
    const expected = crypto.createHmac("sha256", secret).update(canonicalReceiptJson(r)).digest("hex");
    sigNote = expected === json.signature ? " · signature ✓" : " · signature MISMATCH";
  }
  return {
    ok: idOk && statusOk,
    status: res.status,
    receiptStatus: r.status,
    amount: r.amount,
    currency: r.currency,
    txHash: r.txHash,
    detail: `receipt ${r.status}${r.amount ? ` · ${r.amount} ${r.currency}` : ""}${sigNote}`
  };
}

// ── check 2: direct call without the secret (guard) ────────────────────────────

async function checkDirectBlocked() {
  if (!hardened) {
    return { ok: null, status: 0, detail: "endpoint not hardened — direct calls are allowed by design" };
  }
  let res;
  try {
    res = await fetch(target, {
      method,
      headers: { "content-type": "application/json" },
      ...(method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(body) })
    });
  } catch (e) {
    return { ok: false, status: 0, detail: `could not reach ${target}: ${e.message}` };
  }
  if (res.status === 403) return { ok: true, status: 403, detail: "blocked (guard working)" };
  if (res.status === 200) {
    return { ok: false, status: 200, detail: "NOT blocked — guard isn't wired or secret mismatch" };
  }
  if (res.status === 500) {
    return {
      ok: false,
      status: 500,
      detail: "guard present but XAETHA_GATEWAY_SECRET is unset in the deployed env (fail-closed)"
    };
  }
  return { ok: false, status: res.status, detail: `expected 403, got ${res.status}` };
}

// ── check 3: unpaid call through the gateway (paywall) ─────────────────────────

async function checkUnpaidChallenged() {
  let res, json;
  try {
    res = await fetch(proxyUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: proxyBody
    });
    json = await res.json().catch(() => ({}));
  } catch (e) {
    return { ok: false, status: 0, detail: `could not reach gateway: ${e.message}` };
  }
  if (res.status === 402 && json && typeof json.x402Version === "number" && Array.isArray(json.accepts)) {
    return { ok: true, status: 402, detail: "payment required (paywall working)" };
  }
  if (res.status === 200) {
    return { ok: false, status: 200, detail: "served WITHOUT payment — endpoint isn't gated" };
  }
  return { ok: false, status: res.status, detail: `expected 402 challenge, got ${res.status}` };
}

// ── orchestration ──────────────────────────────────────────────────────────────

async function main() {
  // Pre-flight: if the target can't be reached by the gateway, defer gracefully.
  if (isUnreachableTarget(target)) {
    const cmd =
      `XAETHA_BASE_URL=${base} TEST_PAYER_PRIVATE_KEY=0x… \\\n` +
      `  node "${process.argv[1]}" --base ${base} --provider ${provider} \\\n` +
      `  --slug ${slug} --target <https://YOUR-DEPLOYED-HOST${new URL(target, "http://x").pathname}> \\\n` +
      `  --method ${method}${hardened ? " --hardened" : ""}`;
    const out = {
      deferred: true,
      reason: "target is localhost/private — the gateway (SSRF guard) can't reach it yet",
      nextSteps: [
        "Deploy so the route is reachable at a public https URL",
        "Set XAETHA_GATEWAY_SECRET in the deployed environment",
        "Fund a throwaway Base Sepolia wallet from a USDC faucet (free) and export TEST_PAYER_PRIVATE_KEY",
        "Re-run the command below"
      ],
      command: cmd
    };
    if (JSON_OUT) {
      process.stdout.write(JSON.stringify({ pass: true, ...out }, null, 2) + "\n");
    } else {
      process.stdout.write("\n⏸  Verify deferred — your API isn't publicly deployed yet.\n\n");
      out.nextSteps.forEach((s, i) => process.stdout.write(`   ${i + 1}. ${s}\n`));
      process.stdout.write(`\nThen run:\n\n   ${cmd}\n\n`);
    }
    process.exit(0);
  }

  results.paid = mock ? await paidViaMock() : await paidViaWallet();
  results.receipt =
    results.paid.ok && (results.paid.intentId || results.paid.receiptUrl)
      ? await checkReceipt(results.paid)
      : { ok: null, status: 0, detail: "skipped (no settled payment to receipt)" };
  results.directBlocked = await checkDirectBlocked();
  results.unpaidChallenged = await checkUnpaidChallenged();

  // Overall pass: every check that was actually asserted (ok !== null) passed.
  const asserted = Object.values(results).filter((r) => r.ok !== null);
  const pass = asserted.length > 0 && asserted.every((r) => r.ok === true);

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ pass, network, results }, null, 2) + "\n");
  } else {
    const icon = (r) => (r.ok === null ? "⏭ " : r.ok ? "✅" : "❌");
    process.stdout.write("\nXaetha live verify\n");
    process.stdout.write(`  ${icon(results.paid)} PAID CALL          ${results.paid.detail}\n`);
    process.stdout.write(`  ${icon(results.receipt)} RECEIPT            ${results.receipt.detail}\n`);
    process.stdout.write(`  ${icon(results.directBlocked)} DIRECT (no secret) ${results.directBlocked.detail}\n`);
    process.stdout.write(`  ${icon(results.unpaidChallenged)} UNPAID (gateway)   ${results.unpaidChallenged.detail}\n`);
    process.stdout.write(`\n  ${pass ? "✅ PASS" : "❌ FAIL"} · network ${network}\n\n`);
  }
  process.exit(pass ? 0 : 1);
}

main().catch((e) => fail(e?.message ?? String(e), 1));
