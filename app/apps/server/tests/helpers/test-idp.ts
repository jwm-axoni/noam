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
  picture?: string;
}

export interface Tamper {
  claims?: Partial<JWTPayload> & Record<string, unknown>;
  /** Sign with a key the JWKS does not publish. */
  foreignKey?: boolean;
  /** Sign HS256 with the client secret as the key (alg confusion). */
  hs256WithClientSecret?: boolean;
}

export interface TestIdpOptions {
  clientId?: string;
  clientSecret?: string;
  /** How the token endpoint authenticates the client. Default "basic". */
  tokenAuth?: "basic" | "post";
  /** Algorithms advertised in discovery. Default ["RS256", "HS256"]. */
  algs?: string[];
  /** Advertise a different `issuer` in discovery than the one served under. */
  discoveryIssuer?: string;
  /** Serve under `/<path>` instead of `/idp` (a second "IdP" on its own issuer). */
  path?: string;
}

export interface TestIdp {
  issuer: string;
  clientId: string;
  clientSecret: string;
  user: IdpUser;
  tamper: Tamper | null;
  /** Last /authorize query, for assertions on nonce/PKCE/login_hint. */
  lastAuthorize: URLSearchParams | null;
  /** How the last token request authenticated: "basic", "post" or null. */
  lastTokenAuth: "basic" | "post" | null;
  close(): Promise<void>;
}

export async function startTestIdp(opts: TestIdpOptions = {}): Promise<TestIdp> {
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
  const prefix = `/${opts.path ?? "idp"}`;
  const tokenAuth = opts.tokenAuth ?? "basic";

  const idp: TestIdp = {
    issuer: `${base}${prefix}`,
    clientId: opts.clientId ?? "noam-test-client",
    clientSecret: opts.clientSecret ?? "test-secret",
    user: { sub: "idp-user-1", email: "alex@example.com", email_verified: true, name: "Alex Sample" },
    tamper: null,
    lastAuthorize: null,
    lastTokenAuth: null,
    close: () => new Promise((r) => server.close(() => r())),
  };

  server.on("request", async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === `${prefix}/.well-known/openid-configuration`) {
        return json(200, {
          issuer: opts.discoveryIssuer ?? idp.issuer,
          authorization_endpoint: `${idp.issuer}/authorize`,
          token_endpoint: `${idp.issuer}/token`,
          jwks_uri: `${idp.issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: opts.algs ?? ["RS256", "HS256"],
          token_endpoint_auth_methods_supported: [tokenAuth === "post" ? "client_secret_post" : "client_secret_basic"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === `${prefix}/jwks`) return json(200, { keys: [jwk] });
      if (url.pathname === `${prefix}/authorize`) {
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
      if (url.pathname === `${prefix}/token` && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const form = new URLSearchParams(raw);
        const basic = Buffer.from(`${idp.clientId}:${idp.clientSecret}`).toString("base64");
        if (tokenAuth === "basic") {
          if (req.headers.authorization !== `Basic ${basic}`) return json(401, { error: "invalid_client" });
          idp.lastTokenAuth = "basic";
        } else {
          // client_secret_post: credentials in the form, and NOT also in a header.
          if (req.headers.authorization || form.get("client_id") !== idp.clientId || form.get("client_secret") !== idp.clientSecret) {
            return json(401, { error: "invalid_client" });
          }
          idp.lastTokenAuth = "post";
        }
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
          .setProtectedHeader(t?.hs256WithClientSecret ? { alg: "HS256" } : { alg: "RS256", kid: "k1" })
          .setIssuer((t?.claims?.iss as string) ?? idp.issuer)
          .setAudience((t?.claims?.aud as string | string[]) ?? idp.clientId)
          .setSubject(entry.user.sub)
          .setIssuedAt((t?.claims?.iat as number) ?? now)
          .setExpirationTime((t?.claims?.exp as number) ?? now + 300);
        const idToken = await jwt.sign(
          t?.hs256WithClientSecret
            ? new TextEncoder().encode(idp.clientSecret)
            : t?.foreignKey
              ? foreign.privateKey
              : privateKey,
        );
        return json(200, { access_token: "at-" + randomBytes(8).toString("hex"), token_type: "Bearer", expires_in: 300, id_token: idToken });
      }
      json(404, { error: "not_found" });
    } catch (e) {
      json(500, { error: String(e) });
    }
  });

  return idp;
}
