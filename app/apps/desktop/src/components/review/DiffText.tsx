// Renders a suggestion's before/after as word-level struck/inserted text.
// Every segment is a React TEXT child — suggestion content is untrusted (F12).
// The visually hidden "Removed:"/"Added:" prefixes linearize the change for
// screen readers, most of which do not voice <del>/<ins> on their own.

import { useMemo } from "react";
import { diffSegments } from "../../lib/review/diffSegments";
// Its own styles: Ask renders this too, and Ask can load before Review does,
// which left the screen-reader prefixes showing as visible text.
import "./review.css";

export function DiffText({ before, after }: { before: string; after: string }) {
  const segments = useMemo(() => diffSegments(before, after), [before, after]);
  return (
    <span className="review-diff">
      {segments.map((s, i) =>
        s.type === "del" ? (
          <del key={i} className="review-del">
            <span className="review-sr">Removed: </span>
            {s.text}
          </del>
        ) : s.type === "ins" ? (
          <ins key={i} className="review-ins">
            <span className="review-sr">Added: </span>
            {s.text}
          </ins>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </span>
  );
}
