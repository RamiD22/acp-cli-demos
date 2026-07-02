#!/usr/bin/env node
// Zero-dependency HTTP endpoint scanner for the /xaetha-monetize skill.
// Detects Next.js (app router + pages/api) and Express/Fastify routes using only
// Node built-ins, so it runs in any customer repo without an install step.
//
// Usage:   node scan-endpoints.mjs [repoDir]
// Output:  JSON array on stdout: [{ framework, method, routePath, file, line }]
//   - `file` is relative to repoDir; `routePath` uses :param / :param* for
//     dynamic + catch-all segments.

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.argv[2] ?? process.cwd());

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  "coverage",
  ".vercel",
  ".cache",
  "tmp",
  ".idea",
  ".vscode"
]);

const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/** Recursively collect candidate source files (skips ignored dirs + huge files). */
function walk(dir, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.isDirectory() && !["src"].includes(entry.name)) {
      if (IGNORE_DIRS.has(entry.name)) continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walk(full, acc);
    } else if (entry.isFile() && CODE_EXT.has(path.extname(entry.name))) {
      acc.push(full);
    }
  }
  return acc;
}

function lineOf(content, index) {
  return content.slice(0, index).split("\n").length;
}

/** Convert a Next.js app-router directory chain into a URL path. */
function appRouterPath(fileAbs) {
  const rel = path.relative(ROOT, fileAbs).split(path.sep);
  const appIdx = rel.lastIndexOf("app");
  if (appIdx === -1) return null;
  // Segments between `app/` and the route.* leaf file.
  const segments = rel.slice(appIdx + 1, rel.length - 1);
  const parts = [];
  for (const seg of segments) {
    if (!seg) continue;
    if (seg.startsWith("(") && seg.endsWith(")")) continue; // route group — no URL impact
    if (seg.startsWith("@")) continue; // parallel route slot
    parts.push(dynamicSegment(seg));
  }
  return "/" + parts.join("/");
}

/** [id] -> :id, [...slug] -> :slug*, [[...slug]] -> :slug* */
function dynamicSegment(seg) {
  const catchAll = seg.match(/^\[\[?\.\.\.([^\]]+)\]?\]$/);
  if (catchAll) return `:${catchAll[1]}*`;
  const dynamic = seg.match(/^\[([^\]]+)\]$/);
  if (dynamic) return `:${dynamic[1]}`;
  return seg;
}

/** pages/api/foo/[id].ts -> /api/foo/:id ; .../index.ts -> trailing dir */
function pagesApiPath(fileAbs) {
  const rel = path.relative(ROOT, fileAbs).split(path.sep);
  const pagesIdx = rel.lastIndexOf("pages");
  if (pagesIdx === -1 || rel[pagesIdx + 1] !== "api") return null;
  const segments = rel.slice(pagesIdx + 1); // includes "api"
  const last = segments.pop();
  const base = last.replace(/\.[^.]+$/, "");
  const parts = segments.map(dynamicSegment);
  if (base !== "index") parts.push(dynamicSegment(base));
  return "/" + parts.join("/");
}

const results = [];
const seen = new Set();

function push(entry) {
  const key = `${entry.framework}|${entry.method}|${entry.routePath}|${entry.file}`;
  if (seen.has(key)) return;
  seen.add(key);
  results.push(entry);
}

for (const fileAbs of walk(ROOT)) {
  let content;
  try {
    content = fs.readFileSync(fileAbs, "utf8");
  } catch {
    continue;
  }
  const relFile = path.relative(ROOT, fileAbs);
  const base = path.basename(fileAbs);
  const inApp = relFile.split(path.sep).includes("app");
  const isAppRoute = inApp && /^route\.(ts|tsx|js|jsx)$/.test(base);
  const isPagesApi = /(^|[\\/])pages[\\/]api[\\/]/.test(relFile);

  // 1) Next.js app router route handlers
  if (isAppRoute) {
    const routePath = appRouterPath(fileAbs);
    if (routePath != null) {
      const methodRe = new RegExp(
        `export\\s+(?:async\\s+)?function\\s+(${HTTP_METHODS.join("|")})\\b`,
        "g"
      );
      const constRe = new RegExp(`export\\s+const\\s+(${HTTP_METHODS.join("|")})\\s*=`, "g");
      let m;
      while ((m = methodRe.exec(content))) {
        push({
          framework: "next-app",
          method: m[1],
          routePath,
          file: relFile,
          line: lineOf(content, m.index)
        });
      }
      while ((m = constRe.exec(content))) {
        push({
          framework: "next-app",
          method: m[1],
          routePath,
          file: relFile,
          line: lineOf(content, m.index)
        });
      }
    }
    continue; // never also Express-scan a route file
  }

  // 2) Next.js pages/api (single handler covers all methods)
  if (isPagesApi) {
    const routePath = pagesApiPath(fileAbs);
    if (routePath != null) {
      push({ framework: "next-pages", method: "ANY", routePath, file: relFile, line: 1 });
    }
    continue;
  }

  // 3) Express / Fastify route registrations
  const expressRe =
    /\b(?:app|router|fastify|server|api|route|r)\.(get|post|put|patch|delete|options|head|all)\s*\(\s*(['"`])([^'"`]+)\2/gi;
  let e;
  while ((e = expressRe.exec(content))) {
    const method = e[1].toUpperCase();
    push({
      framework: "express",
      method: method === "ALL" ? "ANY" : method,
      routePath: e[3],
      file: relFile,
      line: lineOf(content, e.index)
    });
  }
}

results.sort(
  (a, b) => a.file.localeCompare(b.file) || a.routePath.localeCompare(b.routePath)
);

process.stdout.write(JSON.stringify(results, null, 2) + "\n");
