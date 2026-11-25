/**
 * Image facts the Word and PDF writers need: the format (only PNG, JPEG and
 * GIF embed — Word takes all three, PDF only the first two) and the pixel
 * size, read from the file header so no image library is needed.
 */
export type ImageKind = "png" | "jpg" | "gif";

export interface ImageInfo {
  kind: ImageKind;
  width: number;
  height: number;
}

export function sniffImage(buf: Buffer): ImageInfo | null {
  // PNG: walk EVERY chunk. The decoder (pdfkit's png-js) keeps the last IHDR
  // it meets, so a file whose first IHDR says 1x1 and a later one says
  // 12000x12000 must not pass as small: exactly one IHDR, first, or nothing.
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    let width = 0;
    let height = 0;
    let headers = 0;
    for (let i = 8; i + 8 <= buf.length; ) {
      const len = buf.readUInt32BE(i);
      const type = buf.toString("latin1", i + 4, i + 8);
      if (len > 0x7fffffff || i + 12 + len > buf.length) return null;
      if (type === "IHDR") {
        if (i !== 8 || len !== 13) return null;
        headers++;
        width = buf.readUInt32BE(i + 8);
        height = buf.readUInt32BE(i + 12);
      } else if (i === 8) return null;
      if (type === "IEND") break;
      i += 12 + len;
    }
    return headers === 1 && width > 0 && height > 0 ? { kind: "png", width, height } : null;
  }
  // GIF87a / GIF89a: logical screen size, little-endian.
  if (buf.length >= 10 && buf.toString("latin1", 0, 3) === "GIF") {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { kind: "gif", width, height } : null;
  }
  // JPEG: walk markers to the first SOFn frame header.
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        return width > 0 && height > 0 ? { kind: "jpg", width, height } : null;
      }
      i += 2 + len;
    }
  }
  return null;
}

/** Scale (w, h) down to fit inside (maxW, maxH), never up. */
export function fitWithin(w: number, h: number, maxW: number, maxH: number): { width: number; height: number } {
  const k = Math.min(1, maxW / w, maxH / h);
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}
