import { useEffect, useId, useRef, useState } from "react";
import type { ApiClient } from "../lib/api";
import { GoogleGlyph } from "../components/GoogleGlyph";
import { Spinner } from "../components/Spinner";
import { landingHref } from "./routes";
import { serverHost } from "../lib/auth/serverChoice";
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
/**
 * The Mac app's half of sign-in (`DesktopWebApp`, picked option B "One screen",
 * `docs/design/mac-signin/`). Its page is not served by the server, so there is
 * no cookie to set: the server's address is the first field of the same card
 * until one is saved, and after that one line ("notes.example.com · Change")
 * at the top. It signs in through the keychain-backed `authManager` and tells
 * the shell to read the session again instead of following the server's
 * landing step.
 */
export interface DesktopSignIn {
  /** The server this Mac app talks to, "" until one is chosen. */
  serverUrl: string;
  /**
   * Check an address answers like a Noam server, then adopt it. Throws a
   * message to show. Resolves `true` when a saved token for that server
   * already signed the app in, so there is nothing left to type.
   */
  connect: (rawAddress: string) => Promise<boolean>;
  signIn: (input: { email: string; password: string }) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  onSignedIn: () => void;
}

export function WebSignIn({
  api,
  next,
  navigate = (url) => window.location.assign(url),
  desktop,
}: {
  api: ApiClient;
  next: string | null;
  navigate?: (url: string) => void;
  desktop?: DesktopSignIn;
}) {
  const fieldId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Fail closed like the desktop: nothing beyond email+password is drawn until
  // the server says it is configured.
  const [methods, setMethods] = useState<{ emailPassword: boolean; google: boolean } | null>(null);
  // The Mac app shows the server field on the card when it has no server, and
  // again after "Change". `connectedDraft` is the text the field last
  // connected with: the server's own methods (Google) are only drawn for it.
  const serverUrl = desktop?.serverUrl ?? "";
  const [editingServer, setEditingServer] = useState(desktop ? !serverUrl : false);
  const [addressDraft, setAddressDraft] = useState(serverUrl);
  const [connectedDraft, setConnectedDraft] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  // The server that was saved when Change was pressed: Keep goes back to it,
  // even after leaving the field already connected another one.
  const [keptServer, setKeptServer] = useState(serverUrl);
  const latestDraft = useRef(addressDraft);
  latestDraft.current = addressDraft;
  const draftConnected = connectedDraft !== null && connectedDraft === addressDraft;
  const methodsFor = !desktop || (serverUrl && (!editingServer || draftConnected)) ? serverUrl || "web" : null;

  useEffect(() => {
    if (methodsFor === null) {
      setMethods(null);
      return;
    }
    let cancelled = false;
    setMethods(null);
    void api.getAuthMethods().then((m) => {
      if (!cancelled) setMethods({ emailPassword: m.emailPassword, google: m.google });
    });
    return () => {
      cancelled = true;
    };
  }, [api, methodsFor]);

  /** Adopt the typed server. `true` = a saved token already signed in. */
  const connectDraft = async (): Promise<boolean> => {
    if (!desktop) return false;
    const draft = addressDraft;
    setServerError(null);
    const signedIn = await desktop.connect(draft);
    // A connect for text the person has since changed is not this field's.
    if (latestDraft.current === draft) setConnectedDraft(draft);
    return signedIn;
  };

  // Leaving the field connects at once, so a server's Google button shows
  // before the person reaches it. A failure waits for Sign in to be shown.
  const connectOnBlur = () => {
    if (!desktop || busy || addressDraft.trim() === "" || draftConnected) return;
    void connectDraft().catch(() => {});
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (desktop) {
        // Always connect the address on screen right before signing in, so a
        // slower connect from an earlier blur can never pick the server.
        if (editingServer) {
          try {
            if (await connectDraft()) return;
          } catch (err) {
            setServerError(err instanceof Error ? err.message : String(err));
            setBusy(false);
            return;
          }
        }
        await desktop.signIn({ email: email.trim(), password });
        desktop.onSignedIn();
        return;
      }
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
      if (desktop) {
        await desktop.signInWithGoogle();
        desktop.onSignedIn();
        return;
      }
      navigate(await api.socialSignInUrl("google", landingHref(next)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const showPassword = methods?.emailPassword ?? true;
  // While the server field is on the card, Google (once that server offers it)
  // goes under the form, so the address stays the first thing to fill in.
  const googleAfterForm = Boolean(desktop && editingServer);
  const googleBlock = methods?.google ? (
    <>
      {googleAfterForm && showPassword && (
        <div className="auth-divider">
          <span>or</span>
        </div>
      )}
      <button type="button" className="oauth-btn google" onClick={() => void google()} disabled={busy}>
        <GoogleGlyph />
        <span>Continue with Google</span>
      </button>
      {!googleAfterForm && showPassword && (
        <div className="auth-divider">
          <span>or</span>
        </div>
      )}
    </>
  ) : null;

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
          <span className="auth-subtitle">
            {desktop && editingServer ? "Your server address, then your work account." : "Use your work account."}
          </span>
        </div>

        {desktop && serverUrl && !editingServer && (
          <div className="web-sign-in-server">
            <span className="web-sign-in-server-dot" aria-hidden="true" />
            <span className="web-sign-in-server-host">{serverHost(serverUrl)}</span>
            <button
              type="button"
              className="linkish"
              aria-label={`Change server (${serverHost(serverUrl)})`}
              onClick={() => {
                setAddressDraft(serverUrl);
                setConnectedDraft(serverUrl);
                setKeptServer(serverUrl);
                setServerError(null);
                setEditingServer(true);
              }}
            >
              Change
            </button>
          </div>
        )}

        {!googleAfterForm && googleBlock}

        {showPassword && (
          <form onSubmit={submit} className="auth-form">
            {desktop && editingServer && (
              <div className="auth-field">
                <label className="auth-label" htmlFor={`${fieldId}-server`}>
                  Server address
                </label>
                <input
                  id={`${fieldId}-server`}
                  value={addressDraft}
                  onChange={(e) => {
                    setAddressDraft(e.target.value);
                    setServerError(null);
                  }}
                  onBlur={connectOnBlur}
                  placeholder="https://notes.example.com"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoFocus
                  aria-invalid={serverError ? true : undefined}
                  aria-describedby={serverError ? `${fieldId}-server-error` : undefined}
                  required
                />
                {serverError && (
                  <div className="auth-error" id={`${fieldId}-server-error`} role="alert">
                    {serverError}
                  </div>
                )}
              </div>
            )}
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
                autoFocus={!(desktop && editingServer)}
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
        {googleAfterForm && googleBlock}
        {error && (
          <div className="auth-error" role="alert">
            {error}
          </div>
        )}
        {desktop && editingServer && keptServer && (
          <p className="auth-server-note">
            <button
              type="button"
              className="linkish"
              // Not while signing in: moving the server then could send the
              // password to one server and file the session under another.
              disabled={busy}
              onClick={() => {
                setAddressDraft(keptServer);
                setServerError(null);
                setEditingServer(false);
                // Reconnecting the kept server is the newest connect, so one
                // still running for the typed address can no longer land, and
                // it undoes one that already did.
                void desktop.connect(keptServer).catch(() => {});
              }}
            >
              Keep {serverHost(keptServer)}
            </button>
          </p>
        )}
        {desktop && editingServer && !draftConnected && (
          <p className="auth-server-note">Google sign-in shows up here once the server says it is on.</p>
        )}
      </main>
    </div>
  );
}
