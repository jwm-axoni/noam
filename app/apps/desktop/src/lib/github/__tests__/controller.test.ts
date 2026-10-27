// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient, GitHubError, type GitHubRepo } from "../client";
import type { LinkState } from "../engine";

const ipc = vi.hoisted(() => ({
  keychainGet: vi.fn(async (): Promise<string | null> => "token"),
  keychainDelete: vi.fn(async () => {}),
  githubGetLink: vi.fn(async (_epoch: number): Promise<string | null> => null),
  githubSetLink: vi.fn(async (_link: string | null, _epoch: number) => {}),
  onFilesChanged: vi.fn(async () => () => {}),
  openExternal: vi.fn(async () => {}),
  githubDeviceStart: vi.fn(async () => ({
    deviceCode: "dev",
    userCode: "ABCD-1234",
    verificationUri: "https://github.com/login/device",
    expiresIn: 900,
    interval: 5,
  })),
  githubDevicePoll: vi.fn(async (): Promise<{ status: string }> => ({ status: "pending" })),
  githubDeviceFinish: vi.fn(async (_deviceCode: string, _keep: boolean) => true),
}));
vi.mock("../../ipc", () => ipc);
type Vault = { epoch: number; name: string; path: string };
const store = vi.hoisted(() => {
  let state: { vault: Vault | null } = { vault: { epoch: 1, name: "Notes", path: "/v" } };
  const subs = new Set<(s: typeof state) => void>();
  return {
    useStore: {
      getState: () => state,
      subscribe: (fn: (s: typeof state) => void) => {
        subs.add(fn);
        return () => subs.delete(fn);
      },
    },
    openVault(vault: Vault) {
      state = { vault };
      for (const fn of subs) fn(state);
    },
  };
});
vi.mock("../../../store", () => ({ useStore: store.useStore }));
const engine = vi.hoisted(() => ({ sync: vi.fn() }));
vi.mock("../engine", async (actual) => ({ ...(await actual<typeof import("../engine")>()), ...engine }));

import {
  cancelSignIn,
  linkRepo,
  linkRepoToOpenVault,
  refreshAccount,
  signIn,
  signOut,
  startGithubSync,
  syncNow,
  unlink,
  useGithub,
} from "../controller";
import { emptySummary, PassStoppedError } from "../engine";

const link: LinkState = {
  version: 1,
  owner: "me",
  repo: "notes",
  branch: "main",
  htmlUrl: "https://github.com/me/notes",
  base: { commit: null, files: {} },
};
const repo: GitHubRepo = {
  owner: "me",
  name: "notes",
  fullName: "me/notes",
  private: true,
  defaultBranch: "main",
  canPush: true,
  updatedAt: "2026-10-27T00:00:00Z",
  htmlUrl: link.htmlUrl,
};
const notes = { epoch: 1, name: "Notes", path: "/v" };
const work = { epoch: 2, name: "Work", path: "/w" };

describe("GitHub controller", () => {
  beforeEach(() => {
    ipc.keychainGet.mockResolvedValue("token");
    ipc.githubSetLink.mockClear();
    engine.sync.mockReset();
    store.openVault(notes);
    useGithub.setState({ link, status: "idle", error: null });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a pass that finishes after Unlink does not link the repo again", async () => {
    let finish!: () => void;
    engine.sync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ link: { ...link, lastSyncAt: 1 }, summary: emptySummary() });
        }),
    );
    const pass = syncNow();
    await vi.waitFor(() => expect(engine.sync).toHaveBeenCalled());
    await unlink();
    finish();
    await expect(pass).resolves.toBeNull();

    expect(ipc.githubSetLink.mock.calls).toEqual([[null, 1]]);
    expect(useGithub.getState()).toMatchObject({ link: null, status: "off" });
  });

  it("saves the result of a pass nobody interrupted", async () => {
    const done = { ...link, lastSyncAt: 2 };
    engine.sync.mockResolvedValueOnce({ link: done, summary: emptySummary() });
    await syncNow();
    expect(ipc.githubSetLink.mock.calls).toEqual([[JSON.stringify(done), 1]]);
    expect(useGithub.getState().link).toEqual(done);
  });

  it("plans the next pass from a finished pass's base even when saving it failed", async () => {
    const done = { ...link, base: { commit: "c1", files: { "a.md": "abc" } } };
    engine.sync.mockResolvedValueOnce({ link: done, summary: emptySummary() });
    ipc.githubSetLink.mockRejectedValueOnce(new Error("No space left on device"));
    await syncNow();
    expect(useGithub.getState()).toMatchObject({ link: done, status: "error" });
    expect(useGithub.getState().error).toContain("No space left on device");

    engine.sync.mockImplementationOnce(async (_gh, _io, l: LinkState) => ({ link: l, summary: emptySummary() }));
    await syncNow();
    expect(engine.sync.mock.calls[1][2]).toBe(done);
    expect(useGithub.getState()).toMatchObject({ link: done, status: "idle", error: null });
  });

  it("keeps what a pass changed here even when the pass was cut off", async () => {
    const settled = { ...link, base: { commit: null, files: { "a.md": "abc" } } };
    engine.sync.mockRejectedValueOnce(new PassStoppedError(new TypeError("fetch failed"), settled));
    await syncNow();
    expect(ipc.githubSetLink.mock.calls).toEqual([[JSON.stringify(settled), 1]]);
    expect(useGithub.getState()).toMatchObject({ link: settled, status: "error", error: "fetch failed" });
  });

  it("signs out when GitHub rejects the token partway through a pass", async () => {
    ipc.keychainDelete.mockClear();
    useGithub.setState({ account: { login: "me", name: null, avatarUrl: "" } });
    engine.sync.mockRejectedValueOnce(new PassStoppedError(new GitHubError("Bad credentials", 401), link));
    await syncNow();
    expect(ipc.keychainDelete).toHaveBeenCalledWith("github:token");
    expect(useGithub.getState()).toMatchObject({ account: null, status: "error", error: "Bad credentials" });
  });

  it("a sign-in cancelled while GitHub was answering doesn't stay signed in", async () => {
    vi.useFakeTimers();
    ipc.keychainDelete.mockClear();
    ipc.keychainGet.mockResolvedValue(null);
    let answer!: (poll: { status: string }) => void;
    ipc.githubDevicePoll.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    useGithub.setState({ account: null });

    const flow = signIn();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ipc.githubDevicePoll).toHaveBeenCalled();
    cancelSignIn();
    answer({ status: "done" }); // Rust holds the token until told to keep it
    await flow;

    expect(ipc.githubDeviceFinish.mock.calls).toEqual([["dev", false]]);
    expect(ipc.keychainDelete).not.toHaveBeenCalled();
    expect(useGithub.getState()).toMatchObject({ account: null, deviceFlow: null });
  });

  it("a sign-in cancelled mid-poll never touches the token of the sign-in that replaced it", async () => {
    vi.useFakeTimers();
    ipc.keychainDelete.mockClear();
    ipc.githubDeviceFinish.mockClear();
    ipc.keychainGet.mockResolvedValue(null);
    useGithub.setState({ account: null, link: null });
    const code = (c: string) => ({
      deviceCode: `dev-${c}`,
      userCode: c,
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    });
    ipc.githubDeviceStart.mockResolvedValueOnce(code("OLDER")).mockResolvedValueOnce(code("NEWER"));
    let older!: (poll: { status: string }) => void;
    ipc.githubDevicePoll.mockImplementationOnce(() => new Promise((r) => (older = r)));
    ipc.githubDevicePoll.mockResolvedValueOnce({ status: "done" });

    const first = signIn();
    await vi.advanceTimersByTimeAsync(5_000);
    cancelSignIn();
    const second = signIn();
    await vi.advanceTimersByTimeAsync(5_000);
    await second;
    older({ status: "done" });
    await first;

    expect(ipc.githubDeviceFinish.mock.calls).toEqual([
      ["dev-NEWER", true],
      ["dev-OLDER", false],
    ]);
    expect(ipc.keychainDelete).not.toHaveBeenCalled();
  });

  it("an account check from before a sign-out never signs out the sign-in after it", async () => {
    vi.useFakeTimers();
    ipc.keychainDelete.mockClear();
    useGithub.setState({ account: undefined, signInError: null, link: null });
    const user = vi.spyOn(GitHubClient.prototype, "user");
    let rejectOld!: (e: unknown) => void;
    user.mockImplementationOnce(() => new Promise((_, reject) => (rejectOld = reject)));
    user.mockResolvedValueOnce({ login: "new", name: null, avatarUrl: "" });
    ipc.githubDevicePoll.mockResolvedValueOnce({ status: "done" });

    const old = refreshAccount();
    await vi.waitFor(() => expect(user).toHaveBeenCalledTimes(1));
    await signOut();
    const flow = signIn();
    await vi.advanceTimersByTimeAsync(5_000);
    await flow;
    rejectOld(new GitHubError("Bad credentials", 401));
    await old;
    user.mockRestore();

    expect(ipc.keychainDelete.mock.calls).toEqual([["github:token"]]); // the sign-out's own
    expect(useGithub.getState()).toMatchObject({ account: { login: "new" }, signInError: null });
  });

  it("a pass from before a sign-out never signs out the sign-in after it", async () => {
    vi.useFakeTimers();
    ipc.keychainDelete.mockClear();
    useGithub.setState({ account: undefined, signInError: null });
    const user = vi.spyOn(GitHubClient.prototype, "user");
    user.mockResolvedValueOnce({ login: "new", name: null, avatarUrl: "" });
    ipc.githubDevicePoll.mockResolvedValueOnce({ status: "done" });
    let rejectOld!: (e: unknown) => void;
    engine.sync.mockImplementationOnce(() => new Promise((_, reject) => (rejectOld = reject)));

    const pass = syncNow();
    await vi.waitFor(() => expect(engine.sync).toHaveBeenCalled());
    await signOut();
    const flow = signIn();
    await vi.advanceTimersByTimeAsync(5_000);
    await flow;
    rejectOld(new PassStoppedError(new GitHubError("Bad credentials", 401), link));
    await pass;
    user.mockRestore();

    expect(ipc.keychainDelete.mock.calls).toEqual([["github:token"]]); // the sign-out's own
    expect(useGithub.getState().account).toMatchObject({ login: "new" });
  });

  it("shows the code of the sign-in it polls when Sign in was pressed twice", async () => {
    ipc.openExternal.mockClear();
    const code = (c: string) => ({
      deviceCode: `dev-${c}`,
      userCode: c,
      verificationUri: `https://github.com/login/device?${c}`,
      expiresIn: 900,
      interval: 5,
    });
    let older!: (v: ReturnType<typeof code>) => void;
    ipc.githubDeviceStart.mockImplementationOnce(() => new Promise((r) => (older = r)));
    ipc.githubDeviceStart.mockResolvedValueOnce(code("NEWER"));

    void signIn();
    void signIn();
    await vi.waitFor(() => expect(useGithub.getState().deviceFlow?.userCode).toBe("NEWER"));
    older(code("OLDER"));
    await Promise.resolve();
    await Promise.resolve();

    expect(useGithub.getState().deviceFlow?.userCode).toBe("NEWER");
    expect(ipc.openExternal.mock.calls).toEqual([["https://github.com/login/device?NEWER"]]);
    cancelSignIn();
  });

  it("two passes asked for at once run one after the other, never together", async () => {
    vi.useFakeTimers();
    engine.sync.mockImplementation(async (_gh, _io, l: LinkState) => ({ link: { ...l }, summary: emptySummary() }));
    const first = syncNow();
    const second = syncNow();
    await Promise.all([first, second]);
    expect(engine.sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(engine.sync).toHaveBeenCalledTimes(2);
  });

  it("switching vaults never syncs the new vault's folder against the old vault's repo", async () => {
    ipc.keychainGet.mockResolvedValueOnce(null); // the account check at start
    ipc.githubGetLink.mockResolvedValueOnce(JSON.stringify(link));
    const stop = startGithubSync();
    try {
      await vi.waitFor(() => expect(useGithub.getState().status).toBe("idle"));

      let answer!: (raw: string | null) => void;
      ipc.githubGetLink.mockImplementationOnce(() => new Promise((r) => (answer = r)));
      store.openVault(work);
      expect(useGithub.getState().link).toBeNull();
      await expect(syncNow()).resolves.toBeNull();
      expect(engine.sync).not.toHaveBeenCalled();

      answer(null);
      await vi.waitFor(() => expect(ipc.githubGetLink).toHaveBeenLastCalledWith(2));
      expect(useGithub.getState()).toMatchObject({ link: null, status: "off" });
    } finally {
      stop();
    }
  });

  it("a pass whose save lands after a vault switch doesn't link the new vault", async () => {
    ipc.keychainGet.mockResolvedValueOnce(null); // the account check at start
    ipc.githubGetLink.mockResolvedValueOnce(JSON.stringify(link));
    const stop = startGithubSync();
    try {
      await vi.waitFor(() => expect(useGithub.getState().status).toBe("idle"));
      let saved!: () => void;
      ipc.githubSetLink.mockImplementationOnce(() => new Promise<void>((r) => (saved = r)));
      engine.sync.mockResolvedValueOnce({ link: { ...link, lastSyncAt: 3 }, summary: emptySummary() });

      const pass = syncNow();
      await vi.waitFor(() => expect(ipc.githubSetLink).toHaveBeenCalled());
      store.openVault(work);
      await vi.waitFor(() => expect(ipc.githubGetLink).toHaveBeenLastCalledWith(2));
      saved();
      await expect(pass).resolves.toBeNull();

      expect(useGithub.getState()).toMatchObject({ link: null, status: "off" });
      await syncNow();
      expect(engine.sync).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("an Unlink that finishes after a vault switch leaves the new vault's link and next pass alone", async () => {
    vi.useFakeTimers();
    ipc.keychainGet.mockResolvedValueOnce(null); // the account check at start
    ipc.githubGetLink.mockResolvedValueOnce(JSON.stringify(link));
    const stop = startGithubSync();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(useGithub.getState().status).toBe("idle");
      let saved!: () => void;
      ipc.githubSetLink.mockImplementationOnce(() => new Promise<void>((r) => (saved = r)));
      const theirs = { ...link, repo: "work" };
      ipc.githubGetLink.mockResolvedValueOnce(JSON.stringify(theirs));

      const unlinking = unlink();
      store.openVault(work);
      await vi.advanceTimersByTimeAsync(0);
      expect(useGithub.getState().link).toEqual(theirs);
      saved();
      await unlinking;

      expect(ipc.githubSetLink.mock.calls).toEqual([[null, 1]]);
      expect(useGithub.getState()).toMatchObject({ link: theirs, status: "idle" });
      engine.sync.mockResolvedValueOnce({ link: theirs, summary: emptySummary() });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(engine.sync).toHaveBeenCalledTimes(1);
      expect(engine.sync.mock.calls[0][2]).toEqual(theirs);
    } finally {
      stop();
    }
  });

  it("a repo linked just as the vault switched stays with the vault it was linked in", async () => {
    let saved!: () => void;
    ipc.githubSetLink.mockImplementationOnce(() => new Promise<void>((r) => (saved = r)));
    useGithub.setState({ link: null, status: "off" });
    const linking = linkRepo(repo);
    store.openVault(work);
    saved();
    await linking;

    expect(ipc.githubSetLink.mock.calls).toEqual([[expect.any(String), 1]]);
    expect(useGithub.getState().link).toBeNull();
    expect(engine.sync).not.toHaveBeenCalled();
  });

  it("retrying a clone that stopped partway keeps the base it already saved", async () => {
    const settled = { ...link, base: { commit: null, files: { "a.md": "abc" } } };
    useGithub.setState({ link: settled, status: "error", error: "fetch failed" });
    engine.sync.mockResolvedValueOnce({ link: { ...settled, lastSyncAt: 3 }, summary: emptySummary() });
    await linkRepoToOpenVault(repo, notes.path);

    expect(engine.sync.mock.calls[0][2]).toEqual(settled);
    expect(ipc.githubSetLink.mock.calls).toEqual([[JSON.stringify({ ...settled, lastSyncAt: 3 }), 1]]);
  });

  it("a clone waits for the last vault's pass, then runs its own download", async () => {
    let finish!: () => void;
    engine.sync.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ link, summary: emptySummary() }))),
    );
    const old = syncNow();
    await vi.waitFor(() => expect(engine.sync).toHaveBeenCalledTimes(1));
    store.openVault(work);
    useGithub.setState({ link: null, status: "off" });
    engine.sync.mockRejectedValueOnce(new Error("offline"));
    const cloning = linkRepoToOpenVault(repo, work.path);
    finish();
    await old;
    await cloning;

    expect(engine.sync).toHaveBeenCalledTimes(2);
    expect(useGithub.getState()).toMatchObject({ status: "error", error: "offline" });
  });

  it("a repo made for one vault is never linked to the vault opened while it was being made", async () => {
    useGithub.setState({ link: null, status: "off" });
    store.openVault(work);
    await linkRepo(repo, notes.epoch);

    expect(ipc.githubSetLink).not.toHaveBeenCalled();
    expect(useGithub.getState().link).toBeNull();
    expect(engine.sync).not.toHaveBeenCalled();
  });
});
