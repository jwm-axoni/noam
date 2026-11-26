import { mcpReadEgress, mcpWriteCheck } from "../egress/policy.js";
import { McpToolError, egressGate, type McpContext } from "../mcp/service.js";
import { currentApprovalRevision } from "../approvals/store.js";
import { aiGovernance } from "../governance/ai.js";
import { mcpDocPermission } from "../permissions/mcp-access.js";
import { orgRole } from "../permissions/lookup.js";
import {
  CommentInputError,
  addReply,
  contextAround,
  createThread,
  findQuote,
  listThreads,
  noteForComments,
  setResolved,
  threadById,
  validateBody,
  type CommentActor,
  type NoteRow,
  type ThreadRow,
} from "./store.js";

/**
 * The MCP side of inline comments (migration 044): list_comments,
 * add_comment, reply_comment, resolve_comment. Same rules as the web
 * (`http/routes/comments.ts`): reading the note is enough to read and write
 * its comments, resolving needs edit access, your own thread, or (for a
 * person's own token) a vault owner/admin role.
 *
 * Every call is gated like `read_note` (`mcpDocPermission` + `mcpReadEgress`:
 * a comment quotes the note, and an anchor check tells the caller whether text
 * is in it), and every write also passes `mcpWriteCheck` with the note's
 * folder as the destination, so service-token approval and managed-space run
 * taint apply to a comment exactly as to an edit of that note. Agents never
 * see who is mentioned or their user ids: only names.
 *
 * Freshness governance applies as to `read_note`: under `hidden` a stale note's
 * comments are refused (`stale_hidden`), and under `approved_text_flag`, where
 * `read_note` serves a stale note's approved text (when it has one), quotes (excerpts of the LIVE
 * text) are withheld and `add_comment` takes no `quote` (it would answer
 * whether text is in the live note), so only whole-page comments are added.
 */

function actorOf(ctx: McpContext): CommentActor {
  const { auth } = ctx;
  return {
    userId: auth.kind === "service" ? null : auth.userId,
    participantId: auth.participantId,
    via: "mcp",
  };
}

function inputError(err: unknown): never {
  if (err instanceof CommentInputError) throw new McpToolError(err.message);
  throw err;
}

/** True when the live text of this note must not reach the caller. */
type Gated = NoteRow & { liveWithheld: boolean };

async function gate(ctx: McpContext, docId: string, tool: string, write: boolean): Promise<Gated> {
  const note = await noteForComments(docId);
  if (!note) throw new McpToolError(`Unknown note: ${docId}`, { code: "not_found" });
  if (note.orgId !== ctx.auth.organizationId) {
    throw new McpToolError("This note is outside the scope of this token", { code: "not_found" });
  }
  const perm = await mcpDocPermission(ctx.auth, docId);
  if (perm === "none") throw new McpToolError("You do not have access to this note", { code: "forbidden" });
  await egressGate(() => mcpReadEgress(ctx.auth, [docId], tool));
  const gov = await aiGovernance(ctx.auth.organizationId, [docId]);
  const stale = gov?.isStale(docId) ?? false;
  if (gov?.mode === "hidden" && stale) {
    throw new McpToolError(
      "stale_hidden: this note is stale and this vault's policy keeps stale notes from AI reads until it is reviewed",
      { code: "forbidden", data: { code: "stale_hidden", freshness: gov.freshness(docId) } },
    );
  }
  if (write) await egressGate(() => mcpWriteCheck(ctx.auth, note.folderId, [docId], tool));
  // As read_note: the approved text is served only when there is one.
  const liveWithheld =
    gov?.mode === "approved_text_flag" && stale && (await currentApprovalRevision(docId)) !== null;
  return { ...note, liveWithheld };
}

async function threadGate(ctx: McpContext, threadId: string, tool: string): Promise<{ thread: ThreadRow; note: NoteRow }> {
  const thread = await threadById(threadId);
  if (!thread) throw new McpToolError(`Unknown comment thread: ${threadId}`, { code: "not_found" });
  const note = await gate(ctx, thread.docId, tool, true);
  return { thread, note };
}

export async function listCommentsTool(ctx: McpContext, docId: string, includeResolved: boolean) {
  const note = await gate(ctx, docId, "list_comments", false);
  const { threads, truncated } = await listThreads(docId);
  const shown = includeResolved ? threads : threads.filter((t) => !t.resolved);
  return {
    docId,
    truncated,
    open: threads.filter((t) => !t.resolved).length,
    resolved: threads.filter((t) => t.resolved).length,
    threads: shown.map((t) => ({
      threadId: t.id,
      quote: note.liveWithheld ? null : t.anchor.quote,
      ...(note.liveWithheld && t.anchor.quote !== null ? { quoteWithheld: true } : {}),
      status: t.resolved ? "resolved" : "open",
      ...(t.resolved ? { resolvedAt: t.resolved.at, resolvedBy: t.resolved.by?.name ?? null } : {}),
      comments: t.comments.map((c) => ({
        commentId: c.id,
        author: c.author.name,
        authorKind: c.author.kind,
        via: c.via,
        body: c.body,
        createdAt: c.createdAt,
        ...(c.editedAt ? { editedAt: c.editedAt } : {}),
      })),
    })),
  };
}

export async function addCommentTool(
  ctx: McpContext,
  input: { docId: string; body: string; quote?: string; prefix?: string; suffix?: string },
) {
  const note = await gate(ctx, input.docId, "add_comment", true);
  let body: string;
  try {
    body = validateBody(input.body);
  } catch (err) {
    inputError(err);
  }
  let anchor = { quote: null as string | null, prefix: "", suffix: "", rel: null as string | null };
  if (input.quote !== undefined) {
    if (input.quote.length === 0 || input.quote.length > 1000) {
      throw new McpToolError("quote must be 1 to 1000 characters of the note's text");
    }
    if (note.liveWithheld) {
      throw new McpToolError(
        "quote_withheld: this note is stale and its vault serves AI reads its approved text, so a comment on it can only be on the whole page (leave out quote)",
        { code: "forbidden", data: { code: "quote_withheld" } },
      );
    }
    const text = await ctx.docWriter.readContent(note.vaultId, note.docId);
    const hit = findQuote(text, input.quote, input.prefix ?? "", input.suffix ?? "");
    if ("error" in hit) {
      throw new McpToolError(
        hit.error === "not_found"
          ? "quote was not found in the note's current text (read_note first, and copy it exactly)"
          : `quote appears ${hit.count} times; pass prefix and/or suffix (the text just before/after it) to pick one`,
        { data: { code: hit.error === "not_found" ? "quote_not_found" : "quote_ambiguous" } },
      );
    }
    anchor = {
      quote: input.quote,
      ...contextAround(text, hit.index, hit.index + input.quote.length),
      rel: null,
    };
  }
  const threadId = await createThread(note, anchor, body, [], actorOf(ctx));
  ctx.onCommentsChanged?.(note.vaultId, note.docId);
  return { threadId, docId: note.docId, quote: anchor.quote, status: "open" };
}

export async function replyCommentTool(ctx: McpContext, threadId: string, bodyIn: string) {
  const { thread, note } = await threadGate(ctx, threadId, "reply_comment");
  let body: string;
  try {
    body = validateBody(bodyIn);
  } catch (err) {
    inputError(err);
  }
  const commentId = await addReply(thread, body, [], actorOf(ctx));
  ctx.onCommentsChanged?.(note.vaultId, note.docId);
  return { threadId, commentId, docId: note.docId };
}

export async function resolveCommentTool(ctx: McpContext, threadId: string, resolved: boolean) {
  const { thread, note } = await threadGate(ctx, threadId, "resolve_comment");
  const { auth } = ctx;
  const perm = await mcpDocPermission(auth, note.docId);
  const own =
    (auth.participantId !== null && thread.createdParticipant === auth.participantId) ||
    // An agent's thread is the agent's, never its token minter's.
    (auth.kind === "user" && thread.createdBy === auth.userId && !thread.createdByAgent);
  const role = auth.kind === "user" ? await orgRole(note.orgId, auth.userId) : null;
  if (perm !== "edit" && !own && role !== "owner" && role !== "admin") {
    throw new McpToolError(
      "Only the thread's starter, someone who can edit the note, or a vault admin can resolve it",
      { code: "forbidden" },
    );
  }
  await setResolved(thread.id, resolved, actorOf(ctx));
  ctx.onCommentsChanged?.(note.vaultId, note.docId);
  return { threadId, docId: note.docId, status: resolved ? "resolved" : "open" };
}
