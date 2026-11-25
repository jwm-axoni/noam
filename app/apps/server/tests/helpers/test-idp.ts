import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

/**
 * A tiny in-process OpenID Provider for the SSO tests: discovery, JWKS,
 * authorize and token, on 127.0.0.1 with a random free port. No network.
 *
 * `authorize` signs in whoever `user` currently names, with no UI, and redirects
 * straight back with a code. `token` checks client auth, the code, the redirect
 * URI and the PKCE verifier like a real provider, then returns an RS256 ID token.
 * `tamper` lets a test corrupt the NEXT ID token (claims or signing key) to
 * prove the relying party refuses it.
 */
export interface IdpUser {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
}

export interface Tamper {
  claims?: Partial<JWTPayload> & Record<string, unknown>;
  /** Sign with a key the JWKS does not publish. */
  foreignKey?: boolean;
}

export interface TestIdp {
  issuer: string;
  clientId: string;
  clientSecret: string;
  user: IdpUser;
  tamper: Tamper | null;
  /** Last /authorize query, for assertions on nonce/PKCE/login_hint. */
  lastAuthorize: URLSearchParams | null;
  close(): Promise<void>;
}

export async function startTestIdp(opts: { clientId?: string; clientSecret?: string } = {}): Promise<TestIdp> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const foreign = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<
    string,
    { redirectUri: string; challenge: string; nonce: string; user: IdpUser }
  >();

  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const idp: TestIdp = {
    issuer: `${base}/idp`,
    clientId: opts.clientId ?? "noam-test-client",
    clientSecret: opts.clientSecret ?? "test-secret",
    user: { sub: "idp-user-1", email: "alex@example.com", email_verified: true, name: "Alex Sample" },
    tamper: null,
    lastAuthorize: null,
    close: () => new Promise((r) => server.close(() => r())),
  };

  server.on("request", async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/idp/.well-known/openid-configuration") {
        return json(200, {
          issuer: idp.issuer,
          authorization_endpoint: `${idp.issuer}/authorize`,
          token_endpoint: `${idp.issuer}/token`,
          jwks_uri: `${idp.issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/idp/jwks") return json(200, { keys: [jwk] });
      if (url.pathname === "/idp/authorize") {
        const q = url.searchParams;
        idp.lastAuthorize = q;
        if (q.get("client_id") !== idp.clientId || q.get("response_type") !== "code") {
          return json(400, { error: "invalid_request" });
        }
        const code = randomBytes(16).toString("hex");
        codes.set(code, {
          redirectUri: q.get("redirect_uri") ?? "",
          challenge: q.get("code_challenge") ?? "",
          nonce: q.get("nonce") ?? "",
          user: { ...idp.user },
        });
        const back = new URL(q.get("redirect_uri") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", q.get("state") ?? "");
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (url.pathname === "/idp/token" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const form = new URLSearchParams(raw);
        const basic = Buffer.from(`${idp.clientId}:${idp.clientSecret}`).toString("base64");
        if (req.headers.authorization !== `Basic ${basic}`) return json(401, { error: "invalid_client" });
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!entry || entry.redirectUri !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
        const verifier = form.get("code_verifier") ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== entry.challenge) {
          return json(400, { error: "invalid_grant", error_description: "pkce" });
        }
        const now = Math.floor(Date.now() / 1000);
        const t = idp.tamper;
        idp.tamper = null;
        const claims: Record<string, unknown> = {
          ...entry.user,
          nonce: entry.nonce,
          ...(t?.claims ?? {}),
        };
        const jwt = new SignJWT(claims as JWTPayload)
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer((t?.claims?.iss as string) ?? idp.issuer)
          .setAudience((t?.claims?.aud as string | string[]) ?? idp.clientId)
          .setSubject(entry.user.sub)
          .setIssuedAt((t?.claims?.iat as number) ?? now)
          .setExpirationTime((t?.claims?.exp as number) ?? now + 300);
        const idToken = await jwt.sign(t?.foreignKey ? foreign.privateKey : privateKey);
        return json(200, { access_token: "at-" + randomBytes(8).toString("hex"), token_type: "Bearer", expires_in: 300, id_token: idToken });
      }
      json(404, { error: "not_found" });
    } catch (e) {
      json(500, { error: String(e) });
    }
  });

  return idp;
}
