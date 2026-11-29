# System health for IT

Picked 2026-11-29: **option B, one System row in Settings with four tabs** (Overview, Problems, Audit
log, Connect monitoring). Mockups: `mock.html`, `optA-*.png`, `optB-*.png`, `optC-*.png`. Built
screenshots: `built-*.png`; side by sides: `sbs-*.png`. Browser proof:
`app/apps/desktop/scripts/web-e2e-system.mjs` (demo seed, whose showcase adds 29 days of samples, a few
grouped problems and a month of admin changes, `server/scripts/demo/systemShowcase.ts`).

## Who sees what

- The row is for workspace owners and admins. A member gets no row and the routes refuse them.
- The Audit log is the workspace's own.
- Overview, Problems and Connect monitoring are the SERVER's, so they also need `serverWide`: a verified
  email listed in `SYSTEM_ADMIN_EMAILS`, or, with that unset, a server that holds exactly one workspace.
  Any other admin sees only the Audit log, with the server's reason above it.

## Parity list

| Mockup item | State |
|---|---|
| A System row in Settings, before Billing | Built. Usage stays where #170 put it (after Managed spaces), so Usage and System are not neighbours as drawn |
| Title, "Server health, problems and admin changes. Admins only.", four tabs | Built |
| Overview: the yellow line in plain words + See problems | Built (red when the server reports real trouble) |
| Overview: Status / CPU / Memory / Storage cards with bars, "full in about N months" | Built. Storage turns amber past the alert percent or under 6 months to full |
| Overview: Status says Healthy while the yellow line names a warning | Built as drawn; "In trouble" only for a crash or storage almost full |
| Overview: CPU and Storage over 30 days, Oct 30 … Today, growth and parts | Built ("files" is the attachments table, "database" the rest) |
| Problems: Last 7 days, All kinds, table of Problem (Crash / Error / Warning pill), Where, Times | Built (Today / 7 / 30 / 90 days) |
| Problems: drawer with times, Where, What it means, Likely fix, For support, Copy for support, Download last 24h log | Built. A problem with no known hint shows Where only |
| Audit log: Last 30 days, Anyone, All areas, Download CSV, When / Who / What changed / Area | Built, plus Load more and a "Kept for N days" line |
| Connect monitoring: Metrics card, address, Create metrics token, Copy address | Built. The token shows once; live tokens are listed by prefix with Revoke |
| Connect monitoring: Server logs card with a JSON line and LOG_LEVEL | Built, plus the server's current level and format |
| Connect monitoring: Alerts, percent + On | Built, plus why an alert would not arrive (no mailer, nobody listed, no storage limit) |
| Connect monitoring: For agents | Built, naming the three MCP tools |
| Phone (390 px) | Built: tabs fit ("Monitoring" for short), cards two across, tables become rows, the drawer is full width |
| Backups | Missing (they live outside the server) |
