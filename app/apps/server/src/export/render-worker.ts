import { parentPort } from "node:worker_threads";
import { imagePaths, parsePage, type Block } from "./model.js";
import { renderDocx } from "./docx.js";
import { renderPdf } from "./pdf.js";
import { relinkImages, stampMarkdown } from "./markdown.js";
import type { ExportStamp } from "./stamp.js";
import { writeZip } from "./zip.js";

/**
 * The CPU half of an export, off the main thread. Parsing Markdown and laying
 * out Word/PDF are synchronous and some inputs make them super-linear (a run
 * of unmatched `*`, a 200 KB unbroken word, a decompression-bomb PNG). Here
 * they can only stall this worker, which `renderHost.ts` kills at its
 * deadline, never the server's event loop. Pure: no database, no network.
 */

export type RenderRequest =
  | { id: number; op: "parse"; text: string; relPath: string }
  | {
      id: number;
      op: "render";
      format: "md" | "docx" | "pdf";
      title: string;
      text: string;
      relPath: string;
      blocks: Block[];
      stamp: ExportStamp | null;
      /** Vault-relative path -> image bytes (Word/PDF). */
      images: [string, Uint8Array][];
      /** Markdown only: the page's path inside the archive, and vault path -> archive path. */
      archivePath: string;
      links: [string, string][];
    }
  | { id: number; op: "zip"; files: [string, Uint8Array][]; at: number };

export type RenderReply =
  | { id: number; ok: true; blocks: Block[]; images: string[] }
  | { id: number; ok: true; data: Uint8Array }
  | { id: number; ok: false; error: string };

async function handle(msg: RenderRequest): Promise<RenderReply> {
  if (msg.op === "parse") {
    const blocks = parsePage(msg.text, msg.relPath);
    return { id: msg.id, ok: true, blocks, images: imagePaths(blocks) };
  }
  if (msg.op === "zip") {
    // Deflating a few hundred MB is seconds of CPU: it stays off the event loop too.
    const files = msg.files.map(([name, v]) => ({ name, data: Buffer.from(v.buffer, v.byteOffset, v.byteLength) }));
    const zip = writeZip(files, new Date(msg.at));
    return { id: msg.id, ok: true, data: new Uint8Array(zip.buffer, zip.byteOffset, zip.byteLength) };
  }
  const images = new Map(msg.images.map(([k, v]) => [k, Buffer.from(v.buffer, v.byteOffset, v.byteLength)]));
  let data: Buffer;
  switch (msg.format) {
    case "md":
      data = Buffer.from(stampMarkdown(relinkImages(msg.text, msg.relPath, msg.archivePath, new Map(msg.links)), msg.stamp), "utf8");
      break;
    case "docx":
      data = await renderDocx({ title: msg.title, blocks: msg.blocks, stamp: msg.stamp, images });
      break;
    case "pdf":
      data = await renderPdf({ title: msg.title, blocks: msg.blocks, stamp: msg.stamp, images });
      break;
  }
  return { id: msg.id, ok: true, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

parentPort?.on("message", (msg: RenderRequest) => {
  handle(msg).then(
    (reply) => parentPort!.postMessage(reply),
    (err: unknown) =>
      parentPort!.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
  );
});
