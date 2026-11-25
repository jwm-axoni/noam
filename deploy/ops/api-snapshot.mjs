// Sign in to a running Noam server and print what one user can see, as stable
// sorted text: their vaults, then every note's path and the sha256 of its
// content as read back over the live sync socket (`/sync`), exactly the way the
// web client loads a note. Used by test-backup-restore.sh to show a restored
// server answers the same as the original.
//
//   node deploy/ops/api-snapshot.mjs <server url> <email> <password>
//
// Resolves yjs and @hocuspocus/provider from the server workspace, so run
// `pnpm install` in app/ first.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const [base, email, password] = process.argv.slice(2);
if (!base || !email || !password) {
  console.error("usage: api-snapshot.mjs <server url> <email> <password>");
  process.exit(2);
}

const serverPkg = fileURLToPath(new URL("../../app/apps/server/package.json", import.meta.url));
const req = createRequire(serverPkg);
const load = (name) => import(pathToFileURL(req.resolve(name)).href);
const Y = await load("yjs");
const { HocuspocusProvider } = await load("@hocuspocus/provider");

async function call(method, path, { token, body } = {}) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: {
      "content-type": "application/json",
      origin: base,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res;
}

async function readContent(token, vaultId, docId) {
  const res = await fetch(new URL("/api/sync-token", base), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ docId }),
  });
  if (res.status === 403) return "no-access";
  if (!res.ok) throw new Error(`sync-token ${docId} -> ${res.status}`);
  const { token: syncToken } = await res.json();
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: new URL("/sync", base).href.replace(/^http/, "ws"),
    name: `vault:${vaultId}/note:${docId}`,
    token: syncToken,
    document: doc,
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`sync timeout for ${docId}`)), 10_000);
      provider.on("synced", () => { clearTimeout(t); resolve(); });
      provider.on("authenticationFailed", ({ reason }) => { clearTimeout(t); reject(new Error(reason)); });
    });
    const text = doc.getText("content").toString();
    return `${text.length}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
  } finally {
    provider.destroy();
  }
}

const signIn = await call("POST", "/api/auth/sign-in/email", { body: { email, password } });
const token = signIn.headers.get("set-auth-token");
if (!token) throw new Error("sign-in returned no bearer token");

const { vaults } = await (await call("GET", "/api/vaults", { token })).json();
let noteCount = 0;
const lines = [];
for (const v of [...vaults].sort((a, b) => a.id.localeCompare(b.id))) {
  lines.push(`vault ${v.id} ${v.name}`);
  const { notes } = await (
    await call("GET", `/api/notes?vaultId=${encodeURIComponent(v.id)}`, { token })
  ).json();
  for (const n of [...notes].sort((a, b) => a.id.localeCompare(b.id))) {
    noteCount++;
    const path = n.relPath ?? n.rel_path;
    lines.push(`note ${n.id} ${path} ${await readContent(token, v.id, n.id)}`);
  }
}
console.log([`${vaults.length} vaults, ${noteCount} notes`, ...lines].join("\n"));
process.exit(0);
