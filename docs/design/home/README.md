# Home (picked option B, "Portal")

- `picked-optB.png`: the mockup that was picked.
- `built-desktop-1440.png`: the real web build on the demo seed (`pnpm run seed:demo:reset`), 1440 px wide.

Link tiles wrap a long label onto a second line instead of cutting it ("Your first w…").

Known gaps against the mockup:

- No "Ask anything about …" bar in the top bar. Ask lives in a note's rail today.
- A factory output's title carries its request id ("Week 47 digest (cbee31f5)", from `review.ts fileStem`),
  and its excerpt is the built-in generator's assembled text, not a written summary.
- No Teams link group: a Home link opens a note or an https URL, not a team list.
- The sidebar has no Archive row or Views section (see `docs/design/sidebar/`).
