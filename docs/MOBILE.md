# Noam on iPhone

The iPhone app is the same Tauri v2 app built for iOS. The Rust core, the md↔CRDT bridge, sync and the
CodeMirror editor are shared with desktop; only the chrome around the note changes.

## The phone shell

`src/lib/shellMode.ts` decides which shell to draw:

| Mode | When | Layout |
|---|---|---|
| `desktop` | macOS, Windows, Linux, at any window width | the dock (`WorkspaceShell`) |
| `phone-compact` | iPhone, folded iPhone Duo, either half of the Duo's 50/50 Split View (under 700 px wide) | slide-out side panel (Files, Search, workspace switcher, Settings), Ask and ⋯ in the top bar, bottom sheets |
| `phone-regular` | unfolded iPhone Duo, iPad (700 px and up) | sidebar + note, Ask and the note's panels in a right-hand column |

Folding or unfolding is a resize, so the mode is re-derived on every resize. The open note is a live
CRDT doc, so it carries across without a reload.

`components/mobile/MobileShell.tsx` draws the two phone layouts around the same `noteSurface` the desktop
puts in its center column.

## Every panel has a home

`src/lib/mobilePanels.ts` (`MOBILE_PANEL_HOMES`) says where each dock panel lives on the phone. It is a
`Record<PanelType, …>`, so a new panel will not compile until it gets a home, and
`lib/__tests__/mobilePanels.test.ts` pins that every panel is reachable at both widths. Code outside the
shell opens a panel with `requestMobilePanel(type)` instead of dispatching to the dock.

The terminal is the one desktop-only feature: iOS gives apps no shell. The same reason keeps Ask's local
agents (Claude Code, Codex, Pi) off the phone, so Ask uses an API key there.

## Previewing the phone shell on desktop

In the desktop app's devtools console:

```js
localStorage.setItem("noam.dev.shell", "phone"); location.reload();
```

Resize the window under 700 px for the compact layout and over it for the unfolded Duo layout. Remove the
key (or set it to `"desktop"`) to go back.

## Building for iOS

Needs a Mac with Xcode (license accepted, iOS platform downloaded), `xcodegen`, and the Rust targets
`aarch64-apple-ios` and `aarch64-apple-ios-sim`. From `app/apps/desktop`:

```bash
pnpm tauri ios dev                      # runs on a simulator
APPLE_DEVELOPMENT_TEAM=<team id> \
  pnpm tauri ios build --debug          # a signed build for a plugged-in iPhone
```

The Xcode project in `src-tauri/gen/apple` is committed, so don't re-run `tauri ios init` (it would
overwrite it). `project.yml` is the XcodeGen spec and `desktop_iOS/Info.plist` must say the same thing:
regenerating the project rewrites the plist from the spec. The signing team comes only from
`APPLE_DEVELOPMENT_TEAM` and is never committed.

Two things the iOS 27 SDK requires:

- **iOS 15.0 or later.** Xcode 27 rejects a 14.0 deployment target. It is set in `tauri.conf.json`
  (`bundle.iOS.minimumSystemVersion`), `project.yml` and `project.pbxproj`.
- **A scene manifest.** An app built with the iOS 27 SDK and no `UIApplicationSceneManifest` is killed
  at launch. With the manifest present, tao uses its own scene delegate.

If `swift-rs` fails to build under Swift 6.4, its new default SwiftPM build system is the cause. Put a
local `swift` wrapper on `PATH` that adds `--build-system native` to `swift build`. That is a
workaround on the build machine, not something to commit.

Desktop-only crates live under target-gated dependency blocks in `src-tauri/Cargo.toml` (`trash`, the
updater, single-instance). `delete_vault` refuses on mobile because a phone has no trash to recover from,
and iOS has no folder picker, so picking a workspace folder there always lands in the app's `Documents/Noam`.
