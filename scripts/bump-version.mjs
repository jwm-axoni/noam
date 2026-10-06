#!/usr/bin/env node
// Bumps the desktop app version across every version source, which the
// release docs require to stay equal:
//   app/apps/desktop/package.json
//   app/apps/desktop/src-tauri/tauri.conf.json
//   app/apps/desktop/src-tauri/Cargo.toml
//   app/apps/desktop/src-tauri/Cargo.lock  (the `desktop` package entry only)
//   app/apps/desktop/src-tauri/gen/apple/project.yml          (iOS)
//   app/apps/desktop/src-tauri/gen/apple/desktop_iOS/Info.plist (iOS)
// The iOS pair carries CFBundleShortVersionString and CFBundleVersion; both
// must match or regenerating the Xcode project from project.yml rolls the
// plist back, and a stale CFBundleVersion is rejected as a duplicate build.
//
// Usage:
//   node scripts/bump-version.mjs [--bump patch|minor|major] [--to X.Y.Z] [--check]
//
// --check exits 0 when all sources agree, 1 otherwise (no writes).

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "app", "apps", "desktop");
const tauriDir = join(desktop, "src-tauri");
const appleDir = join(tauriDir, "gen", "apple");

const SOURCES = [
  join(desktop, "package.json"),
  join(tauriDir, "tauri.conf.json"),
  join(tauriDir, "Cargo.toml"),
  join(tauriDir, "Cargo.lock"),
  join(appleDir, "project.yml"),
  join(appleDir, "desktop_iOS", "Info.plist"),
];

// Both iOS keys hold the version; YAML may quote the value, the plist puts
// it in the <string> that follows the key.
const IOS_KEYS = ["CFBundleShortVersionString", "CFBundleVersion"];
const yamlKey = (k) => new RegExp(`(^\\s*${k}:\\s*"?)([^"\\s]+)("?\\s*$)`, "m");
const plistKey = (k) =>
  new RegExp(`(<key>${k}</key>\\s*<string>)([^<]+)(</string>)`);
const iosPattern = (file) => (file.endsWith(".yml") ? yamlKey : plistKey);

function readVersion(file) {
  const text = readFileSync(file, "utf8");
  if (file.endsWith(".yml") || file.endsWith(".plist")) {
    // Both keys must agree, or the file reports no single version.
    const found = new Set(
      IOS_KEYS.map((k) => text.match(iosPattern(file)(k))?.[2]),
    );
    return found.size === 1 ? [...found][0] : undefined;
  }
  if (file.endsWith(".json")) {
    return JSON.parse(text).version;
  }
  if (file.endsWith("Cargo.toml")) {
    const m = text.match(/^version\s*=\s*"([^"]+)"/m);
    return m && m[1];
  }
  // Cargo.lock: only the `desktop` package entry.
  const m = text.match(/name\s*=\s*"desktop"\nversion\s*=\s*"([^"]+)"/);
  return m && m[1];
}

function writeVersion(file, version) {
  const text = readFileSync(file, "utf8");
  if (file.endsWith(".yml") || file.endsWith(".plist")) {
    let next = text;
    for (const k of IOS_KEYS) {
      const re = iosPattern(file)(k);
      if (!re.test(next)) throw new Error(`${k} not found in ${file}`);
      next = next.replace(re, `$1${version}$3`);
    }
    writeFileSync(file, next);
    return;
  }
  if (file.endsWith(".json")) {
    // Surgical replacement: re-serializing would reformat arrays and churn
    // the diff. The version key is unique in these files.
    const next = text.replace(
      /("version"\s*:\s*")[^"]+(")/,
      `$1${version}$2`,
    );
    if (next === text) throw new Error(`version key not found in ${file}`);
    writeFileSync(file, next);
    return;
  }
  if (file.endsWith("Cargo.toml")) {
    writeFileSync(
      file,
      text.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`),
    );
    return;
  }
  writeFileSync(
    file,
    text.replace(
      /(name\s*=\s*"desktop"\nversion\s*=\s*")[^"]+(")/,
      `$1${version}$2`,
    ),
  );
}

function bumpSemver(version, kind) {
  const parts = version.split(".").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`Not a semver version: ${version}`);
  }
  const [major, minor, patch] = parts;
  if (kind === "major") return `${major + 1}.0.0`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const versions = new Map(SOURCES.map((f) => [f, readVersion(f)]));
const distinct = new Set(versions.values());

if (args.includes("--check")) {
  for (const [f, v] of versions) console.log(`${v}\t${f}`);
  if (distinct.size !== 1 || distinct.has(undefined)) {
    console.error("Version mismatch across sources.");
    process.exit(1);
  }
  console.log("All version sources agree.");
  process.exit(0);
}

if (distinct.size !== 1 || distinct.has(undefined)) {
  console.error("Refusing to bump: version sources disagree.");
  for (const [f, v] of versions) console.error(`  ${v}\t${f}`);
  process.exit(1);
}

const current = [...distinct][0];
const target = opt("--to", null) || bumpSemver(current, opt("--bump", "patch"));
if (!/^\d+\.\d+\.\d+$/.test(target)) {
  console.error(`Invalid target version: ${target}`);
  process.exit(1);
}

for (const f of SOURCES) writeVersion(f, target);
console.log(`${current} -> ${target}`);
