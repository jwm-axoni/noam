import type { Hono } from "hono";

/** A minimal browser cookie jar: name → value, fed from Set-Cookie headers. */
export class CookieJar {
  private jar = new Map<string, string>();
  absorb(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  has(pattern: RegExp): boolean {
    return [...this.jar.keys()].some((k) => pattern.test(k));
  }
  clone(): CookieJar {
    const c = new CookieJar();
    for (const [k, v] of this.jar) c.jar.set(k, v);
    return c;
  }
}

/** True when the response sets a Better Auth session cookie. */
export function setsSession(res: Response): boolean {
  return res.headers.getSetCookie().some((c) => /session_token=[^;]+/.test(c) && !/max-age=0/i.test(c));
}

export interface SsoRun {
  /** The response from GET /start or /initiate (302 to the IdP, or a refusal). */
  begin: Response;
  /** The IdP's redirect back to our callback URL (absolute), if it got that far. */
  callbackUrl?: string;
  /** Our callback's response. */
  callback?: Response;
}

/**
 * Drive a browser through: our start URL → the test IdP's /authorize (real
 * HTTP) → our callback. Stops early and returns what it has if a step does not
 * redirect where the next one expects.
 */
export async function runSso(
  app: Hono,
  origin: string,
  startPath: string,
  jar: CookieJar,
  opts: { mutateCallback?: (url: URL) => void; callbackJar?: CookieJar } = {},
): Promise<SsoRun> {
  const begin = await app.fetch(new Request(`${origin}${startPath}`, { headers: { cookie: jar.header() } }));
  jar.absorb(begin);
  const authorize = begin.headers.get("location");
  if (begin.status !== 302 || !authorize) return { begin };
  const idpRes = await fetch(authorize, { redirect: "manual" });
  const back = idpRes.headers.get("location");
  if (idpRes.status !== 302 || !back) return { begin };
  const url = new URL(back);
  opts.mutateCallback?.(url);
  const cbJar = opts.callbackJar ?? jar;
  const callback = await app.fetch(
    new Request(`${origin}${url.pathname}${url.search}`, { headers: { cookie: cbJar.header() } }),
  );
  cbJar.absorb(callback);
  return { begin, callbackUrl: url.toString(), callback };
}
