"""Generate the README diagrams as light and dark SVGs.

Usage: python3 docs/assets/readme-diagrams.py docs/assets
"""
import sys, html, os

OUT = sys.argv[1]

PAL = {
    "light": dict(bg="#fbfaf7", frame="#ded8e1", panel="#ffffff", line="#ded8e1", ink="#242126",
                  body="#514959", quiet="#5a4e61", label="#5e3c9e", arrow="#7254a9", tint="#f3edf9",
                  tintline="#d8c9e8", num="#5e3c9e", numtext="#ffffff", okbg="#e6f3ec", okline="#bfdccd",
                  okfg="#256b4c", warnbg="#fbf1dc", warnline="#ecd7a6", warnfg="#7d5408", gapline="#c9b9dc"),
    "dark": dict(bg="#1c1a1f", frame="#3a3540", panel="#26232b", line="#3a3540", ink="#f1edf4",
                 body="#cfc6d5", quiet="#b3a8bb", label="#c9b0f2", arrow="#b394e8", tint="#2f2739",
                 tintline="#4a3d5c", num="#b394e8", numtext="#1c1a1f", okbg="#1f3329", okline="#2e4d3d",
                 okfg="#93d6b4", warnbg="#3a2f1a", warnline="#5a4825", warnfg="#ebc77f", gapline="#5a4a6e"),
}

def esc(s): return html.escape(s, quote=False)

def wrap(text, width_px, size):
    per = max(8, int(width_px / (size * 0.54)))
    words, lines, cur = text.split(), [], ""
    for w in words:
        if len(cur) + len(w) + (1 if cur else 0) > per:
            lines.append(cur); cur = w
        else:
            cur = f"{cur} {w}" if cur else w
    if cur: lines.append(cur)
    return lines

class Svg:
    def __init__(self, w, h, title, desc, p):
        self.w, self.h, self.p, self.parts = w, h, p, []
        self.head = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" '
                     f'role="img" aria-labelledby="title description">\n<title id="title">{esc(title)}</title>\n'
                     f'<desc id="description">{esc(desc)}</desc>\n')
        a = p["arrow"]
        self.parts.append(f'<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M1 1l7 4-7 4" fill="none" stroke="{a}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></marker></defs>')
        self.parts.append(f'<rect width="{w}" height="{h}" rx="22" fill="{p["bg"]}"/><rect x="1" y="1" width="{w-2}" height="{h-2}" rx="22" fill="none" stroke="{p["frame"]}"/>')

    def rect(self, x, y, w, h, fill, stroke, rx=14, dash=False):
        d = ' stroke-dasharray="6 5"' if dash else ""
        self.parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{stroke}"{d}/>')

    def text(self, x, y, s, size=15, color=None, weight=400, family="system-ui,-apple-system,sans-serif", anchor="start", ls=None):
        color = color or self.p["body"]
        lsp = f' letter-spacing="{ls}"' if ls else ""
        self.parts.append(f'<text x="{x}" y="{y}" fill="{color}" font-family="{family}" font-size="{size}" font-weight="{weight}" text-anchor="{anchor}"{lsp}>{esc(s)}</text>')

    def para(self, x, y, s, width, size=14, color=None, lh=None, weight=400):
        lh = lh or size * 1.42
        for i, line in enumerate(wrap(s, width, size)):
            self.text(x, y + i * lh, line, size, color, weight)
        return y + len(wrap(s, width, size)) * lh

    def label(self, x, y, s, color=None):
        self.text(x, y, s.upper(), 12.5, color or self.p["label"], 700, ls="1.5")

    def heading(self, x, y, s, size=40):
        self.text(x, y, s, size, self.p["ink"], 400, "Georgia,'Times New Roman',serif", ls="-1")

    def arrow(self, x1, y1, x2, y2):
        self.parts.append(f'<path d="M{x1} {y1}L{x2} {y2}" fill="none" stroke="{self.p["arrow"]}" stroke-width="2" marker-end="url(#arrow)"/>')

    def bullets(self, x, y, items, width, size=14.5, gap=6):
        for it in items:
            self.parts.append(f'<circle cx="{x+3}" cy="{y-5}" r="2.6" fill="{self.p["arrow"]}"/>')
            y = self.para(x + 14, y, it, width - 14, size) + gap
        return y

    def save(self, path):
        with open(path, "w") as f:
            f.write(self.head + "\n".join(self.parts) + "\n</svg>\n")


def architecture(mode):
    p = PAL[mode]
    s = Svg(1120, 660, "Where knowledge lives in Noam",
            "People, the company Ask and outside agents over MCP all reach one self-hosted Noam server. "
            "The server runs live sync, the HTTP API and the MCP endpoint, and checks every read and write with the same access rules. "
            "Postgres holds page content as Yjs updates, a derived search index and link graph, append-only approved text, and review state. "
            "On a Mac, plain Markdown files stay the durable copy with a local SQLite index.", p)
    s.label(42, 52, "1 · Where knowledge lives")
    s.heading(42, 104, "One store, one permission check, three ways in.")
    s.text(43, 138, "People, Ask and outside agents reach the same server and pass the same access rules.", 17, p["body"])
    # left column
    cards = [("People", "Browser, or the Mac app on a plain Markdown folder"),
             ("Ask", "The workspace's AI. Answers with cited sources"),
             ("Agents over MCP", "Personal sign-in, agent tokens, service identities")]
    y = 178
    for t, d in cards:
        s.rect(42, y, 270, 112, p["panel"], p["line"])
        s.text(62, y + 34, t, 17, p["ink"], 700)
        s.para(62, y + 60, d, 236, 14.5)
        y += 128
    for cy in (234, 362, 490):
        s.arrow(318, cy, 360, cy)
    # server
    s.rect(368, 178, 330, 368, p["tint"], p["tintline"], 18)
    s.label(390, 210, "Server you run")
    s.text(390, 248, "Noam server", 27, p["ink"], 400, "Georgia,serif")
    s.bullets(392, 288, ["Live sync: Yjs over WebSocket",
                         "HTTP API, and MCP at /api/mcp",
                         "The same access rules behind UI, sync, Ask and MCP",
                         "Verification sweep that flags due and stale pages",
                         "Allowlist of AI models trusted with managed spaces"], 286, 15, 10)
    s.arrow(704, 362, 746, 362)
    # postgres
    s.rect(754, 178, 324, 368, p["panel"], p["line"], 18)
    s.label(776, 210, "Postgres")
    s.bullets(778, 248, ["Page content: binary Yjs updates",
                         "Search index: title, text, a full-text column",
                         "Graph: [[links]], backlinks, page properties and relationships",
                         "Approved text: one append-only row per approval",
                         "Review state: due, overdue, stale, in review, retired"], 280, 15, 10)
    s.para(42, 590, "On a Mac, the .md files stay the durable copy, indexed locally in SQLite. Edits sync as CRDT operations, so two "
           "editors merge instead of overwriting. The server derives its search index and graph from the synced content.", 1030, 14.5, p["quiet"])
    s.save(f"{OUT}/readme-architecture-{mode}.svg")


def retrieval(mode):
    p = PAL[mode]
    s = Svg(1120, 540, "How Noam answers a question",
            "Five steps. 1: narrow to the pages the person or token can read. 2: apply workspace rules for stale, retired and managed pages. "
            "3: match by keywords, page properties and relationships. 4: read the approved text when there is one. 5: answer with sources that carry a revision. "
            "Known gap: matching is keyword based; there is no embedding model or vector index yet.", p)
    s.label(42, 52, "2 · How a question gets answered")
    s.heading(42, 104, "Permissions first. Approved text first.")
    s.text(43, 138, "Ask runs all five steps. MCP search_notes and query_knowledge share steps 1 to 3.", 17, p["body"])
    steps = [("Narrow to what you can read", "Grants, private spaces and agent scope. Nothing else is scored."),
             ("Apply workspace rules", "Hide stale pages if the workspace says so. Drop retired ones. Managed spaces: Ask needs an approved model."),
             ("Match", "Keyword ranking (search_notes), or property filters and relationship walks up to 4 hops (query_knowledge)."),
             ("Read approved text", "Ask never lets a draft stand in for its approved version. MCP reads report approval and freshness."),
             ("Answer with sources", "Each citation carries its revision. A suggested edit applies only while the revision still matches.")]
    x, w, gap = 42, 190, 17
    for i, (t, d) in enumerate(steps):
        last = i == len(steps) - 1
        s.rect(x, 172, w, 270, p["tint"] if last else p["panel"], p["tintline"] if last else p["line"])
        s.parts.append(f'<circle cx="{x+30}" cy="{204}" r="15" fill="{p["num"]}"/>')
        s.text(x + 30, 209, str(i + 1), 14, p["numtext"], 700, anchor="middle")
        yy = s.para(x + 18, 248, t, w - 32, 16, p["ink"], 21, 700)
        s.para(x + 18, yy + 8, d, w - 32, 14, p["body"])
        if not last:
            s.arrow(x + w + 2, 307, x + w + gap - 2, 307)
        x += w + gap
    s.rect(42, 466, 1036, 46, p["panel"], p["gapline"], 12, dash=True)
    s.rect(58, 477, 96, 24, p["warnbg"], p["warnline"], 12)
    s.text(106, 494, "Known gap", 13, p["warnfg"], 700, anchor="middle")
    s.text(168, 494, "Matching is keyword based today: full-text and word counts. There is no embedding model or vector index yet.", 14.5, p["body"])
    s.save(f"{OUT}/readme-retrieval-{mode}.svg")


def lifecycle(mode):
    p = PAL[mode]
    s = Svg(1120, 430, "How a page stays trustworthy",
            "A draft is submitted, waits in review, and is verified when a reviewer approves it, which stores the approved text. "
            "As time passes the sweep flags it due, overdue or stale in the reviewer's Inbox. Still accurate or a new approval verifies it again. "
            "Editing a verified page sends it back to review, and only someone else, or a workspace owner or admin, signs it off. A retired page leaves Ask and agent search.", p)
    s.label(42, 52, "3 · How a page stays trustworthy")
    s.heading(42, 104, "Every page has a state, and agents can see it.")
    s.text(43, 138, "Reviewers verify. The sweep flags pages that drift. A changed verified page goes back to review.", 17, p["body"])
    states = [("Draft", "being written", p["panel"], p["line"], p["ink"]),
              ("In review", "waiting on a reviewer", p["tint"], p["tintline"], p["ink"]),
              ("Verified", "approved text stored", p["okbg"], p["okline"], p["okfg"]),
              ("Due · Overdue · Stale", "flagged in the Inbox", p["warnbg"], p["warnline"], p["warnfg"])]
    edges = ["Submit", "Approve", "Time passes"]
    x = 42
    widths = [160, 190, 190, 220]
    edge_w = 92
    for i, (t, sub, bg, ln, fg) in enumerate(states):
        w = widths[i]
        s.rect(x, 172, w, 78, bg, ln)
        s.text(x + w / 2, 205, t, 17, fg, 700, anchor="middle")
        s.text(x + w / 2, 230, sub, 13.5, p["body"], anchor="middle")
        x += w
        if i < len(edges):
            s.text(x + edge_w / 2, 200, edges[i], 13, p["label"], 600, anchor="middle")
            s.arrow(x + 8, 214, x + edge_w - 8, 214)
            x += edge_w
    notes = [("Edited after verified", "goes back to In review. Someone else signs it off, or an owner or admin."),
             ("Still accurate or a new approval", "makes it Verified again and resets the clock. Approval rules need a new approval."),
             ("Retired", "drops out of Ask and agent search. People can still find and read it.")]
    x = 42
    for t, d in notes:
        s.rect(x, 278, 334, 110, p["panel"], p["line"])
        s.text(x + 18, 310, t, 15.5, p["ink"], 700)
        s.para(x + 18, 336, d, 300, 14.5)
        x += 351
    s.save(f"{OUT}/readme-verification-{mode}.svg")

for m in ("light", "dark"):
    architecture(m); retrieval(m); lifecycle(m)
