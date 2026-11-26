# Factory review (picked option B, "Draft as a document")

- `picked-optB.png`: the mockup that was picked.
- `built-desktop-1440.png`, `built-dark-1440.png`, `built-phone-390.png`: the real web build on the demo seed
  (`pnpm run seed:demo:reset`), with "Policy draft" open on a draft that is ready to review.

The demo seed (`scripts/demo/factoryShowcase.ts`) publishes a recipe for each showcase factory, submits six
requests through `submitRequest`, runs them through the real worker and approves or rejects three through
`reviewRequest`, so the page shows To review and Done lists with real traces.

Known gaps against the mockup:

- The draft is the built-in `builtin:assemble` output (source excerpts and links), not model-written prose,
  so it has no footnote markers. A model generator is still refused by the egress check.
- The demo has no In progress or failed request: the preview's own worker would finish a queued one within
  seconds. Submit one from the page to see it.
- No breadcrumb, "Draft written" time or ⋯ menu in the top bar, and the trail has no lines between steps.
