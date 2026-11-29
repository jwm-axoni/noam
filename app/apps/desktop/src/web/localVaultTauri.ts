// Production wiring for `./localVault.ts`: the classic store, the singleton
// sync session and bridge manager, Rust's events, the keychain session.

import { authManager } from "../lib/auth/authManager";
import { bridgeManager } from "../lib/bridge";
import { resolveVaultAsset } from "../lib/fileTypes/assetResolver";
import * as ipc from "../lib/ipc";
import { syncManager } from "../lib/sync/docSession";
import { useStore } from "../store";
import { createLocalVault } from "./localVault";

export function createTauriLocalVault() {
  return createLocalVault({
    store: {
      get: () => {
        const st = useStore.getState();
        return { vault: st.vault, pendingVaultFolder: st.pendingVaultFolder, session: st.session };
      },
      subscribe: (cb) => useStore.subscribe(cb),
      setSession: (session) =>
        useStore.setState(
          session ? { session, authStatus: "signed-in", authError: null } : { session: null, authStatus: "signed-out" },
        ),
      setVault: (v) => useStore.getState().setVault(v),
      activateOrg: (orgId) => useStore.getState().setActiveOrganization(orgId),
    },
    sync: {
      isSyncable: () => syncManager.isSyncable(),
      registryVaultId: () => syncManager.registry.vaultId,
      pathForDocId: (docId) => syncManager.registry.pathForDocId(docId),
      noteIdForPath: async (relPath) =>
        (await ipc.getNoteMeta(relPath, useStore.getState().vault?.epoch))?.id ?? null,
      hasHistory: async (docId) => {
        const state = await ipc.loadYjsState(docId, useStore.getState().vault?.epoch);
        return Boolean(state.snapshot) || state.updates.length > 0;
      },
      willSync: (relPath) => syncManager.willSync(relPath),
      openDoc: (bridge, relPath, extras) => syncManager.openDoc(bridge, relPath, extras),
      closeCurrent: () => syncManager.closeCurrent(),
      currentSync: () => syncManager.currentSync(),
      disable: () => syncManager.disable(),
      handleLocalFilesChanged: (changes) => syncManager.handleLocalFilesChanged(changes),
      handleAttachmentChanged: () => syncManager.handleAttachmentChanged(),
      setRegistryMapListener: (cb) => syncManager.setRegistryMapListener(cb ? () => cb() : undefined),
      setInboundListeners: (l) =>
        syncManager.setInboundListeners({
          onNotePathChanged: l.onNotePathChanged ? (docId) => l.onNotePathChanged?.(docId) : undefined,
          onNoteRemoved: l.onNoteRemoved ? (docId) => l.onNoteRemoved?.(docId) : undefined,
        }),
    },
    bridges: {
      openNote: (path, docId, opts) => bridgeManager.openNote(path, docId, opts),
      currentBridge: () => bridgeManager.currentBridge(),
      closeCurrent: () => bridgeManager.closeCurrent(),
      handleFileChanged: (path) => bridgeManager.handleFileChanged(path),
    },
    ipc: {
      onFilesChanged: (cb) => ipc.onFilesChanged(cb),
      onVaultOpened: (cb) => ipc.onVaultOpened(cb),
      listAttachments: (epoch) => ipc.listAttachments(epoch),
    },
    currentSession: () => authManager.currentSession(),
    fileUrl: (vaultPath, relPath) =>
      resolveVaultAsset({ vaultPath, documentPath: "", source: relPath, sourceKind: "path" }),
  });
}
