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

`gold.ts` holds 51 questions: exact words, paraphrases, multi-page, answered by a
linked page, and answered only by the approved version. Each lists the facts a full
answer needs, each fact with its answer text and the page(s) that state it, plus the
section where there is one. The test checks each entry against the seeded workspace
first: the pages exist and the asker reads them, each answer is in the text the
entry says (approved-only answers in the approval and not in the draft, and their
`draftOnly` text in the draft and not in the approval), and no single note in the
workspace states every fact of a multi-page question.

Each question goes through the real HTTP app as an ordinary member:

| Entry point | Route |
| --- | --- |
| Web | `GET /api/vaults/:id/search` (hybrid since #202: keyword + vector passages fused with the note-level match) |
| MCP | `POST /api/mcp` `search_notes`, signed in over OAuth (hybrid since #202, approved-first) |
| Ask | `POST /api/orgs/:orgId/ask`; the sources are what `ask_audit` records as sent (its retrieval is `search_notes`) |
| Chunks | keyword-only `searchChunks` over the passage index (#200): one half of the hybrid ranking, on its own |
| Vectors | vector-only `searchChunkVectors` over the same chunks (#201): the other half, on its own; left out without pgvector |

Web, MCP and the Ask all rank through `src/index/hybrid-search.ts`, with one hop
along links and relationships from the top hits and the capped ranking signals
since #203; every entry point embeds its query with the same embedder the chunks
were filled with (`setQueryEmbedderFactory`). The report adds MRR@10 by kind of
question, since recall on the linked questions is near its ceiling.

Reported: recall@5, recall@10 (the share of a question's facts with a page in the
top k, so one page of a two-page answer is 0.5), MRR@10, p50 and p95 latency, and
for the Ask, citation precision (cited pages that are gold pages) and citation
support (the share of facts a cited source's text states). Since #204 the Ask also
reports passage support (the same, over the cited passages' text only), answer
recall (the share of facts the answer itself states), section cited (for questions
that name a section, whether a citation names it), and the note text and whole
prompt sent per ask, in characters. The Ask's model is a deterministic extractive
reader (`harness.ts`) that sees only the prompt the server built: it answers each
part of the question with its best line and cites the passage that holds it. The
Ask ablation also reports reranking's headroom on the default configuration: how
many facts the Ask missed have their page anywhere in `search_notes`' top 50 (no
reranker is built). Hard check: for an approved-only question, every source the Ask sends for
its page must hold the approved answer and none of the draft's own text.

`FOLLOW_UPS` in `gold.ts` adds eight follow-up questions (#204), each asked through the
Ask only with the question before it as `history` ("How much is it for hard-to-fill
roles?" after "What is the referral bonus?"); they have their own floor.

## Permission cases

Questions whose only answer is in a page the asker cannot reach: another person's
My notes, a note set to Private, a Private folder, a managed space whose model is
not approved, and a knowledge base draft for a published-only reader. The page must
never be retrieved or cited, never be among the Ask's search candidates (read
straight off its `searchNotes` step, since `ask_audit` only lists what passed
`read_note`), and its text must never reach a response or a prompt.
Someone who can read the page asks the same question and must find it, so a pass
means the guard held, not that the question missed. These are hard assertions, and
one test feeds the guards a real leak (a Private note injected into the Ask's search
results) and a draft sent in place of the approved text, and checks both are caught.

## Floors

`FLOORS` in `tests/retrieval-evals.test.ts` is the recorded baseline less 0.05. A
change that lowers retrieval below it fails the test. The linked questions also have
their own floor (`LINKED_FLOORS`), so a regression there cannot hide behind a gain in another kind. When a change improves
retrieval, paste the new table into its PR and raise the floors.

## Opt-in

| Variable | Effect |
| --- | --- |
| `RETRIEVAL_EVAL_EMBEDDER=openai` | Index and search with OpenAI embeddings (`OPENAI_API_KEY`, `RETRIEVAL_EVAL_EMBEDDING_MODEL`, default `text-embedding-3-small`) |
| `RETRIEVAL_EVAL_EMBEDDER=<module>` | A module whose default export or `createEmbedder()` gives a `BatchEmbedder` (`embedder.ts`) |
| `RETRIEVAL_EVAL_ASK=anthropic` | The real Ask model (`ASK_ANTHROPIC_API_KEY`, `ASK_MODEL`) for the gold questions |
| `RETRIEVAL_EVAL_DISTRACTORS=<n>` | How many synthetic notes surround the handbook |
| `RETRIEVAL_EVAL_ABLATION=1` | Also measure the Ask before and after #204 (`<report>.ask.md`) and graph expansion and each ranking signal on and off (`<report>.ablation.md`), every config on THIS seeded workspace. Separate runs are not comparable at this grain: each seed draws new ids and times, which moves MRR by about 0.02 |
| `RETRIEVAL_EVAL_GRAPH=off`, `RETRIEVAL_EVAL_SIGNALS=none` or `=usage,verified` | The whole run without graph expansion, or with no or only these signals |
| `RETRIEVAL_EVAL_RANKS=<file>` | Each question's reciprocal rank and top ten as JSON (per config too, with the ablation), to see what a change moved |
| `RETRIEVAL_EVAL_CHUNK_EMBEDDER=local` | Fill the passage index's vectors with the real built-in model (`NOAM_EMBED_CACHE_DIR`; downloads once unless `NOAM_EMBED_OFFLINE=on`); vectors must then beat keyword chunks on the paraphrase questions |
| `RETRIEVAL_EVAL_CHUNK_EMBEDDER=openai` | The same with an OpenAI-compatible endpoint (`RETRIEVAL_EVAL_EMBEDDING_BASE_URL`, `OPENAI_API_KEY`, `RETRIEVAL_EVAL_EMBEDDING_MODEL`) |

In CI the vectors come from the hashed bag-of-words stand-in (under the built-in
model's name and size), which measures the plumbing, not meaning.

With a real embedder or model the floors are not checked; the permission cases
always are. These send the demo workspace's synthetic text to the provider.
