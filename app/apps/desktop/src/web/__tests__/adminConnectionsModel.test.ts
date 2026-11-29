import { describe, expect, it } from "vitest";
import {
  adminConnectionsErrorText,
  aiCards,
  keyProblem,
  policyChoices,
  policyConfirm,
  policyNote,
  policySaved,
  signInCards,
  type ConnectionsOverview,
} from "../adminConnectionsModel";
import { lockedNotice } from "../myConnectionsModel";

const NOW = Date.parse("2026-11-29T20:00:00Z");

function overview(patch: Partial<{ [K in keyof ConnectionsOverview]: Partial<ConnectionsOverview[K]> }> = {}): ConnectionsOverview {
  const base: ConnectionsOverview = {
    ai: {
      personalTools: "allowed",
      anthropicKey: { source: null, last4: null },
      model: "claude-sonnet-5-5",
      updatedAt: null,
      signOutPreview: { tools: 0, people: 0 },
    },
    signIn: {
      emailPassword: true,
      passwordReset: true,
      google: { on: false, redirectUrl: "https://n.example/api/auth/callback/google" },
      sso: {
        on: false,
        name: null,
        issuer: null,
        redirectUrl: "https://n.example/api/auth/sso/oidc/callback",
        initiateUrl: "https://n.example/api/auth/sso/oidc/initiate",
        startUrl: "https://n.example/api/auth/sso/oidc/start",
      },
    },
    directory: { scimUrl: "https://n.example/scim/v2", tokens: 0, lastUsedAt: null },
    agents: { serviceIdentities: 0 },
  };
  return {
    ai: { ...base.ai, ...patch.ai },
    signIn: { ...base.signIn, ...patch.signIn },
    directory: { ...base.directory, ...patch.directory },
    agents: { ...base.agents, ...patch.agents },
  } as ConnectionsOverview;
}

describe("admin Connections model", () => {
  it("draws the sign-in cards in the mockup's order, off by default", () => {
    const cards = signInCards(overview(), NOW);
    expect(cards.map((c) => c.id)).toEqual(["sso", "scim", "google", "email"]);
    expect(cards[0]).toMatchObject({ title: "Company sign-in (SSO)", pill: { text: "Off" }, action: { kind: "drawer", label: "Set up", soft: true } });
    expect(cards[1]).toMatchObject({ pill: { text: "Off" }, action: { kind: "page", page: "groups", label: "Set up" } });
    expect(cards[2]).toMatchObject({ action: { label: "Connect", soft: true } });
    expect(cards[3]).toMatchObject({ pill: { text: "On" }, action: null });
  });

  it("names the identity provider once it is on, and says when account sync last ran", () => {
    const cards = signInCards(
      overview({
        signIn: { sso: { ...overview().signIn.sso, on: true, name: "Okta", issuer: "https://acme.okta.example" } } as any,
        directory: { tokens: 1, lastUsedAt: "2026-11-29T19:52:00Z" },
      }),
      NOW,
    );
    expect(cards[0]).toMatchObject({ title: "Okta", badge: "O", pill: { text: "On", tone: "green" }, action: { label: "Manage", soft: false } });
    expect(cards[1].sub).toBe("1 sync token · last synced 8m ago");
    expect(cards[1].pill).toEqual({ text: "Connected", tone: "green" });
    const waiting = signInCards(overview({ directory: { tokens: 2 } }), NOW)[1];
    expect(waiting.sub).toBe("2 sync tokens · not used yet");
    expect(waiting.pill).toEqual({ text: "Waiting", tone: "amber" });
  });

  it("draws the AI cards: the Ask key and company agents", () => {
    const off = aiCards(overview());
    expect(off[0]).toMatchObject({ title: "Anthropic", pill: { text: "Not set up", tone: "amber" }, action: { label: "Add API key", soft: true } });
    expect(off[1]).toMatchObject({ pill: null, action: { page: "service", label: "Set up" } });
    const on = aiCards(overview({ ai: { anthropicKey: { source: "server", last4: null } }, agents: { serviceIdentities: 2 } }));
    expect(on[0].sub).toMatch(/set on the server/);
    expect(on[0].pill).toEqual({ text: "On", tone: "green" });
    expect(on[1]).toMatchObject({ sub: "2 agents with their own tokens", pill: { text: "2 live" }, action: { label: "Manage" } });
  });

  it("says so when the saved key can no longer be read", () => {
    const broken = aiCards(overview({ ai: { anthropicKey: { source: "workspace", last4: "WXYZ", unreadable: true } } }))[0];
    expect(broken.pill).toEqual({ text: "Key can't be read", tone: "amber" });
    expect(broken.sub).toMatch(/Add it again/);
    expect(broken.action).toMatchObject({ label: "Add again", soft: true });
  });

  it("words the policy choice, its note and its confirm with real counts", () => {
    expect(policyChoices().map((c) => c.value)).toEqual(["company_only", "allowed"]);
    expect(policyNote(overview())).toMatch(/signs nobody out right now/);
    const busy = overview({ ai: { signOutPreview: { tools: 14, people: 9 } } });
    expect(policyNote(busy)).toBe("Switching to “Only the company's AI” signs out 14 connected tools across 9 people. You'll be asked to confirm.");
    expect(policyConfirm(busy)).toMatch(/^This signs out 14 connected tools across 9 people right away\./);
    expect(policyConfirm(overview({ ai: { signOutPreview: { tools: 1, people: 1 } } }))).toMatch(/1 connected tool across 1 person/);
    expect(policyNote(overview({ ai: { personalTools: "company_only" } }))).toMatch(/notice/);
    expect(policySaved("company_only", { tools: 3, people: 2 })).toBe("Saved. Signed out 3 tools across 2 people.");
    expect(policySaved("allowed", { tools: 0, people: 0 })).toMatch(/again/);
  });

  it("checks a key the way the server does, before sending it", () => {
    expect(keyProblem("")).toBe("Paste the API key.");
    expect(keyProblem("short")).toMatch(/doesn't look/);
    expect(keyProblem("sk-ant-api03 with spaces in it ok")).toMatch(/doesn't look/);
    expect(keyProblem(`  sk-ant-api03-${"x".repeat(30)}  `)).toBeNull();
  });

  it("puts refusals in plain words", () => {
    expect(adminConnectionsErrorText(409, "server_key_set")).toMatch(/always wins/);
    expect(adminConnectionsErrorText(403)).toMatch(/owner or admin/);
    expect(adminConnectionsErrorText(null)).toMatch(/Couldn't reach/);
  });

  it("tells a person their admin allows only the company's AI", () => {
    const n = lockedNotice("Acme Co");
    expect(n.title).toBe("Your admin allows only the company's AI");
    expect(n.body).toMatch(/ask an admin of Acme Co\.$/);
    expect(lockedNotice("").body).toMatch(/this workspace/);
  });
});
