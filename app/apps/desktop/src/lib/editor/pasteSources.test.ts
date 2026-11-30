// @vitest-environment jsdom
//
// What lands in the note when people paste from the places they actually copy
// from. Each fixture mirrors that source's real clipboard: Google Docs wraps the
// selection in `<b style="font-weight:normal">` and styles spans; Word types its
// bullets into `mso-list:Ignore` spans; VS Code sends a syntax-coloured <div>
// per line next to the plain source; a PDF gives plain text with a newline at
// every visual line end.

import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlClipboardToMarkdown } from "./htmlToMarkdown";
import { createEditorState } from "./index";
import { htmlHasStructure, inCodeBlock, looksLikeCodeHtml, looksLikeMarkdown, reflowHardWraps } from "./paste";

const GOOGLE_DOCS = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1a2b"><h1 dir="ltr"><span style="font-size:20pt;font-family:Arial;color:#000000;font-weight:400;">Q3 plan</span></h1><p dir="ltr" style="line-height:1.38;"><span style="font-family:Arial;color:#000000;font-weight:700;white-space:pre;white-space:pre-wrap;">Bold lead</span><span style="font-weight:400;"> then normal and </span><span style="color:#ff0000;font-weight:400;font-style:italic;">italic</span><span style="font-weight:400;">.</span></p><ul><li dir="ltr" style="list-style-type:disc;"><p dir="ltr" role="presentation"><span>First</span></p></li><li dir="ltr"><p dir="ltr" role="presentation"><span>Second</span></p></li></ul><br><div dir="ltr" align="left"><table><colgroup><col width="100"><col width="100"></colgroup><tbody><tr><td><p dir="ltr"><span style="font-weight:700;">Owner</span></p></td><td><p dir="ltr"><span style="font-weight:700;">Task</span></p></td></tr><tr><td><p dir="ltr"><span>Dana</span></p></td><td><p dir="ltr"><span>Draft</span></p></td></tr></tbody></table></div></b>`;

const WORD = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style><!-- p.MsoNormal {font-family:Calibri;} --></style></head><body><!--StartFragment--><h1><span style='color:#2F5496'>Quarterly review<o:p></o:p></span></h1><p class=MsoNormal><span style='color:#C00000'>The team </span><b><span>met</span></b><span> targets.<o:p></o:p></span></p><p class=MsoListParagraphCxSpFirst style='text-indent:-.25in;mso-list:l0 level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>·<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]>Hiring<o:p></o:p></p><p class=MsoListParagraphCxSpMiddle style='mso-list:l0 level2 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>o<span>&nbsp;&nbsp; </span></span><![endif]>Two engineers<o:p></o:p></p><p class=MsoListParagraphCxSpLast style='mso-list:l0 level1 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>·<span>&nbsp;&nbsp; </span></span><![endif]>Budget<o:p></o:p></p><p class=MsoNormal>After the list.</p><p class=MsoListParagraph style='mso-list:l1 level1 lfo2'><![if !supportLists]><span style='mso-list:Ignore'>1.<span>&nbsp;&nbsp; </span></span><![endif]>Step one<o:p></o:p></p><!--EndFragment--></body></html>`;

const VSCODE_MD_PLAIN = "## Steps\n\n- First item\n- Second item\n\n| Owner | Task |\n| --- | --- |\n| Dana | Draft |";
const VSCODE_MD_HTML = `<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo;white-space: pre;"><div><span style="color: #569cd6;">## Steps</span></div><br><div><span>-</span><span> First item</span></div><div><span>-</span><span> Second item</span></div><br><div><span>| Owner | Task |</span></div><div><span>| --- | --- |</span></div><div><span>| Dana | Draft |</span></div></div>`;

const VSCODE_CODE_PLAIN = "function greet(name) {\n  // say hi\n  return `<b>Hi ${name}</b>`;\n}";
const VSCODE_CODE_HTML = `<meta charset='utf-8'><div style="white-space:pre;"><div><span>function greet(name) {</span></div><div><span>  // say hi</span></div><div><span>  return \`&lt;b&gt;Hi \${name}&lt;/b&gt;\`;</span></div><div><span>}</span></div></div>`;

const PDF = `Security Policy Overview
All employees must complete the annual security
training before the end of the first quarter. The
training covers phishing, password hygiene and infor-
mation handling.
Exceptions require written approval from the
security team.`;

describe("rich text from Google Docs", () => {
  it("keeps headings, inline emphasis, lists and tables as blocks", () => {
    expect(htmlClipboardToMarkdown(GOOGLE_DOCS)).toBe(
      [
        "# Q3 plan",
        "**Bold lead** then normal and *italic*.",
        "- First\n- Second",
        "| Owner | Task |\n| --- | --- |\n| Dana | Draft |",
      ].join("\n\n"),
    );
  });

  it("drops fonts, sizes and colours (no HTML or style survives)", () => {
    const md = htmlClipboardToMarkdown(GOOGLE_DOCS);
    expect(md).not.toMatch(/<|style|font|color|#ff0000/i);
  });
});

describe("rich text from Word", () => {
  it("rebuilds Word's typed bullets into real nested and numbered lists", () => {
    expect(htmlClipboardToMarkdown(WORD)).toBe(
      [
        "# Quarterly review",
        "The team **met** targets.",
        "- Hiring\n  - Two engineers\n- Budget",
        "After the list.",
        "1. Step one",
      ].join("\n\n"),
    );
  });
});

describe("web pages", () => {
  it("keeps web images and links, drops inline data: images and script links", () => {
    const html = `<h2>Tour</h2><img src="https://img.example.com/a.png" alt="Dash"><p>Our <a href="/features">dashboard</a> and <a href="https://example.com/x">docs</a>.</p><img src="data:image/png;base64,AAAA" alt="pixel"><a href=" java\tscript:alert(1)">bad</a><img src="//cdn.example.com/b.png" alt="">`;
    expect(htmlClipboardToMarkdown(html)).toBe(
      "## Tour\n\n![Dash](https://img.example.com/a.png)\n\nOur [dashboard](/features) and [docs](https://example.com/x).\n\nbad![](https://cdn.example.com/b.png)",
    );
  });
});

describe("looksLikeMarkdown", () => {
  it("recognises Markdown source", () => {
    expect(looksLikeMarkdown(VSCODE_MD_PLAIN)).toBe(true);
    expect(looksLikeMarkdown("See [the doc](https://x.y) now")).toBe(true);
    expect(looksLikeMarkdown("1. One\n2. Two")).toBe(true);
  });
  it("does not flag prose", () => {
    expect(looksLikeMarkdown("Q3 plan\nBold lead then normal and italic.")).toBe(false);
    expect(looksLikeMarkdown(PDF)).toBe(false);
  });
});

describe("reflowHardWraps (PDF text)", () => {
  it("joins wrapped lines into paragraphs and mends split words", () => {
    expect(reflowHardWraps(PDF)).toBe(
      [
        "Security Policy Overview",
        "All employees must complete the annual security training before the end of the first quarter. The training covers phishing, password hygiene and information handling.",
        "Exceptions require written approval from the security team.",
      ].join("\n\n"),
    );
  });

  it("leaves short-line pastes alone (lists, addresses)", () => {
    expect(reflowHardWraps("milk\neggs\nbread")).toBeNull();
    expect(reflowHardWraps("Dana Lee\n12 Main St\nSpringfield")).toBeNull();
  });

  it("leaves Markdown, code and tab-separated data alone", () => {
    expect(reflowHardWraps(VSCODE_MD_PLAIN)).toBeNull();
    expect(reflowHardWraps(VSCODE_CODE_PLAIN)).toBeNull();
    expect(reflowHardWraps("Owner\tTask\nDana\tDraft that is long enough to wrap here\nLee\tReview")).toBeNull();
  });
});

// ── Through a real editor ────────────────────────────────────────────────────

const options = { getTitles: () => [], onNavigate: () => {} };
const views: EditorView[] = [];
afterEach(() => {
  while (views.length) views.pop()!.destroy();
  vi.useRealTimers();
});

function mount(doc: string, cursor: number | { from: number; to: number }) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState({ doc, ...options, viewMode: { mode: "live", compartment: new Compartment() } }),
    parent,
  });
  const sel = typeof cursor === "number" ? { anchor: cursor } : { anchor: cursor.from, head: cursor.to };
  view.dispatch({ selection: sel });
  views.push(view);
  return view;
}

function paste(view: EditorView, flavors: Record<string, string>) {
  const data = {
    items: [],
    files: [],
    getData: (t: string) => flavors[t] ?? "",
  } as unknown as DataTransfer;
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  view.contentDOM.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("paste routing in the editor", () => {
  it("Google Docs → Markdown blocks", () => {
    const view = mount("", 0);
    expect(paste(view, { "text/plain": "Q3 plan", "text/html": GOOGLE_DOCS })).toBe(true);
    expect(view.state.doc.toString()).toMatch(/^# Q3 plan\n\n\*\*Bold lead\*\*/);
  });

  it("Markdown copied from VS Code keeps its source, not double-spaced lines", () => {
    const view = mount("", 0);
    paste(view, { "text/plain": VSCODE_MD_PLAIN, "text/html": VSCODE_MD_HTML });
    expect(view.state.doc.toString()).toBe(VSCODE_MD_PLAIN);
  });

  it("code copied from VS Code into prose keeps its indentation", () => {
    const view = mount("", 0);
    paste(view, { "text/plain": VSCODE_CODE_PLAIN, "text/html": VSCODE_CODE_HTML });
    expect(view.state.doc.toString()).toBe(VSCODE_CODE_PLAIN);
  });

  it("inside a code block everything pastes literally", () => {
    const fence = "```js\n\n```";
    for (const flavors of <Array<Record<string, string>>>[
      { "text/plain": VSCODE_CODE_PLAIN, "text/html": VSCODE_CODE_HTML },
      { "text/plain": '<div class="card">\n  <p>Hi</p>\n</div>' },
      { "text/plain": "# not a heading\n- not a list", "text/html": "<h1>not a heading</h1><ul><li>not a list</li></ul>" },
      { "text/plain": "https://example.com" },
    ]) {
      const view = mount(fence, 6);
      expect(paste(view, flavors)).toBe(true);
      expect(view.state.doc.toString()).toBe(`\`\`\`js\n${flavors["text/plain"]}\n\`\`\``);
    }
  });

  it("PDF text → paragraphs", () => {
    const view = mount("", 0);
    paste(view, { "text/plain": PDF });
    expect(view.state.doc.toString()).toContain("information handling.\n\nExceptions");
  });

  it("raw Markdown with no HTML flavor pastes as-is", () => {
    const md = "# Title\n\n- a\n- b\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
    const view = mount("", 0);
    paste(view, { "text/plain": md });
    expect(view.state.doc.toString()).toBe(md);
  });

  it("Mod-Shift-V pastes the plain text untouched, even when HTML is on the clipboard", () => {
    const view = mount("", 0);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    paste(view, { "text/plain": PDF, "text/html": GOOGLE_DOCS });
    expect(view.state.doc.toString()).toBe(PDF);
    // The flag is spent: the next ordinary paste converts again.
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
    paste(view, { "text/plain": "Q3 plan", "text/html": GOOGLE_DOCS });
    expect(view.state.doc.toString()).toMatch(/^# Q3 plan/);
  });

  it("Mod-Shift-V reads the clipboard itself when the browser fires no paste", async () => {
    vi.useFakeTimers();
    const readText = vi.fn(async () => "plain words");
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    const view = mount("", 0);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(200);
    expect(readText).toHaveBeenCalledOnce();
    expect(view.state.doc.toString()).toBe("plain words");
  });
});

describe("inCodeBlock", () => {
  it("is true only between the fences", () => {
    const view = mount("before\n```js\ncode\n```\nafter", 0);
    const s = view.state;
    expect(inCodeBlock(s, 3)).toBe(false); // before
    expect(inCodeBlock(s, 10)).toBe(false); // on the opening fence line
    expect(inCodeBlock(s, 14)).toBe(true); // in "code"
    expect(inCodeBlock(s, s.doc.length - 2)).toBe(false); // after
  });
  it("treats an unclosed fence as open to the end", () => {
    const view = mount("```py\nprint(1)", 0);
    expect(inCodeBlock(view.state, view.state.doc.length)).toBe(true);
  });
});

describe("round 1 review cases", () => {
  it("code-editor HTML is only the outermost white-space:pre (not Docs' pre-wrap, not an article with a <pre>)", () => {
    expect(looksLikeCodeHtml(VSCODE_CODE_HTML)).toBe(true);
    expect(looksLikeCodeHtml(GOOGLE_DOCS)).toBe(false);
    expect(looksLikeCodeHtml('<article><h1>T</h1><pre style="white-space: pre">x</pre></article>')).toBe(false);
    expect(looksLikeCodeHtml('<div style="white-space: pre-wrap"><p>Slack</p></div>')).toBe(false);
  });

  it("rich HTML is converted even when its plain flavor has Markdown-ish lines", () => {
    const view = mount("", 0);
    paste(view, { "text/plain": "Agenda\n1. Budget review\n> quoted", "text/html": "<h2>Agenda</h2><ol><li>Budget review</li></ol><blockquote>quoted</blockquote>" });
    expect(view.state.doc.toString()).toBe("## Agenda\n\n1. Budget review\n\n> quoted");
    expect(htmlHasStructure(VSCODE_MD_HTML)).toBe(false);
    expect(looksLikeMarkdown("Intro paragraph\n1.\tFirst step")).toBe(false);
  });

  it("does not reflow logs, CSV or commit lists", () => {
    const logs = "2026-11-25 10:00:01 INFO server started on port 3010 with defaults\n2026-11-25 10:00:02 INFO connected to the database pool ok\n2026-11-25 10:00:03 WARN slow query took longer than expected";
    const csv = "name,email,role,team,location\nDana Lee,dana@example.com,owner,platform,remote office\nLee Park,lee@example.com,member,platform,main office";
    const git = "b2139cb editor: paste from Google Docs lands as clean Markdown now\n666675b web: colour themes on Your settings, plus two follow-ups\n15b3542 web full-text search API and personal-space lookup here";
    for (const t of [logs, csv, git]) expect(reflowHardWraps(t)).toBeNull();
  });

  it("Mod-Shift-V inserts once when the browser's paste arrives after the fallback started", async () => {
    vi.useFakeTimers();
    let resolveRead!: (t: string) => void;
    const readText = vi.fn(() => new Promise<string>((r) => (resolveRead = r)));
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    const view = mount("", 0);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(readText).toHaveBeenCalledOnce();
    paste(view, { "text/plain": "PLAIN", "text/html": "<h1>PLAIN</h1>" });
    resolveRead("PLAIN");
    await vi.advanceTimersByTimeAsync(10);
    expect(view.state.doc.toString()).toBe("PLAIN");
  });

  it("table cells keep split inline runs together and space out paragraphs", () => {
    expect(htmlClipboardToMarkdown("<table><tr><th>A</th><th>B</th></tr><tr><td><span>12</span><span>34</span></td><td><p>one</p><p>two</p></td></tr></table>")).toBe(
      "| A | B |\n| --- | --- |\n| 1234 | one two |",
    );
  });

  it("nested bold is marked once", () => {
    expect(htmlClipboardToMarkdown('<p><b><span style="font-weight:700">x</span></b> y</p>')).toBe("**x** y");
    expect(htmlClipboardToMarkdown("<p><em><strong>important</strong></em></p>")).toBe("***important***");
    expect(htmlClipboardToMarkdown("<p><i><span style=\"font-style:italic\">it</span></i></p>")).toBe("*it*");
  });

  it("Word: continuation text, separate lists, deep start and start numbers", () => {
    const item = (id: string, lvl: number, marker: string, text: string) =>
      `<p class=MsoListParagraph style='mso-list:${id} level${lvl} lfo1'><span style='mso-list:Ignore'>${marker}<span>&nbsp; </span></span>${text}</p>`;
    const html = `<body>${item("l0", 1, "·", "Bullet")}<p class=MsoListParagraph>Continuation</p>${item("l0", 2, "o", "Deep")}<p class=MsoNormal>x</p>${item("l1", 1, "3.", "Third")}${item("l2", 1, "·", "Other list")}</body>`;
    expect(htmlClipboardToMarkdown(html)).toBe("- Bullet\n\nContinuation\n\n- Deep\n\nx\n\n3. Third\n\n- Other list");
  });

  it("inCodeBlock: column 0 of the closing fence is inside; a ~~~ line does not close a backtick fence", () => {
    const view = mount("```js\ncode\n```", 0);
    expect(inCodeBlock(view.state, 11)).toBe(true);
    const four = mount("````md\na\n```", 0);
    expect(inCodeBlock(four.state, four.state.doc.length)).toBe(true);
    const open = mount("```js\na\n~~~", 0);
    expect(inCodeBlock(open.state, open.state.doc.length)).toBe(true);
  });
});

describe("round 2 review cases", () => {
  it("Windows Chromium's <html><body> preamble still reads as code-editor HTML; a bare <pre> does not", () => {
    expect(looksLikeCodeHtml(`<html>\r\n<body>\r\n<!--StartFragment--><meta charset='utf-8'><div style="white-space:pre;"><div>x</div></div>`)).toBe(true);
    expect(looksLikeCodeHtml(`<meta charset='utf-8'><pre class="highlight"><code>#include x</code></pre>`)).toBe(false);
    expect(htmlClipboardToMarkdown(`<pre class="highlight"><code># comment\nint x;</code></pre>`)).toBe("```\n# comment\nint x;\n```");
  });

  it("does not reflow terminal commands, URL lists, short notes or poems", () => {
    const cmds = "$ git commit -m \"editor paste fixes for the review round\"\n$ git push -u origin claude/project-thread-branch-name\n$ gh pr create --fill --base main --head that-branch";
    const urls = "https://example.com/a/very/long/path/that/goes/on/and/on\nhttps://example.com/another/long/path/that/goes/on/too\nhttps://example.com/third/long/path/that/keeps/going/on";
    const note = "Hey team, sharing the doc for next quarter planning work\nI will review the open comments before Friday afternoon\nLet me know if anything is missing from the plan";
    for (const t of [cmds, urls, note]) expect(reflowHardWraps(t)).toBeNull();
  });

  it("Mod-Shift-V: a browser paste arriving after the fallback inserted is swallowed", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "PLAIN" }, configurable: true });
    const view = mount("", 0);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(100);
    paste(view, { "text/plain": "PLAIN", "text/html": "<h1>PLAIN</h1>" });
    expect(view.state.doc.toString()).toBe("PLAIN");
  });

  it("bold inside bold is one bold run", () => {
    expect(htmlClipboardToMarkdown("<p><b><b>a</b> and <b>b</b></b></p>")).toBe("**a and b**");
  });
});

describe("round 3 review cases", () => {
  it("literal ** and ~~ inside bold or strike survive", () => {
    expect(htmlClipboardToMarkdown("<p><b>Use <code>**kwargs</code> here</b></p>")).toBe("**Use `**kwargs` here**");
    expect(htmlClipboardToMarkdown("<p><strong>2 ** 3 = 8</strong></p>")).toBe("**2 ** 3 = 8**");
    expect(htmlClipboardToMarkdown("<p><s>a ~~ b</s></p>")).toBe("~~a ~~ b~~");
    expect(htmlClipboardToMarkdown("<p><b><a href='https://e.com/a**b'>x</a> y</b></p>")).toBe("**[x](https://e.com/a**b) y**");
    expect(htmlClipboardToMarkdown("<p><b><b>a</b> and <b>b</b></b></p>")).toBe("**a and b**");
    expect(htmlClipboardToMarkdown('<p><span style="font-weight:700">bold <a href="https://e.com">link</a></span></p>')).toBe("**bold [link](https://e.com)**");
  });

  it("a deliberate Mod-V after a plain paste is not swallowed", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "PLAIN" }, configurable: true });
    const view = mount("", 0);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(100);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true, cancelable: true }));
    paste(view, { "text/plain": "next", "text/html": "<h1>next</h1>" });
    // Not swallowed, and the converted heading starts on its own line.
    expect(view.state.doc.toString()).toBe("PLAIN\n\n# next");
  });
});

describe("follow-up edge cases", () => {
  it("bold/italic wrapping whole paragraphs keeps the emphasis on each", () => {
    expect(htmlClipboardToMarkdown("<b><p>Bold first</p><p>Bold <b>second</b></p></b>")).toBe("**Bold first**\n\n**Bold second**");
    expect(htmlClipboardToMarkdown("<i><p>One</p><p>Two</p></i>")).toBe("*One*\n\n*Two*");
    // The Google Docs wrapper is font-weight:normal: no bold added.
    expect(htmlClipboardToMarkdown('<b style="font-weight:normal"><p>Plain</p></b>')).toBe("Plain");
  });

  it("never merges or drops literal asterisks and tildes at a run's edge", () => {
    expect(htmlClipboardToMarkdown("<p><span>2*</span><span>*3</span></p>")).toBe("2**3");
    expect(htmlClipboardToMarkdown("<p><span>f(**</span><span>**kw)</span></p>")).toBe("f(****kw)");
    expect(htmlClipboardToMarkdown("<p><b>a</b><span>**kwargs</span></p>")).toBe("**a****kwargs");
    expect(htmlClipboardToMarkdown("<p><span>x*</span><i>y</i></p>")).toBe("x**y*");
    expect(htmlClipboardToMarkdown("<p><s>a</s><span>~~b</span></p>")).toBe("~~a~~~~b");
    expect(htmlClipboardToMarkdown("<p>x <b>wo</b><b>rd</b> y</p>")).toBe("x **word** y");
    expect(htmlClipboardToMarkdown("<ul><li><b>a</b><b>b</b></li></ul>")).toBe("- **ab**");
    expect(htmlClipboardToMarkdown("<p><b>a</b> <b>b</b></p>")).toBe("**a** **b**");
  });

  it("puts a list item's block children on their own lines", () => {
    expect(htmlClipboardToMarkdown("<b><ul><li><p>one</p><p>two</p></li></ul></b>")).toBe("- **one**\n  **two**");
    expect(htmlClipboardToMarkdown("<b><ul><li>a<p>b</p>c</li></ul></b>")).toBe("- **a**\n  **b**\n  **c**");
    expect(htmlClipboardToMarkdown("<ul><li><p>one</p><p>two</p></li></ul>")).toBe("- one\n  two");
  });

  it("merges same-marked neighbours on the HTML, nested marks included", () => {
    const md = htmlClipboardToMarkdown;
    expect(md("<p><b><i>a</i></b><b><i>b</i></b></p>")).toBe("***ab***");
    expect(md("<div><b><i>a</i></b><b><i>b</i></b></div>")).toBe("***ab***");
    expect(md("<p><b>x<i>a</i></b><b>y</b></p>")).toBe("**x*a*y**");
    expect(md("<p><b>x<s>a</s></b><b>y</b></p>")).toBe("**x~~a~~y**");
    expect(md("<p><b><i>a</i>x</b><b>y</b></p>")).toBe("***a*xy**");
    expect(md('<p><b><span style="color:red"><i>a</i></span></b><b><span style="color:blue"><i>b</i></span></b></p>')).toBe("***ab***");
    expect(md("<p><b><s>a</s></b><b><s>b</s></b></p>")).toBe("**~~ab~~**");
    expect(md("<p><s><b>a</b></s><s><b>b</b></s></p>")).toBe("~~**ab**~~");
    expect(md("<p><b>a</b><b>b</b><b>c</b></p>")).toBe("**abc**");
    expect(md("<p><b>a</b><a href=\"https://x.y\">l</a></p>")).toBe("**a**[l](https://x.y)");
  });

  it("an ordered item's continuation lines stay inside the list", () => {
    expect(htmlClipboardToMarkdown("<ol><li><p>a</p><blockquote>q</blockquote></li><li>b</li></ol>")).toBe("1. a\n   > q\n2. b");
  });

  it("keeps $ sequences in list items and merges runs loose in a container", () => {
    expect(htmlClipboardToMarkdown("<ul><li>math $$x^2$$ and $& and $' x</li></ul>")).toBe("- math $$x^2$$ and $& and $' x");
    expect(htmlClipboardToMarkdown("<b><ul><li>cost $$5</li></ul></b>")).toBe("- **cost $$5**");
    expect(htmlClipboardToMarkdown("<div><b>wo</b><b>rd</b><p>x</p></div>")).toBe("**word**\n\nx");
  });

  it("a wrapper around a list, table or heading keeps the marks inside it", () => {
    expect(htmlClipboardToMarkdown("<b><ul><li><b>Bold item</b></li></ul></b>")).toBe("- **Bold item**");
    expect(htmlClipboardToMarkdown("<b><ul><li>plain item</li></ul></b>")).toBe("- **plain item**");
    expect(htmlClipboardToMarkdown("<i><ul><li><i>x</i> y</li></ul></i>")).toBe("- *x y*");
    expect(htmlClipboardToMarkdown("<b><ul><li><p>two</p></li></ul></b>")).toBe("- **two**");
    expect(htmlClipboardToMarkdown("<b><table><tr><th>H</th></tr><tr><td><b>c</b></td></tr></table></b>")).toBe("| H |\n| --- |\n| **c** |");
    expect(htmlClipboardToMarkdown("<i><h2><i>Heading</i></h2></i>")).toBe("## *Heading*");
    expect(htmlClipboardToMarkdown("<b><h2>Heading</h2></b>")).toBe("## Heading");
  });

  it("formatting that changes mid-word keeps the word whole; same-mark runs merge", () => {
    expect(htmlClipboardToMarkdown("<p><b>Hel</b><i>lo</i> world</p>")).toBe("**Hel***lo* world");
    expect(htmlClipboardToMarkdown("<p><b>wo</b><b>rd</b></p>")).toBe("**word**");
    expect(htmlClipboardToMarkdown('<p><span style="font-weight:700">wo</span><span style="font-weight:700;color:red">rd</span></p>')).toBe("**word**");
    expect(htmlClipboardToMarkdown("<p><s>wo</s><s>rd</s></p>")).toBe("~~word~~");
    expect(htmlClipboardToMarkdown("<p>2*<b>3</b></p>")).toBe("2***3**");
    expect(htmlClipboardToMarkdown("<table><tr><th>A</th></tr><tr><td><b>x</b><i>y</i></td></tr></table>")).toBe("| A |\n| --- |\n| **x***y* |");
    expect(htmlClipboardToMarkdown("<p>Hello <b>world</b>!</p>")).toBe("Hello **world**!");
  });

  it("Word lists sharing a definition but not an instance stay separate", () => {
    const item = (lfo: string, marker: string, text: string) =>
      `<p class=MsoListParagraph style='mso-list:l0 level1 ${lfo}'><span style='mso-list:Ignore'>${marker}<span>&nbsp; </span></span>${text}</p>`;
    expect(htmlClipboardToMarkdown(`<body>${item("lfo1", "1.", "A")}${item("lfo1", "2.", "B")}${item("lfo2", "1.", "C")}</body>`)).toBe("1. A\n2. B\n\n1. C");
  });
});
