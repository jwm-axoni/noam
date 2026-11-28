# Mac app sign-in

Picked option **B, "One screen"** (2026-11-28). The server address sits on the
sign-in card on first launch. Once a server is saved it folds into one line with
a Change button.

| Picked mockup | Built |
|---|---|
| `mac-signin-optB-1-one-screen.png` | `built-optB-1-one-screen.png` |
| `mac-signin-optB-2-returning.png` | `built-optB-2-returning.png` |

Built shots come from `app/apps/desktop/scripts/web-e2e-mac-shell.mjs` (a
browser stand-in for the Mac app, so no traffic lights are drawn, and the demo
server has Google sign-in off). The Mac window's minimum width is 720 px, so
there is no phone-width shot.

## Parity

Built as drawn:
- First launch: server address, email and password on one card, server field
  first, one Sign in button, no separate Connect step.
- A bad address is refused in place under the field, and nobody is signed in.
- Later launches: the server is one line (green dot, host, Change) above the
  form, subtitle "Use your work account."
- Google shows above the form once the server says it is on; while the server
  field is open it moves below the form.

Added beyond the drawing:
- "Keep <host>" under the form while Change is open. It folds the field back
  and returns to the server saved before Change, even if leaving the field
  already connected another one.
- The line "Google sign-in shows up here once the server says it is on." stays
  until the typed server has answered.
- If the chosen server already has a saved session, picking it signs straight in.

Different from the drawing:
- The Sign in button keeps the web sign-in's existing style (solid), not the
  soft one drawn, so both sign-in screens match.
- The logo is the app's own mark, not the drawing's placeholder.

Known gap: if a server ever reports email and password sign-in off, the
form (and the server field inside it) is not drawn. No server does that today.
