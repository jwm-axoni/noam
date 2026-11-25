import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { SourceError } from "./types.js";

/**
 * Source secrets (an API token) at rest: AES-256-GCM under a key derived with
 * HKDF from SOURCES_SECRET_KEY, falling back to JWT_SECRET. Stored as
 * `v1:<base64(iv | tag | ciphertext)>` in `sources.secret_enc`, a column no
 * route ever selects into a response. Rotating the key makes stored secrets
 * unreadable: the run fails with `secret_unreadable` and an admin re-enters
 * the token (PATCH).
 */

function key(): Buffer {
  const material = process.env.SOURCES_SECRET_KEY || config.jwtSecret;
  return Buffer.from(hkdfSync("sha256", material, "noam-sources", "source-secret-v1", 32));
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}`;
}

export function decryptSecret(stored: string): string {
  try {
    if (!stored.startsWith("v1:")) throw new Error("format");
    const raw = Buffer.from(stored.slice(3), "base64");
    const d = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    throw new SourceError(409, "secret_unreadable", "The stored token cannot be read; enter it again");
  }
}
