import { getRenameReviewTool, setRenameReviewTool } from "../governance/rename-review-mcp.js";
import {
  McpToolError,
  anchorBlock,
  appendNote,
  editBlock,
  listBlocks,
  createFolder,
  createNote,
  duplicateNote,
  setPageIcon,
  setPageProperty,
  listRelationships,
  addRelationship,
  removeRelationship,
  createDatabase,
  updateDatabase,
  deleteFolder,
  deleteNote,
  editNote,
  listFolders,
  listNotes,
  listVaults,
  moveFolderTool,
  moveNoteTool,
  readApprovedNote,
  listKnowledgeBase,
  submitForReview,
  readNote,
  queryKnowledgeTool,
  searchNotes,
  settleVerifiedWrites,
  updateNote,
  type McpContext,
  type NoteEdit,
} from "./service.js";
import type { KnowledgeQuery, PropertyPredicate } from "../knowledge/query.js";
import { getKnowledgeBaseSettingsTool, updateKnowledgeBaseSettingsTool } from "../knowledge/kb-settings-mcp.js";
import {
  getFactoryRequestTool,
  listFactoriesTool,
  submitFactoryRequestTool,
} from "../factory/mcp.js";
import {
  addCommentTool,
  listCommentsTool,
  replyCommentTool,
  resolveCommentTool,
} from "../comments/mcp.js";
import {
  editNewsTool,
  featurePageTool,
  postNewsTool,
  readHomeTool,
  removeNewsTool,
  unfeaturePageTool,
} from "../portal/mcp.js";
import { listTeamsTool, setTeamPlacementTool } from "../groups/mcp.js";
import { addSpaceAdminTool, listSpaceAdminsTool, removeSpaceAdminTool } from "../spaces/mcp.js";
import { deleteFilterTool, listFiltersTool, saveFilterTool } from "../filters/mcp.js";
import { deleteTypeTool, listTypesTool, saveTypeTool } from "../pagetypes/mcp.js";
import { filePageTool, listInboxTool } from "../inbox/mcp.js";
import { getIndexHealthTool, getSystemHealthTool, listAdminAuditTool, listSystemProblemsTool } from "../system/mcp.js";
import { getPageActivityTool, getUsageReportTool, ratePageTool } from "../analytics/mcp.js";
import { listMyConnectionsTool, getAiSettingsTool, setAiPolicyTool } from "../connections/mcp.js";

/**
 * The MCP tool catalog. Each entry carries a JSON-Schema `inputSchema` (sent to
 * clients via tools/list) and a handler that validates its args and calls the
 * gated service. Keep names snake_case and descriptions action-first — that's
 * what the calling model reads to pick a tool.
 */

type Args = Record<string, unknown>;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Hints per the MCP spec — helps clients label read vs destructive tools. */
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  handler: (ctx: McpContext, args: Args) => Promise<unknown>;
}

// ── tiny arg validators (McpToolError → surfaced as an isError tool result) ──

function reqStr(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new McpToolError(`Missing required string argument: ${key}`);
  }
  return v;
}

function optStr(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new McpToolError(`Argument ${key} must be a string`);
  return v;
}

function optNum(args: Args, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number") throw new McpToolError(`Argument ${key} must be a number`);
  return v;
}

function optBool(args: Args, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new McpToolError(`Argument ${key} must be a boolean`);
  return v;
}

/**
 * Like `optStr`, but keeps `null` distinct from absent.
 *
 * `optStr` collapses both to `undefined`, which the move tools read as "leave it
 * where it is" — so with `optStr` alone there is no way to express "move this to
 * the vault root", and that operation would be unreachable over MCP.
 */
function optStrOrNull(args: Args, key: string): string | null | undefined {
  if (!(key in args)) return undefined;
  const v = args[key];
  if (v === null) return null;
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new McpToolError(`Argument ${key} must be a string or null`);
  return v;
}

const S = (description: string) => ({ type: "string", description });

const KB_SETTING_KEYS = new Set(["reviewers", "draftWriters", "recheckDays", "overdueMode", "reviewersRequired", "typeRules", "sectionReviewers", "alsoNotify"]);

/** update_knowledge_base_settings' `changes`: an object of known keys only. */
function reqChanges(args: Args): Record<string, unknown> {
  const v = args.changes;
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new McpToolError("Missing required object argument: changes");
  }
  const unknown = Object.keys(v).filter((k) => !KB_SETTING_KEYS.has(k));
  if (unknown.length > 0) throw new McpToolError(`Unknown setting(s) in changes: ${unknown.join(", ")}`);
  return v as Record<string, unknown>;
}

const KNOWLEDGE_OPS = new Set<PropertyPredicate["op"]>([
  "eq",
  "contains",
  "lt",
  "lte",
  "gt",
  "gte",
]);

function boundedString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new McpToolError(`${label} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

/** Longest `near` text: a question, not a document. */
export const KNOWLEDGE_NEAR_MAX = 1_000;

/**
 * Convert the public flat MCP arguments into the internal bounded query.
 * `near` (a semantic entry point, #203) is the MCP tool's alone: it needs the
 * credential's search gates (`queryKnowledgeTool`), so every other caller of
 * this parser refuses it rather than silently ignoring it.
 */
export function parseKnowledgeArgs(
  args: Args,
  opts: { near?: boolean } = {},
): { vaultId: string; query: KnowledgeQuery } {
  const vaultId = boundedString(args.vaultId, "vaultId", 256);
  const query: KnowledgeQuery = {};
  if (args.text !== undefined) query.text = boundedString(args.text, "text", 4_096);
  if (args.near !== undefined) {
    if (!opts.near) throw new McpToolError("near is only available on the MCP query_knowledge tool");
    const near = boundedString(args.near, "near", KNOWLEDGE_NEAR_MAX);
    if (near.trim() === "") throw new McpToolError("near must contain some text");
    query.near = near;
  }
  if (args.consistency !== undefined) {
    if (args.consistency !== "current-only" && args.consistency !== "allow-stale") {
      throw new McpToolError("consistency must be current-only or allow-stale");
    }
    query.consistency = args.consistency;
  }
  const limit = optNum(args, "limit");
  const cursor = optStr(args, "cursor");
  if (limit !== undefined || cursor !== undefined) {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
      throw new McpToolError("limit must be an integer from 1 to 50");
    }
    if (cursor !== undefined && cursor.length > 8_192) {
      throw new McpToolError("cursor is too long");
    }
    query.page = { ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}) };
  }

  if (args.where !== undefined) {
    if (!Array.isArray(args.where) || args.where.length > 16) {
      throw new McpToolError("where must contain at most 16 predicates");
    }
    query.where = args.where.map((entry, index): PropertyPredicate => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new McpToolError(`where[${index}] must be an object`);
      }
      const row = entry as Args;
      const propertyId = boundedString(row.propertyId, `where[${index}].propertyId`, 64);
      if (typeof row.op !== "string" || !KNOWLEDGE_OPS.has(row.op as PropertyPredicate["op"])) {
        throw new McpToolError(`where[${index}].op is invalid`);
      }
      if (!["string", "number", "boolean"].includes(typeof row.value)) {
        throw new McpToolError(`where[${index}].value must be text, a number or a boolean`);
      }
      if (typeof row.value === "string" && row.value.length > 4_096) {
        throw new McpToolError(`where[${index}].value is too long`);
      }
      return {
        propertyId,
        op: row.op as PropertyPredicate["op"],
        value: row.value as PropertyPredicate["value"],
      };
    });
  }

  if (args.traverse !== undefined) {
    if (!args.traverse || typeof args.traverse !== "object" || Array.isArray(args.traverse)) {
      throw new McpToolError("traverse must be an object");
    }
    const row = args.traverse as Args;
    const fromDocId = boundedString(row.fromDocId, "traverse.fromDocId", 256);
    if (row.direction !== "outgoing" && row.direction !== "incoming") {
      throw new McpToolError("traverse.direction must be outgoing or incoming");
    }
    if (!Number.isInteger(row.maxDepth) || ![1, 2, 3, 4].includes(row.maxDepth as number)) {
      throw new McpToolError("traverse.maxDepth must be an integer from 1 to 4");
    }
    if (!Array.isArray(row.relationshipIds) || row.relationshipIds.length > 32) {
      throw new McpToolError("traverse.relationshipIds must contain at most 32 ids");
    }
    const relationshipIds = row.relationshipIds.map((value, index) =>
      boundedString(value, `traverse.relationshipIds[${index}]`, 64));
    query.traverse = {
      fromDocId,
      relationshipIds,
      direction: row.direction,
      maxDepth: row.maxDepth as 1 | 2 | 3 | 4,
    };
  }
  return { vaultId, query };
}

/** Validate `edit_note`'s `edits` argument into typed edits (McpToolError on a bad shape). */
function parseEdits(raw: unknown): NoteEdit[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new McpToolError("edit_note requires a non-empty `edits` array");
  }
  return raw.map((e, i): NoteEdit => {
    if (!e || typeof e !== "object") throw new McpToolError(`edits[${i}] must be an object`);
    const o = e as Args;
    const str = (key: string): string => {
      const v = o[key];
      if (typeof v !== "string") throw new McpToolError(`edits[${i}].${key} must be a string`);
      return v;
    };
    const all = optBool(o, "all");
    switch (o.type) {
      case "replace":
        return { type: "replace", find: str("find"), replace: str("replace"), ...(all !== undefined ? { all } : {}) };
      case "delete":
        return { type: "delete", find: str("find"), ...(all !== undefined ? { all } : {}) };
      case "insert_before":
        return { type: "insert_before", anchor: str("anchor"), text: str("text") };
      case "insert_after":
        return { type: "insert_after", anchor: str("anchor"), text: str("text") };
      default:
        throw new McpToolError(
          `edits[${i}].type must be one of replace, insert_before, insert_after, delete`,
        );
    }
  });
}

const BASE_TOOLS: McpTool[] = [
  {
    name: "list_vaults",
    description:
      "List the top-level note collections you can access, each with a vaultId. Start here to get a vaultId for the other tools.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => listVaults(ctx),
  },
  {
    name: "list_folders",
    description: "List every folder in a vault, with its path and parent.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults") },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listFolders(ctx, reqStr(a, "vaultId")),
  },
  {
    name: "list_notes",
    description:
      "List notes you can access in a vault (optionally within one folder, or only the pages a saved filter matches). Returns each note's docId, title, path and your permission.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        folderId: S("Optional folder id to list only that folder's notes"),
        filterId: S("Optional saved filter id from list_filters: list only the pages that filter matches"),
      },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listNotes(ctx, reqStr(a, "vaultId"), optStr(a, "folderId"), optStr(a, "filterId")),
  },
  {
    name: "read_note",
    description:
      "Read a note's full markdown content by its docId. Also returns its `revision` — pass it as expectedRevision to update_note / append_note / edit_note so a write is refused if the note changed in between. `approval.status` says whether this live text is the approved one (approved), has moved past an approval (draft), or was never approved (none).",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId from list_notes or search_notes") },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => readNote(ctx, reqStr(a, "docId")),
  },
  {
    name: "read_approved_note",
    description:
      "Read a note's APPROVED text: the exact content a vault owner/admin or reviewer approved, with its `revision`, when and by whom, plus `liveRevision` and `liveChanged` (the live note has been edited since). Returns status \"none\" with no content when the note has never been approved; it never falls back to the live text (use read_note for that). This is how a knowledge base page is read by anyone who reads it as published (see list_knowledge_base): they get the verified text and no draft details.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId from list_notes, search_notes or query_knowledge") },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => readApprovedNote(ctx, reqStr(a, "docId")),
  },
  {
    name: "list_knowledge_base",
    description:
      "List the knowledge base pages of a vault (each space's trusted area) and how you read each one. `access: \"published\"` pages are read as their verified text with read_approved_note; `access: \"live\"` pages are drafts you work on with read_note and the edit tools. `status` is draft, in_review or verified. A page nobody has verified yet is not listed for published-only readers, and agents always read published. A knowledge base's SECTIONS are the folders right under its own folder (a page right under it is in General): add a section with create_folder (parentId = the knowledge base's folderId), rename one with move_folder, and delete an empty one with delete_folder, exactly like the web's front page.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault (note collection) id from list_vaults") },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listKnowledgeBase(ctx, reqStr(a, "vaultId")),
  },
  {
    name: "submit_for_review",
    description:
      "Submit a knowledge base draft for review (Draft -> In review), exactly like the web's Submit for review. Needs edit access to the draft. Readers keep seeing the published version until a reviewer, a person, verifies it: there is no tool to verify or publish.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId of a knowledge base page"),
        message: S("Optional note for the reviewer (at most 1000 characters)"),
      },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => submitForReview(ctx, reqStr(a, "docId"), optStr(a, "message") ?? null),
  },
  {
    name: "search_notes",
    description:
      "Search the notes you can access in a vault. Ranking fuses keyword (BM25) and, when the workspace has meaning search on, vector similarity over each page's passages, one result per page. Pages with an approval are matched in their approved words. Each result has the page's docId, title, relPath and its best passages (`passages`: headingPath, blockId, text, the `revision` of the text it was cut from, and `reading` live or approved); the best passage's headingPath, blockId and revision are repeated on the result, for citing a section or calling edit_block. `access: \"published\"` pages are read only as their verified text: read them with read_approved_note.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        query: S("What to search for"),
        k: { type: "number", description: "Max results (default 10, max 50)" },
      },
      required: ["vaultId", "query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) =>
      searchNotes(ctx, reqStr(a, "vaultId"), reqStr(a, "query"), optNum(a, "k")),
  },
  {
    name: "query_knowledge",
    description:
      "Query the properties and named relationships of notes you can access. Supports typed property predicates, bounded incoming/outgoing traversal, current-index checks, and paginated source evidence. With `near`, the candidates are the notes you read live that search_notes ranks for that text (keyword and meaning search, one hop along links), best first, and the filters and traversal then narrow them; without it, results are in docId order. Like every query_knowledge filter, `near` covers only notes you can read live: a knowledge base page you may read only as published is not included (find it with search_notes and read it with read_approved_note). A cursor from a `near` query expires when the ranking changes between pages.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        text: S("Optional text to find in readable notes"),
        near: {
          type: "string",
          maxLength: KNOWLEDGE_NEAR_MAX,
          description:
            "Optional question or description: start from the notes search_notes would rank for it (same scope and egress rules), best first, then apply where/traverse/text. Only notes you read live: published-only knowledge base pages are left out (use search_notes for those)",
        },
        where: {
          type: "array",
          maxItems: 16,
          items: {
            type: "object",
            properties: {
              propertyId: S("Stable property definition id"),
              op: { type: "string", enum: ["eq", "contains", "lt", "lte", "gt", "gte"] },
              value: { type: ["string", "number", "boolean"] },
            },
            required: ["propertyId", "op", "value"],
            additionalProperties: false,
          },
        },
        traverse: {
          type: "object",
          properties: {
            fromDocId: S("Readable note docId to start from"),
            relationshipIds: {
              type: "array",
              maxItems: 32,
              items: S("Stable relationship definition id"),
            },
            direction: { type: "string", enum: ["outgoing", "incoming"] },
            maxDepth: { type: "integer", minimum: 1, maximum: 4 },
          },
          required: ["fromDocId", "relationshipIds", "direction", "maxDepth"],
          additionalProperties: false,
        },
        consistency: { type: "string", enum: ["current-only", "allow-stale"] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        cursor: S("Opaque nextCursor from the preceding page"),
      },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, args) => {
      const { vaultId, query } = parseKnowledgeArgs(args, { near: true });
      return queryKnowledgeTool(ctx, vaultId, query);
    },
  },
  {
    name: "create_note",
    description:
      "Create a new markdown note. relPath is the vault-relative path ending in .md (e.g. 'Ideas/draft.md'); every folder in it must already exist (see list_folders / create_folder). If you also pass folderId it must be the folder whose path is relPath's directory. Optionally seed its content.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        relPath: S("Vault-relative path ending in .md, e.g. 'Ideas/draft.md'"),
        title: S("Optional display title (defaults to the filename)"),
        folderId: S("Optional folder id; must match relPath's directory. Usually omit it — the folder is resolved from relPath."),
        content: S("Optional initial markdown content"),
      },
      required: ["vaultId", "relPath"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      createNote(ctx, {
        vaultId: reqStr(a, "vaultId"),
        relPath: reqStr(a, "relPath"),
        title: optStr(a, "title"),
        folderId: optStr(a, "folderId"),
        content: optStr(a, "content"),
      }),
  },
  {
    name: "update_note",
    description:
      "Replace a note's entire markdown content. Prefer edit_note for a change to part of a note. Pass expectedRevision (from read_note) so the write is refused if the note changed since you read it.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        content: S("The new full markdown content"),
        expectedRevision: S(
          "The `revision` read_note returned. If the note no longer matches, the write is refused with a conflict — read again and retry.",
        ),
      },
      required: ["docId", "content"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) =>
      updateNote(ctx, reqStr(a, "docId"), reqStr(a, "content"), optStr(a, "expectedRevision")),
  },
  {
    name: "append_note",
    description:
      "Append text to the end of a note's markdown content. Pass an idempotencyKey when you may retry the call, so a retry cannot append the text twice.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        text: S("Markdown to append to the end of the note"),
        expectedRevision: S("Optional `revision` from read_note; refuses the append if the note changed."),
        idempotencyKey: S(
          "Optional caller-chosen key (e.g. a UUID). A repeat with the same key returns the first result instead of appending again.",
        ),
      },
      required: ["docId", "text"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      appendNote(ctx, reqStr(a, "docId"), reqStr(a, "text"), {
        expectedRevision: optStr(a, "expectedRevision"),
        idempotencyKey: optStr(a, "idempotencyKey"),
      }),
  },
  {
    name: "edit_note",
    description:
      "Make targeted edits to a note without resending the whole body: replace exact text, insert before/after an anchor, or delete exact text. Each anchor must match exactly once (or set all: true for replace/delete); a missing or ambiguous anchor refuses the whole call with nothing written. Edits apply in order. Pass expectedRevision from read_note to also refuse the call if the note changed since you read it.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        expectedRevision: S("Optional `revision` from read_note; refuses the edit if the note changed."),
        edits: {
          type: "array",
          minItems: 1,
          description: "Edits to apply in order, each matched against the text as left by the previous one.",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["replace", "insert_before", "insert_after", "delete"],
                description: "What to do at the anchor.",
              },
              find: S("Exact text to replace or delete (replace / delete)"),
              replace: S("Replacement text (replace)"),
              anchor: S("Exact text to insert next to (insert_before / insert_after)"),
              text: S("Text to insert (insert_before / insert_after)"),
              all: {
                type: "boolean",
                description: "replace / delete only: apply to every occurrence instead of requiring exactly one.",
              },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
      },
      required: ["docId", "edits"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      editNote(ctx, reqStr(a, "docId"), parseEdits(a.edits), optStr(a, "expectedRevision")),
  },
  {
    name: "list_blocks",
    description:
      "List a note's top-level Markdown blocks in order (headings, paragraphs, lists, tables, code, images, embeds, …), each with its markdown, kind, `^id` anchor (or null) and index, plus the note's `revision`. A heading's block id names its whole section. Embeds report the image/attachment blob or the embedded note's docId only when you may read it; otherwise {kind: \"embed\", restricted: true}. An agent token scoped to folders or notes (not the whole vault) never gets blob metadata: file references come back as {kind: \"blob\", ref: <as written>, resolved: false}. At most 200 embeds are resolved per call; a block with more reports the rest as `unresolvedEmbeds` and the result sets `embedsTruncated`. Use edit_block to change one block; give an un-anchored block an id with anchor_block first.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId from list_notes or search_notes") },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listBlocks(ctx, reqStr(a, "docId")),
  },
  {
    name: "edit_block",
    description:
      "Change ONE block of a note by its ^id, leaving the rest of the note untouched so a teammate editing elsewhere merges cleanly. op: replace (a heading replaces its whole section; the block keeps its id), insert_before, insert_after (a heading: after its section) or delete (no markdown needed). An unknown blockId is refused. Pass expectedRevision from list_blocks/read_note to refuse the edit if the note changed.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        blockId: S("The block's id from list_blocks / anchor_block (with or without the leading ^)"),
        op: {
          type: "string",
          enum: ["replace", "insert_before", "insert_after", "delete"],
          description: "What to do with the block.",
        },
        markdown: S("The new markdown (replace / insert_before / insert_after)"),
        expectedRevision: S("Optional `revision` from list_blocks or read_note; refuses the edit if the note changed."),
      },
      required: ["docId", "blockId", "op"],
      additionalProperties: false,
    },
    handler: (ctx, a) => {
      const op = reqStr(a, "op");
      if (!["replace", "insert_before", "insert_after", "delete"].includes(op)) {
        throw new McpToolError("op must be one of replace, insert_before, insert_after, delete");
      }
      return editBlock(ctx, reqStr(a, "docId"), {
        blockId: reqStr(a, "blockId"),
        op: op as "replace" | "insert_before" | "insert_after" | "delete",
        markdown: optStr(a, "markdown"),
        expectedRevision: optStr(a, "expectedRevision"),
      });
    },
  },
  {
    name: "anchor_block",
    description:
      "Give one block a stable ^id so edit_block can target it, changing nothing else in the note. Pick the block by index (from list_blocks) or by text (its exact markdown, or text that occurs in exactly one block). Returns the id; a block that already has one returns it without writing.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        index: { type: "integer", minimum: 0, description: "The block's index from list_blocks" },
        text: S("The block's exact markdown, or text found in exactly one block"),
        expectedRevision: S("Optional `revision` from list_blocks; refuses if the note changed."),
      },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => {
      const index = optNum(a, "index");
      const text = optStr(a, "text");
      if ((index === undefined) === (text === undefined)) {
        throw new McpToolError("anchor_block needs exactly one of index or text");
      }
      return anchorBlock(
        ctx,
        reqStr(a, "docId"),
        index !== undefined ? { index } : { text },
        optStr(a, "expectedRevision"),
      );
    },
  },
  {
    name: "duplicate_note",
    description:
      "Make a copy of a note beside the original: same folder, named '<name> copy' (then '<name> copy 2', and so on). You need read access to the note and edit access to its folder. The copy is a new note with its own docId and no approval. Returns the copy's docId and relPath.",
    inputSchema: {
      type: "object",
      properties: { docId: S("docId of the note to copy") },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => duplicateNote(ctx, reqStr(a, "docId")),
  },
  {
    name: "set_page_icon",
    description:
      "Give a note its own outline icon and colour, shown beside its name in lists and on the page. icon is a lucide icon name (for example 'shield-check', 'calendar-clock', 'folder-kanban'); pass null to clear it, and the note shows its type's icon again. color is one of violet, blue, teal, green, amber, orange, rose, slate (optional). Needs edit access to the note.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        icon: { type: ["string", "null"], description: "A lucide icon name, or null to clear the icon" },
        color: { type: ["string", "null"], description: "violet | blue | teal | green | amber | orange | rose | slate" },
      },
      required: ["docId", "icon"],
      additionalProperties: false,
    },
    handler: (ctx, a) => setPageIcon(ctx, reqStr(a, "docId"), a.icon, a.color),
  },
  {
    name: "set_page_property",
    description:
      "Set or clear ONE flat frontmatter property of a note (for example status, owner, due), leaving every other byte of the note as it is. This is the change a board makes when a card moves to another lane, and how you fill in a cell of a database page's row. value is one line of text; pass null to clear the property. A property written as a list or over several lines is refused: change that one with edit_note. Not for type (use file_page) or noam_* keys. Needs edit access to the note.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        key: S("The property's name as the note writes it, e.g. status"),
        value: { type: ["string", "null"], description: "The new value (one line), or null to clear it" },
      },
      required: ["docId", "key", "value"],
      additionalProperties: false,
    },
    handler: (ctx, a) => setPageProperty(ctx, reqStr(a, "docId"), reqStr(a, "key"), a.value),
  },
  {
    name: "list_relationships",
    description:
      "The pages a note points at through its relationships: Area (the part of the company it is about), Belongs to (the page it sits under, like a project's programme), Related to (see also), and any other relationship people added. A relationship is an ordinary frontmatter property whose values are page links, e.g. `related_to: [\"[[Travel]]\"]`. Returns each relationship with its pages; a page you can't open, or that no longer exists, comes back as its link text with found: false. Same access as read_note.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId") },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listRelationships(ctx, reqStr(a, "docId")),
  },
  {
    name: "add_relationship",
    description:
      "Link a note to another page under one relationship, leaving every other byte of the note as it is. relation is area, belongs_to, related_to, or a name of your own (e.g. \"Depends on\"); target is the other page's docId or its name. The target must be a page you can open in the same vault. Adding a page that is already there changes nothing. Needs edit access to the note.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        relation: S("area | belongs_to | related_to, or your own relationship's name"),
        target: S("The page to link to: its docId, or its name"),
      },
      required: ["docId", "relation", "target"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => addRelationship(ctx, reqStr(a, "docId"), reqStr(a, "relation"), reqStr(a, "target")),
  },
  {
    name: "remove_relationship",
    description:
      "Take one page out of one of a note's relationships; taking the last one out removes the property. target is the page's docId, its name, or the `link` text list_relationships returned (so a link to a page that is gone can be cleared). Needs edit access to the note.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        relation: S("The relationship, as list_relationships names it"),
        target: S("The page to take out: its docId, its name, or the link text"),
      },
      required: ["docId", "relation", "target"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => removeRelationship(ctx, reqStr(a, "docId"), reqStr(a, "relation"), reqStr(a, "target")),
  },
  {
    name: "create_database",
    description:
      "Create a database page: a page that shows OTHER pages as a list, a table or a board. Its rows are the pages whose type is `type` (every page that says `type: <type>` in its frontmatter, or that a set-up type files; see list_types), and each row is a normal page. The database holds no rows itself: add a row with create_note (start its content with frontmatter `type: <type>` and the properties to fill in), change a cell with set_page_property, and find the rows with query_knowledge filtered on type (that reads the `type:` a page says; a page a set-up type files by its properties is listed by list_notes with a saved filter on the type). relPath is the vault-relative path ending in .md; every folder in it must already exist. Never overwrites a page already at that path. People only see the rows they can already read.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        relPath: S("Vault-relative path ending in .md, e.g. 'Operations/Projects tracker.md'"),
        type: S("The page type whose pages are the rows, e.g. Project"),
        view: S("How it opens: list | table | board (default table)"),
        columns: { type: "array", items: { type: "string" }, description: "The properties shown, in order, e.g. [\"status\", \"owner\", \"due\"]. Omit to show the type's own properties." },
        group: S("The property a board's lanes come from, e.g. status"),
        sort: S("name | updated | a property name; a leading - sorts Z to A, e.g. -due"),
        description: S("Optional plain Markdown shown above the rows"),
      },
      required: ["vaultId", "relPath", "type"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      createDatabase(ctx, {
        vaultId: reqStr(a, "vaultId"),
        relPath: reqStr(a, "relPath"),
        type: a.type,
        view: a.view,
        columns: a.columns,
        group: a.group,
        sort: a.sort,
        description: optStr(a, "description"),
      }),
  },
  {
    name: "update_database",
    description:
      "Change a database page's settings: which page type its rows are (type), how it opens (view: list | table | board), the properties shown (columns, in order), the property a board groups by (group) and the sort (name | updated | a property, with a leading - for Z to A). Pass only what changes; null clears columns, group or sort back to the default. The page's own text (its description) is not touched: change that with edit_note. Refused on a page that is not a database (make one with create_database). Needs edit access to the page.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("The database page's docId"),
        type: S("The page type whose pages are the rows"),
        view: S("list | table | board"),
        columns: { type: ["array", "null"], items: { type: "string" }, description: "The properties shown, in order; null = the type's own" },
        group: { type: ["string", "null"], description: "The property a board's lanes come from; null = the first that fits" },
        sort: { type: ["string", "null"], description: "name | updated | a property, with a leading - for Z to A; null = by name" },
      },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      updateDatabase(ctx, reqStr(a, "docId"), { type: a.type, view: a.view, columns: a.columns, group: a.group, sort: a.sort }),
  },
  {
    name: "delete_note",
    description: "Delete a note (soft delete; its edit history is preserved).",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId") },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, a) => deleteNote(ctx, reqStr(a, "docId")),
  },
  {
    name: "create_folder",
    description: "Create a folder in a vault. path is the vault-relative folder path.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        name: S("Folder name"),
        path: S("Vault-relative folder path, e.g. 'Ideas/Drafts'"),
        parentId: S("Optional parent folder id"),
      },
      required: ["vaultId", "name", "path"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      createFolder(ctx, {
        vaultId: reqStr(a, "vaultId"),
        name: reqStr(a, "name"),
        path: reqStr(a, "path"),
        parentId: optStr(a, "parentId"),
      }),
  },
  {
    name: "delete_folder",
    description:
      "Delete a folder. By default only an empty one — pass recursive to delete its contents with it.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: S("Folder id from list_folders"),
        recursive: {
          type: "boolean",
          description:
            "Also delete the folder's contents: its notes are soft-deleted (history preserved) and its subfolders removed. Default false, which refuses a non-empty folder.",
        },
      },
      required: ["folderId"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, a) =>
      deleteFolder(ctx, reqStr(a, "folderId"), { recursive: optBool(a, "recursive") }),
  },
  {
    name: "move_note",
    description:
      "Rename, move, or retitle a note. relPath moves the file (its directory must be an existing folder, which becomes the note's folder); folderId alone re-parents it keeping its filename (null for the vault root); title changes the display title. The note keeps its docId and its full history. A new file name breaks [[links]] that use the old one, so renaming a verified page sends it back to review (unless its space turned that off, see get_rename_review).",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId from list_notes or search_notes"),
        relPath: S("New vault-relative path ending in .md, e.g. 'Archive/old.md'"),
        title: S("New display title"),
        folderId: {
          // Written inline rather than via S(): this one is nullable, and `null`
          // is the only way to say "move it to the vault root".
          type: ["string", "null"],
          description:
            "New parent folder id, or null for the vault root. Omit to leave it where it is.",
        },
      },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) =>
      moveNoteTool(ctx, {
        docId: reqStr(a, "docId"),
        relPath: optStr(a, "relPath"),
        title: optStr(a, "title"),
        folderId: optStrOrNull(a, "folderId"),
      }),
  },
  {
    name: "move_folder",
    description:
      "Rename or move a folder. Its notes and subfolders move with it: every descendant path is rewritten in place and every docId preserved, so backlinks and edit history survive.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: S("Folder id from list_folders"),
        path: S("New vault-relative folder path, e.g. 'Archive/Ideas'"),
        name: S("New folder name (defaults to the last segment of path)"),
        parentId: {
          type: ["string", "null"],
          description:
            "New parent folder id, or null for the vault root. Omit to leave it where it is.",
        },
      },
      required: ["folderId"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) =>
      moveFolderTool(ctx, {
        folderId: reqStr(a, "folderId"),
        path: optStr(a, "path"),
        name: optStr(a, "name"),
        parentId: optStrOrNull(a, "parentId"),
      }),
  },
  // ── factories (src/factory/) ── submit + inspect; review stays HTTP (a person approves).
  {
    name: "list_factories",
    description:
      "List the factories (repeatable jobs such as a weekly project update) you can submit to or inspect, each with its factoryId, status (active/paused) and pinned recipe version.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Optional vault id from list_vaults to list only that vault's factories") },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listFactoriesTool(ctx, optStr(a, "vaultId")),
  },
  {
    name: "submit_factory_request",
    description:
      "Queue a request on a factory. The server's worker runs it with no app open; a reviewer then approves or rejects the draft. Pass an idempotencyKey so a retried call returns the first request instead of queueing a second one (created: false). inputs is a flat object of short values the recipe's template can use as {{inputs.<key>}}; inputs.title names the published note.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: S("Factory id from list_factories"),
        inputs: {
          type: "object",
          description: "Flat object of text/number/boolean values (at most 32 keys)",
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
        idempotencyKey: S("Optional key (1-200 chars); the same key on this factory never queues twice"),
      },
      required: ["factoryId"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) =>
      submitFactoryRequestTool(ctx, reqStr(a, "factoryId"), a.inputs, optStr(a, "idempotencyKey")),
  },
  {
    name: "get_factory_request",
    description:
      "Read a factory request's status and full trace: every attempt (with the recipe version it ran), every source it read with that note's revision and approval status at read time, the draft (markdown + revision), the review and the publication receipt.",
    inputSchema: {
      type: "object",
      properties: { requestId: S("Request id from submit_factory_request") },
      required: ["requestId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => getFactoryRequestTool(ctx, reqStr(a, "requestId")),
  },
  // ── inline comments (src/comments/) ── discussion beside a note, never inside its markdown.
  {
    name: "list_comments",
    description:
      "List the comment threads on a note: each thread's threadId, the highlighted text it is about (`quote`, null = the whole page), open/resolved status, and its comments (author, whether a person or an agent wrote it, body, time). Comments are people's feedback about the page; they are not part of its content.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId from list_notes or search_notes"),
        includeResolved: { type: "boolean", description: "Include resolved threads (default true)" },
      },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listCommentsTool(ctx, reqStr(a, "docId"), optBool(a, "includeResolved") ?? true),
  },
  {
    name: "add_comment",
    description:
      "Start a comment thread on a note, the way a person highlights text and comments on it. Pass `quote` (copied exactly from read_note's content) to attach it to that text; if the text appears more than once, add `prefix`/`suffix` (the words just before/after it). Omit `quote` to comment on the whole page. The note itself is not changed. Use this to flag something for people (a contradiction, an outdated figure) instead of editing text you are unsure about.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        body: S("The comment (plain text, at most 4000 characters)"),
        quote: S("Optional: the exact text the comment is about (1-1000 characters)"),
        prefix: S("Optional: text right before quote, to pick one of several matches (at most 64 characters)"),
        suffix: S("Optional: text right after quote, to pick one of several matches (at most 64 characters)"),
      },
      required: ["docId", "body"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      addCommentTool(ctx, {
        docId: reqStr(a, "docId"),
        body: reqStr(a, "body"),
        quote: optStr(a, "quote"),
        prefix: optStr(a, "prefix"),
        suffix: optStr(a, "suffix"),
      }),
  },
  {
    name: "reply_comment",
    description: "Reply to a comment thread (threadId from list_comments or add_comment).",
    inputSchema: {
      type: "object",
      properties: { threadId: S("Thread id"), body: S("The reply (plain text, at most 4000 characters)") },
      required: ["threadId", "body"],
      additionalProperties: false,
    },
    handler: (ctx, a) => replyCommentTool(ctx, reqStr(a, "threadId"), reqStr(a, "body")),
  },
  {
    name: "resolve_comment",
    description:
      "Mark a comment thread resolved, or reopen it with resolved: false. Allowed when you can edit the note or you started the thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: S("Thread id"),
        resolved: { type: "boolean", description: "true to resolve (default), false to reopen" },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => resolveCommentTool(ctx, reqStr(a, "threadId"), optBool(a, "resolved") ?? true),
  },
  // ── saved filters (src/filters/) ── a person's own named lists of pages, the web sidebar's Filters group.
  {
    name: "list_filters",
    description:
      "List this person's saved filters in a vault: named lists of pages such as \"HR policies to review\", each made of rules that a page must all meet (\"Type is Policy and Team is HR\"). Filters are personal: these are the filters of the person this token works for, so the token must cover the whole vault (a token limited to some folders or notes is refused). Also returns `options`, the values a rule can use here. To get a filter's pages, pass its filterId to list_notes.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults") },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listFiltersTool(ctx, reqStr(a, "vaultId")),
  },
  {
    name: "save_filter",
    description:
      "Save a filter for this person: a name and 1 to 8 rules, all of which a page must meet. Pass filterId to change an existing filter (name and rules are replaced), leave it out to add one. Each rule is { field, op, value }: field type | team | tag | status | owner use op \"is\" or \"is_not\"; field updated uses op \"within\" with value 7d, 30d or 90d. status is needs_review, stale, draft or approved. team and owner take a name from list_filters' options (owner \"me\" is the person themself). A filter only ever shows pages its owner can already open. Needs a token that can edit across the whole vault.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        filterId: S("An existing filter's id from list_filters, to change it"),
        name: S("The filter's name, 60 characters at most, e.g. \"HR policies to review\""),
        rules: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              field: { type: "string", enum: ["type", "team", "tag", "status", "owner", "updated"] },
              op: { type: "string", enum: ["is", "is_not", "within"] },
              value: S("What the field is compared with"),
            },
            required: ["field", "value"],
            additionalProperties: false,
          },
        },
      },
      required: ["vaultId", "name", "rules"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) =>
      saveFilterTool(ctx, reqStr(a, "vaultId"), { filterId: optStr(a, "filterId"), name: reqStr(a, "name"), rules: a.rules }),
  },
  {
    name: "delete_filter",
    description: "Delete one of this person's saved filters (id from list_filters). No page is changed: a filter only chooses which pages a list shows. Needs a token that can edit across the whole vault.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults"), filterId: S("Filter id from list_filters") },
      required: ["vaultId", "filterId"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, a) => deleteFilterTool(ctx, reqStr(a, "vaultId"), reqStr(a, "filterId")),
  },
  // ── renaming verified pages (governance/rename-review.ts) ── a space's choice, the web's Space settings › Verified pages.
  {
    name: "get_rename_review",
    description:
      "Whether renaming a verified page in a space sends it back to review (renamesNeedReview, on unless the space's admins turned it off). A new file name breaks [[links]] that use the old one, which is why it is reviewed by default. Leave teamGroupId out for the company space, or pass a team's groupId (list_teams) for its space. canManage says whether you may change it.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        teamGroupId: S("A team's groupId from list_teams; leave out for the company space"),
      },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => getRenameReviewTool(ctx, reqStr(a, "vaultId"), optStr(a, "teamGroupId")),
  },
  {
    name: "set_rename_review",
    description:
      "Turn on or off, for one space, whether renaming a verified page sends it back to review. Workspace owners and admins can change any space; a team's leads can change their team's space. The token must be able to edit across the whole vault. No page changes.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        teamGroupId: S("A team's groupId from list_teams; leave out for the company space"),
        renamesNeedReview: { type: "boolean", description: "true: a rename of a verified page goes back to review; false: it stays verified" },
      },
      required: ["vaultId", "renamesNeedReview"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => setRenameReviewTool(ctx, reqStr(a, "vaultId"), optStr(a, "teamGroupId"), a.renamesNeedReview),
  },
  // ── page types (src/pagetypes/) ── what each type is made of: its properties, and the required ones that file a page.
  {
    name: "list_types",
    description:
      "List a vault's page types: each type's name and the properties its pages carry, with the required ones marked. A page is of a type when its frontmatter says `type: <name>`, or when it says no type and has a value for every required property of a type (`filedWhen` says which; when a page fits several, the type asking for the most properties wins, and a tie files it under none). Use this before create_note to give a new page its type and the properties that type asks for, so it files itself. A type pages use that nobody has set up is not listed here.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults") },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listTypesTool(ctx, reqStr(a, "vaultId")),
  },
  {
    name: "save_type",
    description:
      "Create a page type or replace its properties (the type named `name`, in any case; properties are replaced as a whole). Each property is { key, kind, required }: key is the frontmatter key a page writes; kind is text, number, date, checkbox, tags, people or pages; required marks the properties that make a page this type without it saying so. No page is changed. Owner or admin only (their own token, or an agent token one of them made), and the token must be able to edit across the whole vault.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        name: S("The type's name, 40 characters at most, e.g. \"Meeting\""),
        properties: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              key: S("The frontmatter key, e.g. \"date\""),
              kind: { type: "string", enum: ["text", "number", "date", "checkbox", "tags", "people", "pages"] },
              required: { type: "boolean" },
            },
            required: ["key", "kind"],
            additionalProperties: false,
          },
        },
      },
      required: ["vaultId", "name", "properties"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => saveTypeTool(ctx, reqStr(a, "vaultId"), { name: reqStr(a, "name"), properties: a.properties }),
  },
  {
    name: "delete_type",
    description:
      "Forget a page type's properties (the type named `name`). No page is changed: pages that say `type: <name>` keep saying it, and pages that were filed only by their properties stop counting as that type. Owner or admin only, with a token that can edit across the whole vault.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults"), name: S("The type's name from list_types") },
      required: ["vaultId", "name"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, a) => deleteTypeTool(ctx, reqStr(a, "vaultId"), reqStr(a, "name")),
  },
  // ── the Inbox (src/inbox/) ── a person's new pages that have no type yet, and filing them.
  {
    name: "list_inbox",
    description:
      "List the person's Inbox \"To sort\": the pages they, or an agent acting for them, made in the last 30 days that have no type yet (imports and Automation outputs are left out), newest first. Each has `looksLike`, the type the page seems to be from its properties, tags and name, or null. `types` lists what a page can be filed under. File one with file_page. For a person's own token, or an agent token they made for the whole workspace.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults") },
      required: ["vaultId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listInboxTool(ctx, reqStr(a, "vaultId")),
  },
  {
    name: "file_page",
    description:
      "File a page under a type: writes `type: <name>` into the page's frontmatter, so it leaves the Inbox and shows in that type's list. `type` is a type's name from list_inbox or list_types (a new name starts a new type). Needs edit access to the page. Pass `type: null` to leave the page without a type instead: the page is not changed, it only leaves the person's own Inbox. That needs a token that reaches the whole workspace, like list_inbox.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        type: { type: ["string", "null"], description: "The type's name, or null to leave the page without a type" },
      },
      required: ["docId", "type"],
      additionalProperties: false,
    },
    handler: (ctx, a) => filePageTool(ctx, reqStr(a, "docId"), a.type),
  },
  // ── system health (src/system/) ── what Settings > System shows, read-only, for owners/admins.
  {
    name: "get_system_health",
    description:
      "Read the server's health as Settings > System > Overview shows it: status and what needs attention in plain words, version and uptime, CPU, memory, storage (size, what it is made of, growth and when it fills at this rate), background work (live editing, search updates, email, imports, automations, directory sync) and a day-by-day trend. Numbers only, no names or page text. For a workspace owner or admin (their own token, or an agent token one of them made for the whole workspace); on a server with several workspaces only for the people in SYSTEM_ADMIN_EMAILS.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => getSystemHealthTool(ctx),
  },
  {
    name: "list_system_problems",
    description:
      "List the warnings, errors and crashes the server recorded, grouped (one entry per kind of problem, with how often it happened), worst and newest first. Each has where it happened, what it means for people and the likely fix when Noam knows one. Secrets, emails and page text are never included. Same access as get_system_health.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 90, description: "How far back, in days (default 7)" },
        level: { type: "string", enum: ["warning", "error", "crash"], description: "Only this kind" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listSystemProblemsTool(ctx, a),
  },
  {
    name: "list_admin_audit",
    description:
      "Read the workspace's admin audit log, newest first: who changed members, permissions, sharing, sign-in, tokens, agents, egress rules, verification or settings, and when, each in one plain sentence. Page views and edits are not here. For a workspace owner or admin (their own token, or an agent token one of them made for the whole workspace). Pass nextCursor back as cursor for the next page.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 3650, description: "How far back, in days (default 30)" },
        area: {
          type: "string",
          enum: ["members", "permissions", "sharing", "tokens", "agents", "sign_in", "egress", "verification", "settings", "groups", "billing", "system"],
          description: "Only this area",
        },
        cursor: S("nextCursor from the previous page"),
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Entries per page (default 50)" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listAdminAuditTool(ctx, a),
  },
  {
    name: "get_index_health",
    description:
      "Read the workspace's search index health: the passage index (how many pages are cut into passages, how many are waiting, the backfill's state) and meaning search (whether it is on, which embedder the admin chose and whether it sends text outside the server, whether pgvector is installed, whether vector search is ready or why not, how many passages are embedded, waiting, kept keyword-only by a managed space's AI rules, or failing, and the last error as a code). Counts and codes only: never a vector, a page's title or text, an API key or an endpoint address. For a workspace owner or admin (their own token, or an agent token one of them made for the whole workspace); on a server with several workspaces only for the people in SYSTEM_ADMIN_EMAILS.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => getIndexHealthTool(ctx),
  },
  // ── page and usage analytics (src/analytics/) ── views, helpful votes, the workspace report.
  {
    name: "get_page_activity",
    description:
      "How a page is used: views and the number of people who opened it in the last `days` (7, 30 or 90; default 30), views per day, how many said it was helpful (yes/no), agent reads, and the latest edits and comments. `viewers` (who opened it) and `feedback` (what people said was missing) are filled only when the token's person owns the page or is a workspace owner/admin, else null. Returns no page text.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId"), days: { type: "number", enum: [7, 30, 90], description: "Window in days (default 30)" } },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => getPageActivityTool(ctx, reqStr(a, "docId"), a.days),
  },
  {
    name: "get_usage_report",
    description:
      "The workspace's usage report, as owners and admins see it in Settings > Usage: active people (of all members), page views (and the window before), pages edited and by how many people, agent reads, active people per day, views and helpful votes per space, the most viewed pages, and pages that need attention (several people said not helpful, or nobody opened them in 90 days). Counts only, no person is named. For an owner/admin's own token, or an agent token they made for the whole workspace.",
    inputSchema: {
      type: "object",
      properties: { days: { type: "number", enum: [7, 30, 90], description: "Window in days (default 30)" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => getUsageReportTool(ctx, a.days),
  },
  {
    name: "rate_page",
    description:
      "Say whether a page was helpful, as the token's person: `helpful` true or false (one vote per person, a new one replaces it), or null to take the vote back. With false you may add `note`, a short line (up to 500 characters) on what was missing, which the page's owner sees on its Activity tab. Needs read access to the page.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        helpful: { type: ["boolean", "null"], description: "true = helpful, false = not helpful, null = remove the vote" },
        note: S("Optional, with helpful: false: what was missing"),
      },
      required: ["docId", "helpful"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => ratePageTool(ctx, reqStr(a, "docId"), a.helpful, a.note),
  },
  // ── Your settings › Connections (src/connections/) ── the AI tools connected as the person.
  {
    name: "list_my_connections",
    description:
      "List the AI tools connected to this workspace as the person: each MCP client that signed in through the browser (Claude Code, Codex, Claude Desktop and others) and each older personal token, with when it connected and was last used. Also gives the MCP server address to connect another tool to. Read only: a tool is signed out from Your settings › Connections. For the person's own sign-in or token only, not agent or service tokens.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => listMyConnectionsTool(ctx),
  },
  // ── the admin Connections page (src/connections/ai-settings.ts) ── whose AI people can use.
  {
    name: "get_ai_settings",
    description:
      "Read the workspace's AI settings from the admin Connections page: whether people may use their own AI tools (Claude Code, Codex and others signed in as themselves) or only the company's AI (the Ask), whether the Ask's API key is set, the Ask's model, and how many tools and people switching to company AI only would sign out. Never returns the key. Owners/admins (and their agents) only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => getAiSettingsTool(ctx),
  },
  {
    name: "set_ai_policy",
    description:
      'Set whose AI people can use in this workspace. "allowed": the company\'s AI (the Ask) and people\'s own AI tools. "company_only": the Ask only; every person\'s own tools are signed out of this workspace right away and refused until this is set back (company agents and service identities keep working). Check get_ai_settings first and tell the person how many will be signed out. Owners/admins (and their agents) only.',
    inputSchema: {
      type: "object",
      properties: { personalTools: { type: "string", enum: ["allowed", "company_only"] } },
      required: ["personalTools"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, args) => setAiPolicyTool(ctx, args as { personalTools?: unknown }),
  },
  // ── the company Home page (src/portal/) ── what everyone sees first: Featured pages and News.
  {
    name: "read_home",
    description:
      "Read the workspace's Home page as everyone sees it: the welcome banner, the Featured pages (in order; the first three show on Home) and the News posts (newest first; the latest three show on Home). Owners and admins also get the team names a post can be from.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => readHomeTool(ctx),
  },
  {
    name: "feature_page",
    description:
      "Put a page on the Home page's Featured cards, which everyone sees, or move it if it is already there. Its card shows the page's own title, cover picture and a short excerpt. Owners/admins (and their agents) only; at most 6 featured pages.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId to feature"),
        position: { type: "integer", minimum: 1, description: "1 = first card (default: last)" },
      },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => featurePageTool(ctx, reqStr(a, "docId"), optNum(a, "position")),
  },
  {
    name: "unfeature_page",
    description: "Take a page off the Home page's Featured cards. The page itself is not changed. Owners/admins only.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId to take off Home") },
      required: ["docId"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, a) => unfeaturePageTool(ctx, reqStr(a, "docId")),
  },
  {
    name: "post_news",
    description:
      "Post a short News item on the Home page for everyone (it shows first). Give a title, a short plain-text body, optionally the team it is from (a name from read_home's teams) and optionally one link: a page (docId) or an https url. Owners/admins only. Keep it short: news is for announcements, not documents.",
    inputSchema: {
      type: "object",
      properties: {
        title: S("One line, at most 120 characters"),
        body: S("Plain text, at most 1000 characters (optional)"),
        team: S("Optional: the team it is from, by name"),
        docId: S("Optional: a page the post opens"),
        url: S("Optional: an https:// link the post opens"),
      },
      required: ["title"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      postNewsTool(ctx, {
        title: reqStr(a, "title"),
        body: optStr(a, "body") ?? "",
        team: optStr(a, "team") ?? null,
        docId: optStr(a, "docId"),
        url: optStr(a, "url"),
      }),
  },
  {
    name: "edit_news",
    description:
      "Change a News post on the Home page (id from read_home or post_news). Only the fields you pass change; team \"\" clears the team, removeLink: true clears its link. It keeps its original date. Owners/admins only.",
    inputSchema: {
      type: "object",
      properties: {
        id: S("News post id"),
        title: S("New title"),
        body: S("New body"),
        team: S("New team by name, or \"\" for none"),
        docId: S("A page the post now opens"),
        url: S("An https:// link the post now opens"),
        removeLink: { type: "boolean", description: "Clear the post's link" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      editNewsTool(ctx, {
        id: reqStr(a, "id"),
        title: optStr(a, "title"),
        body: optStr(a, "body"),
        team: optStr(a, "team"),
        docId: optStr(a, "docId"),
        url: optStr(a, "url"),
        removeLink: optBool(a, "removeLink"),
      }),
  },
  {
    name: "remove_news",
    description: "Delete a News post from the Home page (id from read_home). Owners/admins only.",
    inputSchema: {
      type: "object",
      properties: { id: S("News post id") },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    handler: (ctx, a) => removeNewsTool(ctx, reqStr(a, "id")),
  },
  // ── team tree (src/groups/, migration 048) ── what the space switcher is built from.
  {
    name: "list_teams",
    description:
      "List the company's teams as a tree: each team's teamId, name, the team it is part of, its lead, member count, how many teams are under it, and whether it is one of your spaces (own / above / under). The tree comes from the company directory (each person's manager); partOfSource/leadSource say \"admin\" where an admin fixed it. Owners and admins see every team; others see their own teams, the teams above them, and (for a lead) the teams under theirs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: (ctx) => listTeamsTool(ctx),
  },
  {
    name: "set_team_placement",
    description:
      "Fix where a team sits when the directory gets it wrong (owner or admin only). partOf: a teamId from list_teams, null for top level, or \"directory\" to go back to what the directory says. lead: a workspace member's email or user id, null for no lead, or \"directory\". Changes what the space switcher lists, never who can read what.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: S("Team id from list_teams"),
        partOf: { type: ["string", "null"], description: 'Parent teamId, null for top level, or "directory"' },
        lead: { type: ["string", "null"], description: 'Lead\'s email or user id, null for none, or "directory"' },
      },
      required: ["teamId"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => {
      const nullable = (k: string): string | null | undefined => {
        const v = a[k];
        if (v === undefined || v === null) return v as null | undefined;
        if (typeof v !== "string" || v.length === 0 || v.length > 320) throw new McpToolError(`${k} must be a non-empty string or null`);
        return v;
      };
      return setTeamPlacementTool(ctx, { teamId: reqStr(a, "teamId"), partOf: nullable("partOf"), lead: nullable("lead") });
    },
  },
  // ── space admins (migration 060) ── the web's Space settings › Admins tab.
  {
    name: "list_space_admins",
    description:
      "Who runs a team's space: its built-in admins (the team's lead from the directory and its stewards, with why) and the admins they added, plus the workspace owners and admins who can always run it. spaceId is a teamId from list_teams. Space admins change the space's settings and knowledge base and add or remove other admins; it never changes who can read a page. Only for someone who runs the space.",
    inputSchema: {
      type: "object",
      properties: { spaceId: S("Team id from list_teams") },
      required: ["spaceId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => listSpaceAdminsTool(ctx, reqStr(a, "spaceId")),
  },
  {
    name: "add_space_admin",
    description:
      "Make a workspace member an admin of a team's space (spaceId from list_teams; person = their email or user id). For someone who runs the space, acting as themselves (a user token or sign-in; agent tokens are refused). Answers the new list.",
    inputSchema: {
      type: "object",
      properties: { spaceId: S("Team id from list_teams"), person: S("The member's email or user id") },
      required: ["spaceId", "person"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => addSpaceAdminTool(ctx, reqStr(a, "spaceId"), reqStr(a, "person")),
  },
  {
    name: "remove_space_admin",
    description:
      "Remove an admin someone added to a team's space (spaceId from list_teams; person = their email or user id). The team's lead and stewards are admins through the directory and Settings › Groups and cannot be removed here. Same callers as add_space_admin. Answers the new list.",
    inputSchema: {
      type: "object",
      properties: { spaceId: S("Team id from list_teams"), person: S("The admin's email or user id") },
      required: ["spaceId", "person"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true, idempotentHint: true },
    handler: (ctx, a) => removeSpaceAdminTool(ctx, reqStr(a, "spaceId"), reqStr(a, "person")),
  },
  // ── knowledge base settings (migration 047) ── the web's Space settings › Knowledge base tab.
  {
    name: "get_knowledge_base_settings",
    description:
      "Read a knowledge base's settings: its reviewers (null = the default, the team's leads, else workspace owners and admins), who can read published pages, who can write drafts (team | reviewers | company), how often pages are re-checked (recheckDays), reviewers needed to publish, what happens to an overdue page (label | hide from search, Ask and agents), rules per page type, and how many pages have a rule of their own, the reviewers per section (sectionReviewers, with the sections listed), and who else is told when pages need a check (alsoNotify). folderId is the knowledge base's folder. Only for a workspace owner or admin or the space's admins. includeDirectory adds the workspace's people and groups (ids to name reviewers with).",
    inputSchema: {
      type: "object",
      properties: {
        folderId: S("The knowledge base's folder id"),
        includeDirectory: { type: "boolean", description: "Also return the people and groups reviewers can be picked from (default false)" },
      },
      required: ["folderId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: (ctx, a) => getKnowledgeBaseSettingsTool(ctx, reqStr(a, "folderId"), optBool(a, "includeDirectory") ?? false),
  },
  {
    name: "update_knowledge_base_settings",
    description:
      "Change a knowledge base's settings, the same as its Space settings page. Pass only the fields to change in `changes`; the rest are kept. reviewers: an array of {kind: user | group, id} (null = back to the default); draftWriters: team | reviewers | company; recheckDays: 1 to 3650; overdueMode: label | hide; reviewersRequired: 1 or 2; typeRules: the FULL list of [{type, recheckDays (null = never), reviewersRequired (null = as the knowledge base)}]; sectionReviewers: the FULL list of [{folderId, reviewers}] for sections whose pages go to their own reviewers (folderId = a folder right under the knowledge base, or the knowledge base's own folder for General; get_knowledge_base_settings lists them under sections); alsoNotify: people and groups who see pages needing a check in their Inbox but cannot publish. Pages are re-checked against the new rules right away. Only for a workspace owner or admin or the space's admins.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: S("The knowledge base's folder id"),
        changes: {
          type: "object",
          description: "The settings to change",
          properties: {
            reviewers: {
              type: ["array", "null"],
              items: {
                type: "object",
                properties: { kind: { type: "string", enum: ["user", "group"] }, id: { type: "string" } },
                required: ["kind", "id"],
                additionalProperties: false,
              },
            },
            draftWriters: { type: "string", enum: ["team", "reviewers", "company"] },
            recheckDays: { type: "integer", minimum: 1, maximum: 3650 },
            overdueMode: { type: "string", enum: ["label", "hide"] },
            reviewersRequired: { type: "integer", enum: [1, 2] },
            typeRules: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  type: { type: "string" },
                  recheckDays: { type: ["integer", "null"], minimum: 1, maximum: 3650 },
                  reviewersRequired: { type: ["integer", "null"], enum: [1, 2, null] },
                },
                required: ["type"],
                additionalProperties: false,
              },
            },
            sectionReviewers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  folderId: { type: "string" },
                  reviewers: { type: "array", items: { type: "object", properties: { kind: { type: "string", enum: ["user", "group"] }, id: { type: "string" } }, required: ["kind", "id"], additionalProperties: false } },
                },
                required: ["folderId", "reviewers"],
                additionalProperties: false,
              },
            },
            alsoNotify: { type: "array", items: { type: "object", properties: { kind: { type: "string", enum: ["user", "group"] }, id: { type: "string" } }, required: ["kind", "id"], additionalProperties: false } },
          },
          additionalProperties: false,
        },
      },
      required: ["folderId", "changes"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: (ctx, a) => updateKnowledgeBaseSettingsTool(ctx, reqStr(a, "folderId"), reqChanges(a)),
  },
];

/**
 * The tools that take `editVerified`: those that write a note's text, every
 * one of them through `requireWritableContent`, plus `move_note`, whose
 * renames are gated in `moveNoteTool`. Each meets the verified lock
 * (`governance/verified-lock.ts`): on a locked page the call is refused with
 * `verified_locked` unless it passes `editVerified: true`, and a write that
 * then changes the page sends it back to review. Pinned by
 * `tests/verified-lock.test.ts`.
 */
export const VERIFIED_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "update_note",
  "append_note",
  "edit_note",
  "edit_block",
  "anchor_block",
  "set_page_icon",
  "set_page_property",
  "add_relationship",
  "remove_relationship",
  "update_database",
  "file_page",
  // Not a content write: a RENAME of a verified page is gated in `moveNoteTool`
  // itself (governance/rename-review.ts), and sends the page back there.
  "move_note",
]);

const EDIT_VERIFIED_HINT =
  " A verified page (read_note says locked: true) refuses this with verified_locked unless you pass editVerified: true; the page then goes back to review.";

const RENAME_VERIFIED_HINT =
  " Renaming a verified page (read_note says locked: true) refuses this with verified_locked unless you pass editVerified: true, while its space sends renames to review; a move that keeps the file name is not gated.";

function withEditVerified(tool: McpTool): McpTool {
  if (!VERIFIED_EDIT_TOOLS.has(tool.name)) return tool;
  const schema = tool.inputSchema as { properties?: Record<string, unknown> };
  return {
    ...tool,
    description: tool.description + (tool.name === "move_note" ? RENAME_VERIFIED_HINT : EDIT_VERIFIED_HINT),
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...(schema.properties ?? {}),
        editVerified: {
          type: "boolean",
          description:
            "Set true to edit a verified page on purpose. The change is kept and the page goes back to review (it shows \"Changed since verified\" until its reviewer checks it).",
        },
      },
    },
    handler: async (ctx, a) => {
      if (a.editVerified !== undefined && typeof a.editVerified !== "boolean") {
        throw new McpToolError("Argument editVerified must be a boolean");
      }
      const call: McpContext = { ...ctx, editVerified: a.editVerified === true, verifiedWrites: new Map() };
      const result = await tool.handler(call, a);
      const sentBack = await settleVerifiedWrites(call);
      if (sentBack.length > 0 && result && typeof result === "object" && !Array.isArray(result)) {
        return { ...(result as Record<string, unknown>), sentBackToReview: true };
      }
      return result;
    },
  };
}

export const TOOLS: McpTool[] = BASE_TOOLS.map(withEditVerified);

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
