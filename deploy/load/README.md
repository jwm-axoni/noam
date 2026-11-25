# Load-testing a Noam server

A harness that drives a running server with a company's worth of simulated
people and reports whether it kept up. Use it before rolling a deployment out
to everyone, after a hardware change, and after any release that touches sync,
permissions or the registry.

## Run it

The quickest path builds nothing beyond the image and cleans up after itself:

```bash
docker build -f deploy/Dockerfile -t noam:local .
deploy/load/qualify.sh --profile company
```

`qualify.sh` starts its own Postgres (`noam-load-pg`) and server
(`noam-load-server`) containers on free local ports, seeds a vault, runs the
harness, writes the report to `.load/reports/`, and removes both containers.
It never touches another database. Extra flags pass through to the harness, for
example `--duration 300`.

To test a server that is already running, seed its database and point the
harness at it. The seed **wipes** its target, and refuses a database whose name
does not contain `load`, so use a dedicated one:

```bash
cd app/apps/server
DATABASE_URL=postgres://…/noam_load JWT_SECRET=<the server's> \
  pnpm exec tsx scripts/load/seed.ts --users 700 --out ../../../.load/fixture.json
pnpm exec tsx scripts/load/run.ts --server https://noam-load.example.com \
  --fixture ../../../.load/fixture.json --profile company
```

The fixture holds a bearer session token for every seeded person. Treat it as a
secret for as long as that database exists. `.load/` is git-ignored.

For numbers you can quote, run the harness from a second machine. On one box
the generator, the server and Postgres compete for the same cores, and the
report flags it when the generator itself was busy.

## What it simulates

| Profile | People | Arrive over | Steady | Editing | Desktop clients |
|---|---|---|---|---|---|
| `smoke` | 50 | 10 s | 45 s | 20% | 10% |
| `company` | 700 | 2 min | 10 min | 15% | 10% |
| `storm` | 700 | 15 s | 2 min | 15% | 10% |

`storm` is everyone reconnecting at once after a restart or a network blip.

Every simulated person:

1. loads the web app: `get-session`, the vault list, then the tree
   (`/api/folders`, `/api/notes`). A failed load is retried up to three times,
   like a reload;
2. opens a note over `/sync` (sync token, then Hocuspocus), picked with a Zipf
   skew so a few notes are crowded, the way an all-hands doc is;
3. stays about a minute, then moves to another note;
4. now and then opens a side panel: search, backlinks, recent or tags.

Editors also type a short line every few seconds, and everyone on that note
times how long each line took to arrive. Desktop clients additionally hold the
vault replication channel (`/vault-sync`) as a fresh device would: hello with an
empty manifest, so the server streams the whole readable vault, then a presence
heartbeat every 10 s.

Each person sends its own address in `X-Forwarded-For`, as a TLS proxy in
front of the server reports it. `--shared-ip` turns that off to reproduce a
server exposed with no proxy, where every client shares one sign-in rate-limit
bucket.

The seed is one organisation with N people (one owner, an admin every 50), a
vault shared with the whole team, 24 team folders each with an `Archive`
subfolder, and 2,000 notes of realistic size with frontmatter tags, wikilinks
and task lists, all indexed.

## Reading the report

Each run writes `load-<profile>-<time>.md` and `.json`. The checks:

| Check | Limit |
|---|---|
| HTTP reads, p95 | 500 ms |
| Web boot (session + tree), p95 | 2 s |
| Open a note (token + sync), p95 | 1.5 s |
| Edit reaches other viewers, p95 / p99 | 500 ms / 1.5 s |
| Edits not delivered within 10 s | 0.1% |
| Desktop vault channel ready, p95 | 30 s |
| Failed operations | 1% |

Every edit is owed to each other person synced on that note when it was
typed, and one that has not arrived 10 s later counts as lost; someone who
leaves the note sooner is simply no longer owed it. A check with no samples
fails when the run should have produced some (no desktop ever ready, say),
rather than reading "n/a". The run exits 1 when any check fails (`--no-fail`
to override). Pass `--pid` to
sample the server process's CPU and memory when it runs on the same Linux host,
and `--database-url` to sample Postgres connection counts.

## Reference results

These runs predate the edit-loss check and the fix that stopped the harness
counting its own end-of-run closes as desktop failures; rerun them on your
hardware with the current harness. From the cloud container this harness was
written in: 4 vCPUs and 16 GB shared
by the server (the `deploy/Dockerfile` image or the same build run directly,
`PG_POOL_MAX` 20), Postgres 16 and the load generator. Treat these as the shape
of the curve, not as capacity numbers for real hardware.

| People | Ramp / steady | HTTP p95 | Boot p95 | Open note p95 | Edit p95 / p99 | Desktop ready p95 | Failed |
|---|---|---|---|---|---|---|---|
| 250 | 60 s / 90 s | 269 ms | 330 ms | 184 ms | 25 / 41 ms | 8.2 s | 0% |
| 350 | 60 s / 90 s | 1.27 s | 1.90 s | 2.11 s | 59 / 81 ms | 66 s | 0% |
| 450 | 60 s / 90 s | 6.2 s | 7.1 s | 8.9 s | 60 / 78 ms | 110 s | 0.6% |
| 700 (`company`, see note) | 2 min / 10 min | 12.1 s | 9.5 s | 18.2 s | 78 / 107 ms | 582 s | 1.0% |
| 700 (`storm`) | 15 s / 2 min | 33 s | 47 s | 38 s | 73 / 104 ms | none finished | 7.4% |

What that says:

- **Live editing holds up.** Edits reached other viewers in well under 200 ms
  at every size, because Yjs updates are relayed in memory and never wait on
  the HTTP routes.
- **Everything that goes through HTTP queues together** past about 300 people
  on this box: the tree, sync-token minting (so opening a note), search,
  backlinks, recent and tags. At 450 the server process sat at about 110% CPU,
  so the Node event loop is the limit. One `/api/notes` response for this
  2,000-note vault is about 1.2 MB, and every boot fetches it.
- **Fresh desktop devices suffer most under load.** Each one streams the whole
  vault (about 2.6 MB here), and past the knee most of them had not finished
  that first sync by the time their run ended.
- **The 700 `company` run predates per-person `X-Forwarded-For`.** It hit the
  shared rate-limit bucket: 232 of 700 sign-in checks got 429 and those people
  never loaded, so it understates the real load. Behind a proxy that does not
  happen, and the `storm` run (with the header) had no 429s.
- **A storm is the worst minute.** With all 700 arriving in 15 s every person
  did load in the end, but 467 note opens timed out at 15 s, none of the 70
  desktop devices finished their first sync within the 2-minute run, and the server's memory reached
  about 600 MB against the image's 512 MB V8 heap cap. Give the container more
  memory and raise `NODE_OPTIONS=--max-old-space-size` before a deployment
  this size.

So, for a company of about 700: on hardware like this, one instance covers a
few hundred people active at once. Before rolling out to everyone, run
`company` on the real host, and if it fails, either give it faster cores or run
two instances behind a load balancer with `REDIS_URL` set (see
[Scaling](../../docs/DEPLOY.md#scaling--high-availability-spec-05)) and rerun.
