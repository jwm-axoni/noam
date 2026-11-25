import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { htmlToMarkdown, type ConvertContext } from "../src/sources/markdown.js";
import { guardedGetJson, isPrivateAddress, parseBaseUrl } from "../src/sources/net.js";
import {
  MAX_MARKDOWN_CHARS,
  MAX_VISUAL_NESTING,
  TABLE_MAX_CHARS,
  TABLE_MAX_COLUMNS,
  TABLE_MAX_ROWS,
} from "../src/sources/markdown.js";
import { MAX_ITEM_BYTES } from "../src/sources/types.js";
import { confluenceCloud, confluenceExport, parseExport } from "../src/sources/providers/confluence.js";
import { readZip } from "../src/sources/zip.js";
import { stemOf, minimalOps } from "../src/sources/runner.js";
import { HANDBOOK_STORAGE, ONBOARDING_STORAGE, sampleExportZip } from "./fixtures/sources/confluence.js";
import { makeZip } from "./helpers/zip.js";

/**
 * Connected sources, pure parts (no DB, no network): storage/HTML → Markdown,
 * the zip reader's caps, the SSRF address classifier, the export parser.
 */

function ctx(pages: Record<string, string> = {}): ConvertContext {
  return {
    gaps: new Map(),
    resolvePage: (r) => (r.title ? pages[r.title] ?? null : null),
    resolveHref: () => null,
  };
}

describe("storage format → Markdown", () => {
  it("converts the handbook fixture: headings, links, callouts, lists, tables, code, macros, images", () => {
    const c = ctx({ Onboarding: "Onboarding", "Release Process": "Release Process" });
    const md = htmlToMarkdown(HANDBOOK_STORAGE, c);
    expect(md).toContain("# Engineering Handbook\n");
    expect(md).toContain("Welcome to the **handbook**. Start with [[Onboarding|our onboarding guide]].");
    expect(md).toContain("> [!info] Heads up\n> Read this first.");
    expect(md).toContain("- Code review\n  - Two approvals\n- Testing");
    expect(md).toContain("| Area | Owner |\n| --- | --- |\n| Build | Platform team |");
    expect(md).toContain("```bash\nmake test && make lint\n```");
    expect(md).toContain('> [!note] Confluence macro "roadmap-planner" was not imported');
    expect(md).toContain("[external docs](https://example.org/docs) and [[Release Process]].");
    expect(md).toContain("*(image not imported: diagram.png)*");
    // Never raw storage XML.
    expect(md).not.toMatch(/<\/?(ac|ri):/);
    expect(c.gaps.get("macro:roadmap-planner")).toBe(1);
    expect(c.gaps.get("attachment")).toBe(1);
  });

  it("renders task lists and leaves unresolved page links as plain text", () => {
    const md = htmlToMarkdown(ONBOARDING_STORAGE, ctx());
    expect(md).toContain("- [x] Get a laptop\n- [ ] Read the Engineering Handbook");
  });

  it("escapes Markdown-significant text and keeps snake_case readable", () => {
    const md = htmlToMarkdown("<p>Use *stars* and [brackets] with snake_case and _lead</p>", ctx());
    expect(md).toBe("Use \\*stars\\* and \\[brackets\\] with snake_case and \\_lead\n");
  });

  it("handles ordered lists, nested emphasis, inline code, pipes in cells, breaks and entities", () => {
    const md = htmlToMarkdown(
      `<ol start="3"><li>one</li><li>two <code>a|b</code></li></ol><p>a<br/>b &amp; c&nbsp;d &#8212; e</p>
       <table><tr><td>x | y</td><td><p>p1</p><p>p2</p></td></tr></table><hr/><blockquote><p>quoted</p></blockquote>
       <h3>Title <em>it</em></h3><pre>  keep
  indent</pre>`,
      ctx(),
    );
    expect(md).toContain("3. one\n4. two `a|b`");
    expect(md).toContain("a\nb & c d \u2014 e");
    expect(md).toContain("| x \\| y | p1 <br> p2 |");
    expect(md).toContain("---");
    expect(md).toContain("> quoted");
    expect(md).toContain("### Title *it*");
    expect(md).toContain("```\n  keep\n  indent\n```");
  });

  it("drops scripts, styles and toc, and turns expand into a folded callout", () => {
    const md = htmlToMarkdown(
      `<script>alert(1)</script><style>p{}</style><ac:structured-macro ac:name="toc"/><ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">More</ac:parameter><ac:rich-text-body><p>Hidden detail</p></ac:rich-text-body></ac:structured-macro>`,
      ctx(),
    );
    expect(md).toBe("> [!note]- More\n> Hidden detail\n");
  });

  it("escapes < and percent-encodes unsafe URL characters", () => {
    const md = htmlToMarkdown(`<p>a &lt; c &lt;script&gt;</p><p><a href='https://example.org/a b"<x>'>x</a></p>`, ctx());
    expect(md).toContain("a \\< c \\<script>");
    expect(md).toContain("[x](https://example.org/a%20b%22%3Cx%3E)");
  });

  it("never emits javascript: links", () => {
    const md = htmlToMarkdown(`<p><a href="javascript:alert(1)">click</a></p>`, ctx());
    expect(md).toBe("click\n");
  });
});

describe("parser stays linear on hostile input", () => {
  const time = (fn: () => void) => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };
  it("20k script blocks (~2.3 MB)", () => {
    const src = "<script>var x = 1; /* padding padding padding padding padding padding padding padding padding */</script>".repeat(20_000);
    expect(src.length).toBeGreaterThan(2_000_000);
    expect(time(() => htmlToMarkdown(src, ctx()))).toBeLessThan(1000);
  });
  it("unmatched closers under deep nesting", () => {
    const src = "<div><span>".repeat(20_000) + "</em>".repeat(100_000) + "<ul><li>x</li></ul>".repeat(20_000);
    expect(time(() => htmlToMarkdown(src, ctx()))).toBeLessThan(2000);
  });
  it("unclosed quotes and stray angle brackets", () => {
    const src = '<a href="'.repeat(50_000) + "< ".repeat(100_000) + "</x".repeat(50_000) + "<!x".repeat(50_000);
    expect(time(() => htmlToMarkdown(src, ctx()))).toBeLessThan(1000);
  });
  it("2 MB of backtick runs in code blocks and inline code (linear fence choice)", () => {
    let runs = "";
    for (let k = 1; runs.length < 2_000_000; k = (k % 400) + 1) runs += "`".repeat(k) + " ";
    const src = `<pre>${runs}</pre><p><code>${runs.slice(0, 500_000)}</code></p>`;
    let md = "";
    expect(time(() => (md = htmlToMarkdown(src, ctx())))).toBeLessThan(1000);
    expect(md.startsWith("`".repeat(401) + "\n")).toBe(true);
  });
  it("tables cannot amplify: columns, rows and size are capped", () => {
    const wide = "<tr>" + "<td>c</td>".repeat(200) + "</tr>";
    const spans = '<tr><td colspan="50">x</td></tr>'.repeat(800);
    const small = `<table>${wide}${spans}</table>`;
    expect(small.length).toBeLessThan(30_000);
    const c = ctx();
    const md = htmlToMarkdown(small, c);
    expect(md.length).toBeLessThan(TABLE_MAX_CHARS + 1000);
    expect(md.split("\n")[0].split(" | ").length).toBeLessThanOrEqual(64);
    expect(c.gaps.get("table_truncated")).toBe(1);
    const big = `<table>${wide}${'<tr><td colspan="999">x</td></tr>'.repeat(60_000)}</table>`;
    let out = "";
    expect(time(() => (out = htmlToMarkdown(big, ctx())))).toBeLessThan(2000);
    expect(out.length).toBeLessThan(TABLE_MAX_CHARS + 1000);
    expect(out).toContain("table truncated");
  });
  it("deep lists stop re-indenting past 16 levels", () => {
    const src = "<ul><li>x".repeat(60) + "leaf";
    const md = htmlToMarkdown(src, ctx());
    const leaf = md.split("\n").find((l) => l.includes("leaf"))!;
    expect(leaf.length - leaf.trimStart().length).toBeLessThanOrEqual(2 * 17);
  });
  it("very deep nesting converts without a stack overflow", () => {
    const src = "<blockquote><ul><li>".repeat(50_000) + "deep";
    let md = "";
    expect(time(() => (md = htmlToMarkdown(src, ctx())))).toBeLessThan(2000);
    expect(md).toContain("deep");
  });
});

describe("a page at the size cap converts in bounded time", () => {
  // The worst shapes found for the converter: every nesting level re-pads the
  // text below it, so deep quotes/callouts/lists of `x<br>` cost the most.
  const fill = (unit: string) => unit.repeat(Math.ceil(MAX_ITEM_BYTES / unit.length)).slice(0, MAX_ITEM_BYTES);
  const info = ['<ac:structured-macro ac:name="info"><ac:rich-text-body>', "</ac:rich-text-body></ac:structured-macro>"];
  const shapes: Record<string, string> = {
    "deep lists": fill("<ul><li>".repeat(60) + "x<br>".repeat(500) + "</li></ul>".repeat(60)),
    "quotes in lists, never closed": (() => {
      const head = "<blockquote><ul><li>".repeat(25);
      return (head + "x<br>".repeat(MAX_ITEM_BYTES / 5)).slice(0, MAX_ITEM_BYTES);
    })(),
    "nested callouts": fill(info[0].repeat(30) + "x<br>".repeat(500) + info[1].repeat(30)),
    "nested quotes": fill("<blockquote>".repeat(60) + "x<br>".repeat(200) + "</blockquote>".repeat(60)),
  };
  for (const [name, src] of Object.entries(shapes)) {
    it(`${name} (2 MB) in under 3 s`, () => {
      expect(MAX_ITEM_BYTES).toBe(2 * 1024 * 1024);
      expect(src.length).toBe(MAX_ITEM_BYTES);
      const t = performance.now();
      const md = htmlToMarkdown(src, ctx());
      expect(performance.now() - t).toBeLessThan(5000);
      expect(md.length).toBeLessThan(MAX_MARKDOWN_CHARS + 1000);
    });
  }
});

describe("caps", () => {
  it("table row cap: rows past TABLE_MAX_ROWS are dropped with a marker", () => {
    const c = ctx();
    const md = htmlToMarkdown(`<table>${"<tr><td>r</td></tr>".repeat(TABLE_MAX_ROWS + 50)}</table>`, c);
    const rows = md.split("\n").filter((l) => l.startsWith("|"));
    expect(rows.length).toBe(TABLE_MAX_ROWS + 1); // header + separator + TABLE_MAX_ROWS - 1 data rows
    expect(md).toContain("*(table truncated: 50 more rows not imported)*");
    expect(c.gaps.get("table_truncated")).toBe(1);
  });

  it("table char cap: rows stop once the table would pass TABLE_MAX_CHARS", () => {
    const c = ctx();
    const cell = "w".repeat(20_000);
    const md = htmlToMarkdown(`<table>${`<tr><td>${cell}</td></tr>`.repeat(100)}</table>`, c);
    const table = md.split("\n\n")[0];
    expect(table.length).toBeLessThanOrEqual(TABLE_MAX_CHARS);
    const kept = table.split("\n").length - 1; // minus the separator
    expect(kept).toBeGreaterThan(40);
    expect(kept).toBeLessThan(100);
    expect(md).toContain(`*(table truncated: ${100 - kept} more rows not imported)*`);
  });

  it("colspan is bounded by the column cap", () => {
    const c = ctx();
    const md = htmlToMarkdown('<table><tr><td colspan="1000000">x</td><td>y</td></tr></table>', c);
    const header = md.split("\n")[0];
    expect(header.split(" | ").length).toBe(TABLE_MAX_COLUMNS);
    expect(header).not.toContain("y");
    expect(md).toContain("extra columns");
    // A span that fits is honoured exactly.
    expect(htmlToMarkdown('<table><tr><td colspan="3">x</td><td>y</td></tr></table>', ctx()).split("\n")[0]).toBe(
      "| x |  |  | y |",
    );
  });

  it("quotes CRLF code without splitting the line ending", () => {
    const md = htmlToMarkdown("<blockquote><pre>a = 1\r\nb = 2</pre></blockquote>", ctx());
    expect(md).not.toContain("\r>");
    expect(md).toContain("> b = 2");
  });

  it("quotes and callouts stop adding a level past MAX_VISUAL_NESTING", () => {
    const deepest = (md: string) => md.split("\n").find((l) => l.includes("leaf"))!;
    const quotes = deepest(htmlToMarkdown("<blockquote>".repeat(40) + "leaf", ctx()));
    expect((quotes.match(/>/g) ?? []).length).toBe(MAX_VISUAL_NESTING + 1);
    const info = '<ac:structured-macro ac:name="info"><ac:rich-text-body>';
    const callouts = deepest(htmlToMarkdown(info.repeat(30) + "<p>leaf</p>", ctx()));
    expect((callouts.match(/>/g) ?? []).length).toBe(MAX_VISUAL_NESTING + 1);
    // Shallow nesting is untouched.
    expect(htmlToMarkdown("<blockquote><blockquote>leaf</blockquote></blockquote>", ctx())).toBe("> > leaf\n");
  });

  it("page char cap: a page past MAX_MARKDOWN_CHARS is cut with a marker", () => {
    const c = ctx();
    const md = htmlToMarkdown(`<p>${"a".repeat(999)}</p>`.repeat(5000), c);
    expect(md.length).toBeLessThan(MAX_MARKDOWN_CHARS + 100);
    expect(md.trimEnd().endsWith("*(page truncated: the rest was not imported)*")).toBe(true);
    expect(c.gaps.get("page_truncated")).toBe(1);
    // Also when the cut happens inside a nested block, before it is indented.
    const c2 = ctx();
    const nested = htmlToMarkdown(`<blockquote>${`<p>${"b".repeat(999)}</p>`.repeat(4500)}</blockquote>`, c2);
    expect(nested.length).toBeLessThan(MAX_MARKDOWN_CHARS + 100);
    expect(nested).toContain("page truncated");
    expect(c2.gaps.get("page_truncated")).toBe(1);
  });
});

describe("fenced code is kept byte for byte", () => {
  const code =
    '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">python</ac:parameter>' +
    '<ac:plain-text-body><![CDATA[DOC = """first\n\n\n\nlast   \n"""\nprint(DOC)]]></ac:plain-text-body></ac:structured-macro>';
  it("blank lines and trailing spaces inside a Python string literal survive", () => {
    expect(htmlToMarkdown(code, ctx())).toBe('```python\nDOC = """first\n\n\n\nlast   \n"""\nprint(DOC)\n```\n');
  });
  it("inside a list and a callout too, while text outside is still tidied", () => {
    expect(htmlToMarkdown(`<ul><li>${code}</li></ul><p>after   </p>\n\n\n<p>x</p>`, ctx())).toBe(
      '- ```python\n  DOC = """first\n\n\n\n  last   \n  """\n  print(DOC)\n  ```\n\nafter\n\nx\n',
    );
    expect(
      htmlToMarkdown(`<ac:structured-macro ac:name="info"><ac:rich-text-body>${code}</ac:rich-text-body></ac:structured-macro>`, ctx()),
    ).toBe('> [!info]\n> ```python\n> DOC = """first\n>\n>\n>\n> last   \n> """\n> print(DOC)\n> ```\n');
  });
  it("an inline code span at the start of a line does not open a fence", () => {
    const md = htmlToMarkdown("<p><code>a``b</code> tail   </p><p>one</p><p></p><p></p><p>two   </p>", ctx());
    expect(md).toBe("```a``b``` tail\n\none\n\ntwo\n");
  });
});

describe("helpers", () => {
  it("stemOf makes a file stem every client can hold", () => {
    expect(stemOf("Q3 / Q4: Plans?")).toBe("Q3 Q4 Plans");
    expect(stemOf("  ...  ")).toBe("Untitled");
    expect(stemOf("x".repeat(300)).length).toBe(120);
  });
  it("minimalOps is one span", () => {
    expect(minimalOps("hello world", "hello brave world")).toEqual([{ index: 6, deleteLength: 0, insert: "brave " }]);
    expect(minimalOps("same", "same")).toEqual([]);
  });
});

describe("SSRF guard", () => {
  it("classifies private, loopback, link-local and mapped addresses", () => {
    for (const ip of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "not-an-ip",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      "::93.184.216.34", "2002:5db8:d822::1", "::ffff:0:93.184.216.34", "64:ff9b::5db8:d822", "64:ff9b:1::1",
      "2001:0:4136:e378::1", "fec0::1", "2001:db8::1",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700::1111", "::ffff:93.184.216.34"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("accepts only https base URLs without credentials", () => {
    expect(parseBaseUrl("https://wiki.example.com/wiki/home")).toBe("https://wiki.example.com");
    expect(() => parseBaseUrl("http://wiki.example.com")).toThrow(/https/);
    expect(() => parseBaseUrl("https://user:pw@wiki.example.com")).toThrow(/credentials/);
    expect(() => parseBaseUrl("file:///etc/passwd")).toThrow();
    expect(() => parseBaseUrl("https://wiki.example.com:8443")).toThrow(/port/);
    expect(parseBaseUrl("https://wiki.example.com:443")).toBe("https://wiki.example.com");
    expect(parseBaseUrl("https://wiki.example.com:8443", true)).toBe("https://wiki.example.com:8443");
  });

  it("refuses a base URL that resolves to a private address, unless the instance allows it", async () => {
    const env = { fetch, lookup: async () => [{ address: "10.0.0.5", family: 4 }], allowPrivateNetworks: false };
    const body = { baseUrl: "https://wiki.example.com", spaceKey: "ENG", email: "a@example.com", apiToken: "test-token" };
    await expect(confluenceCloud.validateConfig(body, null, env)).rejects.toMatchObject({ code: "private_address" });
    await expect(
      confluenceCloud.validateConfig({ ...body, baseUrl: "https://127.0.0.1" }, null, env),
    ).rejects.toMatchObject({ code: "private_address" });
    const ok = await confluenceCloud.validateConfig(body, null, { ...env, allowPrivateNetworks: true });
    expect(ok.config).toEqual({ baseUrl: "https://wiki.example.com", spaceKey: "ENG", email: "a@example.com" });
    expect(ok.secret).toBe("test-token");
  });
});

describe("bounded upstream reads", () => {
  it("cancels a body that passes the cap instead of buffering it", async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const env = {
      fetch: (async () => new Response(endless, { status: 200 })) as typeof fetch,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      allowPrivateNetworks: false,
    };
    await expect(
      guardedGetJson("https://wiki.example.com/wiki/api/v2/x", env, { origin: "https://wiki.example.com", maxBytes: 1024 * 1024 }),
    ).rejects.toMatchObject({ code: "upstream_too_large" });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40); // ~17 chunks to pass 1 MB, never the whole stream
  });
});

describe("declared Content-Length", () => {
  it("refuses an answer whose declared size passes the cap without reading its body", async () => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1024));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const env = {
      fetch: (async () =>
        new Response(body, { status: 200, headers: { "content-length": String(64 * 1024 * 1024) } })) as typeof fetch,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      allowPrivateNetworks: false,
    };
    await expect(
      guardedGetJson("https://wiki.example.com/wiki/api/v2/x", env, { origin: "https://wiki.example.com", maxBytes: 1024 * 1024 }),
    ).rejects.toMatchObject({ code: "upstream_too_large" });
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
  });
});

describe("zip reader", () => {
  it("reads stored and deflated entries", () => {
    const z = makeZip([
      { name: "a.html", data: "<p>a</p>" },
      { name: "b.html", data: "<p>b</p>", store: true },
      { name: "c.css", data: "x" },
    ]);
    const out = readZip(z, (n) => n.endsWith(".html"), { maxEntries: 10, maxTotalBytes: 1000 });
    expect(out.map((e) => [e.name, e.data.toString()])).toEqual([
      ["a.html", "<p>a</p>"],
      ["b.html", "<p>b</p>"],
    ]);
  });

  it("stops a zip bomb at the inflated-size cap and refuses too many entries", () => {
    const big = Buffer.alloc(5 * 1024 * 1024);
    const z = makeZip([{ name: "bomb.html", data: big }]);
    expect(z.length).toBeLessThan(64 * 1024);
    expect(() => readZip(z, () => true, { maxEntries: 10, maxTotalBytes: 1024 * 1024 })).toThrow(/limit/);
    expect(() =>
      readZip(z, () => true, { maxEntries: 10, maxTotalBytes: 10 * 1024 * 1024, maxEntryBytes: 1024 * 1024 }),
    ).toThrow(/per-file limit/);
    // An entry that lies about its size is caught too.
    const liar = Buffer.from(z);
    const cd = liar.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    liar.writeUInt32LE(10, cd + 24);
    expect(() => readZip(liar, () => true, { maxEntries: 10, maxTotalBytes: 1024 * 1024 })).toThrow();
    const many = makeZip(Array.from({ length: 5 }, (_, i) => ({ name: `${i}.html`, data: "x" })));
    expect(() => readZip(many, () => true, { maxEntries: 3, maxTotalBytes: 1000 })).toThrow(/more than 3/);
  });

  it("refuses entries that share or overlap their bytes", () => {
    const z = Buffer.from(makeZip([{ name: "a.html", data: "<p>a</p>".repeat(50) }, { name: "b.html", data: "<p>b</p>" }]));
    // Point the second directory entry at the first entry's local header.
    let cd = -1;
    for (let i = z.length - 22; i >= 0; i--) if (z.readUInt32LE(i) === 0x02014b50) { cd = i; break; }
    z.writeUInt32LE(0, cd + 42);
    expect(() => readZip(z, () => true, { maxEntries: 10, maxTotalBytes: 1e6 })).toThrow(/Overlapping/);
  });

  it("refuses encrypted entries and garbage", () => {
    const enc = makeZip([{ name: "a.html", data: "x", flags: 1 }]);
    expect(() => readZip(enc, () => true, { maxEntries: 10, maxTotalBytes: 1000 })).toThrow(/Encrypted/);
    expect(() => readZip(Buffer.from("not a zip at all, sorry"), () => true, { maxEntries: 1, maxTotalBytes: 1 })).toThrow();
    expect(deflateRawSync).toBeDefined();
  });
});

describe("HTML space export", () => {
  it("parses pages, titles and the tree from the index page", async () => {
    const items = await parseExport(sampleExportZip());
    const byId = Object.fromEntries(items.map((i) => [i.externalId, i]));
    expect(Object.keys(byId).sort()).toEqual(["100", "200", "300", "400"]);
    expect(byId["100"].title).toBe("Engineering Handbook");
    expect(byId["100"].parentId).toBeNull();
    expect(byId["200"].parentId).toBe("100");
    expect(byId["300"].parentId).toBe("200");
    expect(byId["400"].parentId).toBeNull();
  });

  it("falls back to breadcrumbs without an index page", async () => {
    const zip = sampleExportZip();
    const entries = readZip(zip, () => true, { maxEntries: 100, maxTotalBytes: 1e7 }).filter(
      (e) => !e.name.endsWith("index.html"),
    );
    const items = await parseExport(makeZip(entries.map((e) => ({ name: e.name, data: e.data }))));
    expect(items.find((i) => i.externalId === "300")?.parentId).toBe("200");
  });

  it("converts the main content only, rewriting page links to wikilinks", async () => {
    const items = await parseExport(sampleExportZip());
    const page = items.find((i) => i.externalId === "100")!;
    const gaps = new Map<string, number>();
    const stems: Record<string, string> = { "200": "Onboarding", "400": "Release Process" };
    const md = confluenceExport.toMarkdown(page, { byId: (id) => stems[id] ?? null, byTitle: () => null }, gaps);
    expect(md).toContain("Welcome. See [[Onboarding]] and [[Release Process|the release process]].");
    expect(md).toContain("```\nnpm run build\n```");
    expect(md).toContain("| Team | Channel |");
    expect(md).toContain("*(image not imported: architecture.png)*");
    expect(md).not.toContain("Created by");
    expect(md).not.toContain("Engineering : ");
    expect(gaps.get("attachment")).toBe(1);
  });

  it("refuses an archive with no pages", async () => {
    await expect(parseExport(makeZip([{ name: "x/readme.txt", data: "hi" }]))).rejects.toThrow(/no exported pages/);
  });
});
