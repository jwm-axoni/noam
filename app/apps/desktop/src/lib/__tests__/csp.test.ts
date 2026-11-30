import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The installed app's webview CSP is what keeps desktop-to-server traffic
// encrypted: every server call is a webview `fetch` / WebSocket (`lib/api.ts`),
// so `connect-src` decides which schemes can leave the app. It must allow
// `https:` and `wss:` anywhere (every user self-hosts, the host is not known at
// build time) and plain `http:` / `ws:` ONLY to loopback. This pins it, so a
// later "fix" for a LAN server cannot open plain http to the network quietly.
// `authManager.setServerUrl` refuses the same addresses in code
// (`serverChoice.ts insecureServerProblem`).

const root = fileURLToPath(new URL("../../../src-tauri/", import.meta.url));

function directives(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) out.set(name, sources);
  }
  return out;
}

function confCsp(file: string): string | undefined {
  const conf = JSON.parse(readFileSync(root + file, "utf8"));
  return conf?.app?.security?.csp;
}

const LOOPBACK = /^(?:http|ws):\/\/(?:localhost|127\.0\.0\.1):\*$/;

describe("desktop CSP: encrypted transport off loopback", () => {
  const csp = confCsp("tauri.conf.json");

  it("exists", () => {
    expect(typeof csp).toBe("string");
  });

  it("connect-src allows https/wss, and plain http/ws only on loopback", () => {
    const src = directives(csp!).get("connect-src") ?? [];
    expect(src).toContain("https:");
    expect(src).toContain("wss:");
    for (const s of src) {
      expect(s).not.toBe("*");
      expect(s).not.toBe("http:");
      expect(s).not.toBe("ws:");
      if (/^(?:http|ws):\/\//.test(s)) {
        // The Tauri IPC / asset origins are local pseudo-hosts, not network.
        if (s === "http://ipc.localhost") continue;
        expect(s, `plain ${s} in connect-src`).toMatch(LOOPBACK);
      }
    }
  });

  it("the staging build does not loosen it", () => {
    expect(confCsp("tauri.staging.conf.json")).toBeUndefined();
  });

  it("no default-src fallback lets plain http in either", () => {
    const def = directives(csp!).get("default-src") ?? [];
    expect(def).not.toContain("http:");
    expect(def).not.toContain("*");
  });
});
