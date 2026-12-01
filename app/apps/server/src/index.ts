// Must stay first: installs the structured logger before any module logs.
import "./system/boot.js";
import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import { config } from "./config.js";
import { createApp } from "./http/app.js";
import {
  createSyncServer,
  disconnectDoc,
  disconnectParticipant,
  disconnectUserDoc,
  listLiveConnections,
  evictDoc,
} from "./sync/hocuspocus.js";
import { pool } from "./db/pool.js";
import { attachSyncUpgrade } from "./sync/http-upgrade.js";
import { createPubSub } from "./sync/pubsub.js";
import { VaultChannel } from "./sync/vault-channel.js";
import { setMemberJoinedPublisher } from "./sync/member-events.js";
import { backfillIndex } from "./index/indexer.js";
import { resumeChunkBackfills } from "./index/chunk-backfill.js";
import { createEmbeddingWorker } from "./index/embedding-worker.js";
import { createDocWriter, revisionOf } from "./mcp/doc-writer.js";
import { createAgentPresence } from "./sync/agent-presence.js";
import { createVerifiedEditWatcher, type VerifiedEditWatcher } from "./governance/verified-lock.js";
import { createVersionCapture, type EditActor, type VersionCapture } from "./versions/capture.js";
import { maybeDailyCheckpoint } from "./versions/checkpoints.js";
import { createFactoryWorker } from "./factory/worker.js";
import { startFreshnessSweeper } from "./governance/sweep.js";
import { createStructureResweep } from "./governance/structure-resweep.js";
import { startTriggerScheduler } from "./factory/triggers.js";
import { startSourcesScheduler } from "./sources/store.js";
import { recordCrash, startProblemStore, startRun, stopProblemStore, stopRun } from "./system/problems.js";
import { startSampler, stopSampler } from "./system/stats.js";
import { checkAlerts } from "./system/alerts.js";
import { redact } from "./system/redact.js";
import { setSystemMcpLiveConnections } from "./system/mcp.js";

/**
 * Entry point. Runs two listeners in one Node process:
 *   - HTTP API (Hono + Better Auth) on PORT (default 3010). The Hocuspocus
 *     sync WebSocket is ALSO reachable here at /sync, via the same shared
 *     instance below — this is what single-port deploys (Docker/Railway) use.
 *   - Hocuspocus WebSocket sync on HOCUSPOCUS_PORT (default 3011), kept
 *     as-is for back-compat with existing desktop builds and local dev.
 * See README "Ports".
 */
async function main() {
  // System health (src/system/): group warnings/errors into Problems, record
  // this run (a run that never stops cleanly is reported as a crash), and
  // catch what would otherwise kill the process silently.
  startProblemStore();
  await startRun().catch((err) => console.error("[system] could not record this run:", err));
  const onFatal = (what: string) => (err: unknown) => {
    // Straight to stderr (not console): recordCrash files it as ONE crash problem.
    process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), level: "error", area: "crash", msg: what, err: redact(err) })}\n`);
    void recordCrash(err).finally(() => process.exit(1));
  };
  process.on("uncaughtException", onFatal("uncaught exception"));
  process.on("unhandledRejection", onFatal("unhandled rejection"));

  // Vault replication channel (spec 05): pub/sub is in-memory unless REDIS_URL
  // is set, in which case fanout spans instances (HA / rolling deploys).
  const pubsub = await createPubSub(config.redisUrl);
  const vaultChannel = new VaultChannel({ pubsub });

  // Every publish below is fire-and-forget, and every one of them can reject
  // (pub/sub is Redis when REDIS_URL is set). `void promise` does NOT handle a
  // rejection — it only silences the linter — so an un-caught one is an
  // unhandled rejection, which Node 22 treats as fatal: a momentary Redis blip
  // would kill the server. `announceMemberJoined`'s own try/catch doesn't help
  // either; it wraps the synchronous call, which returns immediately.
  //
  // So the `.catch` goes INSIDE the `void`, at every site. A broadcast that
  // doesn't land is a client that refreshes a little later; a crashed process is
  // every client dropping at once.
  const broadcastFailed = (what: string) => (err: unknown) =>
    console.error(`[vault-channel] ${what} publish failed:`, err);

  // Let the HTTP/auth layer announce member joins onto the vault channel, so
  // connected teammates refresh their roster + celebrate without a reload.
  setMemberJoinedPublisher((vaultId, name) => {
    void vaultChannel.publishMemberJoined(vaultId, name).catch(broadcastFailed("member-joined"));
  });

  // Version capture is created below (it needs the doc writer, which needs the
  // sync server, which needs this hook) — hence the late binding. Every edit,
  // however it arrived, ends up in exactly one place.
  let versionCapture: VersionCapture | null = null;
  // The verified lock's back-to-review (governance/verified-lock.ts): any edit of a
  // verified page, from a socket or the doc writer, sends it back to review.
  let verifiedEdits: VerifiedEditWatcher | null = null;
  // Agent writes announce the agent's presence (registry-stamped), since an
  // agent holds no vault-channel socket of its own (migration 041).
  const agentPresence = createAgentPresence({
    publish: (vaultId, frame) => vaultChannel.publishAgentPresence(vaultId, frame),
  });
  const noteEdited = (vaultId: string, docId: string, actor: EditActor) => {
    versionCapture?.touch(vaultId, docId, actor);
    verifiedEdits?.touch(vaultId, docId, actor);
    void agentPresence
      .touch(vaultId, docId, actor.participantId)
      .catch(broadcastFailed("agent-presence"));
  };

  // Every persisted doc change is fanned out to background vault subscribers.
  const sync = createSyncServer(
    config.hocuspocusPort,
    (vaultId, docId, update) => {
      void vaultChannel
        .publishDocUpdate(vaultId, docId, update)
        .catch(broadcastFailed("doc-update"));
    },
    noteEdited,
  );
  await sync.listen();

  // A page created or moved in a knowledge base gets its section's reviewers now, not at the next interval sweep.
  const structureResweep = createStructureResweep();
  const onRegistryChanged = (vaultId: string, originId: string | null) => {
    structureResweep.touch(vaultId);
    void vaultChannel
      .publishRegistryChanged(vaultId, originId)
      .catch(broadcastFailed("registry-changed"));
  };

  // The detached write path never reaches Hocuspocus, so it reports edits here.
  const docWriter = createDocWriter(
    sync,
    (vaultId, docId, update) => vaultChannel.publishDocUpdate(vaultId, docId, update),
    noteEdited,
  );

  verifiedEdits = createVerifiedEditWatcher({ peekContent: docWriter.peekContent, revisionOf });

  versionCapture = createVersionCapture({
    docWriter,
    onRegistryChanged,
    idleMs: config.versionIdleMs,
    // Activity-triggered daily checkpoint — no scheduler, and the freshness
    // test runs under a per-vault advisory lock so instances don't stampede.
    dailyCheckpoint: (vaultId) => maybeDailyCheckpoint({ vaultId, docWriter }),
  });

  const app = createApp({
    disconnectDoc: (vaultId, docId) => disconnectDoc(sync, vaultId, docId),
    disconnectUserDoc: (vaultId, docId, userId) => void disconnectUserDoc(sync, vaultId, docId, userId),
    evictDoc: (vaultId, docId) => evictDoc(sync, vaultId, docId),
    liveConnections: () => listLiveConnections(sync),
    // Share create/revoke → subscribers re-evaluate their readable-doc set.
    onAclChanged: (vaultId) =>
      void vaultChannel.publishAclChanged(vaultId).catch(broadcastFailed("acl-changed")),
    // Folder/note create/rename/move/delete → subscribers re-pull the registry.
    // Coalesced per vault inside the channel, and skipped for the client whose
    // own write caused it (`originId`).
    onRegistryChanged,
    // Inline comments changed on a note → readers of that note re-read them.
    onCommentsChanged: (vaultId, docId) =>
      void vaultChannel.publishCommentsChanged(vaultId, docId).catch(broadcastFailed("comments")),
    // Agent-token revocation (ADR 0003 item 5): kick the participant's doc
    // sockets and retract its presence chip on every collection of the org.
    disconnectParticipant: (participantId) => {
      agentPresence.forget(participantId);
      const n = disconnectParticipant(sync, participantId);
      if (n > 0) console.log(`[mcp] revoked participant ${participantId}: closed ${n} socket(s)`);
    },
    onParticipantGone: (organizationId, participantId) => {
      void (async () => {
        const { rows: p } = await pool.query<{ display_name: string; color: string }>(
          "SELECT display_name, color FROM participants WHERE id = $1 AND organization_id = $2",
          [participantId, organizationId],
        );
        const row = p[0];
        if (!row) return;
        const { rows: vaults } = await pool.query<{ id: string }>(
          "SELECT id FROM vaults WHERE organization_id = $1",
          [organizationId],
        );
        for (const v of vaults) {
          await vaultChannel.publishParticipantGone(v.id, {
            participantId,
            name: row.display_name,
            color: row.color,
          });
        }
      })().catch(broadcastFailed("participant-gone"));
    },
    // MCP tools write notes through the same sync server, so AI edits persist,
    // re-index, and broadcast exactly like a human edit — to open editors via
    // Hocuspocus when the doc is live, and to background subscribers via this
    // publisher when it isn't (the detached path never reaches Hocuspocus, so
    // it has to fan out itself).
    //
    // Returned, not `void`ed: `DocUpdatePublisher` accepts a promise so the
    // doc-writer awaits and swallows a rejection on our behalf.
    docWriter,
  });

  // Factory worker (FACTORY_WORKER=on|off): drains the factory request queue in
  // this process. Safe to run on every instance — claims are leased with
  // FOR UPDATE SKIP LOCKED — and needs no client connected: drafts are rows, and
  // a publication writes the note through the doc writer's detached path.
  const factoryWorker = config.factoryWorker
    ? createFactoryWorker({
        docWriter,
        onRegistryChanged: (vaultId) => onRegistryChanged(vaultId, null),
      })
    : null;
  factoryWorker?.start();
  if (factoryWorker) console.log(`Factory worker ${factoryWorker.id} started`);
  // Meaning search (issue #201): embeds chunks only for workspaces whose admin
  // turned it on and picked an embedder; idle otherwise. One lease per workspace.
  const embeddingWorker = config.embeddingsWorker ? createEmbeddingWorker() : null;
  embeddingWorker?.start();

  // Freshness sweep (FRESHNESS_SWEEP_MINUTES, 0 = off): one instance per tick
  // via a Postgres advisory lock.
  const freshnessSweeper = startFreshnessSweeper(config.freshnessSweepMinutes, undefined, {
    fireTriggers: config.factoryTriggerPollSeconds > 0,
  });

  // Factory triggers (FACTORY_TRIGGER_POLL_SECONDS, 0 = off): schedules and
  // note events submit requests; one instance per tick via an advisory lock.
  const triggerScheduler = startTriggerScheduler(config.factoryTriggerPollSeconds);

  // Connected sources (SOURCES_POLL_SECONDS, 0 = off): scheduled imports; one
  // instance per tick via an advisory lock, one run per source via another.
  const sourcesScheduler = startSourcesScheduler(config.sourcesPollSeconds, {
    docWriter,
    onRegistryChanged,
  });

  const httpServer = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`HTTP API listening on http://localhost:${info.port}`);
    console.log(`Hocuspocus sync listening on ws://localhost:${config.hocuspocusPort}`);
    console.log(`Hocuspocus sync also reachable at ws://localhost:${info.port}/sync`);
    console.log(`Vault sync channel at ws://localhost:${info.port}${config.vaultSyncPath}`);
  }) as HttpServer;

  // Same `sync` instance as HOCUSPOCUS_PORT, so auth/persistence/disconnectDoc
  // apply identically regardless of which port a client connects through.
  const syncWss = attachSyncUpgrade(httpServer, sync, [config.vaultSyncPath]);
  // Vault replication channel shares the HTTP port at config.vaultSyncPath. Its
  // upgrade handler ignores non-matching paths, so it coexists with /sync.
  const vaultWss = vaultChannel.attachUpgrade(httpServer);

  // Index any pre-existing notes missing from note_index (best-effort, async).
  backfillIndex()
    .then((n) => n > 0 && console.log(`Indexer: backfilled ${n} note(s).`))
    .catch((err) => console.error("Indexer backfill failed:", err))
    // Then the passage index: chunk what the indexer has not (resumes an
    // interrupted run from its cursor; one instance per vault).
    .then(() => resumeChunkBackfills())
    .then((n) => n > 0 && console.log(`Passage index: backfilled ${n} vault(s).`))
    .catch((err) => console.error("Passage index backfill failed:", err));

  // Vital signs every SYSTEM_SAMPLE_MINUTES, then the storage/crash alert check.
  startSampler({ liveConnections: () => listLiveConnections(sync).length, afterSample: checkAlerts });
  setSystemMcpLiveConnections(() => listLiveConnections(sync));

  const shutdown = async () => {
    console.log("Shutting down…");
    stopSampler();
    await stopRun();
    await stopProblemStore().catch(() => {});
    versionCapture?.stop();
    await factoryWorker?.stop();
    await embeddingWorker?.stop();
    freshnessSweeper?.stop();
    triggerScheduler?.stop();
    sourcesScheduler?.stop();
    syncWss.close();
    vaultWss.close();
    // Before the sync server goes: a pending back-to-review check reads the live doc.
    await verifiedEdits?.close();
    await structureResweep.close();
    await pubsub.close();
    await sync.destroy();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
