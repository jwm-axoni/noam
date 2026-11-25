/**
 * Offline Confluence fixtures: vendor-neutral sample content ("Engineering
 * Handbook") in storage format, a fake REST v2 server for an injected `fetch`,
 * and an HTML space export builder. No network, no real data.
 */
import { makeZip } from "../../helpers/zip.js";

export const BASE = "https://wiki.example.com";

export const HANDBOOK_STORAGE = `
<h1>Engineering Handbook</h1>
<p>Welcome to the <strong>handbook</strong>. Start with <ac:link><ri:page ri:content-title="Onboarding" /><ac:plain-text-link-body><![CDATA[our onboarding guide]]></ac:plain-text-link-body></ac:link>.</p>
<ac:structured-macro ac:name="info" ac:schema-version="1"><ac:parameter ac:name="title">Heads up</ac:parameter><ac:rich-text-body><p>Read this first.</p></ac:rich-text-body></ac:structured-macro>
<ul><li>Code review<ul><li>Two approvals</li></ul></li><li>Testing</li></ul>
<table><tbody><tr><th>Area</th><th>Owner</th></tr><tr><td>Build</td><td>Platform team</td></tr></tbody></table>
<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[make test && make lint]]></ac:plain-text-body></ac:structured-macro>
<ac:structured-macro ac:name="roadmap-planner"><ac:parameter ac:name="source">x</ac:parameter></ac:structured-macro>
<p>See <a href="https://example.org/docs">external docs</a> and <ac:link><ri:page ri:content-title="Release Process" /></ac:link>.</p>
<ac:image><ri:attachment ri:filename="diagram.png" /></ac:image>
`;

export const ONBOARDING_STORAGE = `<p>Day one checklist:</p>
<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Get a laptop</ac:task-body></ac:task><ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Read the <ac:link><ri:page ri:content-title="Engineering Handbook" /></ac:link></ac:task-body></ac:task></ac:task-list>`;

export const FIRST_WEEK_STORAGE = `<h2>Goals</h2><ol><li>Ship a small change</li><li>Pair with a teammate</li></ol>`;
export const RELEASE_STORAGE = `<p>Releases go out on <em>Tuesdays</em>.</p>`;

export interface FakePage {
  id: string;
  title: string;
  parentId: string | null;
  version: number;
  body: string;
}

export function samplePages(): FakePage[] {
  return [
    { id: "100", title: "Engineering Handbook", parentId: null, version: 1, body: HANDBOOK_STORAGE },
    { id: "200", title: "Onboarding", parentId: "100", version: 1, body: ONBOARDING_STORAGE },
    { id: "300", title: "First Week", parentId: "200", version: 1, body: FIRST_WEEK_STORAGE },
    { id: "400", title: "Release Process", parentId: null, version: 1, body: RELEASE_STORAGE },
  ];
}

export interface FakeConfluence {
  pages: FakePage[];
  calls: string[];
  /** Override a response for a URL prefix (redirects, bad cursors…). */
  override?: (url: string) => Response | null;
  fetch: typeof fetch;
}

/** A fake Confluence Cloud v2 API: 2 pages per response to exercise the cursor. */
export function fakeConfluence(pages = samplePages()): FakeConfluence {
  const state: FakeConfluence = {
    pages,
    calls: [],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      state.calls.push(url);
      const o = state.override?.(url);
      if (o) return o;
      const auth = new Headers(init?.headers).get("authorization");
      if (!auth?.startsWith("Basic ")) return new Response("{}", { status: 401 });
      const u = new URL(url);
      if (u.pathname === "/wiki/api/v2/spaces") {
        return Response.json({ results: u.searchParams.get("keys") === "ENG" ? [{ id: "9001", key: "ENG" }] : [] });
      }
      if (u.pathname === "/wiki/api/v2/spaces/9001/pages") {
        const start = Number(u.searchParams.get("cursor") ?? "0");
        const slice = state.pages.slice(start, start + 2);
        const next = start + 2 < state.pages.length ? `/wiki/api/v2/spaces/9001/pages?cursor=${start + 2}&body-format=storage` : undefined;
        return Response.json({
          results: slice.map((p) => ({
            id: p.id,
            title: p.title,
            parentId: p.parentId,
            parentType: p.parentId ? "page" : null,
            version: { number: p.version },
            body: { storage: { value: p.body, representation: "storage" } },
            _links: { webui: `/spaces/ENG/pages/${p.id}` },
          })),
          _links: next ? { next } : {},
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  };
  return state;
}

/** Resolves every host to a public documentation-free address. */
export const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
export const privateLookup = async () => [{ address: "10.0.0.5", family: 4 }];

function exportPage(title: string, crumbs: Array<[string, string]>, main: string): string {
  return `<!DOCTYPE html><html><head><title>Engineering : ${title}</title></head><body>
<div id="page"><div id="main"><div id="main-header"><div id="breadcrumb-section"><ol id="breadcrumbs">
${crumbs.map(([href, t]) => `<li><a href="${href}">${t}</a></li>`).join("")}
</ol></div><h1 id="title-heading" class="pagetitle"><span id="title-text"> Engineering : ${title} </span></h1></div>
<div id="content" class="view"><div class="page-metadata">Created by Sample Author</div>
<div id="main-content" class="wiki-content group">${main}</div></div></div></div></body></html>`;
}

/** An HTML space export zip, the shape Confluence's "Export space → HTML" produces. */
export function sampleExportZip(extra: Array<{ name: string; data: string | Buffer }> = []): Buffer {
  const index = `<!DOCTYPE html><html><head><title>Engineering : Engineering Home</title></head><body>
<div id="main-content"><h2>Available Pages:</h2><ul>
<li><a href="Engineering-Handbook_100.html">Engineering Handbook</a>
  <ul><li><a href="Onboarding_200.html">Onboarding</a>
     <ul><li><a href="First-Week_300.html">First Week</a></li></ul></li></ul></li>
<li><a href="Release-Process_400.html">Release Process</a></li>
</ul></div></body></html>`;
  return makeZip([
    { name: "ENG/index.html", data: index },
    {
      name: "ENG/Engineering-Handbook_100.html",
      data: exportPage("Engineering Handbook", [["index.html", "Engineering"]], `<p>Welcome. See <a href="Onboarding_200.html">Onboarding</a> and <a href="Release-Process_400.html">the release process</a>.</p><div class="code panel pdl"><div class="codeContent panelContent pdl"><pre class="syntaxhighlighter-pre">npm run build</pre></div></div><p><img class="confluence-embedded-image" src="attachments/100/501.png" alt="architecture.png"></p><table class="confluenceTable"><tbody><tr><th class="confluenceTh">Team</th><th>Channel</th></tr><tr><td>Platform</td><td>#platform</td></tr></tbody></table>`),
    },
    {
      name: "ENG/Onboarding_200.html",
      data: exportPage("Onboarding", [["index.html", "Engineering"], ["Engineering-Handbook_100.html", "Engineering Handbook"]], `<h2>Day one</h2><ul><li>Get a laptop</li><li>Meet the team</li></ul>`),
    },
    {
      name: "ENG/First-Week_300.html",
      data: exportPage("First Week", [["index.html", "Engineering"], ["Engineering-Handbook_100.html", "Engineering Handbook"], ["Onboarding_200.html", "Onboarding"]], `<p>Ship a <strong>small</strong> change.</p>`),
    },
    {
      name: "ENG/Release-Process_400.html",
      data: exportPage("Release Process", [["index.html", "Engineering"]], `<p>Releases go out on Tuesdays.</p>`),
    },
    { name: "ENG/attachments/100/501.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    { name: "ENG/styles/site.css", data: "body{}" },
    ...extra,
  ]);
}
