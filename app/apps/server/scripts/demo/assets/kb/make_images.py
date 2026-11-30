"""Draw the demo knowledge base's pictures (original art, generated here).

Run from anywhere:  python3 make_images.py
Writes the PNG diagrams and JPG covers next to this file. Needs Pillow and
the Inter font (SIL Open Font License); every shape and word is drawn here,
nothing is copied from outside, so the files are safe to ship in a public repo.
"""

from __future__ import annotations

import math
import os
import random

from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
FONT_DIRS = ["/usr/share/fonts/opentype/inter", "/usr/share/fonts/truetype/inter"]

INK = (38, 46, 58)
MUTED = (104, 114, 128)
BG = (247, 248, 250)
LINE = (220, 224, 230)
PALETTE = {
    "violet": ((109, 92, 214), (237, 233, 252)),
    "blue": ((52, 120, 214), (226, 237, 251)),
    "teal": ((20, 140, 140), (220, 243, 241)),
    "green": ((54, 140, 76), (227, 244, 230)),
    "amber": ((190, 128, 20), (252, 241, 216)),
    "rose": ((196, 72, 112), (251, 230, 238)),
    "slate": ((84, 98, 116), (232, 236, 241)),
}


def font(weight: str, size: int) -> ImageFont.FreeTypeFont:
    for d in FONT_DIRS:
        p = os.path.join(d, f"Inter-{weight}.otf")
        if os.path.exists(p):
            return ImageFont.truetype(p, size * S)
    return ImageFont.truetype("DejaVuSans.ttf", size * S)


S = 2  # draw at 2x, then scale down for clean edges


def canvas(w: int, h: int, bg=BG):
    img = Image.new("RGB", (w * S, h * S), bg)
    return img, ImageDraw.Draw(img)


def finish(img: Image.Image, name: str) -> None:
    w, h = img.size
    out = img.resize((w // S, h // S), Image.LANCZOS)
    path = os.path.join(HERE, name)
    if name.endswith(".jpg"):
        out.save(path, quality=84, optimize=True, progressive=True)
    else:
        out = out.quantize(colors=160, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
        out.save(path, optimize=True)
    print(name, os.path.getsize(path))


def text(d, xy, s, f, fill=INK, anchor="la"):
    d.text((xy[0] * S, xy[1] * S), s, font=f, fill=fill, anchor=anchor)


def rect(d, box, fill, outline=None, r=14, width=2):
    x0, y0, x1, y1 = box
    d.rounded_rectangle((x0 * S, y0 * S, x1 * S, y1 * S), radius=r * S, fill=fill, outline=outline, width=width * S)


def arrow(d, x0, y, x1, color=MUTED):
    d.line((x0 * S, y * S, (x1 - 8) * S, y * S), fill=color, width=3 * S)
    d.polygon([((x1) * S, y * S), ((x1 - 12) * S, (y - 7) * S), ((x1 - 12) * S, (y + 7) * S)], fill=color)


def title(d, s, sub=None):
    text(d, (48, 40), s, font("Bold", 30))
    if sub:
        text(d, (48, 82), sub, font("Regular", 18), MUTED)


def wrap(s: str, f, width: int) -> list[str]:
    words, lines, cur = s.split(), [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if f.getlength(t) <= width * S:
            cur = t
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def steps(name, heading, sub, items, colors):
    """A left-to-right flow of numbered steps."""
    w, h = 1200, 400
    img, d = canvas(w, h)
    title(d, heading, sub)
    n = len(items)
    gap = 36
    bw = (w - 96 - gap * (n - 1)) / n
    for i, ((head, body), c) in enumerate(zip(items, colors)):
        strong, soft = PALETTE[c]
        x0 = 48 + i * (bw + gap)
        rect(d, (x0, 140, x0 + bw, 350), soft)
        cx = x0 + 34
        d.ellipse(((cx - 18) * S, (176 - 18) * S, (cx + 18) * S, (176 + 18) * S), fill=strong)
        text(d, (cx, 176), str(i + 1), font("Bold", 18), (255, 255, 255), "mm")
        text(d, (x0 + 20, 214), head, font("SemiBold", 21))
        for j, line in enumerate(wrap(body, font("Regular", 16), int(bw - 40))):
            text(d, (x0 + 20, 250 + j * 24), line, font("Regular", 16), MUTED)
        if i < n - 1:
            arrow(d, x0 + bw + 6, 245, x0 + bw + gap - 4)
    finish(img, name)


def onboarding_timeline():
    w, h = 1200, 430
    img, d = canvas(w, h)
    title(d, "Your first 30 days", "What happens when, and who helps you")
    y = 200
    d.line((80 * S, y * S, 1120 * S, y * S), fill=LINE, width=6 * S)
    stops = [
        ("Day 1", "Laptop, accounts, lunch with your buddy", "violet"),
        ("Week 1", "Meet your team, read the handbook", "blue"),
        ("Week 2", "First small task shipped", "teal"),
        ("Week 3", "Shadow a customer or partner call", "amber"),
        ("Day 30", "Check-in with your manager", "green"),
    ]
    for i, (when, what, c) in enumerate(stops):
        strong, soft = PALETTE[c]
        x = 150 + i * 225
        d.ellipse(((x - 16) * S, (y - 16) * S, (x + 16) * S, (y + 16) * S), fill=strong, outline=(255, 255, 255), width=4 * S)
        text(d, (x, y - 44), when, font("Bold", 20), INK, "mm")
        rect(d, (x - 104, y + 40, x + 104, y + 170), soft)
        for j, line in enumerate(wrap(what, font("Regular", 16), 180)):
            text(d, (x, y + 72 + j * 24), line, font("Regular", 16), INK, "mm")
    finish(img, "kb-onboarding-timeline.png")


def signing_ladder():
    w, h = 1200, 420
    img, d = canvas(w, h)
    title(d, "Who signs what", "Contract value, total over the full term")
    rows = [
        ("Team lead", "Up to $5,000", 0.12, "teal"),
        ("Director", "Up to $25,000", 0.3, "blue"),
        ("Vice president", "Up to $250,000", 0.62, "violet"),
        ("Chief financial officer", "Above $250,000", 1.0, "rose"),
    ]
    for i, (who, limit, frac, c) in enumerate(rows):
        strong, soft = PALETTE[c]
        y = 136 + i * 66
        text(d, (48, y + 22), who, font("SemiBold", 19), INK, "lm")
        x0, x1 = 330, 330 + frac * 800
        rect(d, (x0, y, 1130, y + 44), (236, 238, 242), r=10)
        rect(d, (x0, y, x1, y + 44), strong, r=10)
        text(d, (x1 - 16 if frac > 0.3 else x1 + 16, y + 22), limit, font("SemiBold", 16),
             (255, 255, 255) if frac > 0.3 else INK, "rm" if frac > 0.3 else "lm")
    finish(img, "kb-signing-authority.png")


def month_end():
    w, h = 1200, 470
    img, d = canvas(w, h)
    title(d, "Month-end close", "Working days after the month ends")
    marks = {2: ("Expenses in", "amber"), 4: ("Accruals in", "blue"), 6: ("Books closed", "green")}
    days = ["Mon", "Tue", "Wed", "Thu", "Fri"]
    cw, ch = 210, 120
    for i, name in enumerate(days):
        text(d, (48 + i * (cw + 12) + cw / 2, 140), name, font("SemiBold", 16), MUTED, "mm")
    for k in range(10):
        r, c = divmod(k, 5)
        x0, y0 = 48 + c * (cw + 12), 160 + r * (ch + 12)
        n = k + 1
        if n in marks:
            label, col = marks[n]
            strong, soft = PALETTE[col]
            rect(d, (x0, y0, x0 + cw, y0 + ch), soft, strong, r=12, width=2)
            text(d, (x0 + 16, y0 + 30), f"Day {n}", font("Bold", 22), strong, "lm")
            text(d, (x0 + 16, y0 + 78), label, font("SemiBold", 18), INK, "lm")
        else:
            rect(d, (x0, y0, x0 + cw, y0 + ch), (255, 255, 255), LINE, r=12, width=2)
            text(d, (x0 + 16, y0 + 30), f"Day {n}", font("Medium", 20), MUTED, "lm")
    finish(img, "kb-month-end.png")


def laptop():
    w, h = 1200, 460
    img, d = canvas(w, h)
    title(d, "Your laptop, ready in an hour")
    # laptop
    rect(d, (70, 130, 520, 400), (52, 60, 74), r=18)
    rect(d, (90, 150, 500, 380), (226, 237, 251), r=8)
    d.rounded_rectangle((30 * S, 400 * S, 560 * S, 424 * S), radius=10 * S, fill=(180, 188, 200))
    rect(d, (130, 190, 460, 222), (255, 255, 255), r=6)
    text(d, (146, 206), "Sign in with your work account", font("Medium", 15), MUTED, "lm")
    rect(d, (130, 240, 300, 272), PALETTE["blue"][0], r=6)
    text(d, (215, 256), "Continue", font("SemiBold", 15), (255, 255, 255), "mm")
    items = [
        ("Sign in with your work account", "green"),
        ("Let updates finish (about 20 minutes)", "green"),
        ("Turn on disk encryption", "teal"),
        ("Set a five-minute screen lock", "teal"),
        ("Install the password manager", "blue"),
        ("Ask IT for anything that's missing", "violet"),
    ]
    for i, (s, c) in enumerate(items):
        y = 150 + i * 46
        strong, soft = PALETTE[c]
        d.rounded_rectangle((620 * S, y * S, 650 * S, (y + 30) * S), radius=8 * S, fill=strong)
        d.line(((627) * S, (y + 15) * S, (634) * S, (y + 22) * S, (644) * S, (y + 9) * S), fill=(255, 255, 255), width=4 * S)
        text(d, (668, y + 15), s, font("Medium", 19), INK, "lm")
    finish(img, "kb-laptop-setup.png")


def org_chart(name, team, lead, members, color):
    w, h = 1200, 420
    img, d = canvas(w, h)
    strong, soft = PALETTE[color]
    title(d, team)

    def person(cx, cy, nm, role, big=False):
        bw = 230
        rect(d, (cx - bw / 2, cy - 44, cx + bw / 2, cy + 44), (255, 255, 255) if not big else soft, strong if big else LINE, r=14, width=2)
        r = 22
        ax = cx - bw / 2 + 36
        d.ellipse(((ax - r) * S, (cy - r) * S, (ax + r) * S, (cy + r) * S), fill=strong)
        initials = "".join(p[0] for p in nm.split()[:2])
        text(d, (ax, cy), initials, font("Bold", 16), (255, 255, 255), "mm")
        text(d, (ax + 34, cy - 10), nm, font("SemiBold", 17), INK, "lm")
        text(d, (ax + 34, cy + 14), role, font("Regular", 14), MUTED, "lm")

    person(600, 150, lead[0], lead[1], True)
    n = len(members)
    span = min(260 * (n - 1), 1000)
    xs = [600 - span / 2 + i * (span / (n - 1) if n > 1 else 0) for i in range(n)]
    d.line((600 * S, 194 * S, 600 * S, 236 * S), fill=LINE, width=3 * S)
    d.line((xs[0] * S, 236 * S, xs[-1] * S, 236 * S), fill=LINE, width=3 * S)
    for x, (nm, role) in zip(xs, members):
        d.line((x * S, 236 * S, x * S, 286 * S), fill=LINE, width=3 * S)
        person(x, 330, nm, role)
    finish(img, name)


def office_map():
    w, h = 1200, 560
    img, d = canvas(w, h)
    title(d, "Harbour Street office, 3rd floor")
    zones = [
        ((48, 120, 420, 330), "Quiet floor", "Focus desks, no calls", "teal"),
        ((440, 120, 760, 330), "Team tables", "Book a desk in the app", "blue"),
        ((780, 120, 1152, 250), "Meeting rooms", "Fjord, Delta, Cove", "violet"),
        ((780, 270, 1152, 512), "Kitchen", "Coffee, fruit, Friday lunch", "amber"),
        ((48, 350, 420, 512), "Phone booths", "Six, first come first served", "rose"),
        ((440, 350, 760, 512), "Reception", "Visitors sign in here", "green"),
    ]
    for (x0, y0, x1, y1), name, note, c in zones:
        strong, soft = PALETTE[c]
        rect(d, (x0, y0, x1, y1), soft, strong, r=12, width=2)
        text(d, (x0 + 20, y0 + 30), name, font("Bold", 20), strong, "lm")
        text(d, (x0 + 20, y0 + 60), note, font("Regular", 16), INK, "lm")
    finish(img, "kb-office-map.png")


def review_cycle():
    w, h = 1200, 420
    img, d = canvas(w, h)
    title(d, "Reviews twice a year", "Each round takes about three weeks")
    rounds = [("May", "violet"), ("November", "blue")]
    parts = ["Self review", "Peer notes", "Manager conversation"]
    for i, (month, c) in enumerate(rounds):
        strong, soft = PALETTE[c]
        y = 140 + i * 130
        rect(d, (48, y, 220, y + 100), strong, r=14)
        text(d, (134, y + 50), month, font("Bold", 24), (255, 255, 255), "mm")
        for j, p in enumerate(parts):
            x0 = 260 + j * 300
            rect(d, (x0, y, x0 + 260, y + 100), soft, r=14)
            text(d, (x0 + 22, y + 34), f"Week {j + 1}", font("SemiBold", 15), strong, "lm")
            text(d, (x0 + 22, y + 66), p, font("SemiBold", 19), INK, "lm")
            if j < 2:
                arrow(d, x0 + 262, y + 50, x0 + 296)
    finish(img, "kb-review-cycle.png")


def retention():
    w, h = 1200, 420
    img, d = canvas(w, h)
    title(d, "How long we keep it", "Then it is deleted automatically")
    rows = [
        ("Application logs", "13 months", 13, "slate"),
        ("Support tickets", "3 years", 36, "blue"),
        ("Customer data", "Contract + 90 days", 30, "teal"),
        ("Finance records", "7 years", 84, "amber"),
    ]
    for i, (what, label, months, c) in enumerate(rows):
        strong, soft = PALETTE[c]
        y = 136 + i * 66
        text(d, (48, y + 22), what, font("SemiBold", 19), INK, "lm")
        x1 = 300 + months / 84 * 820
        rect(d, (300, y, 1120, y + 44), (236, 238, 242), r=10)
        rect(d, (300, y, x1, y + 44), strong, r=10)
        inside = months > 20
        text(d, (x1 - 16 if inside else x1 + 16, y + 22), label, font("SemiBold", 16),
             (255, 255, 255) if inside else INK, "rm" if inside else "lm")
    finish(img, "kb-data-retention.png")


def cover(name, colors, seed, kind):
    w, h = 1600, 420
    img = Image.new("RGB", (w, h), colors[0])
    d = ImageDraw.Draw(img)
    # vertical gradient
    a, b = colors[0], colors[1]
    for y in range(h):
        t = y / h
        d.line((0, y, w, y), fill=tuple(int(a[k] + (b[k] - a[k]) * t) for k in range(3)))
    rnd = random.Random(seed)
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    if kind == "waves":
        for i, c in enumerate(colors[2:]):
            base = 170 + i * 70
            pts = [(0, h)]
            for x in range(0, w + 20, 20):
                pts.append((x, base + 40 * math.sin(x / (180 + 40 * i) + i * 1.7)))
            pts.append((w, h))
            ld.polygon(pts, fill=c + (215,))
    elif kind == "circles":
        for _ in range(16):
            r = rnd.randint(40, 190)
            x, y = rnd.randint(-50, w + 50), rnd.randint(-50, h + 50)
            c = rnd.choice(colors[2:])
            ld.ellipse((x - r, y - r, x + r, y + r), fill=c + (120,))
    elif kind == "bars":
        x = 60
        while x < w:
            bw = rnd.randint(40, 90)
            bh = rnd.randint(60, 300)
            ld.rounded_rectangle((x, h - bh, x + bw, h + 20), radius=16, fill=rnd.choice(colors[2:]) + (190,))
            x += bw + rnd.randint(18, 40)
    elif kind == "grid":
        for gx in range(0, w, 56):
            for gy in range(0, h, 56):
                if rnd.random() < 0.38:
                    c = rnd.choice(colors[2:])
                    ld.rounded_rectangle((gx + 8, gy + 8, gx + 48, gy + 48), radius=10, fill=c + (rnd.randint(90, 200),))
    elif kind == "hills":
        for i, c in enumerate(colors[2:]):
            cx = rnd.randint(0, w)
            ld.ellipse((cx - 900, 220 + i * 50, cx + 900, 1300 + i * 50), fill=c + (235,))
        ld.ellipse((1180, 70, 1290, 180), fill=(255, 244, 214, 230))
    img = Image.alpha_composite(img.convert("RGBA"), layer.filter(ImageFilter.GaussianBlur(1.2))).convert("RGB")
    path = os.path.join(HERE, name)
    img.save(path, quality=82, optimize=True, progressive=True)
    print(name, os.path.getsize(path))


if __name__ == "__main__":
    onboarding_timeline()
    steps(
        "kb-expense-flow.png",
        "Filing an expense claim",
        "Most claims are paid with the next payroll",
        [
            ("Snap the receipt", "Photograph it in the expense app the same day."),
            ("Pick a cost center", "Your team's code is filled in for you."),
            ("Manager approves", "Usually within two working days."),
            ("Paid with payroll", "Approved by the 20th, paid that month."),
        ],
        ["amber", "blue", "violet", "green"],
    )
    steps(
        "kb-travel-flow.png",
        "Booking a trip",
        "Ask first, then book through the travel tool",
        [
            ("Ask your manager", "Any trip over $1,000 needs an OK first."),
            ("Book in the tool", "Flights, hotel and train in one place."),
            ("Travel", "Keep receipts for meals and taxis."),
            ("Claim the rest", "Within 30 days of getting home."),
        ],
        ["blue", "teal", "violet", "green"],
    )
    steps(
        "kb-incident-flow.png",
        "Something looks wrong?",
        "Say it early. Nobody is blamed for a false alarm.",
        [
            ("Stop", "Don't click again, don't delete anything."),
            ("Post in #security", "Or call the IT line if you can't."),
            ("IT replies", "Within 15 minutes, day or night."),
            ("Fix and learn", "A short write-up, no blame."),
        ],
        ["rose", "amber", "blue", "green"],
    )
    signing_ladder()
    month_end()
    laptop()
    org_chart(
        "kb-team-people.png", "The People team",
        ("Marcus Reed", "Head of People"),
        [("Priya Nair", "People partner"), ("Diego Santos", "Recruiting lead"), ("Lena Kowalski", "Payroll and benefits")],
        "rose",
    )
    org_chart(
        "kb-team-finance.png", "The Finance team",
        ("Tomás Rivera", "Finance lead"),
        [("Yuki Tanaka", "Accounts payable"), ("Fatima Al-Sayed", "Controller"), ("Noah Bergström", "FP&A")],
        "amber",
    )
    org_chart(
        "kb-team-it.png", "The IT team",
        ("Amara Okafor", "Head of IT"),
        [("Sofia Rossi", "Security engineer"), ("Kai Andersen", "Workplace IT"), ("Hana Park", "Identity and access")],
        "blue",
    )
    office_map()
    review_cycle()
    retention()
    cover("cover-kb-welcome.jpg", [(250, 226, 206), (214, 208, 240), (247, 196, 170), (196, 182, 232), (168, 196, 226)], 1, "hills")
    cover("cover-kb-people.jpg", [(251, 233, 240), (246, 224, 214), (236, 160, 186), (246, 196, 160), (212, 170, 222)], 2, "circles")
    cover("cover-kb-finance.jpg", [(252, 244, 222), (240, 232, 214), (222, 178, 96), (196, 150, 82), (236, 204, 140)], 3, "bars")
    cover("cover-kb-security.jpg", [(222, 234, 248), (208, 226, 236), (92, 140, 210), (70, 160, 170), (150, 186, 230)], 4, "grid")
    cover("cover-kb-teams.jpg", [(224, 242, 236), (214, 232, 246), (110, 180, 150), (120, 160, 214), (176, 214, 196)], 5, "waves")
