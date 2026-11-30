import { describe, expect, it } from "vitest";
import type { EgressAuditEntry } from "../../lib/egressTypes";
import type { ManagedFolder } from "../../lib/governanceTypes";
import {
  addFormTab,
  addName,
  allowRows,
  applyDelta,
  auditRow,
  auditRows,
  egressErrorText,
  parseEgressTab,
  recentRefusals,
  removeName,
  removeConfirmText,
  removeWarning,
  whenText,
  type AuditNames,
} from "../egressModel";

const NOW = new Date(2026, 10, 26, 15, 0).getTime();
const list = { models: ["summarizer-v2", "assistant-large", "assistant-small"], tools: ["web-search"] };
const managed: ManagedFolder[] = [
  { folderId: "f-hr", vaultId: "v", path: "HR", allowedModels: ["assistant-large"], allowedTools: [] },
  { folderId: "f-lc", vaultId: "v", path: "Legal/Contracts", allowedModels: null, allowedTools: null },
];
const used = {
  models: new Map([["assistant-large", [{ kind: "ask" as const, label: "Ask" }, { kind: "service" as const, label: "Handbook bot" }]]]),
  tools: new Map(),
};

describe("the models and tools tables", () => {
  it("reads the tab from the URL", () => {
    expect(parseEgressTab("?tab=log")).toBe("log");
    expect(parseEgressTab("?tab=tools")).toBe("tools");
    expect(parseEgressTab("")).toBe("models");
  });

  it("opens the add form on Models from the Log, and in place on Models or Tools", () => {
    expect(addFormTab("log")).toBe("models");
    expect(addFormTab("tools")).toBe("tools");
    expect(addFormTab("models")).toBe("models");
  });

  it("lists names with who uses them and which spaces let them through", () => {
    const rows = allowRows("model", list, managed, used);
    expect(rows.map((r) => [r.name, r.usedBy.map((u) => u.label), r.spaces])).toEqual([
      ["assistant-large", ["Ask", "Handbook bot"], ["HR", "Legal / Contracts"]],
      ["assistant-small", [], ["Legal / Contracts"]],
      ["summarizer-v2", [], ["Legal / Contracts"]],
    ]);
    expect(allowRows("tool", list, managed, used)[0].spaces).toEqual(["Legal / Contracts"]);
  });

  it("adds a name under the server's rules", () => {
    const ok = addName(list, "tool", "  ticket-export ");
    expect(ok).toEqual({ ok: true, name: "ticket-export", next: { ...list, tools: ["ticket-export", "web-search"] } });
    expect(addName(list, "model", " ")).toEqual({ ok: false, error: "Type the model's name." });
    expect(addName(list, "model", "assistant-large")).toEqual({ ok: false, error: "assistant-large is already on the list." });
    expect(addName(list, "model", "x".repeat(201))).toMatchObject({ ok: false });
    expect(addName(list, "model", "a\u0007b")).toMatchObject({ ok: false });
    const full = { models: Array.from({ length: 100 }, (_, i) => `m${i}`), tools: [] };
    expect(addName(full, "model", "one-more")).toEqual({ ok: false, error: "The list holds at most 100 models." });
  });

  it("applies one add or remove to the list as it is now, never to this tab's copy", () => {
    // This tab loaded [A, B]; another tab then removed A and added D. This tab adds C.
    const fresh = { models: ["B", "D"], tools: ["web-search"] };
    expect(applyDelta(fresh, { op: "add", kind: "model", name: "C" })).toEqual({ ok: true, name: "C", next: { models: ["B", "C", "D"], tools: ["web-search"] }, changed: true });
    // Removing works on the fresh list too, so a name added elsewhere survives.
    expect(applyDelta(fresh, { op: "remove", kind: "model", name: "B" })).toEqual({ ok: true, name: "B", next: { models: ["D"], tools: ["web-search"] }, changed: true });
    // Already gone, or already there: nothing to write.
    expect(applyDelta(fresh, { op: "remove", kind: "model", name: "A" })).toMatchObject({ ok: true, changed: false, next: fresh });
    expect(applyDelta(fresh, { op: "add", kind: "model", name: "D" })).toMatchObject({ ok: true, changed: false, next: fresh });
    // The fresh list can be full when this tab's was not.
    const full = { models: Array.from({ length: 100 }, (_, i) => `m${i}`), tools: [] };
    expect(applyDelta(full, { op: "add", kind: "model", name: "one-more" })).toEqual({ ok: false, error: "The list holds at most 100 models." });
  });

  it("lets a name through a nested space only when every managed space above it allows it too", () => {
    const nested: ManagedFolder[] = [
      { folderId: "f-hr", vaultId: "v", path: "HR", allowedModels: ["assistant-large", "assistant-small"], allowedTools: null },
      { folderId: "f-pay", vaultId: "v", path: "HR/Payroll", allowedModels: null, allowedTools: [] },
      { folderId: "f-x", vaultId: "other", path: "HR/Payroll/Old", allowedModels: null, allowedTools: null },
    ];
    const rows = allowRows("model", list, nested, used);
    expect(rows.map((r) => [r.name, r.spaces])).toEqual([
      ["assistant-large", ["HR", "HR / Payroll", "HR / Payroll / Old"]],
      ["assistant-small", ["HR", "HR / Payroll", "HR / Payroll / Old"]],
      // A space in another vault is not inside HR, so only it lets summarizer-v2 through.
      ["summarizer-v2", ["HR / Payroll / Old"]],
    ]);
    expect(allowRows("tool", list, nested, used)[0].spaces).toEqual(["HR", "HR / Payroll / Old"]);
  });

  it("removes a name, asking first when something uses it", () => {
    expect(removeName(list, "model", "assistant-small").models).toEqual(["summarizer-v2", "assistant-large"]);
    const rows = allowRows("model", list, managed, used);
    expect(removeWarning(rows[0])).toBe("Ask and Handbook bot use assistant-large. Once it's off the list, managed spaces refuse it.");
    expect(removeWarning(rows[1])).toBeNull();
  });

  it("asks before every remove, warning when something uses it", () => {
    const rows = allowRows("model", list, managed, used);
    expect(removeConfirmText(rows[0])).toBe(removeWarning(rows[0]));
    expect(removeConfirmText(rows[1])).toBe(`Remove ${rows[1].name}? Once it's off the list, managed spaces refuse it.`);
  });
});

describe("the egress log", () => {
  const names: AuditNames = {
    users: new Map([["u-sara", "Sara Adams"]]),
    participants: new Map([["p-rn", "Release notes agent"]]),
    identities: new Map([["s-rn", "Release notes agent"]]),
    folders: new Map([
      ["f-hr", "HR"],
      ["f-lc", "Legal / Contracts"],
    ]),
    notes: new Map([["n-cal", "Payroll calendar"]]),
    groups: new Map([["g-sales", "Sales"]]),
  };
  const entry = (over: Partial<EgressAuditEntry>): EgressAuditEntry => ({
    id: "1",
    at: new Date(2026, 10, 26, 10, 42).toISOString(),
    actorKind: "user",
    actorId: "u-sara",
    tokenId: null,
    participantId: null,
    action: "public_link",
    destination: "public_link",
    docIds: ["n-cal"],
    managedFolderIds: ["f-hr"],
    outcome: "refused",
    reason: "managed_space_no_public_link",
    tool: null,
    ...over,
  });

  it("dates rows like the mockup", () => {
    expect(whenText(new Date(2026, 10, 26, 10, 42).toISOString(), NOW)).toBe("Today 10:42");
    expect(whenText(new Date(2026, 10, 25, 23, 0).toISOString(), NOW)).toBe("Yesterday");
    expect(whenText(new Date(2026, 10, 22, 9, 0).toISOString(), NOW)).toBe("Nov 22");
  });

  it("says what was refused, by whom and why, in plain words", () => {
    expect(auditRow(entry({}), names, NOW)).toMatchObject({
      when: "Today 10:42",
      outcome: "Refused",
      lead: "Public link on ",
      subject: "Payroll calendar",
      who: "Sara Adams",
      why: "managed space",
    });
    expect(
      auditRow(
        entry({ actorKind: "service", actorId: "s-rn", action: "read", destination: "model:assistant-xl", docIds: ["a", "b"], reason: "model_not_approved" }),
        names,
        NOW,
      ),
    ).toMatchObject({ lead: "Model ", code: "assistant-xl", middle: " reading ", subject: "HR", who: "Release notes agent", why: "not on the list" });
    expect(auditRow(entry({ action: "export", destination: "export", docIds: [], managedFolderIds: ["f-lc"], reason: "managed_space_no_export" }), names, NOW)).toMatchObject({
      lead: "Export of ",
      subject: "Legal / Contracts",
      why: "owners and admins only",
    });
    expect(auditRow(entry({ action: "share", destination: "share:group:g-sales", reason: "share_outside_department" }), names, NOW)).toMatchObject({
      subject: "Payroll calendar with Sales",
      why: "outside its department",
    });
    expect(auditRow(entry({ actorId: "gone", outcome: "allowed", reason: null, docIds: [], managedFolderIds: [] }), names, NOW)).toMatchObject({
      outcome: "Allowed",
      who: "Someone no longer in the workspace",
      subject: "managed content",
      why: "allowed",
    });
    expect(auditRow(entry({ actorKind: "agent_token", participantId: "p-rn", action: "write", destination: "tool:ticket-export", reason: "managed_taint" }), names, NOW)).toMatchObject({
      lead: "Tool ",
      code: "ticket-export",
      middle: " writing to ",
      who: "Release notes agent",
      why: "read managed content first",
    });
  });

  it("keeps the newest refusals only", () => {
    const rows = [entry({ id: "a" }), entry({ id: "b", outcome: "allowed" }), entry({ id: "c" })];
    expect(recentRefusals(rows, 1).map((r) => r.id)).toEqual(["a"]);
    expect(recentRefusals(rows).map((r) => r.id)).toEqual(["a", "c"]);
  });

  it("reads newest first by time, whatever order the rows arrive in", () => {
    const at = (h: number) => new Date(2026, 10, 26, h).toISOString();
    const rows = [entry({ id: "old", at: at(8) }), entry({ id: "new", at: at(14) }), entry({ id: "mid", at: at(11), outcome: "allowed" })];
    expect(recentRefusals(rows).map((r) => r.id)).toEqual(["new", "old"]);
    expect(auditRows(rows, names, NOW).map((r) => r.id)).toEqual(["new", "mid", "old"]);
  });

  it("puts refusals in plain words", () => {
    expect(egressErrorText({ status: 400, body: { error: "invalid_allowlist" } })).toMatch(/can't be saved/);
    expect(egressErrorText({ status: 403, body: { error: "owner_or_admin_required" } })).toMatch(/owners and admins/);
  });
});
