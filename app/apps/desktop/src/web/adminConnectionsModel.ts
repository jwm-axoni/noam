// Vault settings › Connections (picked option B, docs/design/connections/,
// plus the picked "Whose AI people can use" option A, docs/design/connections/
// ai-policy-*). Every word and decision the admin page draws lives here, pure.

import type { ConnectionsOverview, PersonalTools } from "../lib/connectionsTypes";
import { relativeTime } from "./homeModel";

export type { ConnectionsOverview, PersonalTools } from "../lib/connectionsTypes";

export type CardId = "sso" | "scim" | "google" | "email" | "anthropic" | "agents";
export type CardAction =
  | { kind: "drawer"; drawer: "sso" | "google" | "key"; label: string; soft: boolean }
  | { kind: "page"; page: "groups" | "service"; label: string }
  | null;
export type PillTone = "green" | "amber" | "plain";

export interface Card {
  id: CardId;
  title: string;
  badge: string;
  sub: string;
  pill: { text: string; tone: PillTone } | null;
  action: CardAction;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function signInCards(o: ConnectionsOverview, now: number): Card[] {
  const { sso, google, passwordReset } = o.signIn;
  const { tokens, lastUsedAt } = o.directory;
  const ssoName = sso.name?.trim() || "Company sign-in";
  return [
    {
      id: "sso",
      title: sso.on ? ssoName : "Company sign-in (SSO)",
      badge: (sso.on ? ssoName : "SSO").slice(0, 1).toUpperCase(),
      sub: "Okta, Entra ID or another OpenID provider",
      pill: sso.on ? { text: "On", tone: "green" } : { text: "Off", tone: "plain" },
      action: { kind: "drawer", drawer: "sso", label: sso.on ? "Manage" : "Set up", soft: !sso.on },
    },
    {
      id: "scim",
      title: "Account sync (SCIM)",
      badge: "⟳",
      sub:
        tokens === 0
          ? "People and departments come from your identity provider"
          : lastUsedAt
            ? `${plural(tokens, "sync token")} · last synced ${relativeTime(lastUsedAt, now)}`
            : `${plural(tokens, "sync token")} · not used yet`,
      pill: lastUsedAt ? { text: "Connected", tone: "green" } : tokens > 0 ? { text: "Waiting", tone: "amber" } : { text: "Off", tone: "plain" },
      action: { kind: "page", page: "groups", label: tokens > 0 ? "Manage" : "Set up" },
    },
    {
      id: "google",
      title: "Google Workspace",
      badge: "G",
      sub: "Sign in with a company Google account",
      pill: google.on ? { text: "On", tone: "green" } : { text: "Off", tone: "plain" },
      action: { kind: "drawer", drawer: "google", label: google.on ? "Manage" : "Connect", soft: !google.on },
    },
    {
      id: "email",
      title: "Email and password",
      badge: "✉",
      sub: passwordReset ? "For people outside your directory" : "For people outside your directory · no reset emails",
      pill: { text: "On", tone: "green" },
      action: null,
    },
  ];
}

export function aiCards(o: ConnectionsOverview): Card[] {
  const { source, unreadable } = o.ai.anthropicKey;
  const agents = o.agents.serviceIdentities;
  const broken = source === "workspace" && Boolean(unreadable);
  return [
    {
      id: "anthropic",
      title: "Anthropic",
      badge: "A",
      sub: broken
        ? "The saved key can't be read on this server. Add it again."
        : source === "server"
          ? "Powers everyone's Ask helper · key set on the server"
          : "Powers everyone's Ask helper",
      pill: broken ? { text: "Key can't be read", tone: "amber" } : source ? { text: "On", tone: "green" } : { text: "Not set up", tone: "amber" },
      action: { kind: "drawer", drawer: "key", label: broken ? "Add again" : source ? "Manage" : "Add API key", soft: broken || !source },
    },
    {
      id: "agents",
      title: "Company agents",
      badge: "✦",
      sub: agents > 0 ? `${plural(agents, "agent")} with their own tokens` : "Agents that work for the company, not one person",
      pill: agents > 0 ? { text: `${agents} live`, tone: "green" } : null,
      action: { kind: "page", page: "service", label: agents > 0 ? "Manage" : "Set up" },
    },
  ];
}

/** The two choices of "Whose AI people can use", in the picked mockup's order. */
export function policyChoices(): { value: PersonalTools; title: string; body: string }[] {
  return [
    {
      value: "company_only",
      title: "Only the company's AI",
      body: "Ask uses the company's Anthropic key. People can't connect their own Claude Code, Codex or other tools, and any they connected are signed out.",
    },
    {
      value: "allowed",
      title: "The company's AI, and their own tools",
      body: "Ask uses the company's key. People may also connect their own tools under Your settings › Connections. Each tool sees only what that person can see.",
    },
  ];
}

/** The quiet line under the choice: what switching to company-only would do now. */
export function policyNote(o: ConnectionsOverview): string {
  if (o.ai.personalTools === "company_only") {
    return "People see a notice under Your settings › Connections instead of the setup steps. Company agents keep working.";
  }
  const { tools, people } = o.ai.signOutPreview;
  if (tools === 0) return "Switching to “Only the company's AI” signs nobody out right now. Company agents keep working.";
  return `Switching to “Only the company's AI” signs out ${plural(tools, "connected tool")} across ${plural(people, "person", "people")}. You'll be asked to confirm.`;
}

/** The confirm shown before a switch to company-only is saved. */
export function policyConfirm(o: ConnectionsOverview): string {
  const { tools, people } = o.ai.signOutPreview;
  const out = tools === 0 ? "Nobody is signed out right now." : `This signs out ${plural(tools, "connected tool")} across ${plural(people, "person", "people")} right away.`;
  return `${out} People can still use Ask on any page, and company agents keep working.`;
}

export function policySaved(value: PersonalTools, signedOut: { tools: number; people: number }): string {
  if (value === "allowed") return "Saved. People can connect their own tools again.";
  return signedOut.tools === 0
    ? "Saved. Only the company's AI can be used now."
    : `Saved. Signed out ${plural(signedOut.tools, "tool")} across ${plural(signedOut.people, "person", "people")}.`;
}

/** What a key typed into the field is wrong with, before anything is sent (the server's rule). */
export function keyProblem(raw: string): string | null {
  const key = raw.trim();
  if (!key) return "Paste the API key.";
  if (key.length < 20 || key.length > 400 || /\s/.test(key)) return "That doesn't look like an API key.";
  return null;
}

/** The server's environment variables a sign-in method is set with, as a block to copy. */
export function ssoEnvBlock(): string {
  return ["OIDC_ISSUER=https://your-company.okta.com", "OIDC_CLIENT_ID=", "OIDC_CLIENT_SECRET=", "OIDC_DISPLAY_NAME=Okta"].join("\n");
}
export function googleEnvBlock(): string {
  return ["GOOGLE_CLIENT_ID=", "GOOGLE_CLIENT_SECRET="].join("\n");
}

export function adminConnectionsErrorText(status: number | null, code?: string): string {
  if (code === "server_key_set") return "This server sets its own key, which always wins. Change it where you run Noam.";
  if (code === "invalid_key") return "That doesn't look like an API key.";
  if (status === 403) return "Only a workspace owner or admin can change connections.";
  if (status === 404) return "This workspace could not be found.";
  if (status === null) return "Couldn't reach the server. Check your connection and try again.";
  return "Something went wrong. Try again.";
}
