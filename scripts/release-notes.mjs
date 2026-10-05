#!/usr/bin/env node
// Writes the public release notes for a Release run from the pull requests
// merged since the previous tag, instead of from commit messages.
//
// The release lives in the PUBLIC noam-releases repo while this repo is
// private, so the notes must read as product notes: commit subjects leak
// branch names and internals. Each merged PR contributes one bullet, taken in
// this order of preference:
//   1. a `## Release notes` section in its body (anything up to the next heading)
//   2. its `After:` paragraph (the PR convention: "Before: … / After: …")
//   3. its title
// A PR opts out with `<!-- release-notes: skip -->` in its body; release
// plumbing PRs (head branch `*release-next*`) and version bumps are skipped.
//
// Usage (in CI): GH_TOKEN=… GITHUB_REPOSITORY=owner/repo \
//   node scripts/release-notes.mjs --since v0.1.66 --version 0.1.67

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const MAX_BULLET = 600;

/** PR numbers from merge and squash commit subjects, oldest first, no repeats. */
export function prNumbersFromSubjects(subjects) {
  const seen = new Set();
  const out = [];
  for (const s of subjects) {
    const m = /^Merge pull request #(\d+) /.exec(s) ?? /\(#(\d+)\)\s*$/.exec(s);
    if (!m) continue;
    const n = Number(m[1]);
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function clean(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The user-facing sentence(s) for one PR body, or null when it has none. */
export function noteFromBody(body) {
  if (!body) return null;
  const text = body.replace(/\r/g, "");
  const section = /^#{1,6}\s*Release notes\s*$([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im.exec(text);
  if (section) {
    const lines = section[1]
      .replace(/<!--[\s\S]*?-->/g, "")
      .split("\n")
      .map((l) => l.trim().replace(/^[-*]\s+/, ""))
      .filter(Boolean);
    if (lines.length) return lines;
  }
  // Case-sensitive and colon-required: a prose line that merely starts with
  // "after" ("…right\nafter: the home screen…") is not the After: paragraph.
  const after = /^\s*\**After(?::\**|\**:)\s*([\s\S]*?)(?=\n\s*\n|$(?![\s\S]))/m.exec(text);
  if (after) {
    const line = clean(after[1]);
    if (line) return [line];
  }
  return null;
}

export function shouldSkip(pr) {
  if (/<!--\s*release-notes:\s*skip\s*-->/i.test(pr.body ?? "")) return true;
  if (/release-next/i.test(pr.headRef ?? "")) return true;
  if (/^chore\(release\)/i.test(pr.title ?? "")) return true;
  return false;
}

function cap(s) {
  return s.length <= MAX_BULLET ? s : `${s.slice(0, MAX_BULLET - 1).trimEnd()}…`;
}

/** The release body for `version` from PR records ({title, body, headRef}). */
export function renderNotes(version, prs) {
  const bullets = [];
  for (const pr of prs) {
    if (shouldSkip(pr)) continue;
    const lines = noteFromBody(pr.body) ?? [clean(pr.title ?? "")].filter(Boolean);
    for (const l of lines) bullets.push(`- ${cap(l)}`);
  }
  const body = bullets.length ? bullets.join("\n") : "- Fixes and small improvements.";
  return `## What's new in v${version}\n\n${body}\n`;
}

async function fetchPr(repo, n, token) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${n}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
  });
  if (!res.ok) return null;
  const pr = await res.json();
  return { title: pr.title, body: pr.body ?? "", headRef: pr.head?.ref ?? "" };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const version = arg("--version");
  const since = arg("--since");
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!version || !repo || !token) {
    console.error("usage: GH_TOKEN=… GITHUB_REPOSITORY=owner/repo release-notes.mjs --version X.Y.Z [--since TAG]");
    process.exit(2);
  }
  const range = since ? [`${since}..HEAD`] : ["-200", "HEAD"];
  const subjects = execFileSync("git", ["log", "--reverse", "--format=%s", ...range], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const prs = [];
  for (const n of prNumbersFromSubjects(subjects)) {
    const pr = await fetchPr(repo, n, token);
    if (pr) prs.push(pr);
  }
  process.stdout.write(renderNotes(version, prs));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
