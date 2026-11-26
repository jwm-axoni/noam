import { describe, expect, it } from "vitest";
import type { EgressAuditEntry, ServiceIdentity, ServiceToken } from "../../lib/egressTypes";
import type { OrgGroup } from "../../lib/featureTypes";
import type { ManagedFolder } from "../../lib/governanceTypes";
import {
  MANAGED_RULES,
  displayPath,
  draftBody,
  draftFor,
  effectiveAllowed,
  managedErrorText,
  managedRows,
  markableFolders,
  noneText,
  notesUnder,
  ownerNote,
  ownerOptions,
  refusalsThisWeek,
  toggle,
  usedBy,
  usedByText,
} from "../managedModel";

const NOW = Date.parse("2026-11-26T12:00:00Z");
const allowlist = { models: ["assistant-large", "assistant-small", "summarizer-v2"], tools: ["web-search", "ticket-export"] };
const groups: OrgGroup[] = [
  { id: "d-hr", name: "HR", kind: "department", members: [] },
  { id: "d-legal", name: "Legal", kind: "department", members: [] },
  { id: "g-lead", name: "Leadership", kind: "group", members: [] },
];
const trees = [
  {
    vaultId: "v1",
    folders: [
      { id: "f-hr", path: "HR" },
      { id: "f-lc", path: "Legal/Contracts" },
      { id: "f-pay", path: "Finance/Payroll" },
      { id: "f-eng", path: "Engineering" },
    ],
    notes: [
      { id: "n1", relPath: "HR/Leave.md" },
      { id: "n2", relPath: "hr/Policies/Pay.md" },
      { id: "n3", relPath: "HRX/Other.md" },
      { id: "n4", relPath: "Legal/Contracts/NDA.md" },
    ],
  },
];
const managed: ManagedFolder[] = [
  { folderId: "f-lc", vaultId: "v1", path: "Legal/Contracts", ownerGroupId: "d-legal", allowedModels: ["assistant-large", "not-listed"], allowedTools: [] },
  { folderId: "f-hr", vaultId: "v1", path: "HR", ownerGroupId: "d-hr", allowedModels: null, allowedTools: null },
  { folderId: "f-pay", vaultId: "v1", path: "Finance/Payroll", ownerGroupId: "gone", allowedModels: [], allowedTools: [] },
];

describe("the managed spaces table", () => {
  it("states the server's four rules", () => {
    expect(MANAGED_RULES.map((r) => r.title)).toEqual([
      "No public links",
      "Shared only with its department",
      "Export by owners/admins",
      "AI only through approved models",
    ]);
  });

  it("names nested folders the mockup's way and counts notes under them", () => {
    expect(displayPath("Legal/Contracts")).toBe("Legal / Contracts");
    expect(notesUnder("HR", "v1", trees)).toBe(2);
    expect(notesUnder("HR", "other", trees)).toBe(0);
  });

  it("narrows a space's lists by the allowlist and never widens them", () => {
    expect(effectiveAllowed(null, allowlist.models)).toEqual({ kind: "names", names: ["assistant-large", "assistant-small", "summarizer-v2"], followsAllowlist: true });
    expect(effectiveAllowed(["assistant-large", "not-listed"], allowlist.models)).toEqual({ kind: "names", names: ["assistant-large"], followsAllowlist: false });
    expect(effectiveAllowed([], allowlist.models)).toEqual({ kind: "none", followsAllowlist: false });
    expect(effectiveAllowed(null, [])).toEqual({ kind: "none", followsAllowlist: true });
  });

  it("builds one row per space by path, with its owner and note count", () => {
    const rows = managedRows(managed, groups, allowlist, trees);
    expect(rows.map((r) => [r.label, r.owner?.name ?? null, r.notes])).toEqual([
      ["Finance / Payroll", null, 0],
      ["HR", "HR", 2],
      ["Legal / Contracts", "Legal", 1],
    ]);
    expect(rows[0].models.kind).toBe("none");
    expect(noneText("models")).toBe("None — AI can't read this folder");
    expect(noneText("tools")).toBe("None");
  });
});

describe("the edit drawer", () => {
  it("offers departments first, then groups", () => {
    expect(ownerOptions(groups).map((o) => o.label)).toEqual(["No owning department", "HR", "Legal", "Leadership (group)"]);
    expect(ownerNote("HR")).toBe("Teams other than HR can't be given access to this folder, except by an owner or admin.");
    expect(ownerNote(null)).toMatch(/only owners and admins/);
  });

  it("opens on what the space allows now and sends null when everything is on", () => {
    const hr = draftFor(managed[1], allowlist);
    expect(hr.models).toEqual(["assistant-large", "assistant-small", "summarizer-v2"]);
    expect(draftBody(hr, allowlist)).toEqual({ ownerGroupId: "d-hr", allowedModels: null, allowedTools: null });
    const narrowed = { ...hr, models: toggle(hr.models, "assistant-small", false), tools: [], ownerGroupId: "" };
    expect(draftBody(narrowed, allowlist)).toEqual({ ownerGroupId: null, allowedModels: ["assistant-large", "summarizer-v2"], allowedTools: [] });
    // A name no longer on the allowlist is dropped from the draft.
    expect(draftFor(managed[0], allowlist).models).toEqual(["assistant-large"]);
    expect(toggle(["b"], "a", true)).toEqual(["a", "b"]);
    // With an empty allowlist there is nothing to follow: an empty list stays empty.
    expect(draftBody({ folderId: "f", ownerGroupId: "", models: [], tools: [] }, { models: [], tools: [] })).toEqual({
      ownerGroupId: null,
      allowedModels: [],
      allowedTools: [],
    });
  });

  it("lists only folders that aren't managed yet", () => {
    expect(markableFolders(trees, managed).map((f) => f.label)).toEqual(["Engineering"]);
  });
});

describe("who uses a name", () => {
  const ids: ServiceIdentity[] = [
    { id: "s1", organizationId: "o", participantId: "p1", name: "Handbook bot", maxPermission: "view", groupId: null, folderIds: [], createdAt: "", revokedAt: null },
    { id: "s2", organizationId: "o", participantId: "p2", name: "Old bot", maxPermission: "view", groupId: null, folderIds: [], createdAt: "", revokedAt: "2026-01-01" },
  ];
  const tok = (id: string, model: string, tool: string | null, revokedAt: string | null = null): ServiceToken => ({
    id,
    identityId: "s1",
    name: "t",
    tokenPrefix: "svc_x",
    model,
    tool,
    createdAt: "",
    lastUsedAt: null,
    useCount: 0,
    revokedAt,
  });
  it("names the Ask and live identities with live tokens", () => {
    const u = usedBy(
      ids,
      new Map([
        ["s1", [tok("a", "assistant-large", "web-search"), tok("b", "assistant-small", null, "2026-01-01")]],
        ["s2", [tok("c", "summarizer-v2", null)]],
      ]),
      { configured: true, model: "assistant-large", allowed: true },
    );
    expect(usedByText(u.models.get("assistant-large"))).toBe("Ask, Handbook bot");
    expect(u.models.has("assistant-small")).toBe(false);
    expect(u.models.has("summarizer-v2")).toBe(false);
    expect(usedByText(u.tools.get("web-search"))).toBe("Handbook bot");
    expect(usedBy([], new Map(), { configured: false, model: "x", allowed: false }).models.size).toBe(0);
  });
});

describe("the footer and errors", () => {
  const e = (at: string, outcome: "refused" | "allowed"): EgressAuditEntry => ({
    id: at,
    at,
    actorKind: "user",
    actorId: "u",
    tokenId: null,
    participantId: null,
    action: "public_link",
    destination: "public_link",
    docIds: [],
    managedFolderIds: [],
    outcome,
    reason: null,
    tool: null,
  });
  it("counts this week's refusals only", () => {
    expect(refusalsThisWeek([e("2026-11-25T10:00:00Z", "refused"), e("2026-11-24T10:00:00Z", "refused"), e("2026-11-25T10:00:00Z", "allowed"), e("2026-11-01T10:00:00Z", "refused")], NOW)).toBe(
      "2 refusals this week",
    );
    expect(refusalsThisWeek([e("2026-11-25T10:00:00Z", "refused")], NOW)).toBe("1 refusal this week");
    expect(refusalsThisWeek([], NOW)).toBeNull();
  });
  it("puts refusals in plain words", () => {
    expect(managedErrorText({ status: 400, body: { error: "invalid_allowlist" } })).toMatch(/can't be saved/);
    expect(managedErrorText({ status: 404, body: { error: "Unknown group" } })).toMatch(/no longer exists/);
    expect(managedErrorText({ status: 403, body: { error: "owner_or_admin_required" } })).toMatch(/owners and admins/);
  });
});
