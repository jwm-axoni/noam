import { useEffect, useId, useState } from "react";
import type { ApiClient } from "../lib/api";
import { GoogleGlyph } from "../components/GoogleGlyph";
import { Spinner } from "../components/Spinner";
import { landingHref } from "./routes";
import "../components/auth.css";

/**
 * The browser build's full-page sign-in (mockup A): logo, "Sign in to Noam",
 * the methods this server enables (`GET /api/auth-methods`), then email +
 * password. It is the AuthDialog's sign-in form in a page instead of a modal:
 * the same classes (`auth-dialog`, `auth-form`, `oauth-btn google`,
 * `auth-divider`, `primary auth-submit`, `auth-error`), the same fail-closed
 * method probe, the same Better Auth calls through the shared `ApiClient`.
 *
 * What differs is where a session goes. The desktop keeps a bearer token in
 * the keychain; here Better Auth's sign-in response sets the HttpOnly session
 * cookie, and every method ends in the server's `/app/after-sign-in` landing
 * step, which sends the browser back into the app (`next`, or the last vault).
 * Google uses that same step as its `callbackURL`, which is where a future
 * OIDC/SAML callback will end too.
 */
export function WebSignIn({
  api,
  next,
  navigate = (url) => window.location.assign(url),
}: {
  api: ApiClient;
  next: string | null;
  navigate?: (url: string) => void;
}) {
  const fieldId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Fail closed like the desktop: nothing beyond email+password is drawn until
  // the server says it is configured.
  const [methods, setMethods] = useState<{ emailPassword: boolean; google: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.getAuthMethods().then((m) => {
      if (!cancelled) setMethods({ emailPassword: m.emailPassword, google: m.google });
    });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.signIn({ email: email.trim(), password });
      navigate(landingHref(next));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const google = async () => {
    setError(null);
    try {
      navigate(await api.socialSignInUrl("google", landingHref(next)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const showPassword = methods?.emailPassword ?? true;

  return (
    <div className="web-sign-in">
      <main className="modal auth-dialog web-sign-in-card" aria-labelledby={`${fieldId}-title`}>
        <span className="web-sign-in-logo" aria-hidden="true">
          <span className="wordmark-mark">
            <span className="wordmark-layer wordmark-back" />
            <span className="wordmark-layer wordmark-front" />
          </span>
        </span>
        <div className="auth-title" id={`${fieldId}-title`}>
          Sign in to Noam
          <span className="auth-subtitle">Use your work account.</span>
        </div>

        {methods?.google && (
          <>
            <button type="button" className="oauth-btn google" onClick={() => void google()} disabled={busy}>
              <GoogleGlyph />
              <span>Continue with Google</span>
            </button>
            {showPassword && (
              <div className="auth-divider">
                <span>or</span>
              </div>
            )}
          </>
        )}

        {showPassword && (
          <form onSubmit={submit} className="auth-form">
            <div className="auth-field">
              <label className="auth-label" htmlFor={`${fieldId}-email`}>
                Email
              </label>
              <input
                id={`${fieldId}-email`}
                type="email"
                placeholder="you@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                autoFocus
                required
              />
            </div>
            <div className="auth-field">
              <label className="auth-label" htmlFor={`${fieldId}-password`}>
                Password
              </label>
              <input
                id={`${fieldId}-password`}
                type="password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </div>
            <button
              className={`primary auth-submit${busy ? " is-busy" : ""}`}
              type="submit"
              disabled={busy}
              aria-busy={busy || undefined}
            >
              <span className="async-btn-label">Sign in</span>
              {busy && <Spinner size="xs" tone="on-accent" />}
            </button>
          </form>
        )}
        {error && (
          <div className="auth-error" role="alert">
            {error}
          </div>
        )}
      </main>
    </div>
  );
}
