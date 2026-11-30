// The one verified mark (the verified lock's picked option A, docs/design/verified-lock/):
// a filled shield with the check cut out of it, drawn in `--verified-ink` (blue in
// light and dark). Every place that says a page is verified or approved draws this,
// never a bare check or a circled check, and never in green.
export const SHIELD_FILLED = (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="verified-shield">
    <path d="M12 2.5l7.5 3.2v6c0 4.8-3.2 8.2-7.5 9.8-4.3-1.6-7.5-5-7.5-9.8v-6z" fill="currentColor" />
    <path
      className="verified-shield-cut"
      d="M8.6 12.1l2.3 2.3 4.6-4.7"
      fill="none"
      stroke="#fff"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
