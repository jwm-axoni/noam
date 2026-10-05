import assert from "node:assert/strict";
import test from "node:test";
import { noteFromBody, prNumbersFromSubjects, renderNotes, shouldSkip } from "./release-notes.mjs";

test("finds merge and squash PR numbers once, in order", () => {
  assert.deepEqual(
    prNumbersFromSubjects([
      "Merge pull request #32 from jwm-axoni/claude/ask-local-agents",
      "fix(desktop): something",
      "Home screen asks the vault (#29)",
      "Merge pull request #32 from jwm-axoni/claude/ask-local-agents",
      "chore(release): bump to v0.1.67 [skip ci]",
    ]),
    [32, 29],
  );
});

test("prefers a Release notes section, then After:, else null", () => {
  const withSection = "## What does this PR do?\n\nAfter: ignored.\n\n## Release notes\n\n- First line.\n- Second line.\n\n## Checklist\n- [x] tests";
  assert.deepEqual(noteFromBody(withSection), ["First line.", "Second line."]);
  const withAfter = "<!-- marker -->\n## What\n\nBefore: old.\n\nAfter: Ask finds the agents\non your computer.\n\nHow: internals.";
  assert.deepEqual(noteFromBody(withAfter), ["Ask finds the agents on your computer."]);
  assert.deepEqual(noteFromBody("**After:** bold style works."), ["bold style works."]);
  assert.deepEqual(noteFromBody("**After**: bold label works."), ["bold label works."]);
  // A prose line starting with "after" is not the After: paragraph (v0.1.68's notes).
  assert.deepEqual(
    noteFromBody("Wires the home\nscreen right\nafter: the screen loads.\n\nAfter: The real one."),
    ["The real one."],
  );
  assert.equal(noteFromBody("Done.\nafter: nothing here"), null);
  assert.equal(noteFromBody("Just a description."), null);
  assert.equal(noteFromBody(""), null);
});

test("skips opted-out, release plumbing and bump PRs", () => {
  assert.equal(shouldSkip({ title: "x", body: "<!-- release-notes: skip -->", headRef: "a" }), true);
  assert.equal(shouldSkip({ title: "x", body: "", headRef: "claude/release-next-ewrw5y" }), true);
  assert.equal(shouldSkip({ title: "chore(release): bump", body: "", headRef: "a" }), true);
  assert.equal(shouldSkip({ title: "Ask panel", body: "", headRef: "claude/ask" }), false);
});

test("renders bullets, falling back to the title, never commit internals", () => {
  const notes = renderNotes("0.1.67", [
    { title: "Ask: local agents", body: "Before: key only.\n\nAfter: Ask uses Claude Code.\n\nHow: agents.rs", headRef: "claude/a" },
    { title: "Fix the sidebar flicker", body: "", headRef: "claude/b" },
    { title: "Release plumbing", body: "", headRef: "claude/release-next-1" },
  ]);
  assert.equal(notes, "## What's new in v0.1.67\n\n- Ask uses Claude Code.\n- Fix the sidebar flicker\n");
  assert.match(renderNotes("1.0.0", []), /Fixes and small improvements/);
});
