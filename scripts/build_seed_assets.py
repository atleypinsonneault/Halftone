#!/usr/bin/env python3
"""Builds the downloadable demo files that ship with the Halftone storefront.

The generated files in seed/files are committed so the app can seed a fresh
database without running this script. Run it again with:

    python scripts/build_seed_assets.py

Requires Pillow and numpy for the wallpaper set.
"""
from __future__ import annotations

import csv
import io
import math
import random
import textwrap
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "seed" / "files"
OUT.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# Tiny PDF writer (base-14 fonts, vector shapes, no dependencies)
# ---------------------------------------------------------------------------

PAGE_W, PAGE_H = 612, 792
FONTS = {
    "sans": "F1",
    "bold": "F2",
    "serif": "F3",
    "italic": "F4",
    "mono": "F5",
    "monobold": "F6",
    "serifbold": "F7",
}
FONT_REF = {
    "F1": "Helvetica",
    "F2": "Helvetica-Bold",
    "F3": "Times-Roman",
    "F4": "Times-Italic",
    "F5": "Courier",
    "F6": "Courier-Bold",
    "F7": "Times-Bold",
}


def pdf_escape(value: str) -> bytes:
    raw = value.encode("cp1252", errors="replace")
    out = bytearray()
    for b in raw:
        if b in (0x28, 0x29, 0x5C):
            out.append(0x5C)
            out.append(b)
        elif 32 <= b < 127:
            out.append(b)
        else:
            out.extend(f"\\{b:03o}".encode("ascii"))
    return bytes(out)


def char_width(font: str, size: float, ch: str) -> float:
    name = FONT_REF[FONTS.get(font, font)]
    if name.startswith("Courier"):
        return 0.6 * size
    if name.startswith("Times"):
        if ch in "ilI.,'!:;|":
            return 0.28 * size
        if ch in "mwMW":
            return 0.8 * size
        if ch.isupper():
            return 0.66 * size
        if ch == " ":
            return 0.25 * size
        return 0.48 * size
    if ch in "ilI.,'!:;|":
        return 0.27 * size
    if ch in "mwMW":
        return 0.82 * size
    if ch.isupper():
        return 0.68 * size
    if ch == " ":
        return 0.28 * size
    return 0.54 * size


def text_width(value: str, font: str, size: float) -> float:
    return sum(char_width(font, size, c) for c in value)


def wrap_text(value: str, font: str, size: float, max_width: float) -> list[str]:
    lines: list[str] = []
    for paragraph in value.split("\n"):
        if not paragraph.strip():
            lines.append("")
            continue
        words = paragraph.split()
        line = ""
        for word in words:
            candidate = f"{line} {word}".strip()
            if text_width(candidate, font, size) <= max_width or not line:
                line = candidate
            else:
                lines.append(line)
                line = word
        if line:
            lines.append(line)
    return lines


class MiniPDF:
    def __init__(self) -> None:
        self.pages: list[list[bytes]] = []
        self.cur: list[bytes] = []

    # -- primitives (coordinates measured from the TOP-LEFT of the page) --
    def add_page(self, bg=(1, 1, 1)) -> None:
        self.cur = []
        self.pages.append(self.cur)
        self.rect(0, 0, PAGE_W, PAGE_H, fill=bg)

    def _cmd(self, raw: str | bytes) -> None:
        self.cur.append(raw if isinstance(raw, bytes) else raw.encode("ascii"))

    def rect(self, x, top, w, h, fill=None, stroke=None, sw=1, radius=0):
        y = PAGE_H - top - h
        self._cmd("q")
        if fill:
            self._cmd(f"{fill[0]:.3f} {fill[1]:.3f} {fill[2]:.3f} rg")
        if stroke:
            self._cmd(f"{stroke[0]:.3f} {stroke[1]:.3f} {stroke[2]:.3f} RG {sw} w")
        if radius:
            r = min(radius, w / 2, h / 2)
            k = 0.5523 * r
            path = (
                f"{x + r:.2f} {y:.2f} m "
                f"{x + w - r:.2f} {y:.2f} l "
                f"{x + w - r + k:.2f} {y:.2f} {x + w:.2f} {y + r - k:.2f} {x + w:.2f} {y + r:.2f} c "
                f"{x + w:.2f} {y + h - r:.2f} l "
                f"{x + w:.2f} {y + h - r + k:.2f} {x + w - r + k:.2f} {y + h:.2f} {x + w - r:.2f} {y + h:.2f} c "
                f"{x + r:.2f} {y + h:.2f} l "
                f"{x + r - k:.2f} {y + h:.2f} {x:.2f} {y + h - r + k:.2f} {x:.2f} {y + h - r:.2f} c "
                f"{x:.2f} {y + r:.2f} l "
                f"{x:.2f} {y + r - k:.2f} {x + r - k:.2f} {y:.2f} {x + r:.2f} {y:.2f} c h"
            )
            self._cmd(path)
            self._cmd("B" if fill and stroke else ("f" if fill else "S"))
        else:
            self._cmd(f"{x:.2f} {y:.2f} {w:.2f} {h:.2f} re")
            self._cmd("B" if fill and stroke else ("f" if fill else "S"))
        self._cmd("Q")

    def line(self, x1, top1, x2, top2, color=(0, 0, 0), sw=1, dash=None, cap=0):
        y1, y2 = PAGE_H - top1, PAGE_H - top2
        self._cmd("q")
        self._cmd(f"{color[0]:.3f} {color[1]:.3f} {color[2]:.3f} RG {sw} w {cap} J")
        if dash:
            self._cmd(f"[{' '.join(str(d) for d in dash)}] 0 d")
        self._cmd(f"{x1:.2f} {y1:.2f} m {x2:.2f} {y2:.2f} l S")
        self._cmd("Q")

    def circle(self, cx, top_cy, r, fill=None, stroke=None, sw=1):
        cy = PAGE_H - top_cy
        k = 0.5523 * r
        self._cmd("q")
        if fill:
            self._cmd(f"{fill[0]:.3f} {fill[1]:.3f} {fill[2]:.3f} rg")
        if stroke:
            self._cmd(f"{stroke[0]:.3f} {stroke[1]:.3f} {stroke[2]:.3f} RG {sw} w")
        path = (
            f"{cx + r:.2f} {cy:.2f} m "
            f"{cx + r:.2f} {cy + k:.2f} {cx + k:.2f} {cy + r:.2f} {cx:.2f} {cy + r:.2f} c "
            f"{cx - k:.2f} {cy + r:.2f} {cx - r:.2f} {cy + k:.2f} {cx - r:.2f} {cy:.2f} c "
            f"{cx - r:.2f} {cy - k:.2f} {cx - k:.2f} {cy - r:.2f} {cx:.2f} {cy - r:.2f} c "
            f"{cx + k:.2f} {cy - r:.2f} {cx + r:.2f} {cy - k:.2f} {cx + r:.2f} {cy:.2f} c h"
        )
        self._cmd(path)
        self._cmd("B" if fill and stroke else ("f" if fill else "S"))
        self._cmd("Q")

    def text(self, x, top, value, font="sans", size=12, color=(0, 0, 0), align="left"):
        f = FONTS.get(font, font)
        if align in ("center", "right"):
            w = text_width(value, font, size)
            x -= w / 2 if align == "center" else w
        y = PAGE_H - top
        self._cmd("q")
        self._cmd(f"{color[0]:.3f} {color[1]:.3f} {color[2]:.3f} rg")
        self._cmd(b"BT /" + f.encode("ascii") + f" {size:.2f} Tf".encode("ascii"))
        self._cmd(f"1 0 0 1 {x:.2f} {y:.2f} Tm".encode("ascii"))
        self._cmd(b"(" + pdf_escape(value) + b") Tj ET")
        self._cmd("Q")

    def paragraph(self, x, top, value, width, font="sans", size=11.5, leading=None,
                  color=(0.08, 0.08, 0.08), max_lines=None) -> float:
        leading = leading or size * 1.48
        lines = wrap_text(value, font, size, width)
        if max_lines is not None:
            lines = lines[:max_lines]
        y = top
        for line in lines:
            if line:
                self.text(x, y, line, font=font, size=size, color=color)
            y += leading
        return y

    def save(self, path: Path, title: str, author: str = "Halftone Editions") -> None:
        objects: list[bytes] = []

        def add(obj: bytes) -> int:
            objects.append(obj)
            return len(objects)

        font_ids = {}
        for ref, name in FONT_REF.items():
            font_ids[ref] = add(
                f"<< /Type /Font /Subtype /Type1 /BaseFont /{name} /Encoding /WinAnsiEncoding >>".encode("ascii")
            )
        resources = (
            "<< /Font << "
            + " ".join(f"/{ref} {n} 0 R" for ref, n in font_ids.items())
            + " >> >>"
        ).encode("ascii")

        page_ids = []
        pages_placeholder_id = len(objects) + 1 + 2 * len(self.pages)
        for content in self.pages:
            stream = b"\n".join(content)
            content_id = add(
                f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"\nendstream"
            )
            page_ids.append(
                add(
                    f"<< /Type /Page /Parent {pages_placeholder_id} 0 R /MediaBox [0 0 {PAGE_W} {PAGE_H}] "
                    f"/Resources {resources.decode('ascii')} /Contents {content_id} 0 R >>".encode("ascii")
                )
            )
        pages_id = add(
            f"<< /Type /Pages /Kids [{' '.join(f'{p} 0 R' for p in page_ids)}] /Count {len(page_ids)} >>".encode("ascii")
        )
        assert pages_id == pages_placeholder_id
        title_hex = title.encode("utf-16-be").hex().upper()
        catalog_id = add(
            f"<< /Type /Catalog /Pages {pages_id} 0 R /PageMode /UseNone >>".encode("ascii")
        )
        info_id = add(
            f"<< /Title <FEFF{title_hex}> /Author ({pdf_escape(author).decode('latin1')}) /Producer (Halftone MiniPDF) >>".encode("latin1")
        )

        out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        offsets = [0]
        for i, obj in enumerate(objects, start=1):
            offsets.append(len(out))
            out.extend(f"{i} 0 obj\n".encode("ascii"))
            out.extend(obj)
            out.extend(b"\nendobj\n")
        xref = len(out)
        out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
        out.extend(b"0000000000 65535 f \n")
        for offset in offsets[1:]:
            out.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
        out.extend(
            f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R /Info {info_id} 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n".encode("ascii")
        )
        path.write_bytes(out)


# Brand palette (RGB 0-1)
CREAM = (0.953, 0.933, 0.886)
INK = (0.075, 0.078, 0.070)
LIME = (0.784, 1.0, 0.243)
COBALT = (0.141, 0.251, 1.0)
ORANGE = (1.0, 0.353, 0.204)
SKY = (0.776, 0.863, 1.0)
GREEN = (0.047, 0.129, 0.094)
MUTED = (0.38, 0.37, 0.34)
WHITE = (1, 1, 1)


def page_frame(pdf: MiniPDF, label: str, page_no: int, bg=CREAM, accent=INK, total: int | None = None):
    pdf.add_page(bg)
    pdf.rect(34, 34, PAGE_W - 68, PAGE_H - 68, stroke=accent, sw=1.2)
    pdf.text(54, 60, "HALFTONE EDITIONS", font="monobold", size=8, color=accent)
    pdf.text(PAGE_W - 54, 60, label.upper(), font="monobold", size=8, color=accent, align="right")
    pdf.line(54, 72, PAGE_W - 54, 72, color=accent, sw=0.6)
    pdf.line(54, PAGE_H - 58, PAGE_W - 54, PAGE_H - 58, color=accent, sw=0.6)
    pdf.text(54, PAGE_H - 44, "halftone / field notes", font="mono", size=7.5, color=accent)
    suffix = f" / {total}" if total else ""
    pdf.text(PAGE_W - 54, PAGE_H - 44, f"{page_no:02d}{suffix}", font="mono", size=7.5, color=accent, align="right")


def kicker(pdf: MiniPDF, x, y, value, color=ORANGE, size=8.5):
    pdf.text(x, y, value.upper(), font="monobold", size=size, color=color)


def rule(pdf: MiniPDF, x, y, w, color=INK, sw=1.2):
    pdf.line(x, y, x + w, y, color=color, sw=sw)


# ---------------------------------------------------------------------------
# 1. The Quiet Web (PDF zine, 10 pages)
# ---------------------------------------------------------------------------

def build_quiet_web() -> Path:
    pdf = MiniPDF()
    total = 10

    # Cover
    pdf.add_page(CREAM)
    pdf.rect(22, 22, PAGE_W - 44, PAGE_H - 44, stroke=INK, sw=2)
    pdf.circle(438, 205, 140, fill=ORANGE, stroke=INK, sw=2)
    pdf.text(54, 62, "FIELD REPORT", font="monobold", size=9, color=INK)
    pdf.text(PAGE_W - 54, 62, "2026", font="monobold", size=9, color=INK, align="right")
    pdf.line(54, 76, PAGE_W - 54, 76, color=INK, sw=1.4)
    pdf.text(48, 250, "The", font="italic", size=116, color=INK)
    pdf.text(48, 354, "Quiet", font="serif", size=116, color=INK)
    pdf.text(48, 458, "Web", font="serif", size=116, color=INK)
    pdf.text(58, 540, "ON ATTENTION, SLOWNESS AND THE SMALL WEB", font="bold", size=10.5, color=INK)
    pdf.paragraph(58, 566, "Four essays on designing digital spaces that ask for less of us - and give back more.", 330, font="italic", size=13, color=MUTED)
    pdf.line(54, 690, PAGE_W - 54, 690, color=INK, sw=1)
    pdf.text(54, 716, "FOUR ESSAYS  -  10 PAGES  -  PDF EDITION", font="monobold", size=8.5, color=INK)
    pdf.text(PAGE_W - 54, 716, "HALFTONE / 02", font="monobold", size=8.5, color=INK, align="right")

    # Page 2 - contents / editor's note
    page_frame(pdf, "Editor's note", 2, total=total)
    kicker(pdf, 54, 112, "Before we begin")
    pdf.text(54, 162, "An argument for", font="serif", size=37, color=INK)
    pdf.text(54, 202, "the unhurried screen", font="serif", size=37, color=INK)
    rule(pdf, 54, 228, 504)
    y = pdf.paragraph(54, 260, "We built the modern web to be frictionless. One tap to buy, one swipe to watch, one more notification to pull us back. Somewhere along the way, frictionless became endless.", 300, font="sans", size=11.5, color=INK)
    y = pdf.paragraph(54, y + 14, "This short collection is a set of notes in the other direction. Not a manifesto for abandoning the web, but a sketchbook for making corners of it calmer: pages that load quietly, finish clearly, and let you leave.", 300, font="sans", size=11.5, color=INK)
    y = pdf.paragraph(54, y + 14, "Each essay can be read in one sitting. That is on purpose. A quiet web begins with respecting the reader's time - including yours.", 300, font="sans", size=11.5, color=INK)
    pdf.text(54, y + 38, "Mara Venn", font="italic", size=17, color=INK)
    pdf.text(54, y + 56, "Editor, Halftone Editions", font="mono", size=8.5, color=MUTED)
    # contents card
    pdf.rect(384, 260, 174, 300, fill=INK)
    pdf.text(402, 292, "CONTENTS", font="monobold", size=9, color=LIME)
    contents = [
        ("01", "The attention tax", "03"),
        ("02", "Rooms with low ceilings", "04"),
        ("03", "A web you can finish", "06"),
        ("04", "The small web is a practice", "08"),
        ("+", "Reading list & colophon", "09"),
    ]
    cy = 330
    for num, title, page in contents:
        pdf.text(402, cy, num, font="mono", size=8.5, color=LIME)
        pdf.text(426, cy, title, font="sans", size=10, color=CREAM)
        pdf.text(540, cy, page, font="mono", size=9, color=CREAM, align="right")
        pdf.line(402, cy + 14, 540, cy + 14, color=CREAM, sw=0.4)
        cy += 44

    # Page 3 - Essay 01
    page_frame(pdf, "Essay 01", 3, total=total)
    pdf.rect(54, 106, 504, 128, fill=ORANGE)
    pdf.text(74, 158, "01", font="monobold", size=11, color=INK)
    pdf.text(74, 204, "The attention tax", font="serifbold", size=40, color=INK)
    pdf.paragraph(54, 268, "Every page asks a question of the person reading it: how much of yourself do you want to spend here? Most of us never notice the price until the tab count climbs.", 504, font="sans", size=11.5, color=INK)
    y = 344
    pdf.paragraph(54, y, "The attention tax is paid in small interruptions. A modal before the article. A carousel that moves on its own. A cookie banner that has been engineered to be slightly harder to refuse than to accept. None of these are catastrophic on their own. Together they turn reading into a negotiation.", 300, font="sans", size=11.5, color=INK)
    y = 462
    pdf.rect(54, y, 504, 112, fill=CREAM, stroke=INK, sw=1.4)
    pdf.rect(54, y, 8, 112, fill=LIME)
    pdf.paragraph(80, y + 32, "\"A page that lets you leave is a page people are more willing to come back to.\"", 440, font="italic", size=18, color=INK)
    pdf.paragraph(80, y + 88, "Design note 01", 200, font="mono", size=8, color=MUTED)
    y = 602
    pdf.paragraph(54, y, "The alternative is not a web without persuasion. It is a web where persuasion is honest about its cost. Show the price. Show the exit. Make the default generous. A store that tells you when you are done is more trustworthy than one that keeps inventing reasons for you to stay.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 704, "Try it this week: remove one interruption from your most-visited page and watch what happens to completion, not just clicks.", 504, font="italic", size=11, color=MUTED)

    # Page 4 - Essay 01 continued / rules
    page_frame(pdf, "Field rules", 4, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Rules of thumb")
    pdf.text(54, 158, "Five small taxes to", font="serif", size=35, color=INK)
    pdf.text(54, 196, "audit on your own site", font="serif", size=35, color=INK)
    rules = [
        ("01", "The pre-flight modal", "Anything that appears before the first sentence. Ask whether it can wait until after the reader has received value."),
        ("02", "The moving target", "Auto-playing carousels and infinite feeds. Motion should be a response to intent, not a substitute for it."),
        ("03", "The dark pattern exit", "Refusing should be as easy as accepting. One click out, one click in."),
        ("04", "The mystery button", "Buttons that name the outcome ('Get the kit', 'Open my download') outperform buttons that name the feeling."),
        ("05", "The endless footer", "Recommendations are fine. Ten of them are a second job. End the page with a clear place to stop."),
    ]
    y = 242
    for num, title, body in rules:
        pdf.text(54, y + 4, num, font="monobold", size=10, color=ORANGE)
        pdf.text(88, y + 4, title, font="bold", size=12, color=INK)
        pdf.paragraph(88, y + 22, body, 458, font="sans", size=10.5, color=INK)
        pdf.line(54, y + 74, PAGE_W - 54, y + 74, color=INK, sw=0.5)
        y += 88
    pdf.paragraph(54, 694, "A quiet interface is not an empty one. It is one where every element earns the attention it receives.", 504, font="italic", size=11.5, color=MUTED)

    # Page 5 - Essay 02
    page_frame(pdf, "Essay 02", 5, bg=SKY, total=total)
    pdf.rect(0, 0, PAGE_W, 12, fill=ORANGE)
    pdf.circle(505, 128, 62, fill=ORANGE)
    kicker(pdf, 54, 112, "Essay 02", color=INK)
    pdf.text(54, 166, "Rooms with", font="serifbold", size=42, color=INK)
    pdf.text(54, 208, "low ceilings", font="serifbold", size=42, color=INK)
    pdf.paragraph(54, 250, "The best small websites feel like rooms with low ceilings: you can see the whole space at once, the light is warm, and nobody is trying to sell you a timeshare.", 504, font="sans", size=11.5, color=INK)
    # diagram
    boxes = [
        (54, 330, 158, 132, CREAM, "A storefront", "One job, done well."),
        (227, 330, 158, 132, INK, "A library", "Everything you bought."),
        (400, 330, 158, 132, ORANGE, "A receipt", "Proof and downloads."),
    ]
    for x, top, w, h, fill, label, sub in boxes:
        col = CREAM if fill == INK else INK
        pdf.rect(x, top, w, h, fill=fill, stroke=INK, sw=1.4)
        pdf.text(x + 14, top + 32, label, font="bold", size=11.5, color=col)
        pdf.paragraph(x + 14, top + 56, sub, w - 28, font="sans", size=9.5, color=col)
        pdf.line(x + 14, top + 98, x + w - 14, top + 98, color=col, sw=0.6)
        pdf.text(x + 14, top + 116, "one clear next step", font="mono", size=7.2, color=col)
    pdf.paragraph(54, 496, "Scale is not the same as spaciousness. A five-page shop can feel crowded; a long essay can feel like a deep breath. What matters is whether the structure is legible. Can I tell where I am? Do I know what happens if I click? Is there a way back?", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 594, "Low ceilings also make decisions easier. When a page has one primary action, the visitor does not have to guess what you want them to do. The shop sells one thing per card. The library lists only what belongs to you. The receipt offers only the files you paid for.", 504, font="sans", size=11.5, color=INK)
    pdf.rect(54, 678, 504, 36, fill=CREAM, stroke=INK, sw=1)
    pdf.text(72, 700, "If everything on a page shouts, the exit is the only quiet place left.", font="italic", size=11, color=INK)

    # Page 6 - Essay 03
    page_frame(pdf, "Essay 03", 6, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Essay 03")
    pdf.text(54, 162, "A web you can finish", font="serif", size=39, color=INK)
    rule(pdf, 54, 186, 504)
    y = pdf.paragraph(54, 222, "Think about the last time you finished something online and felt calmer rather than more anxious. A receipt. A download that worked. A confirmation that told you exactly what would happen next. That feeling is a design outcome.", 504, font="sans", size=11.5, color=INK)
    steps = [
        ("1", "Orient", "Say where the visitor is and what this page is for, in plain words, above the fold."),
        ("2", "Promise", "Describe the result of the purchase, not the technology inside it. 'Download the icon kit' beats 'Add to cart'."),
        ("3", "Pay", "Move the visitor to a single, trusted checkout. Do not make them re-enter what you already know."),
        ("4", "Deliver", "When payment is confirmed, hand over the files immediately and show a receipt they can return to."),
        ("5", "Rest", "A thank-you page is a destination, not a launchpad. Let the task be complete."),
    ]
    y = 330
    for num, title, body in steps:
        pdf.circle(68, y, 16, fill=INK)
        pdf.text(68, y + 4.5, num, font="bold", size=11, color=LIME, align="center")
        pdf.text(100, y + 4, title, font="bold", size=12.5, color=INK)
        pdf.paragraph(168, y - 4, body, 390, font="sans", size=10.5, color=INK)
        y += 72
    pdf.paragraph(54, 680, "Completion is a feature. Every extra confirmation, upsell or redirect after payment is a chance for the visitor to wonder whether it worked.", 504, font="italic", size=11.5, color=MUTED)

    # Page 7 - field notes checklist
    page_frame(pdf, "Checklist", 7, bg=INK, accent=CREAM, total=total)
    kicker(pdf, 54, 112, "A checklist", color=LIME)
    pdf.text(54, 164, "Before you ship,", font="serif", size=38, color=CREAM)
    pdf.text(54, 206, "read the page aloud", font="serif", size=38, color=LIME)
    items = [
        "Does the first screen say what this is and who it is for?",
        "Can you use the page with one hand and a slow connection?",
        "Does every button describe its outcome?",
        "Can you find the price, the file format and the size before checkout?",
        "Is the exit as easy to find as the next step?",
        "After payment, does the page explain exactly what happens next?",
        "If something fails, does the message say how to fix it?",
        "Would you be glad to receive the emails this page asks for?",
        "Can a screen reader follow the same path as everyone else?",
        "Is there anything on the page you could remove?",
    ]
    y = 262
    for item in items:
        pdf.rect(54, y - 12, 14, 14, stroke=LIME, sw=1.2)
        pdf.paragraph(84, y, item, 460, font="sans", size=12, color=CREAM)
        pdf.line(54, y + 20, PAGE_W - 54, y + 20, color=CREAM, sw=0.35)
        y += 44

    # Page 8 - Essay 04
    page_frame(pdf, "Essay 04", 8, bg=CREAM, total=total)
    pdf.rect(360, 104, 198, 222, fill=COBALT)
    pdf.text(378, 144, "PRACTICE /", font="monobold", size=9, color=LIME)
    pdf.text(378, 164, "NOT PLATFORM", font="monobold", size=9, color=LIME)
    pdf.text(378, 250, "Small", font="serif", size=56, color=CREAM)
    pdf.text(378, 300, "is a", font="serif", size=56, color=CREAM)
    kicker(pdf, 54, 112, "Essay 04")
    pdf.text(54, 166, "The small web", font="serif", size=39, color=INK)
    pdf.text(54, 206, "is a practice", font="serif", size=39, color=INK)
    pdf.paragraph(54, 258, "Small does not mean amateur. It means choosing a boundary and tending it. A shop with six good products and a receipt that never lies is a complete business. A newsletter with two hundred attentive readers is a real audience.", 280, font="sans", size=11.2, color=INK)
    y = pdf.paragraph(54, 380, "The practice is mostly subtraction. Remove the feature nobody uses. Remove the analytics you never open. Remove the integration that makes you dread deploy day. What remains gets better care.", 280, font="sans", size=11.2, color=INK)
    y = pdf.paragraph(54, 484, "Then add back the things that compound: fast pages, clear writing, a reliable download, a way to reach a human when something goes wrong. Those are the quiet advantages.", 280, font="sans", size=11.2, color=INK)
    pdf.rect(54, 612, 504, 104, fill=CREAM, stroke=INK, sw=1.4)
    pdf.rect(54, 612, 8, 104, fill=ORANGE)
    pdf.text(80, 648, "Small web, big standards:", font="bold", size=13, color=INK)
    pdf.text(80, 672, "Fast. Clear. Honest. Finished.", font="serif", size=22, color=INK)
    pdf.text(80, 698, "THE WHOLE BRIEF, MORE OR LESS", font="mono", size=8, color=MUTED)

    # Page 9 - reading list & colophon
    page_frame(pdf, "Reading list", 9, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Reading list")
    pdf.text(54, 162, "Things worth keeping", font="serif", size=36, color=INK)
    pdf.text(54, 198, "near your desk", font="serif", size=36, color=INK)
    rule(pdf, 54, 226, 504)
    books = [
        ("The Design of Everyday Things", "Don Norman", "The original argument that clarity is a moral quality of objects, not a decoration."),
        ("The Elements of Typographic Style", "Robert Bringhurst", "How rhythm and restraint turn text into a place a reader can live."),
        ("Deep Work", "Cal Newport", "A working theory for protecting long attention in a noisy default."),
        ("A Pattern Language", "Christopher Alexander", "Rooms, alcoves and thresholds - architecture as interface design."),
        ("The Shape of Design", "Frank Chimero", "A short, generous book about making things for other people."),
    ]
    y = 258
    for title, author, note in books:
        pdf.text(54, y, title, font="serifbold", size=15, color=INK)
        pdf.text(PAGE_W - 54, y, author, font="mono", size=8.5, color=ORANGE, align="right")
        pdf.paragraph(54, y + 18, note, 480, font="sans", size=10, color=MUTED)
        pdf.line(54, y + 42, PAGE_W - 54, y + 42, color=INK, sw=0.4)
        y += 60
    pdf.rect(54, 604, 242, 112, fill=SKY, stroke=INK, sw=1.2)
    pdf.text(70, 634, "COLOPHON", font="monobold", size=8.5, color=INK)
    pdf.paragraph(70, 652, "Set in Halftone's editorial pairing of Instrument Serif and Manrope. Written, designed and packaged as a small digital edition.", 212, font="sans", size=9.5, color=INK)
    pdf.rect(316, 604, 242, 112, fill=LIME, stroke=INK, sw=1.2)
    pdf.text(332, 634, "SHARE IT", font="monobold", size=8.5, color=INK)
    pdf.paragraph(332, 652, "This edition is for personal use. Share the ideas; send friends to the shop for their own copy.", 212, font="sans", size=9.5, color=INK)

    # Page 10 - back cover
    pdf.add_page(ORANGE)
    pdf.rect(22, 22, PAGE_W - 44, PAGE_H - 44, stroke=INK, sw=2)
    pdf.text(54, 78, "HALFTONE EDITIONS", font="monobold", size=9, color=INK)
    pdf.text(PAGE_W - 54, 78, "FIELD REPORT 02", font="monobold", size=9, color=INK, align="right")
    pdf.text(54, 300, "Read slowly.", font="serif", size=64, color=INK)
    pdf.text(54, 376, "Close the tab.", font="italic", size=64, color=INK)
    pdf.paragraph(56, 450, "Four essays on attention, interface and the small web - as a compact PDF you can keep forever.", 380, font="sans", size=12.5, color=INK)
    pdf.line(54, 660, PAGE_W - 54, 660, color=INK, sw=1.2)
    pdf.text(54, 686, "Digital edition - single user - no DRM", font="mono", size=8.5, color=INK)
    pdf.text(PAGE_W - 54, 686, "halftone.shop", font="monobold", size=9, color=INK, align="right")

    path = OUT / "the-quiet-web.pdf"
    pdf.save(path, "The Quiet Web - Halftone Field Report")
    return path


# ---------------------------------------------------------------------------
# 2. Field Notes: Interface Teardowns (PDF, 12 pages)
# ---------------------------------------------------------------------------

def build_field_notes() -> Path:
    pdf = MiniPDF()
    total = 12

    # Cover
    pdf.add_page(SKY)
    for y in range(92, 720, 22):
        pdf.line(0, y, PAGE_W, y, color=(0.08, 0.08, 0.07), sw=0.35)
    pdf.line(78, 0, 78, PAGE_H, color=ORANGE, sw=1.8)
    pdf.circle(450, 196, 108, fill=ORANGE)
    pdf.text(100, 62, "ISSUE 05 - 2026", font="monobold", size=9, color=INK)
    pdf.text(PAGE_W - 54, 62, "HALFTONE", font="monobold", size=9, color=INK, align="right")
    pdf.text(94, 324, "Field", font="italic", size=130, color=INK)
    pdf.text(94, 444, "Notes", font="serif", size=130, color=INK)
    pdf.text(100, 516, "INTERFACE TEARDOWNS", font="bold", size=18, color=INK)
    pdf.paragraph(100, 546, "Ten product dissections, from empty states to checkout flows - with notes on what works and what to steal.", 380, font="sans", size=12, color=INK)
    pdf.rect(100, 632, 458, 44, fill=INK)
    pdf.text(120, 660, "10 BREAKDOWNS  -  12 PAGES  -  PDF", font="monobold", size=9.5, color=CREAM)
    pdf.text(100, 724, "HALFTONE EDITIONS / 05", font="monobold", size=8, color=INK)

    # Intro page
    page_frame(pdf, "Introduction", 2, total=total)
    kicker(pdf, 54, 112, "How to read this")
    pdf.text(54, 162, "Teardown is a", font="serif", size=38, color=INK)
    pdf.text(54, 202, "kind of attention", font="serif", size=38, color=INK)
    rule(pdf, 54, 226, 504)
    pdf.paragraph(54, 258, "A teardown is not a review. It does not ask whether a product is good or bad. It asks what the interface is doing: where it directs the eye, how it sets expectations, and what it makes easy or hard.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 356, "Each of the ten notes that follow takes one screen or flow, draws its skeleton, and pulls out two or three transferable moves. The drawings are deliberately rough - wireframes, not screenshots. The point is structure, not surface.", 504, font="sans", size=11.5, color=INK)
    legend = [
        ("01", "Skeleton", "The boxes, columns and hierarchy before any styling."),
        ("02", "What works", "A decision that helps the person using the screen."),
        ("03", "What to steal", "A pattern you can adapt for your own product."),
    ]
    y = 480
    for num, title, body in legend:
        pdf.rect(54, y, 504, 54, fill=CREAM, stroke=INK, sw=1)
        pdf.text(70, y + 32, num, font="monobold", size=10, color=ORANGE)
        pdf.text(104, y + 24, title, font="bold", size=11, color=INK)
        pdf.text(104, y + 42, body, font="sans", size=9.5, color=MUTED)
        y += 62
    pdf.paragraph(54, 686, "A good teardown leaves you wanting to redraw your own screens, not copy someone else's.", 504, font="italic", size=11.5, color=MUTED)

    teardowns = [
        {
            "title": "The two-minute checkout",
            "sub": "Flow 01 / Checkout",
            "accent": ORANGE,
            "notes": [
                ("What works", "Email is collected right before payment, not at the start of browsing. The form explains when the download arrives: the instant payment confirms."),
                ("What to steal", "A single-page summary beside the form: product, format, price, total. No account is required to buy."),
            ],
            "draw": "checkout",
        },
        {
            "title": "An empty state with a job",
            "sub": "Screen 02 / Library",
            "accent": SKY,
            "notes": [
                ("What works", "The empty state explains what will appear here and gives one clear route back to the shop. It does not pretend the emptiness is a feature."),
                ("What to steal", "Show what a filled state will look like through a small sample card, then let the user leave to fill it."),
            ],
            "draw": "empty",
        },
        {
            "title": "Pricing without a maze",
            "sub": "Screen 03 / Pricing",
            "accent": LIME,
            "notes": [
                ("What works", "Three options, one marked as recommended, and a plain-language line under each price explaining who it is for."),
                ("What to steal", "Put the most important difference in the plan name, not in row nine of a comparison table."),
            ],
            "draw": "pricing",
        },
        {
            "title": "Onboarding that starts small",
            "sub": "Screen 04 / First run",
            "accent": ORANGE,
            "notes": [
                ("What works", "One decision per screen, with a visible skip. Progress is shown as words ('Step 2 of 3'), not a mysterious bar."),
                ("What to steal", "Ask only for inputs you will use in the first session. Defer preference settings until they matter."),
            ],
            "draw": "onboarding",
        },
        {
            "title": "A dashboard with a point of view",
            "sub": "Screen 05 / Overview",
            "accent": LIME,
            "notes": [
                ("What works", "The top row answers one question: what changed this week? Secondary metrics are quieter and live below."),
                ("What to steal", "Pair every number with a comparison and a next action. A metric without a decision attached is decoration."),
            ],
            "draw": "dashboard",
        },
        {
            "title": "Search that forgives",
            "sub": "Screen 06 / Search",
            "accent": SKY,
            "notes": [
                ("What works", "Recent items and suggested filters appear before the user types. Typo-tolerance is treated as table stakes."),
                ("What to steal", "When results are empty, show the nearest matches and the closest filter to relax instead of a dead end."),
            ],
            "draw": "search",
        },
        {
            "title": "Settings, grouped by intent",
            "sub": "Screen 07 / Settings",
            "accent": ORANGE,
            "notes": [
                ("What works", "Groups are named after outcomes ('Get paid', 'Get notified') rather than database tables."),
                ("What to steal", "Use a side navigation with descriptions, and let saves be per section. Never make a user save the whole page to flip one toggle."),
            ],
            "draw": "settings",
        },
        {
            "title": "The error that owns the problem",
            "sub": "Screen 08 / Error state",
            "accent": LIME,
            "notes": [
                ("What works", "The message says what happened, what was not affected, and what to do next. It keeps the order visible in case the payment went through."),
                ("What to steal", "Write errors as a short triage: what, so what, now what. Include a way to reach a human without typing an order number by hand."),
            ],
            "draw": "error",
        },
        {
            "title": "A mobile nav that stays out of the way",
            "sub": "Screen 09 / Mobile nav",
            "accent": SKY,
            "notes": [
                ("What works", "The primary action (the bag or cart) is always visible. Navigation expands on demand and closes after a choice."),
                ("What to steal", "Never hide the action that makes you money inside a hamburger menu. Keep it in the thumb zone."),
            ],
            "draw": "mobile",
        },
        {
            "title": "The confirmation as a receipt",
            "sub": "Screen 10 / Done",
            "accent": ORANGE,
            "notes": [
                ("What works", "The receipt repeats the order number, what was bought, and the download link. It can be revisited later from the same browser."),
                ("What to steal", "Treat the success state as a place, not a flash. A permanent URL beats a toast that disappears in three seconds."),
            ],
            "draw": "done",
        },
    ]

    for idx, item in enumerate(teardowns):
        page_no = idx + 3
        bg = CREAM if idx % 2 == 0 else (0.965, 0.95, 0.915)
        page_frame(pdf, item["sub"], page_no, bg=bg, total=total)
        pdf.rect(54, 102, 504, 4, fill=item["accent"])
        pdf.text(54, 136, f"{idx + 1:02d}", font="monobold", size=10, color=INK)
        pdf.text(84, 136, item["sub"].upper(), font="monobold", size=8.5, color=MUTED)
        pdf.text(54, 180, item["title"], font="serif", size=32, color=INK)
        # wireframe panel
        panel_top, panel_h = 208, 268
        pdf.rect(54, panel_top, 504, panel_h, fill=WHITE, stroke=INK, sw=1.2)
        draw_wireframe(pdf, item["draw"], 66, panel_top + 10, 480, panel_h - 20, item["accent"])
        # notes
        y = 514
        for label, body in item["notes"]:
            pdf.rect(54, y, 4, 62, fill=item["accent"])
            pdf.text(72, y + 14, label.upper(), font="monobold", size=8, color=INK)
            pdf.paragraph(72, y + 32, body, 480, font="sans", size=10.6, color=INK)
            y += 86
        pdf.line(54, 694, PAGE_W - 54, 694, color=INK, sw=0.6)
        pdf.text(54, 716, f"TEARDOWN {idx + 1:02d} / 10", font="monobold", size=8, color=INK)
        pdf.text(PAGE_W - 54, 716, "REDRAW IT, THEN ADAPT IT", font="monobold", size=8, color=MUTED, align="right")

    path = OUT / "field-notes-interface-teardowns.pdf"
    pdf.save(path, "Field Notes - Interface Teardowns")
    return path


def draw_wireframe(pdf: MiniPDF, kind: str, x, top, w, h, accent):
    """Simple wireframe drawings inside a 480x248 (ish) panel anchored at x/top."""
    line = lambda x1, y1, x2, y2, sw=0.8, color=INK: pdf.line(x + x1, top + y1, x + x2, top + y2, color=color, sw=sw)
    box = lambda bx, by, bw, bh, fill=None, stroke=INK, sw=1.0, r=0: pdf.rect(x + bx, top + by, bw, bh, fill=fill, stroke=stroke, sw=sw, radius=r)
    txt = lambda tx, ty, s, font="sans", size=8.5, color=INK, align="left": pdf.text(x + tx, top + ty, s, font=font, size=size, color=color, align=align)
    bar = lambda bx, by, bw, bh=5, color=(0.72, 0.71, 0.67): pdf.rect(x + bx, top + by, bw, bh, fill=color, radius=bh / 2)

    if kind == "checkout":
        bar(0, 6, 70, 7, INK); bar(410, 6, 60, 6, accent)
        box(0, 28, 276, 190, stroke=INK, sw=1.0, r=4)
        for i, yy in enumerate((46, 78, 110, 142)):
            bar(16, yy, 70 + (i * 17) % 50, 5)
            box(16, yy + 12, 244, 20, stroke=INK, sw=0.7, r=3)
        box(16, 180, 244, 24, fill=accent, stroke=INK, sw=1, r=3)
        txt(138, 196, "PAY WITH NANO", font="monobold", size=7.5, align="center")
        box(292, 28, 188, 190, stroke=INK, sw=1.0, r=4)
        box(308, 44, 156, 64, fill=accent, stroke=INK, sw=0.7, r=2)
        bar(310, 126, 110, 7, INK); bar(310, 142, 72, 5)
        for i in range(3):
            bar(310, 160 + i * 12, 140 - i * 28, 4)
        line(310, 188, 464, 188, 0.5)
        bar(310, 198, 60, 6, INK); bar(420, 198, 44, 8, accent)
    elif kind == "empty":
        box(0, 0, 480, 248, fill=(0.97, 0.96, 0.93), stroke=None)
        bar(16, 14, 90, 7, INK); bar(390, 14, 70, 6, (0.7, 0.7, 0.66))
        # ghost cards
        for i in range(3):
            bx = 28 + i * 148
            box(bx, 44, 128, 172, fill=None, stroke=(0.74, 0.73, 0.69), sw=1, r=4)
            bar(bx + 12, 60, 104, 78, (0.87, 0.86, 0.82))
            bar(bx + 12, 152, 78, 6, (0.82, 0.81, 0.77)); bar(bx + 12, 166, 50, 4, (0.86, 0.85, 0.81))
        # focus card
        box(164, 40, 152, 182, fill=WHITE, stroke=INK, sw=1.4, r=4)
        box(176, 52, 128, 86, fill=accent, stroke=INK, sw=0.8)
        txt(240, 100, "YOUR FILES", font="monobold", size=9, align="center")
        bar(178, 154, 100, 6, INK); bar(178, 168, 70, 5, (0.6, 0.6, 0.57)); bar(178, 182, 122, 4, (0.78, 0.77, 0.73))
        box(196, 194, 88, 18, fill=INK, stroke=INK, sw=1, r=3)
        txt(240, 206, "BROWSE THE SHOP", font="monobold", size=6, color=CREAM, align="center")
        # arrow pointer
        line(344, 136, 378, 108, 1.6, accent); line(378, 108, 362, 106, 1.6, accent); line(378, 108, 374, 124, 1.6, accent)
    elif kind == "pricing":
        bar(160, 6, 160, 8, INK); bar(190, 22, 100, 5, (0.7, 0.7, 0.66))
        plans = [(14, "STARTER", "9", False), (166, "STUDIO", "24", True), (318, "AGENCY", "59", False)]
        for bx, name, price, hot in plans:
            fill = INK if hot else WHITE
            col = CREAM if hot else INK
            box(bx, 38, 148, 198, fill=fill, stroke=INK, sw=1.2, r=4)
            txt(bx + 14, 62, name, font="monobold", size=8, color=(LIME if hot else MUTED))
            txt(bx + 14, 108, f"${price}", font="serif", size=34, color=col)
            txt(bx + 14 + (26 if len(price) > 1 else 0), 108, "/mo", font="sans", size=8, color=(CREAM if hot else MUTED))
            for j in range(3):
                line(bx + 14, 124 + j * 18, bx + 14 + (90 - j * 12), 124 + j * 18, 0.7, (LIME if hot else (0.5, 0.5, 0.47)))
            box(bx + 14, 196, 120, 24, fill=(LIME if hot else CREAM), stroke=col, sw=1, r=3)
            txt(bx + 74, 212, "CHOOSE PLAN", font="monobold", size=6.5, color=INK, align="center")
            if hot:
                box(bx + 92, 28, 44, 16, fill=accent, stroke=INK, sw=0.8, r=8)
                txt(bx + 114, 40, "BEST", font="monobold", size=6, align="center")
    elif kind == "onboarding":
        box(0, 0, 480, 248, fill=(0.97, 0.96, 0.93), stroke=None)
        bar(16, 16, 54, 7, INK); txt(464, 24, "STEP 2 OF 3", font="monobold", size=7, align="right")
        bar(16, 36, 448, 4, (0.82, 0.81, 0.77)); bar(16, 36, 300, 4, accent)
        box(118, 60, 244, 150, fill=WHITE, stroke=INK, sw=1.2, r=6)
        txt(140, 92, "What should we call", font="serif", size=19)
        txt(140, 114, "your studio?", font="serif", size=19)
        box(140, 130, 200, 24, stroke=INK, sw=0.8, r=3)
        bar(150, 140, 80, 5, (0.72, 0.71, 0.67))
        box(140, 168, 86, 24, fill=accent, stroke=INK, sw=1, r=3); txt(183, 184, "CONTINUE", font="monobold", size=7, align="center")
        txt(238, 184, "Skip for now", font="sans", size=7.5, color=MUTED)
        txt(240, 234, "Your answers only affect this workspace. You can change them later.", font="sans", size=7.5, color=MUTED, align="center")
    elif kind == "dashboard":
        bar(0, 4, 100, 8, INK); txt(480, 12, "THIS WEEK", font="monobold", size=7, align="right")
        for i, (label, val) in enumerate((("REVENUE", "$1,284"), ("ORDERS", "37"), ("CONVERSION", "4.8%"))):
            bx = i * 162
            box(bx, 28, 154, 70, fill=(INK if i == 0 else WHITE), stroke=INK, sw=1, r=4)
            col = CREAM if i == 0 else INK
            txt(bx + 12, 48, label, font="monobold", size=6.5, color=(LIME if i == 0 else MUTED))
            txt(bx + 12, 80, val, font="serif", size=24, color=col)
            line(bx + 100, 76, bx + 144, 68, 1.2, (LIME if i == 0 else accent))
        box(0, 112, 300, 130, fill=WHITE, stroke=INK, sw=1, r=4)
        txt(14, 132, "ORDERS PER DAY", font="monobold", size=6.5)
        heights = [26, 44, 32, 58, 40, 72, 64]
        for i, hh in enumerate(heights):
            bx = 18 + i * 38
            box(bx, 224 - hh, 22, hh, fill=(accent if i == 5 else (0.82, 0.81, 0.77)), stroke=None, r=2)
        box(316, 112, 164, 130, fill=WHITE, stroke=INK, sw=1, r=4)
        txt(330, 132, "NEXT ACTIONS", font="monobold", size=6.5)
        for j in range(4):
            bar(330, 148 + j * 20, 100 - j * 8, 5, (0.45, 0.45, 0.42) if j == 0 else (0.78, 0.77, 0.73))
            box(448, 144 + j * 20, 18, 12, stroke=INK, sw=0.6, r=3)
    elif kind == "search":
        box(0, 0, 480, 248, fill=(0.97, 0.96, 0.93), stroke=None)
        bar(16, 14, 64, 7, INK)
        box(90, 2, 236, 28, fill=WHITE, stroke=INK, sw=1.2, r=14)
        pdf.circle(x + 106, top + 16, 5, stroke=INK, sw=1.2); line(110, 20, 115, 25, 1.2)
        txt(124, 20, "type kit", font="sans", size=8, color=MUTED)
        for i, chip in enumerate(("ALL", "TEMPLATES", "READING", "DESIGN")):
            bx = 90 + i * 66
            box(bx, 40, 60, 18, fill=(INK if i == 0 else WHITE), stroke=INK, sw=0.8, r=9)
            txt(bx + 30, 52, chip, font="monobold", size=5.8, color=(LIME if i == 0 else INK), align="center")
        for i in range(3):
            yy = 74 + i * 56
            box(16, yy, 448, 46, fill=WHITE, stroke=INK, sw=1, r=4)
            box(26, yy + 7, 46, 32, fill=accent if i == 0 else (0.86, 0.85, 0.81), stroke=INK, sw=0.6, r=2)
            bar(84, yy + 14, 120, 7, INK); bar(84, yy + 28, 180, 4, (0.7, 0.7, 0.66))
            txt(448, yy + 26, "OPEN >", font="monobold", size=6.5, color=INK, align="right")
        txt(240, 236, "No exact matches for 'type kit' - showing 'icon kit' instead.", font="sans", size=7.5, color=MUTED, align="center")
    elif kind == "settings":
        for i, label in enumerate(("PROFILE", "GET PAID", "NOTIFY", "TEAM", "BILLING")):
            active = i == 1
            yy = 8 + i * 44
            box(0, yy, 148, 36, fill=(INK if active else WHITE), stroke=INK, sw=0.9, r=4)
            txt(14, yy + 22, label, font="monobold", size=7, color=(LIME if active else INK))
            if active:
                box(112, yy + 14, 24, 8, fill=accent, stroke=None, r=4)
        box(164, 0, 316, 248, fill=WHITE, stroke=INK, sw=1, r=4)
        txt(182, 32, "Get paid", font="serif", size=21)
        bar(182, 44, 190, 4, (0.78, 0.77, 0.73))
        txt(182, 76, "PAYOUT CURRENCY", font="monobold", size=6.5)
        box(182, 86, 260, 26, stroke=INK, sw=0.8, r=3)
        txt(194, 103, "Nano (XNO)", font="sans", size=8)
        txt(182, 138, "AUTO-WITHDRAW THRESHOLD", font="monobold", size=6.5)
        box(182, 148, 120, 26, stroke=INK, sw=0.8, r=3); txt(194, 165, "$ 250.00", font="sans", size=8)
        box(314, 148, 30, 16, fill=accent, stroke=INK, sw=0.8, r=8); pdf.circle(x + 337, top + 156, 5, fill=WHITE, stroke=INK, sw=0.6)
        txt(352, 159, "Enabled", font="sans", size=7.5, color=MUTED)
        box(182, 200, 86, 26, fill=accent, stroke=INK, sw=1, r=3); txt(225, 217, "SAVE CHANGES", font="monobold", size=6.5, align="center")
    elif kind == "error":
        box(0, 0, 480, 248, fill=(0.97, 0.96, 0.93), stroke=None)
        bar(16, 14, 72, 7, INK)
        box(80, 34, 320, 190, fill=WHITE, stroke=INK, sw=1.4, r=6)
        pdf.circle(x + 240, top + 76, 22, fill=accent, stroke=INK, sw=1)
        txt(240, 82, "!", font="bold", size=19, align="center")
        txt(240, 122, "We could not reach", font="serif", size=18, align="center")
        txt(240, 142, "the payment provider.", font="serif", size=18, align="center")
        txt(240, 166, "Your card was not charged. Try again in a moment.", font="sans", size=7.5, color=MUTED, align="center")
        box(160, 182, 80, 22, fill=INK, stroke=INK, sw=1, r=3); txt(200, 197, "TRY AGAIN", font="monobold", size=6, color=CREAM, align="center")
        txt(320, 197, "Contact support", font="sans", size=7.5, color=INK)
    elif kind == "mobile":
        # three phones
        for i in range(3):
            px = 54 + i * 140
            box(px, 4, 112, 236, fill=INK, stroke=INK, sw=1, r=16)
            box(px + 6, 12, 100, 220, fill=(0.97, 0.96, 0.93), stroke=None, r=11)
            bar(px + 22, 24, 30, 5, INK); box(px + 78, 20, 20, 18, fill=accent, stroke=INK, sw=0.7, r=5)
            bar(px + 14, 54, 58, 10, INK); bar(px + 14, 72, 76, 5, (0.65, 0.64, 0.6))
            box(px + 14, 88, 84, 72, fill=(COBALT if i == 1 else (SKY if i == 0 else ORANGE)), stroke=INK, sw=0.7, r=4)
            for j in range(3):
                bar(px + 14, 174 + j * 12, 76 - j * 14, 4, (0.62, 0.61, 0.57))
            if i == 2:
                box(px + 10, 150, 92, 82, fill=WHITE, stroke=INK, sw=1, r=6)
                for j, lab in enumerate(("Shop", "Library", "Account")):
                    bar(px + 22, 168 + j * 20, 52, 6, INK if j == 0 else (0.68, 0.67, 0.63))
                box(px + 74, 160, 22, 24, fill=accent, stroke=INK, sw=0.7, r=5)
            else:
                box(px + 62, 200, 36, 20, fill=accent, stroke=INK, sw=0.8, r=10)
                pdf.circle(x + px + 80, top + 210, 4, fill=INK)
        txt(240, 252, "THE ACTION STAYS IN THE THUMB ZONE", font="monobold", size=6.5, align="center")
    elif kind == "done":
        box(0, 0, 480, 248, fill=(0.97, 0.96, 0.93), stroke=None)
        box(88, 4, 304, 240, fill=WHITE, stroke=INK, sw=1.3, r=6)
        pdf.circle(x + 240, top + 52, 23, fill=LIME, stroke=INK, sw=1.2)
        line(230, 52, 238, 60, 2.4, INK); line(238, 60, 252, 44, 2.4, INK)
        txt(240, 94, "Payment confirmed", font="serif", size=22, align="center")
        txt(240, 114, "Your files are ready to download.", font="sans", size=7.5, color=MUTED, align="center")
        line(108, 128, 372, 128, 0.7)
        for i in range(2):
            yy = 140 + i * 40
            box(108, yy, 40, 30, fill=accent if i == 0 else SKY, stroke=INK, sw=0.7, r=3)
            bar(158, yy + 6, 106, 6, INK); bar(158, yy + 18, 70, 4, (0.68, 0.67, 0.63))
            box(328, yy + 4, 44, 22, fill=INK, stroke=INK, sw=0.8, r=3); txt(350, yy + 18, "GET", font="monobold", size=6, color=LIME, align="center")
        txt(240, 234, "ORDER HT-8F2K1D - DETAILS SAVED TO YOUR LIBRARY", font="monobold", size=5.8, align="center", color=MUTED)


# ---------------------------------------------------------------------------
# 3. The Nano Payments Playbook (PDF, 12 pages)
# ---------------------------------------------------------------------------

def build_nano_playbook() -> Path:
    pdf = MiniPDF()
    total = 12
    deep = GREEN

    # Cover
    pdf.add_page(deep)
    pdf.circle(306, 262, 222, stroke=LIME, sw=1.2)
    pdf.circle(306, 262, 182, stroke=LIME, sw=3)
    pdf.circle(306, 262, 142, stroke=LIME, sw=1, )
    # dashed orbit effect
    for a in range(0, 360, 12):
        rad = math.radians(a)
        x1, y1 = 306 + 200 * math.cos(rad), 262 + 200 * math.sin(rad)
        x2, y2 = 306 + 208 * math.cos(rad), 262 + 208 * math.sin(rad)
        pdf.line(x1, y1, x2, y2, color=LIME, sw=0.7)
    pdf.circle(306, 262, 98, fill=LIME, stroke=deep, sw=2)
    pdf.circle(306, 262, 82, stroke=deep, sw=0.8)
    pdf.text(306, 276, "XNO", font="bold", size=44, color=deep, align="center")
    pdf.text(54, 62, "HALFTONE EDITIONS", font="monobold", size=9, color=LIME)
    pdf.text(PAGE_W - 54, 62, "NO. 06 - 2026", font="monobold", size=9, color=CREAM, align="right")
    pdf.line(54, 76, PAGE_W - 54, 76, color=CREAM, sw=0.6)
    pdf.text(40, 650, "NANO", font="bold", size=116, color=LIME)
    pdf.text(48, 694, "THE PAYMENTS PLAYBOOK", font="monobold", size=14, color=CREAM)
    pdf.line(54, 714, PAGE_W - 54, 714, color=CREAM, sw=0.6)
    pdf.text(54, 736, "FEELESS MONEY - INSTANT SETTLEMENT - NO CHARGEBACKS", font="monobold", size=7.5, color=CREAM)
    pdf.text(PAGE_W - 54, 736, "PDF EDITION", font="monobold", size=7.5, color=LIME, align="right")

    # Page 2 - Why this exists
    page_frame(pdf, "Why Nano", 2, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Chapter 00")
    pdf.text(54, 162, "Money that moves", font="serif", size=38, color=INK)
    pdf.text(54, 202, "at the speed of a page", font="serif", size=38, color=INK)
    rule(pdf, 54, 226, 504)
    pdf.paragraph(54, 258, "If you sell digital files, you already know the awkward middle of the checkout: the buyer is ready, the file is ready, and the payment network takes days to agree with both of you. Nano was built to remove that middle.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 340, "Nano is a lightweight, fee-less cryptocurrency designed for everyday payments. A transaction is a tiny message: 'send this much from here to there.' There is no block reward race, so there are no fees to pay miners, and confirmation usually takes less than a second.", 504, font="sans", size=11.5, color=INK)
    facts = [("FEE", "Zero fees on the network"), ("SPEED", "Normally confirmed in under a second"), ("SUPPLY", "Fully distributed since 2021"), ("ENERGY", "Tiny footprint per transaction")]
    for i, (label, fact) in enumerate(facts):
        bx = 54 + (i % 2) * 258
        by = 470 + (i // 2) * 74
        pdf.rect(bx, by, 246, 62, fill=CREAM, stroke=INK, sw=1.1)
        pdf.text(bx + 14, by + 22, label, font="monobold", size=8, color=ORANGE)
        pdf.text(bx + 14, by + 44, fact, font="sans", size=10.5, color=INK)
    pdf.rect(54, 636, 504, 76, fill=deep)
    pdf.paragraph(74, 662, "For digital goods, this changes the feel of a store: pay from a phone, get the download before you switch apps, settle directly to your wallet.", 464, font="sans", size=11, color=CREAM)

    # Page 3 - How a payment moves
    page_frame(pdf, "How it moves", 3, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Chapter 01")
    pdf.text(54, 162, "How a Nano payment", font="serif", size=36, color=INK)
    pdf.text(54, 200, "actually moves", font="serif", size=36, color=INK)
    rule(pdf, 54, 226, 504)
    steps = [
        ("BUYER", "Scans, taps or pastes", "A checkout displays an address and an exact amount of XNO, locked to a fiat price for a short window."),
        ("NETWORK", "Broadcasts a send block", "The buyer's wallet signs a block and publishes it. Validators vote on the block; it becomes final in a moment."),
        ("MERCHANT", "Receives XNO directly", "No payment processor holds the funds. The money lands in the wallet you control."),
        ("STORE", "Confirms and delivers", "Your shop hears that the payment completed, marks the order paid, and unlocks the download."),
    ]
    y = 256
    for i, (tag, title, body) in enumerate(steps):
        pdf.circle(72, y + 10, 17, fill=(LIME if i == 3 else INK))
        pdf.text(72, y + 14.5, str(i + 1), font="bold", size=11, color=INK if i == 3 else LIME, align="center")
        pdf.text(104, y + 8, tag, font="monobold", size=8, color=ORANGE)
        pdf.text(104, y + 28, title, font="bold", size=13, color=INK)
        pdf.paragraph(104, y + 46, body, 450, font="sans", size=10.5, color=INK)
        if i < 3:
            pdf.line(72, y + 30, 72, y + 92, color=INK, sw=1, dash=[3, 3])
        y += 112
    pdf.paragraph(54, 708, "The store never needs to wait for a bank. It needs one trustworthy signal that the amount arrived.", 504, font="italic", size=11, color=MUTED)

    # Page 4 - Nanswap Pay flow
    page_frame(pdf, "Nanswap Pay", 4, bg=SKY, total=total)
    kicker(pdf, 54, 112, "Chapter 02", color=COBALT)
    pdf.text(54, 162, "The Nanswap Pay flow", font="serif", size=36, color=INK)
    rule(pdf, 54, 186, 504)
    pdf.paragraph(54, 218, "Nanswap Pay sits between your store and the buyer's wallet. You create an invoice from your server, send the buyer to a hosted checkout, and receive events when the invoice changes state.", 504, font="sans", size=11.5, color=INK)
    # flow diagram
    flow = [("YOUR SERVER", "POST /pay/order", CREAM), ("NANSWAP PAY", "Hosted checkout", INK), ("BUYER WALLET", "Sends XNO", COBALT), ("YOUR SERVER", "Webhook + fetch", CREAM)]
    fw, gap, fx, fy = 108, 24, 54, 320
    for i, (title, sub, fill) in enumerate(flow):
        bx = fx + i * (fw + gap)
        col = CREAM if fill in (INK, COBALT) else INK
        pdf.rect(bx, fy, fw, 78, fill=fill, stroke=INK, sw=1.2, radius=6)
        pdf.text(bx + fw / 2, fy + 30, title, font="monobold", size=7.3, color=col, align="center")
        pdf.text(bx + fw / 2, fy + 52, sub, font="sans", size=7.5, color=col, align="center")
        if i < len(flow) - 1:
            ax = bx + fw + 4
            pdf.line(ax, fy + 39, ax + gap - 8, fy + 39, color=INK, sw=1.3)
            pdf.line(ax + gap - 8, fy + 39, ax + gap - 15, fy + 35, color=INK, sw=1.3)
            pdf.line(ax + gap - 8, fy + 39, ax + gap - 15, fy + 43, color=INK, sw=1.3)
    pdf.paragraph(54, 432, "The request is small. Send the price in your store currency, ask for XNO, and include your own order number as the invoice reference. Nanswap returns an invoice ID and a payment link. Redirect the buyer there.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 520, "Two things matter for correctness. First, keep your API key on the server: never put it in front-end code. Second, treat the invoice status as the source of truth. Your local order starts as 'awaiting payment' and only becomes 'paid' when the provider reports completed.", 504, font="sans", size=11.5, color=INK)
    pdf.rect(54, 636, 504, 78, fill=CREAM, stroke=INK, sw=1.2)
    pdf.text(72, 662, "THE ONE-LINE RULE", font="monobold", size=8, color=ORANGE)
    pdf.text(72, 690, "Never mark an order paid from a browser redirect.", font="serif", size=21, color=INK)

    # Page 5 - Webhooks are the truth
    page_frame(pdf, "Webhooks", 5, bg=INK, accent=CREAM, total=total)
    kicker(pdf, 54, 112, "Chapter 03", color=LIME)
    pdf.text(54, 164, "Webhooks are", font="serif", size=40, color=CREAM)
    pdf.text(54, 208, "the truth", font="serif", size=40, color=LIME)
    pdf.paragraph(54, 260, "A redirect only proves the buyer's browser came back. A webhook is a signed message from the payment provider to your server saying what actually happened. Build your fulfillment around the webhook, then use polling as a safety net while the buyer waits.", 504, font="sans", size=11.3, color=CREAM)
    cards = [
        ("1. VERIFY", "Recompute the HMAC signature over the payload with your webhook secret. Compare in constant time. Reject anything that fails."),
        ("2. MATCH", "Find the order by the invoice reference you supplied. Confirm the invoice ID and the expected amount and currency agree."),
        ("3. APPLY", "Only the exact 'completed' status unlocks downloads. Make repeated deliveries idempotent; providers retry webhooks."),
        ("4. NEVER REGRESS", "A delayed 'waiting' event must not un-pay a completed order. Once paid, ignore non-terminal updates."),
    ]
    y = 372
    for label, body in cards:
        pdf.text(54, y + 4, label, font="monobold", size=8.5, color=LIME)
        pdf.paragraph(168, y, body, 390, font="sans", size=10.3, color=CREAM)
        pdf.line(54, y + 40, PAGE_W - 54, y + 40, color=CREAM, sw=0.35)
        y += 62
    pdf.paragraph(54, 646, "If the webhook cannot be verified, the order stays unpaid and the files stay locked. That is the correct failure mode: a delayed sale is recoverable, a stolen download is not.", 504, font="italic", size=11, color=LIME)

    # Page 6 - States
    page_frame(pdf, "Order states", 6, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Chapter 04")
    pdf.text(54, 162, "A small state machine", font="serif", size=36, color=INK)
    pdf.text(54, 200, "for your orders", font="serif", size=36, color=INK)
    rule(pdf, 54, 226, 504)
    pdf.paragraph(54, 256, "Payment providers report many statuses. Your shop only needs a few. Map the noisy outside world onto a small, testable set of local states.", 504, font="sans", size=11.5, color=INK)
    states = [
        ("CREATING", "Order saved; waiting for the provider to return a payment link.", CREAM, INK),
        ("AWAITING PAYMENT", "Buyer has a link or address; no funds confirmed yet.", SKY, INK),
        ("COMPLETED", "Payment confirmed. Downloads unlocked. This is the only paid state.", LIME, INK),
        ("REFUNDED", "Funds returned. Downloads locked again. Requires a human decision.", ORANGE, INK),
        ("FAILED / EXPIRED", "No payment will arrive on this invoice. Buyer can retry.", INK, CREAM),
    ]
    y = 330
    for title, body, fill, col in states:
        pdf.rect(54, y, 504, 46, fill=fill, stroke=INK, sw=1, radius=5)
        pdf.text(72, y + 28, title, font="monobold", size=8.5, color=col)
        pdf.text(216, y + 28, body, font="sans", size=9.5, color=col)
        y += 56
    pdf.text(54, 632, "MAPPING THE PROVIDER'S STATUSES", font="monobold", size=8, color=ORANGE)
    mapping = [
        ("waiting, confirming, exchanging, sending, processing", "awaiting payment"),
        ("completed", "completed"),
        ("expired, underpaid, error, failed, processing-error", "failed / expired"),
        ("refunded", "refunded"),
    ]
    y = 652
    for left, right in mapping:
        pdf.text(54, y, left, font="mono", size=7.8, color=INK)
        pdf.text(PAGE_W - 54, y, right, font="monobold", size=8, color=COBALT, align="right")
        pdf.line(54, y + 8, PAGE_W - 54, y + 8, color=INK, sw=0.35)
        y += 26

    # Page 7 - pricing & expiry
    page_frame(pdf, "Pricing & expiry", 7, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Chapter 05")
    pdf.text(54, 162, "Price in dollars,", font="serif", size=38, color=INK)
    pdf.text(54, 202, "settle in Nano", font="serif", size=38, color=INK)
    rule(pdf, 54, 226, 504)
    pdf.paragraph(54, 258, "Your catalog has one honest price. The buyer sees it in your store currency, and the invoice converts that amount into an exact XNO figure at the moment of checkout.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 332, "Because the XNO price is locked to a rate, every invoice has an expiry. When it lapses, the status becomes expired and the buyer needs a fresh quote. For a digital file, that window is usually long enough to open a wallet, scan, and confirm.", 504, font="sans", size=11.5, color=INK)
    # conversion card
    pdf.rect(54, 430, 504, 118, fill=COBALT, stroke=INK, sw=1.3)
    pdf.text(74, 460, "EXAMPLE INVOICE", font="monobold", size=8, color=LIME)
    pdf.text(74, 498, "$24.00", font="bold", size=34, color=CREAM)
    pdf.text(240, 498, "->", font="sans", size=22, color=LIME)
    pdf.text(310, 498, "3.42 XNO", font="bold", size=34, color=LIME)
    pdf.text(74, 528, "LOCKED FOR THE QUOTE WINDOW - SETTLES DIRECTLY TO YOUR WALLET", font="monobold", size=7.2, color=CREAM)
    tips = [
        "Display the expected XNO amount and the address as a fallback on your order page, in case the buyer closes the hosted tab.",
        "Let buyers refresh an expired quote only when no funds have been sent. Never invite a second payment on a stale invoice.",
        "Record the price in your own currency in your database. The XNO figure is a quote, not the product's identity.",
    ]
    y = 590
    for tip in tips:
        pdf.rect(54, y, 6, 6, fill=ORANGE)
        y = pdf.paragraph(74, y + 7, tip, 480, font="sans", size=10.3, color=INK) + 16
    pdf.paragraph(54, 716, "If a payment is underpaid, the provider reports it. Treat that as unpaid and talk to the buyer; do not guess.", 504, font="italic", size=10.5, color=MUTED)

    # Page 8 - launch checklist
    page_frame(pdf, "Launch checklist", 8, bg=LIME, total=total)
    kicker(pdf, 54, 112, "Chapter 06", color=INK)
    pdf.text(54, 162, "Checklist for launch", font="serif", size=38, color=INK)
    rule(pdf, 54, 186, 504, sw=1.4)
    checklist = [
        ("Before the store opens", [
            "API key and webhook secret live in environment variables, never in Git.",
            "Your public site URL is set, so callbacks point at your domain.",
            "The first admin account is created, and the signup code is rotated or removed.",
            "A test payment has completed end to end on your real deployment.",
        ]),
        ("When a buyer pays", [
            "Only a verified webhook or verified status fetch can mark an order completed.",
            "The amount and currency match the order before fulfillment.",
            "The order page gives a permanent URL they can return to.",
            "Downloads are served through a token URL, not a public folder.",
        ]),
        ("After launch", [
            "Watch webhook outcomes and failed orders for the first week.",
            "Export orders regularly if you need records for bookkeeping.",
            "Keep Node and dependencies patched, and back up your data volume.",
            "Reply to customers from a real inbox - trust is the best marketing.",
        ]),
    ]
    y = 226
    for heading, items in checklist:
        pdf.text(54, y, heading.upper(), font="monobold", size=8.5, color=INK)
        y += 24
        for item in items:
            pdf.rect(54, y - 10, 13, 13, fill=CREAM, stroke=INK, sw=1.1)
            y = pdf.paragraph(82, y, item, 470, font="sans", size=10.5, color=INK) + 13
        y += 12

    # Page 9 - security
    page_frame(pdf, "Security notes", 9, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Chapter 07")
    pdf.text(54, 162, "Five security habits", font="serif", size=36, color=INK)
    pdf.text(54, 200, "worth keeping", font="serif", size=36, color=INK)
    rule(pdf, 54, 226, 504)
    habits = [
        ("Keep the API key server-side", "The key can create and inspect invoices. It should only ever be read by your backend from environment variables, and should be rotated if a machine or repository leaks."),
        ("Verify every webhook", "Compute the signature yourself over the payload and compare with a timing-safe function. If the secret is missing or the signature does not match, reject the request and leave the order untouched."),
        ("Protect the admin door", "Use a strong, unique password, hash it with a slow algorithm such as scrypt, and store sessions as random tokens that can be revoked. Make the first-run signup close after the first account exists."),
        ("Keep files private", "Digital goods should live outside the public web root and be streamed only after an order is confirmed. Unguessable order and download tokens are good; authorization checks are better."),
        ("Assume retries, duplicates and refunds", "Webhooks arrive more than once. Browsers get closed. Users pay twice by mistake. Idempotent handlers and an honest order status page make all of these boring."),
    ]
    y = 258
    for i, (title, body) in enumerate(habits):
        pdf.text(54, y, f"0{i + 1}", font="monobold", size=11, color=ORANGE)
        pdf.text(88, y, title, font="bold", size=12.5, color=INK)
        y = pdf.paragraph(88, y + 20, body, 468, font="sans", size=10.2, color=INK) + 22
    pdf.line(54, 700, PAGE_W - 54, 700, color=INK, sw=0.6)
    pdf.text(54, 722, "WHEN IN DOUBT, FAIL CLOSED AND LOG THE EVENT.", font="monobold", size=8, color=INK)

    # Page 10 - launch-day flow
    page_frame(pdf, "The canonical flow", 10, bg=SKY, total=total)
    kicker(pdf, 54, 112, "Chapter 08", color=COBALT)
    pdf.text(54, 162, "Putting it together", font="serif", size=38, color=INK)
    rule(pdf, 54, 186, 504)
    steps = [
        ("01", "Catalog", "Products have a stable ID, a name, a description, a cover, a price in cents, and a private file."),
        ("02", "Cart & checkout", "The buyer picks items, enters an email, and your server computes the total from database prices - never from what the browser sent."),
        ("03", "Invoice", "Your server saves the order with its own reference, then asks Nanswap Pay for an XNO invoice. It stores the invoice ID and payment link."),
        ("04", "Payment", "The buyer completes the hosted checkout. While they wait, the order page polls your API, which refreshes status from the provider."),
        ("05", "Fulfilment", "A valid webhook or refreshed status reports completed. Your server atomically marks the order paid and unlocks download links."),
        ("06", "Library", "The order URL is saved in the buyer's browser. They can return later to download again without creating an account."),
    ]
    y = 224
    for num, title, body in steps:
        pdf.rect(54, y - 16, 504, 66, fill=CREAM, stroke=INK, sw=1, radius=5)
        pdf.text(70, y + 6, num, font="monobold", size=9, color=ORANGE)
        pdf.text(104, y + 6, title, font="bold", size=12, color=INK)
        pdf.paragraph(104, y + 22, body, 438, font="sans", size=9.8, color=INK)
        y += 76

    # Page 11 - glossary & resources
    page_frame(pdf, "Glossary", 11, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Reference")
    pdf.text(54, 162, "Words you will meet", font="serif", size=38, color=INK)
    rule(pdf, 54, 186, 504)
    glossary = [
        ("Nano (XNO)", "A fee-less, instant cryptocurrency for peer-to-peer payments."),
        ("Invoice", "A payment request created with Nanswap Pay for a specific amount and currency."),
        ("Payment link", "The hosted checkout URL where the buyer sees the address, amount and expiry."),
        ("Webhook", "An HTTP request Nanswap Pay sends to your server when an invoice changes status."),
        ("Signature", "An HMAC digest of the webhook payload, keyed with your webhook secret, used to prove authenticity."),
        ("Idempotent", "A handler that produces the same result whether an event arrives once or five times."),
        ("Payout", "The XNO (or other asset) that reaches your wallet after a payment completes."),
    ]
    y = 220
    for term, definition in glossary:
        pdf.text(54, y, term, font="bold", size=11, color=INK)
        pdf.paragraph(196, y, definition, 362, font="sans", size=10.2, color=INK)
        pdf.line(54, y + 26, PAGE_W - 54, y + 26, color=INK, sw=0.35)
        y += 48 if len(definition) < 70 else 58
    pdf.rect(54, 624, 504, 86, fill=CREAM, stroke=INK, sw=1.2)
    pdf.text(72, 652, "WHERE TO GO NEXT", font="monobold", size=8, color=ORANGE)
    pdf.paragraph(72, 670, "Nanswap Pay keys and settings: nanswap.com/account - tab 'Nanswap Pay'.  Nano basics: nano.org.  Your store's admin area has a live integration checklist.", 468, font="sans", size=9.8, color=INK)

    # Page 12 - back cover
    pdf.add_page(deep)
    pdf.circle(486, 626, 210, stroke=LIME, sw=1.2)
    pdf.circle(486, 626, 174, stroke=LIME, sw=3)
    pdf.text(54, 78, "HALFTONE EDITIONS", font="monobold", size=9, color=LIME)
    pdf.text(PAGE_W - 54, 78, "PLAYBOOK 06", font="monobold", size=9, color=CREAM, align="right")
    pdf.text(54, 250, "Ship the shop.", font="serif", size=58, color=CREAM)
    pdf.text(54, 318, "Let the money move.", font="italic", size=52, color=LIME)
    pdf.paragraph(56, 380, "A practical field guide to accepting Nano with Nanswap Pay - written for small stores that want checkout to feel as fast as the download.", 380, font="sans", size=12, color=CREAM)
    pdf.line(54, 660, PAGE_W - 54, 660, color=CREAM, sw=0.8)
    pdf.text(54, 688, "Digital edition - single user - no DRM", font="mono", size=8.5, color=CREAM)
    pdf.text(PAGE_W - 54, 688, "XNO / USD", font="monobold", size=9, color=LIME, align="right")

    path = OUT / "the-nano-payments-playbook.pdf"
    pdf.save(path, "The Nano Payments Playbook")
    return path


# ---------------------------------------------------------------------------
# 4. Ledger - Freelance Finance Kit (PDF + CSV templates in a ZIP)
# ---------------------------------------------------------------------------

def build_ledger_kit() -> Path:
    pdf = MiniPDF()
    # --- Quick guide, 8 pages ---
    total = 8
    pdf.add_page(ORANGE)
    pdf.rect(22, 22, PAGE_W - 44, PAGE_H - 44, stroke=INK, sw=2)
    pdf.text(54, 62, "HALFTONE EDITIONS", font="monobold", size=9, color=INK)
    pdf.text(PAGE_W - 54, 62, "NO. 04 - 2026", font="monobold", size=9, color=INK, align="right")
    pdf.line(54, 76, PAGE_W - 54, 76, color=INK, sw=1.2)
    pdf.rect(82, 118, 448, 330, fill=INK)
    pdf.text(106, 162, "MONTHLY LEDGER", font="monobold", size=11, color=LIME)
    pdf.text(106, 222, "$7,790", font="bold", size=66, color=CREAM)
    pdf.text(106, 254, "NET AFTER TAX RESERVE - APRIL", font="monobold", size=8, color=CREAM)
    bars = [38, 62, 48, 84, 108, 132]
    for i, hh in enumerate(bars):
        pdf.rect(110 + i * 34, 410 - hh, 22, hh, fill=(LIME if i == 5 else (0.35, 0.52, 1.0 if i % 2 else 0.94)))
    pdf.text(318, 346, "PROFIT FIRST,", font="monobold", size=9, color=CREAM)
    pdf.text(318, 366, "THEN SPEND.", font="monobold", size=9, color=LIME)
    pdf.text(46, 574, "Ledger", font="serifbold", size=104, color=INK)
    pdf.text(54, 620, "THE FREELANCE FINANCE KIT", font="bold", size=13, color=INK)
    pdf.paragraph(54, 646, "A calm cashflow system: five ready-to-use spreadsheets and a short guide to pricing, invoicing and paying yourself on purpose.", 420, font="sans", size=11.5, color=INK)
    pdf.line(54, 710, PAGE_W - 54, 710, color=INK, sw=1)
    pdf.text(54, 734, "SPREADSHEETS + GUIDE - GOOGLE SHEETS, EXCEL, NUMBERS", font="monobold", size=7.5, color=INK)
    pdf.text(PAGE_W - 54, 734, "HALFTONE / 04", font="monobold", size=7.5, color=INK, align="right")

    # p2
    page_frame(pdf, "Money map", 2, total=total)
    kicker(pdf, 54, 112, "Start here")
    pdf.text(54, 162, "Every dollar has a job", font="serif", size=37, color=INK)
    rule(pdf, 54, 188, 504)
    pdf.paragraph(54, 218, "Freelance income arrives in lumps. Rent, tax and groceries do not care. The fix is not a complicated budget - it is a simple map that tells each payment where to go the day it lands.", 504, font="sans", size=11.5, color=INK)
    buckets = [("30%", "TAX RESERVE", "Move it the day you get paid", ORANGE), ("10%", "PROFIT", "Pay yourself for owning the business", LIME), ("10%", "BUFFER", "One slow month of breathing room", SKY), ("50%", "OPERATING", "Software, contractors, tools", CREAM)]
    for i, (pct, title, sub, fill) in enumerate(buckets):
        bx = 54 + (i % 2) * 258
        by = 316 + (i // 2) * 122
        pdf.rect(bx, by, 246, 106, fill=fill, stroke=INK, sw=1.3, radius=6)
        pdf.text(bx + 16, by + 46, pct, font="bold", size=32, color=INK)
        pdf.text(bx + 16, by + 70, title, font="monobold", size=8.5, color=INK)
        pdf.paragraph(bx + 16, by + 86, sub, 200, font="sans", size=9, color=INK)
    pdf.paragraph(54, 590, "These percentages are a starting point, not a law. A solo designer with low overhead might push profit to 25%. A studio with payroll might lower it. Pick numbers you can keep on a boring month.", 504, font="sans", size=11.5, color=INK)

    # p3
    page_frame(pdf, "The five sheets", 3, total=total)
    kicker(pdf, 54, 112, "The kit")
    pdf.text(54, 162, "What is in the box", font="serif", size=38, color=INK)
    rule(pdf, 54, 186, 504)
    sheets = [
        ("cashflow-tracker.csv", "One row per month: money in, fixed costs, variable costs, tax reserved and net. Your dashboard."),
        ("invoice-tracker.csv", "Every invoice you send, when it is due, and whether it has been paid. Chase from a list, not from memory."),
        ("billable-hours.csv", "A lightweight timesheet for hourly or day-rate work, with billable totals built in."),
        ("tax-reserve.csv", "Tracks what you set aside each month and where it is sitting. Review it with your accountant."),
        ("pricing-worksheet.csv", "Back into a day rate or project quote from the income you actually need, not the number you are afraid to say."),
    ]
    y = 222
    for i, (name, desc) in enumerate(sheets):
        pdf.text(54, y, f"0{i + 1}", font="monobold", size=10, color=ORANGE)
        pdf.text(88, y, name, font="monobold", size=9.5, color=INK)
        pdf.paragraph(88, y + 18, desc, 462, font="sans", size=10.3, color=INK)
        pdf.line(54, y + 58, PAGE_W - 54, y + 58, color=INK, sw=0.4)
        y += 78
    pdf.rect(54, 642, 504, 66, fill=SKY, stroke=INK, sw=1.2)
    pdf.text(72, 668, "OPENING THE FILES", font="monobold", size=8, color=INK)
    pdf.paragraph(72, 684, "Import each CSV into Google Sheets, Excel or Numbers and save as a native spreadsheet. Sample rows are marked; replace them with your own.", 462, font="sans", size=9.5, color=INK)

    # p4 - pricing
    page_frame(pdf, "Pricing", 4, total=total)
    kicker(pdf, 54, 112, "Step 01")
    pdf.text(54, 162, "Price from the bottom up", font="serif", size=35, color=INK)
    rule(pdf, 54, 186, 504)
    pdf.paragraph(54, 218, "Most freelancers price by looking around at other people. That is a useful sanity check and a terrible foundation. Start with what the business needs to take out, then add the costs and time that delivering the work actually requires.", 504, font="sans", size=11.5, color=INK)
    pdf.rect(54, 318, 242, 220, fill=INK, stroke=INK, sw=1.2)
    pdf.text(70, 346, "THE FORMULA", font="monobold", size=8, color=LIME)
    lines = ["1. Annual income you need", "2. + Business costs", "3. = Revenue target", "4. / Billable weeks (42)", "5. / Billable days (4)", "6. = Minimum day rate"]
    for i, ln in enumerate(lines):
        pdf.text(70, 378 + i * 26, ln, font="mono", size=9.5, color=CREAM)
    pdf.rect(316, 318, 242, 220, fill=CREAM, stroke=INK, sw=1.2)
    pdf.text(332, 346, "WORKED EXAMPLE", font="monobold", size=8, color=ORANGE)
    ex = [("Income goal", "$70,000"), ("Costs", "+ $8,000"), ("Revenue target", "$78,000"), ("Per week", "$1,857"), ("Per day", "$464"), ("Floor rate", "$500 / day")]
    for i, (label, val) in enumerate(ex):
        pdf.text(332, 378 + i * 26, label, font="sans", size=9.5, color=INK)
        pdf.text(542, 378 + i * 26, val, font="monobold", size=9.5, color=INK, align="right")
    pdf.paragraph(54, 576, "Your floor rate is the break-even number that keeps the lights on and pays you the income you planned. Price actual projects above it: add a margin for risk, revisions and the value the client receives.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 668, "Review this sheet every six months, or whenever your costs move. A raise you can explain with a spreadsheet is easier to ask for than a number pulled from the air.", 504, font="italic", size=11, color=MUTED)

    # p5 - invoices
    page_frame(pdf, "Invoices", 5, total=total)
    kicker(pdf, 54, 112, "Step 02")
    pdf.text(54, 162, "Invoices that get paid", font="serif", size=36, color=INK)
    rule(pdf, 54, 186, 504)
    steps = [
        ("Send promptly", "The invoice goes out with the deliverable, not at the end of the month. Every day you wait is a day added to the payment cycle."),
        ("Make paying easy", "A clear total, a due date and the exact payment details. If you accept Nano, put the address and amount next to the bank details."),
        ("Set terms once", "Deposits on projects over a set size. Late fees stated upfront. Payment terms repeated on every invoice."),
        ("Chase on a schedule", "A friendly note on the due date, a firmer one a week later, a call after two weeks. Use the tracker's status column so nothing is forgotten."),
    ]
    y = 222
    for i, (title, body) in enumerate(steps):
        pdf.circle(68, y + 2, 15, fill=INK)
        pdf.text(68, y + 6.5, str(i + 1), font="bold", size=10.5, color=LIME, align="center")
        pdf.text(98, y + 1, title, font="bold", size=12, color=INK)
        y = pdf.paragraph(98, y + 20, body, 460, font="sans", size=10.4, color=INK) + 24
    pdf.rect(54, 612, 504, 90, fill=ORANGE, stroke=INK, sw=1.3)
    pdf.text(74, 642, "A NOTE ON CHASING", font="monobold", size=8, color=INK)
    pdf.paragraph(74, 660, "Asking for money you earned is not rude. Clear, boring follow-up is a service to the client's bookkeeping - and to your own.", 464, font="sans", size=10.5, color=INK)

    # p6 - tax
    page_frame(pdf, "Tax reserve", 6, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Step 03")
    pdf.text(54, 162, "The tax you have already spent", font="serif", size=35, color=INK)
    rule(pdf, 54, 186, 504)
    pdf.paragraph(54, 218, "The most common freelance mistake is treating gross income as yours. Tax money is not yours; you are only holding it until the bill arrives. Move it out of your spending account the day a payment lands.", 504, font="sans", size=11.5, color=INK)
    pdf.rect(54, 322, 504, 110, fill=SKY, stroke=INK, sw=1.2)
    pdf.text(74, 354, "EXAMPLE", font="monobold", size=8, color=COBALT)
    pdf.text(74, 390, "$4,000 invoice", font="bold", size=20, color=INK)
    pdf.text(268, 390, "->", font="sans", size=15, color=INK)
    pdf.text(320, 390, "$1,200 moved to tax reserve", font="bold", size=20, color=INK)
    pdf.text(74, 414, "30% IS A STARTING ESTIMATE. YOUR RATE DEPENDS ON WHERE YOU LIVE AND HOW YOU ARE REGISTERED.", font="monobold", size=7, color=INK)
    pdf.paragraph(54, 468, "Use the tax-reserve sheet to log what you set aside each month and where it sits (a separate savings account is ideal). When the tax bill arrives, you are withdrawing from a labelled bucket instead of panicking.", 504, font="sans", size=11.5, color=INK)
    pdf.paragraph(54, 556, "This kit is a bookkeeping aid, not tax advice. Confirm your set-aside percentage and deadlines with a qualified accountant in your jurisdiction - one short conversation can save a great deal of money.", 504, font="italic", size=11, color=MUTED)

    # p7 - monthly review
    page_frame(pdf, "Monthly review", 7, bg=CREAM, total=total)
    kicker(pdf, 54, 112, "Step 04")
    pdf.text(54, 162, "Twenty minutes on the last Friday", font="serif", size=32, color=INK)
    rule(pdf, 54, 186, 504)
    agenda = [
        ("01", "Close the month", "Add the final income and expenses to the cashflow tracker. Mark paid invoices in the invoice tracker."),
        ("02", "Check the runway", "Divide buffer savings by monthly operating costs. That is how many quiet months you can survive."),
        ("03", "Pay yourself", "Transfer profit to a personal account. A business that never pays its owner is a hobby with invoices."),
        ("04", "Look ahead", "List next month's fixed costs, expected payments and any invoices due in the first week."),
        ("05", "Pick one change", "One improvement only: a price increase, a late-payer rule, a subscription cancelled."),
    ]
    y = 220
    for num, title, body in agenda:
        pdf.text(54, y, num, font="monobold", size=10, color=ORANGE)
        pdf.text(88, y, title, font="bold", size=12, color=INK)
        y = pdf.paragraph(88, y + 19, body, 468, font="sans", size=10.4, color=INK) + 26
    pdf.rect(54, 628, 504, 72, fill=INK)
    pdf.paragraph(74, 656, "A budget you never open is just a spreadsheet. Twelve short reviews a year will tell you more than any dashboard.", 464, font="italic", size=12, color=LIME)

    # p8 back cover
    pdf.add_page(INK)
    pdf.text(54, 70, "HALFTONE EDITIONS", font="monobold", size=9, color=LIME)
    pdf.text(PAGE_W - 54, 70, "LEDGER / 04", font="monobold", size=9, color=CREAM, align="right")
    pdf.text(54, 230, "Know your numbers.", font="serif", size=54, color=CREAM)
    pdf.text(54, 294, "Then grow on purpose.", font="italic", size=50, color=LIME)
    pdf.paragraph(56, 356, "Five spreadsheets, one short guide, and a calmer relationship with the money your work earns.", 380, font="sans", size=12, color=CREAM)
    pdf.rect(54, 600, 504, 1.2, fill=CREAM)
    pdf.text(54, 636, "cashflow-tracker - invoice-tracker - billable-hours", font="mono", size=8.5, color=LIME)
    pdf.text(54, 656, "tax-reserve - pricing-worksheet - quick guide PDF", font="mono", size=8.5, color=LIME)
    pdf.text(54, 730, "Personal licence - no DRM - no resale", font="mono", size=8, color=CREAM)

    pdf_bytes = io.BytesIO()
    tmp_pdf = OUT / "_ledger-quick-guide.pdf"
    pdf.save(tmp_pdf, "Ledger - The Freelance Finance Kit Quick Guide")
    pdf_data = tmp_pdf.read_bytes()
    tmp_pdf.unlink()

    files: dict[str, str] = {}
    files["ledger-quick-guide.pdf"] = pdf_data  # type: ignore[assignment]

    def csv_text(rows: list[list[str]]) -> bytes:
        buf = io.StringIO(newline="")
        writer = csv.writer(buf, lineterminator="\r\n")
        writer.writerows(rows)
        return buf.getvalue().encode("utf-8")

    files["cashflow-tracker.csv"] = csv_text([
        ["Month", "Income", "Fixed costs", "Variable costs", "Tax reserve (30%)", "Profit set-aside", "Net cash"],
        ["2026-01", "6200", "1450", "480", "1860", "620", "1790"],
        ["2026-02", "7400", "1450", "610", "2220", "740", "2380"],
        ["2026-03", "", "", "", "", "", ""],
        ["2026-04", "", "", "", "", "", ""],
        ["2026-05", "", "", "", "", "", ""],
        ["2026-06", "", "", "", "", "", ""],
        ["TOTAL", "=SUM(B2:B7)", "=SUM(C2:C7)", "=SUM(D2:D7)", "=SUM(E2:E7)", "=SUM(F2:F7)", "=SUM(G2:G7)"],
        ["", "", "", "", "", "", ""],
        ["Notes", "Sample rows are Jan-Feb. Delete them and enter your own months in column A.", "", "", "", "", ""],
    ])
    files["invoice-tracker.csv"] = csv_text([
        ["Invoice #", "Client", "Project", "Issued", "Due", "Amount", "Currency", "Status", "Paid on", "Method", "Notes"],
        ["0001", "Acme Studio", "Brand refresh", "2026-01-05", "2026-01-19", "2400.00", "USD", "Paid", "2026-01-16", "Bank transfer", "Sample row"],
        ["0002", "Northwind", "Icon set", "2026-01-22", "2026-02-05", "1200.00", "USD", "Paid", "2026-02-01", "Nano", "Sample row"],
        ["0003", "Cedar & Co", "Website copy", "2026-02-10", "2026-02-24", "900.00", "USD", "Overdue", "", "", "Sample row - follow up"],
        ["", "", "", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", "", "", ""],
        ["Status values", "Draft / Sent / Paid / Overdue / Written off", "", "", "", "", "", "", "", "", ""],
    ])
    files["billable-hours.csv"] = csv_text([
        ["Date", "Client", "Project", "Task", "Hours", "Rate", "Billable", "Invoiced?", "Notes"],
        ["2026-01-06", "Acme Studio", "Brand refresh", "Discovery workshop", "3.0", "110", "330", "Yes", "Sample row"],
        ["2026-01-07", "Acme Studio", "Brand refresh", "Moodboards", "5.5", "110", "605", "Yes", "Sample row"],
        ["2026-01-08", "Northwind", "Icon set", "Grid + style pass", "4.0", "110", "440", "Yes", "Sample row"],
        ["", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", ""],
        ["", "", "", "", "", "", "", "", ""],
        ["TOTAL", "", "", "", "=SUM(E2:E9)", "", "=SUM(G2:G9)", "", ""],
        ["", "", "", "", "", "", "", "", ""],
        ["Tip", "Use billable = hours x rate. Mark Non-billable in the Invoiced? column when you write time off on purpose.", "", "", "", "", "", "", ""],
    ])
    files["tax-reserve.csv"] = csv_text([
        ["Month", "Gross income", "Set-aside %", "Reserve amount", "Moved on", "Where held", "Notes"],
        ["2026-01", "6200", "30%", "1860.00", "2026-01-31", "Tax savings account", "Sample row"],
        ["2026-02", "7400", "30%", "2220.00", "2026-02-28", "Tax savings account", "Sample row"],
        ["2026-03", "", "", "", "", "", ""],
        ["2026-04", "", "", "", "", "", ""],
        ["2026-05", "", "", "", "", "", ""],
        ["2026-06", "", "", "", "", "", ""],
        ["", "", "", "", "", "", ""],
        ["TOTAL", "=SUM(B2:B7)", "", "=SUM(D2:D7)", "", "", ""],
        ["", "", "", "", "", "", ""],
        ["Reminder", "This percentage is a starting estimate, not tax advice. Confirm it with a qualified accountant.", "", "", "", "", ""],
    ])
    files["pricing-worksheet.csv"] = csv_text([
        ["Input", "Value", "Notes"],
        ["Annual income you need (take-home)", "70000", "What you actually need to live and save"],
        ["Annual business costs", "8000", "Software, insurance, hardware, accounting"],
        ["Revenue target", "=B2+B3", "Income + costs"],
        ["Billable weeks per year", "42", "Allow for holiday, sick days and admin"],
        ["Billable days per week", "4", "Leave room for sales, learning and admin"],
        ["Minimum week rate", "=B4/B5", "Revenue target / billable weeks"],
        ["Minimum day rate", "=B7/B6", "Your floor, not your quote"],
        ["", "", ""],
        ["Project quote builder", "", ""],
        ["Estimated hours / days", "", "Add a buffer of 20-30% for revisions"],
        ["Risk + value multiplier", "1.2", "1.0 = floor, 1.2-1.5 for project risk or value"],
        ["Suggested project quote", "", "Days x day rate x multiplier"],
        ["", "", ""],
        ["Tip", "Review the inputs every six months. Raise your floor before you raise your voice.", "", ""],
    ])
    files["README.txt"] = """LEDGER - THE FREELANCE FINANCE KIT
===================================

Thank you for picking up Ledger. This kit contains five spreadsheet templates
(CSV) and a short quick-guide PDF to help you price, invoice and reserve money
without spreadsheets turning into a second job.

FILES
-----
ledger-quick-guide.pdf    8-page guide: money map, pricing, invoices, tax, review
cashflow-tracker.csv      Monthly income, costs, tax reserve and net cash
invoice-tracker.csv       Invoice log with due dates and status
billable-hours.csv        Simple timesheet with billable totals
tax-reserve.csv           Monthly tax set-asides and where they are held
pricing-worksheet.csv     Work back from income goals to a minimum day rate

HOW TO USE THE CSVs
-------------------
1. Unzip this folder to your computer.
2. Open Google Sheets (or Excel / Numbers) and choose File > Import.
3. Import each CSV as a new sheet or spreadsheet.
4. Delete the sample rows and add your own. Formulas use standard spreadsheet
   syntax and work in Google Sheets, Excel and most alternatives.

CSV files cannot store formatting or formulas as robustly as native sheets.
After importing, save a native spreadsheet copy for regular use.

IMPORTANT
---------
The sample rows are fictional. The tax-reserve percentage is a starting
estimate, not tax advice. Confirm your rate and deadlines with a qualified
accountant in your jurisdiction. This kit is for personal use and may not be
resold or redistributed.

A Halftone Editions product. No DRM - just a clean file.
"""
    files["README.txt"] = files["README.txt"].encode("utf-8")  # type: ignore[assignment]

    path = OUT / "ledger-freelance-finance-kit.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for name, data in files.items():
            payload = data.encode("utf-8") if isinstance(data, str) else data
            zf.writestr(f"ledger-kit/{name}", payload)
    return path


# ---------------------------------------------------------------------------
# 5. Atlas Icon System (48 SVG icons in a ZIP)
# ---------------------------------------------------------------------------

ICONS: list[tuple[str, str, str]] = [
    # (slug, category, inner svg)
    ("arrow-right", "arrows", '<path d="M5 12h14M13 6l6 6-6 6"/>'),
    ("arrow-left", "arrows", '<path d="M19 12H5M11 6l-6 6 6 6"/>'),
    ("arrow-up-right", "arrows", '<path d="M7 17 17 7M8 7h9v9"/>'),
    ("arrow-down-right", "arrows", '<path d="M7 7l10 10M17 8v9H8"/>'),
    ("chevron-right", "arrows", '<path d="m9 5 7 7-7 7"/>'),
    ("chevron-down", "arrows", '<path d="m5 9 7 7 7-7"/>'),
    ("corner-down-right", "arrows", '<path d="M4 5v6a4 4 0 0 0 4 4h12M15 10l5 5-5 5"/>'),
    ("refresh", "arrows", '<path d="M20 11a8 8 0 0 0-14.5-4M4 5v5h5M4 13a8 8 0 0 0 14.5 4M20 19v-5h-5"/>'),
    ("download", "arrows", '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>'),
    ("upload", "arrows", '<path d="M12 16V5M7 9l5-5 5 5M5 20h14"/>'),
    ("search", "interface", '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>'),
    ("menu", "interface", '<path d="M4 7h16M4 12h16M4 17h16"/>'),
    ("close", "interface", '<path d="M6 6l12 12M18 6 6 18"/>'),
    ("plus", "interface", '<path d="M12 5v14M5 12h14"/>'),
    ("minus", "interface", '<path d="M5 12h14"/>'),
    ("check", "interface", '<path d="m5 12 5 5L20 7"/>'),
    ("filter", "interface", '<path d="M4 5h16l-6 7v6l-4 2v-8L4 5Z"/>'),
    ("sliders", "interface", '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'),
    ("more-horizontal", "interface", '<circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none"/>'),
    ("external-link", "interface", '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
    ("home", "objects", '<path d="M3 11 12 3l9 8M5 10v10h14V10M10 20v-6h4v6"/>'),
    ("folder", "objects", '<path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6Z"/>'),
    ("file", "objects", '<path d="M6 3h8l4 4v14H6V3Z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>'),
    ("mail", "objects", '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
    ("calendar", "objects", '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'),
    ("clock", "objects", '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    ("bookmark", "objects", '<path d="M6 4h12v17l-6-4-6 4V4Z"/>'),
    ("trash", "objects", '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>'),
    ("edit", "objects", '<path d="M4 20h4L19 9l-4-4L4 16v4ZM13 7l4 4"/>'),
    ("copy", "objects", '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'),
    ("link", "objects", '<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'),
    ("lock", "objects", '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>'),
    ("unlock", "objects", '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.5-2M12 14v3"/>'),
    ("image", "objects", '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m3 17 5-5 4 4 3-3 6 6"/>'),
    ("wallet", "objects", '<path d="M4 7a2 2 0 0 1 2-2h11v4M4 7v10a2 2 0 0 0 2 2h14V9H6a2 2 0 0 1-2-2Z"/><circle cx="16" cy="14" r="1.2"/>'),
    ("tag", "objects", '<path d="M3 12V4h8l10 10-8 8L3 12Z"/><circle cx="8" cy="9" r="1.4"/>'),
    ("heart", "symbols", '<path d="M12 20s-7-4.4-9-8.5A4.7 4.7 0 0 1 12 6a4.7 4.7 0 0 1 9 5.5C19 15.6 12 20 12 20Z"/>'),
    ("star", "symbols", '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3Z"/>'),
    ("bell", "symbols", '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2ZM10 21h4"/>'),
    ("user", "symbols", '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
    ("users", "symbols", '<circle cx="9" cy="8" r="3.5"/><path d="M2 21a7 7 0 0 1 14 0M16 5a3.5 3.5 0 0 1 0 7M18 15a6 6 0 0 1 4 6"/>'),
    ("message", "symbols", '<path d="M4 5h16v11H9l-5 4V5Z"/>'),
    ("eye", "symbols", '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
    ("info", "symbols", '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.2"/>'),
    ("alert", "symbols", '<path d="M12 3 2 20h20L12 3ZM12 9v5M12 17v.2"/>'),
    ("help", "symbols", '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4 2c-1 .7-1.5 1.2-1.5 2.5M12 17v.2"/>'),
    ("sun", "symbols", '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
    ("moon", "symbols", '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z"/>'),
]


def build_atlas_icons() -> Path:
    if len(ICONS) != 48:
        raise SystemExit(f"Expected 48 icons, got {len(ICONS)}")
    wrap_attrs = 'fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"'
    readme = """ATLAS ICON SYSTEM
=================
48 editable SVG marks drawn on a 24px grid with a 1.75px stroke.
Categories: arrows (10), interface (10), objects (16), symbols (12).

WHAT'S INSIDE
-------------
icons/                 48 individual SVG files, named by use
atlas-sprite.svg       All 48 icons as <symbol> elements for inline use
LICENSE.txt            Personal and commercial project licence

USING THE INDIVIDUAL ICONS
--------------------------
Open any file in icons/, or place it in a webpage:

  <img src="icons/arrow-right.svg" width="24" height="24" alt="Next">

Each file uses stroke="currentColor", so inline SVGs inherit your text colour:

  <svg width="24" height="24"><use href="atlas-sprite.svg#icon-search"/></svg>

USING THE SPRITE
----------------
Include the sprite once (inline or via <use href="atlas-sprite.svg#icon-name">),
then reference any symbol by id: icon-arrow-right, icon-search, icon-heart, etc.

CUSTOMISING
-----------
- Size: change width and height. The 24px grid scales cleanly from 16px to 48px.
- Weight: adjust stroke-width on the root <svg> (1.5 for light, 2 for bold).
- Colour: set color on the svg or use the CSS color property.
- Every mark uses round caps and joins for an editorial, friendly line.

LICENCE
-------
See LICENSE.txt. In short: use these icons in unlimited personal and client
projects; do not resell or redistribute the files as an icon pack.

A Halftone Editions product.
"""
    licence = """ATLAS ICON SYSTEM - LICENCE
=============================

This product is licensed for unlimited personal and commercial use in
websites, apps, presentations, documents and client projects.

You may:
- Use the icons in any number of personal or commercial projects.
- Modify, recolour, scale and combine the icons.
- Include the icons in work delivered to a client (the client receives a
  licence to use the icons as part of that work).

You may not:
- Resell, sublicense or redistribute the icon files as an icon pack or part
  of a competing digital product.
- Share the files publicly for free or include them in an open template
  repository that redistributes the collection.

No attribution is required, though it is always appreciated.

This product is provided as is, without warranty of any kind.
"""
    sprite_parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" style="display:none">',
        "  <!-- Atlas Icon System - 48 symbols. Use: <svg><use href=\"#icon-name\"/></svg> -->",
    ]
    icon_files: dict[str, str] = {}
    by_cat: dict[str, list[str]] = {}
    for slug, cat, inner in ICONS:
        by_cat.setdefault(cat, []).append(slug)
        icon_files[f"icons/{slug}.svg"] = (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" '
            f'{wrap_attrs}>\n  {inner}\n</svg>\n'
        )
        sprite_parts.append(f'  <symbol id="icon-{slug}" viewBox="0 0 24 24"><g {wrap_attrs}>{inner}</g></symbol>')

    sprite_parts.append(
        "\n  <!-- Sprite usage: include this file inline in your page and call <use href=\"#icon-arrow-right\"/> -->\n</svg>\n"
    )
    sprite = "\n".join(sprite_parts).replace(
        "<!-- Atlas Icon System - 48 symbols. Use: <svg><use href=\"#icon-name\"/></svg> -->",
        "<!-- Atlas Icon System - 48 symbols. Include inline, then: <svg><use href=\"#icon-name\"/></svg> -->",
    )
    index = ["ATLAS ICON INDEX", "================", ""]
    for cat in sorted(by_cat):
        index.append(f"{cat.upper()} ({len(by_cat[cat])})")
        index.extend(f"  icon-{slug}" for slug in by_cat[cat])
        index.append("")

    path = OUT / "atlas-icon-system.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.writestr("atlas/README.txt", readme)
        zf.writestr("atlas/LICENSE.txt", licence)
        zf.writestr("atlas/atlas-sprite.svg", sprite)
        zf.writestr("atlas/ICON-INDEX.txt", "\n".join(index))
        for name, content in icon_files.items():
            zf.writestr(f"atlas/{name}", content)
    return path


# ---------------------------------------------------------------------------
# 6. Signal Wallpapers (8 PNGs in a ZIP)
# ---------------------------------------------------------------------------

def hex_rgb(h: str):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def gradient_array(w: int, h: int, c1: str, c2: str, c3: str | None = None):
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    t = (xx / (w - 1)) * 0.55 + (yy / (h - 1)) * 0.45
    if c3 is None:
        a = np.array(hex_rgb(c1), dtype=np.float32)
        b = np.array(hex_rgb(c2), dtype=np.float32)
        arr = a + (b - a) * t[..., None]
    else:
        a = np.array(hex_rgb(c1), dtype=np.float32)
        b = np.array(hex_rgb(c2), dtype=np.float32)
        c = np.array(hex_rgb(c3), dtype=np.float32)
        t1 = np.clip(t * 2, 0, 1)
        t2 = np.clip((t - 0.5) * 2, 0, 1)
        arr = (a + (b - a) * t1[..., None]) * (1 - t2[..., None]) + (c + (b - c) * 0 + (c - b) * (1 - t2[..., None])) * t2[..., None]
        arr = np.where(t[..., None] < 0.5, a + (b - a) * t1[..., None], b + (c - b) * t2[..., None])
    return arr


def build_wallpapers() -> Path:
    rng = random.Random(2026)
    files: dict[str, bytes] = {}
    # Supersample 1.5x for smooth rings, downsample to target.
    palettes = [
        ("indigo-orbit", ["#070A1C", "#2440FF", "#C8FF3D"]),
        ("acid-dawn", ["#10130A", "#2440FF", "#FF6A3D"]),
        ("quiet-signal", ["#0B0C0E", "#2D6BFF", "#C8FF3D"]),
        ("solar-tide", ["#1B0B07", "#FF6A3D", "#C8FF3D"]),
    ]

    def make_wallpaper(w: int, h: int, variant: int, name: str) -> Image.Image:
        scale = 1.5 if max(w, h) <= 1600 else 1.0
        W, H = int(w * scale), int(h * scale)
        c1, c2, c3 = palettes[variant % len(palettes)][1]
        # diagonal background gradient with a soft bright corner
        arr = gradient_array(W, H, c1, "#06070A", c2)
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
        # glow overlays
        glow = Image.new("RGB", (W, H), (0, 0, 0))
        gd = ImageDraw.Draw(glow)
        cx, cy = int(W * (0.68 - variant * 0.07)), int(H * (0.34 + variant * 0.05))
        radius = int(min(W, H) * 0.46)
        gd.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=tuple(int(v * 0.72) for v in hex_rgb(c2)))
        glow = glow.filter(ImageFilter.GaussianBlur(radius * 0.42))
        img = Image.blend(img, Image.fromarray(np.maximum(np.array(img), np.array(glow)), "RGB"), 0.62)

        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        col_lime = hex_rgb(c3)
        col_cream = (243, 238, 226)
        col_blue = hex_rgb(c2)
        cx, cy = int(W * (0.5 - variant * 0.02)), int(H * (0.47 + variant * 0.015))
        tilt = -0.26 + variant * 0.08
        rings = 11
        for i in range(rings):
            frac = (i + 1) / rings
            rx = int(min(W, H) * (0.18 + frac * 0.62))
            ry = int(rx * (0.63 + 0.05 * math.sin(i)))
            pts = []
            for a in range(0, 361, 3):
                rad = math.radians(a)
                ox = rx * math.cos(rad)
                oy = ry * math.sin(rad)
                wobble = 1 + 0.035 * math.sin(3 * rad + i * 0.9 + variant)
                x = ox * wobble
                y = oy * wobble
                # rotate
                xr = x * math.cos(tilt) - y * math.sin(tilt)
                yr = x * math.sin(tilt) + y * math.cos(tilt)
                pts.append((cx + xr, cy + yr))
            color = col_lime if i % 3 == 0 else (col_blue if i % 3 == 1 else col_cream)
            alpha = 235 if i % 3 == 0 else (175 if i % 3 == 1 else 110)
            width = max(2, int((3 if i % 3 == 0 else 2) * scale))
            d.line(pts, fill=(*color, alpha), width=width, joint="curve")
        # central orb
        orb_r = int(min(W, H) * 0.095)
        for r_off, col, alpha in ((orb_r, col_lime, 255), (orb_r * 2, col_lime, 55), (orb_r * 3, col_blue, 40)):
            ox = cx + int(math.sin(variant * 2.1) * H * 0.02)
            oy = cy - int(math.cos(variant * 1.3) * H * 0.015)
            d.ellipse((ox - r_off, oy - r_off, ox + r_off, oy + r_off), fill=(*col, alpha))
        # highlight
        hr = int(orb_r * 0.55)
        hx, hy = cx - int(orb_r * 0.28), cy - int(orb_r * 0.3)
        d.ellipse((hx - hr, hy - hr, hx + hr, hy + hr), fill=(255, 255, 255, 60))
        # floating dots
        for _ in range(26):
            px = rng.randint(int(W * 0.06), int(W * 0.94))
            py = rng.randint(int(H * 0.08), int(H * 0.92))
            rr = rng.choice([2, 3, 4, 6])
            cc = rng.choice([col_lime, col_cream, col_blue])
            d.ellipse((px - rr, py - rr, px + rr, py + rr), fill=(*cc, rng.randint(90, 220)))
        # corner marker lines
        m = int(min(W, H) * 0.055)
        lw = max(2, int(2 * scale))
        for pts in (
            [(m, m + 40), (m, m), (m + 40, m)],
            [(W - m - 40, m), (W - m, m), (W - m, m + 40)],
            [(m, H - m - 40), (m, H - m), (m + 40, H - m)],
            [(W - m - 40, H - m), (W - m, H - m), (W - m, H - m - 40)],
        ):
            d.line(pts, fill=(*col_cream, 110), width=lw, joint="curve")
        img = Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")
        if scale != 1.0:
            img = img.resize((w, h), Image.Resampling.LANCZOS)
        return img

    for variant, (name, _) in enumerate(palettes):
        for kind, (w, h) in (("desktop", (1600, 1000)), ("mobile", (900, 1600))):
            img = make_wallpaper(w, h, variant, name)
            buf = io.BytesIO()
            img.save(buf, format="PNG", optimize=True)
            files[f"wallpapers/{kind}-{variant + 1:02d}-{name}.png"] = buf.getvalue()

    readme = """SIGNAL - WALLPAPER SERIES (VOL. 03)
===================================

Eight high-resolution abstract wallpapers: four desktop frames (1600 x 1000)
and four mobile frames (900 x 1600).

PALETTES
--------
01  Indigo Orbit   deep navy drifting into cobalt with acid-lime orbits
02  Acid Dawn      black-green dawn with cobalt and tangerine trails
03  Quiet Signal   near-black with electric blue and lime waves
04  Solar Tide     burnt umber and orange with lime rings

FILES
-----
desktop-01-indigo-orbit.png ... desktop-04-solar-tide.png
mobile-01-indigo-orbit.png  ... mobile-04-solar-tide.png

HOW TO SET THEM
---------------
Desktop: save the file, then set it as your desktop background (System
Settings > Wallpaper on macOS, Settings > Personalisation on Windows, or your
desktop environment's display settings on Linux). Use "fit" or "fill".

Phone: transfer the mobile file to your phone and set it as your lock screen
or home screen wallpaper. The compositions keep their focal point clear of the
clock area on most devices.

LICENCE
-------
Personal use on your own devices. You may use them on screens you own or
control at home and at work. Do not resell, redistribute or include the files
in another wallpaper pack or product.

A Halftone Editions product. No DRM.
"""
    path = OUT / "signal-wallpapers.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.writestr("signal-wallpapers/README.txt", readme)
        for name, data in files.items():
            zf.writestr(f"signal-wallpapers/{name}", data)
    return path


def main() -> None:
    builders = [
        ("Atlas Icon System", build_atlas_icons),
        ("The Quiet Web", build_quiet_web),
        ("Signal Wallpapers", build_wallpapers),
        ("Ledger Finance Kit", build_ledger_kit),
        ("Field Notes Teardowns", build_field_notes),
        ("Nano Payments Playbook", build_nano_playbook),
    ]
    for label, fn in builders:
        path = fn()
        print(f"{label:26s} {path.name:38s} {path.stat().st_size / 1024:8.1f} KB")
    print("done ->", OUT)


if __name__ == "__main__":
    main()
