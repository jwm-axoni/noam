# Retrieval evals

A repeatable measure of how well Noam finds the page that answers a question,
through each way a question reaches retrieval today, so every retrieval change
can show its before and after.

```bash
# from app/apps/server, with Postgres up and migrated (it resets the test DB)
pnpm run eval:retrieval
RETRIEVAL_EVAL_REPORT=/tmp/retrieval.md pnpm run eval:retrieval   # also write the table to a file
```

It also runs in `pnpm test` (about 30 s), with no network.

## What it runs over

`workspace.ts` seeds the demo workspace the way `scripts/demo/seed-demo-org.ts`
does, minus the outside source vault: 15 people, the synthetic Team Journal notes
(400 by default), the whole showcase (handbook, teams, the Sales and company
knowledge bases, approvals, managed HR and Legal spaces, My notes), the search
index and a governance sweep. It adds three fixtures for permission cases the demo
has no page for: a note set to Private, a Private folder shared with two people,
and a service identity scoped to HR.

## What it measures

`gold.ts` holds 51 questions, each naming the page(s) that answer it, the answer
text and, where there is one, the section: exact words, paraphrases, multi-page,
answered by a linked page, and answered only by the approved version. The test
checks each entry against the seeded workspace first.

Each question goes through the real HTTP app as an ordinary member:

| Entry point | Route |
| --- | --- |
| Web | `GET /api/vaults/:id/search` |
| MCP | `POST /api/mcp` `search_notes`, signed in over OAuth |
| Ask | `POST /api/orgs/:orgId/ask`; the sources are what `ask_audit` records as sent |

Reported: recall@5, recall@10, MRR@10, p50 and p95 latency, and for the Ask,
citation precision (cited pages that are gold pages) and citation support (a cited
source's text holds the answer). The Ask's model is a deterministic extractive
reader (`harness.ts`) that sees only the prompt the server built.

## Permission cases

Questions whose only answer is in a page the asker cannot reach: another person's
My notes, a note set to Private, a Private folder, a managed space whose model is
not approved, and a knowledge base draft for a published-only reader. The page must
never be retrieved or cited and its text must never reach a response or a prompt.
Someone who can read the page asks the same question and must find it, so a pass
means the guard held, not that the question missed. These are hard assertions.

## Floors

`FLOORS` in `tests/retrieval-evals.test.ts` is the recorded baseline less 0.05. A
change that lowers retrieval below it fails the test. When a change improves
retrieval, paste the new table into its PR and raise the floors.

## Opt-in

| Variable | Effect |
| --- | --- |
| `RETRIEVAL_EVAL_EMBEDDER=openai` | Index and search with OpenAI embeddings (`OPENAI_API_KEY`, `RETRIEVAL_EVAL_EMBEDDING_MODEL`, default `text-embedding-3-small`) |
| `RETRIEVAL_EVAL_EMBEDDER=<module>` | A module whose default export or `createEmbedder()` gives a `BatchEmbedder` (`embedder.ts`) |
| `RETRIEVAL_EVAL_ASK=anthropic` | The real Ask model (`ASK_ANTHROPIC_API_KEY`, `ASK_MODEL`) for the gold questions |
| `RETRIEVAL_EVAL_DISTRACTORS=<n>` | How many synthetic notes surround the handbook |

With a real embedder or model the floors are not checked; the permission cases
always are. These send the demo workspace's synthetic text to the provider.
