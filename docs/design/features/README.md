# Vault settings → Features (picked option B, "Presets + Advanced table")

- `picked-optB.png`: the mockup that was picked.
- `built-desktop-1440.png`, `built-preview-1440.png`: the real web build on the demo seed
  (`pnpm run seed:demo:reset`), the second with Preview as open.

The demo seed gives each showcase team a built-in preset (HR, Sales and Legal get Simple, IT Standard,
Engineering Power) and two people a personal override, so the preset cards show their groups and the
"2 personal overrides" link has something behind it.

Known gaps against the mockup:

- The settings list has only Features and Governance (plus Your settings). General, Members, Groups &
  departments, Managed spaces, Service identities, Egress allowlist and Billing have no web page yet.
- No "Saved · people see changes on their next launch" note in the top bar, and the info banner has no
  Access / Managed spaces links.
- Preview as draws a short outline of the person's sidebar (section names only), not a full mini app.
