import React from "react";
import ReactDOM from "react-dom/client";

// Design system: fonts (all bundled offline via @fontsource, no runtime CDN)
// + tokens. Radio Canada Big is the whole UI and the note body; JetBrains Mono
// is code. Every weight and italic the typography roles use ships as a real
// face, so the browser never synthesizes bold or slanted chrome or prose.
// The Serenity palette sets its text in Inter (one variable face per slant).
import "@fontsource/radio-canada-big/400.css";
import "@fontsource/radio-canada-big/400-italic.css";
import "@fontsource/radio-canada-big/500.css";
import "@fontsource/radio-canada-big/500-italic.css";
import "@fontsource/radio-canada-big/600.css";
import "@fontsource/radio-canada-big/600-italic.css";
import "@fontsource/radio-canada-big/700.css";
import "@fontsource/radio-canada-big/700-italic.css";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/inter/wght-italic.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/600.css";
import "./styles/tokens.css";
import "./styles/theme-presets.css";
import "./styles/graphite-chrome.css";
import "./styles/serenity-chrome.css";

import { lazy, Suspense } from "react";
import App from "./App";
import { platformKind } from "./lib/platform/current";
import { resolveDesktopShell } from "./lib/desktopShell";
import { initPlatform } from "./lib/platform";
import { initHeadingColor } from "./lib/prefs";
import { initTheme } from "./lib/theme";
import { initGlass } from "./lib/glass";
import { mirrorConsoleToTerminal } from "./lib/devConsole";
import { installNativeMenu } from "./menu/nativeMenu";
import * as perf from "./lib/perf";

// The launch timeline starts here: the first line of our own JS to run.
perf.mark("script");
// Paint the persisted (or system) theme before the first render.
initTheme();
initGlass();
// Heading ink is another first-paint preference: a saved Plain choice should
// not flash the themed palette while React mounts.
initHeadingColor();
// Same deal for the platform flag: it sets the macOS traffic-light inset, and
// applying it after the first paint would visibly shove the sidebar down.
initPlatform();
// Dev builds only: webview console → `tauri dev` terminal, for sync diagnostics.
mirrorConsoleToTerminal();

// A plain browser tab (the server-hosted web build) gets its own shell: the
// desktop `App` is built around a vault folder on disk. Lazy, so the desktop
// never loads it.
const WebApp = lazy(() => import("./web/WebApp").then((m) => ({ default: m.WebApp })));
// The Mac app hosts those same screens instead of the classic app, unless this
// Mac has no server saved (`lib/desktopShell.ts`: the classic app runs locally).
const DesktopWebApp = lazy(() => import("./web/DesktopWebApp").then((m) => ({ default: m.DesktopWebApp })));

async function boot() {
  const shell =
    platformKind() === "web" ? "browser" : (await resolveDesktopShell()) === "web" ? "desktop-web" : "classic";
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      {shell === "classic" ? (
        <App />
      ) : (
        <Suspense fallback={<div className="booting">Loading…</div>}>
          {shell === "browser" ? <WebApp /> : <DesktopWebApp />}
        </Suspense>
      )}
    </React.StrictMode>,
  );
  // Render is synchronous up to the first commit's paint, so this is the cost of
  // parsing + evaluating the bundle plus React's first render (plus, on a Mac
  // with no saved screens choice, one IPC read of the saved server).
  perf.mark("react-mount");
}
void boot();
// The native menu bar (File, Edit, Insert, Format, View …). One async IPC
// call, after the first paint so it never delays it; its items dispatch to
// `menu/menuActions.ts`, which App installs on mount.
void installNativeMenu();
