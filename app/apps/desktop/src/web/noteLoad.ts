// Load-state decisions for the browser's read-only note. Pure, so the order
// of the provider's callbacks cannot quietly change what the person is told.

export type NoteLoadState = "loading" | "ready" | "no-access" | "error";

/**
 * What a failed `POST /api/sync-token` means: 403/404 is the server saying
 * this person may not read the note; anything else (a network error, a 5xx)
 * is a connection problem.
 */
export function tokenFailureState(error: unknown): "no-access" | "error" {
  const status = (error as { status?: number } | null)?.status;
  return status === 403 || status === 404 ? "no-access" : "error";
}

/**
 * What Hocuspocus's `onAuthenticationFailed` means. When minting the token
 * already failed, the provider connected with an empty token and the server
 * refused it: that refusal is an echo of the mint failure, so the mint's
 * verdict stands (a dropped connection is not "no access"). Otherwise the
 * server refused a real token, which is a genuine access refusal.
 */
export function authFailedState(tokenFailure: "no-access" | "error" | null): "no-access" | "error" {
  return tokenFailure ?? "no-access";
}
