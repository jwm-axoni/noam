// Your settings › Connections (picked option B, mockups in
// docs/design/connections/): the AI tools a person has connected to this
// workspace as themselves, and how to add one. Pure: every word and decision
// the page draws is here, so it is unit-tested in Node.

import type { MyConnection } from "../lib/connectionsTypes";
import { relativeTime } from "./homeModel";

export type { MyConnection, MyConnections } from "../lib/connectionsTypes";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function day(iso: string | null): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const d = new Date(t);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** Two letters for the row's badge, from the name the tool gave itself. */
export function initials(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("claude code")) return "CC";
  if (n.includes("codex")) return "Cx";
  if (n.includes("claude")) return "CD";
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).replace(/^./, (c) => c.toUpperCase());
  return (words[0][0] + words[1][0]).toUpperCase();
}

/** One "Connected" row: its title and the quiet line under it. */
export function connectionRow(c: MyConnection, now: number): { title: string; meta: string; badge: string } {
  if (c.kind === "signin") {
    const used = relativeTime(c.refreshedAt, now);
    return {
      title: c.name.trim() || "An AI tool",
      meta: [`Signed in ${day(c.connectedAt)}`, used && `last active ${used}`, "works as you"].filter(Boolean).join(" · "),
      badge: initials(c.name),
    };
  }
  const used = c.lastUsedAt ? `last used ${relativeTime(c.lastUsedAt, now)}` : "never used";
  const ends = c.expiresAt ? (Date.parse(c.expiresAt) <= now ? "expired" : `stops working ${day(c.expiresAt)}`) : "";
  return {
    title: `${c.name.trim() || "Personal token"} · token ${c.tokenPrefix}`,
    meta: [`Made ${day(c.connectedAt)}`, used, ends].filter(Boolean).join(" · "),
    badge: initials(c.lastClient ?? c.name),
  };
}

/** The "Add a tool" rows, in the mockup's order. `copy` is exactly what the Copy button puts on the clipboard. */
export interface ToolSetup {
  id: "claude-code" | "codex" | "claude-desktop" | "other";
  name: string;
  badge: string;
  how: string;
  copy: string;
}

export function toolSetups(mcpUrl: string): ToolSetup[] {
  return [
    {
      id: "claude-code",
      name: "Claude Code",
      badge: "CC",
      how: "Paste these two lines in your terminal. The second opens your browser to sign in, so there's no token to copy.",
      copy: `claude mcp add --transport http noam ${mcpUrl}\nclaude mcp login noam`,
    },
    {
      id: "codex",
      name: "Codex",
      badge: "Cx",
      how: "Add this to ~/.codex/config.toml, then run codex mcp login noam to sign in.",
      copy: `[mcp_servers.noam]\nurl = "${mcpUrl}"`,
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop and Cowork",
      badge: "CD",
      how: "Settings › Connectors › Add custom connector, then paste this address and sign in.",
      copy: mcpUrl,
    },
    {
      id: "other",
      name: "Another tool",
      badge: "⋯",
      how: "Any MCP tool that can sign in through the browser. Give it this address.",
      copy: mcpUrl,
    },
  ];
}

/** What a disconnect asks before it signs a tool out. */
export function disconnectQuestion(c: MyConnection): string {
  const name = c.name.trim() || (c.kind === "token" ? "this token" : "this tool");
  return c.kind === "signin"
    ? `Sign ${name} out of this workspace? It stops reaching your notes until you sign it back in.`
    : `Revoke ${name}? Anything using it stops working right away.`;
}

/** A refusal in plain words. */
export function connectionsErrorText(status: number | null): string {
  if (status === 403) return "You're not a member of this workspace.";
  if (status === 404) return "That connection is already gone. The list is up to date now.";
  return "Something went wrong. Try again in a moment.";
}

/** What a person sees instead of the setup steps when an admin allows only the company's AI. */
export function lockedNotice(workspaceName: string): { title: string; body: string; row: string } {
  const where = workspaceName.trim() || "this workspace";
  return {
    title: "Your admin allows only the company's AI",
    body: `You can still use Ask on any page. To connect your own Claude Code, Codex or Claude Desktop, ask an admin of ${where}.`,
    row: "Not available in this workspace",
  };
}
