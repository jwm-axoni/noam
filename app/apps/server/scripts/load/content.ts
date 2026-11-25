// Generic sample content for the load harness. Sized like real team notes:
// frontmatter with tags, a few paragraphs, a task list and wikilinks to other
// notes, so search, backlinks, tags and the graph all have work to do.

export const TEAMS = [
  "Engineering", "Design", "Product", "Sales", "Marketing", "Support",
  "Finance", "People", "Legal", "Operations", "Security", "Data",
  "Infrastructure", "Partnerships", "Customer Success", "Research",
  "Enablement", "Procurement", "Facilities", "Communications",
  "Quality", "Platform", "Mobile", "Analytics",
];

export const TOPICS = [
  "Onboarding checklist", "Quarterly plan", "Incident review", "Release notes",
  "Meeting notes", "Runbook", "Hiring loop", "Pricing proposal", "Roadmap",
  "Retrospective", "Customer interview", "Style guide", "Budget review",
  "Vendor evaluation", "Launch plan", "Process change", "Architecture decision",
  "Weekly update", "Training outline", "Policy draft",
];

const TAGS = ["planning", "draft", "approved", "how-to", "reference", "team", "q3", "q4", "review"];

const SENTENCES = [
  "This page collects what the team agreed and who owns each follow-up.",
  "Keep it short and link out to the details instead of copying them here.",
  "If something here is out of date, fix it in place and mention it in the channel.",
  "The numbers below come from the last review and are refreshed every month.",
  "New joiners should read this before their first planning session.",
  "Decisions are recorded with a date so later readers know what changed.",
  "Questions that are still open sit at the bottom with an owner beside each one.",
  "We revisit this at the start of every quarter and archive what no longer applies.",
];

/** Deterministic pseudo-random from an index, so reruns seed the same vault. */
function pick<T>(list: readonly T[], i: number, salt = 0): T {
  const x = Math.sin(i * 9301 + salt * 49297) * 233280;
  return list[Math.floor((x - Math.floor(x)) * list.length)];
}

export function noteBody(i: number, title: string, titles: readonly string[]): string {
  const tags = [pick(TAGS, i, 1), pick(TAGS, i, 2)].filter((t, k, a) => a.indexOf(t) === k);
  const links = [1, 2, 3].map((k) => titles[(i * 7 + k * 13) % titles.length]).filter((t) => t !== title);
  const paragraphs = Array.from({ length: 3 + (i % 4) }, (_, p) =>
    Array.from({ length: 3 }, (_, s) => pick(SENTENCES, i, p * 3 + s + 3)).join(" "),
  );
  return [
    "---",
    `tags: [${tags.join(", ")}]`,
    `owner: Person ${(i % 97) + 1}`,
    "---",
    "",
    `# ${title}`,
    "",
    ...paragraphs.flatMap((p) => [p, ""]),
    "## Related",
    "",
    ...links.map((l) => `- [[${l}]]`),
    "",
    "## Follow-ups",
    "",
    "- [ ] Confirm the owner for the next review",
    "- [x] Share with the team",
    "",
  ].join("\n");
}
