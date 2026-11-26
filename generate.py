#!/usr/bin/env python3
"""Generate this week's worship .pro files from the Word docs.
Usage:
  python3 generate.py --liturgy "Blank 405.docx" --sermon "Beloved week 1.docx" \
      --templates . --out ./output
"""
import re, os, argparse
import importlib.util
_sg = importlib.util.spec_from_file_location("slidegen", os.path.join(os.path.dirname(__file__), "slidegen.py"))
sg = importlib.util.module_from_spec(_sg); _sg.loader.exec_module(sg)
from docx import Document

# ---------- docx -> sections ----------
HEADINGS = {
    "call to worship":  "call_to_worship",
    "prayer of confession": "confession",
    "assurance of pardon":  "assurance",
    "prayer of illumination": "illumination",
}
SCRIPT_REF = re.compile(r'(psalm|psalms|lesson|\b[1-3]?\s?[A-Z][a-z]+\s+\d+:\d+)', re.I)
TRANSLATION = re.compile(r'\b(CEB|NIV|ESV|NRSV|KJV|NLT|MSG|NASB|RSV)\b')

def read_paragraphs(path):
    return [p.text.strip() for p in Document(path).paragraphs if p.text.strip()]

def is_scripture_heading(t):
    # short line that looks like a reference, not a full sentence
    if len(t) > 60: return False
    return bool(SCRIPT_REF.search(t)) and (bool(TRANSLATION.search(t)) or ':' in t or 'lesson' in t.lower())

def parse_liturgy(path):
    paras = read_paragraphs(path)
    sections = {}          # key -> list of body paragraphs
    scriptures = []        # list of (reference, [body paragraphs])
    cur = None; cur_kind = None
    for t in paras:
        low = t.lower().rstrip(':')
        if low in HEADINGS:
            cur_kind = HEADINGS[low]; sections.setdefault(cur_kind, []); cur = sections[cur_kind]; continue
        if is_scripture_heading(t):
            scriptures.append((t, [])); cur_kind = "scripture"; cur = scriptures[-1][1]; continue
        if cur is not None:
            cur.append(t)
    return sections, scriptures

def parse_sermon(path, cluster_words=150):
    """Return (slide_texts, blanks_before). A blank is inserted before a slide
    when the preaching between it and the previous slide is >= cluster_words."""
    pat = re.compile(r'^\s*SLIDE\s*\d+\s*-\s*(.+)$', re.I)
    texts = []; blanks = set(); buf = 0
    for t in read_paragraphs(path):
        m = pat.match(t)
        if m:
            if texts and buf >= cluster_words:
                blanks.add(len(texts))
            texts.append(m.group(1).strip()); buf = 0
        else:
            buf += len(t.split())
    return texts, blanks

# ---------- chunkers ----------
def sentence_pack(text, maxlen):
    sents = [s.strip() for s in re.findall(r'[^.!?]*[.!?]+|\S[^.!?]*$', text) if s.strip()]
    out = []; cur = ""
    for s in sents:
        if cur and len(cur) + 1 + len(s) > maxlen:
            out.append(cur); cur = s
        else:
            cur = (cur + " " + s).strip()
    if cur: out.append(cur)
    return out

def chunk_prose(paras, maxlen):
    out = []
    for p in paras:
        out.extend(sentence_pack(p, maxlen))
    return out

def chunk_exchanges(paras):
    return list(paras)   # one Leader/People (or All) exchange per slide

# ---------- main ----------
def load_template(templates_dir, *names):
    for n in names:
        p = os.path.join(templates_dir, n)
        if os.path.exists(p): return open(p, "rb").read()
    return None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--liturgy", required=True)
    ap.add_argument("--sermon")
    ap.add_argument("--templates", default=".")
    ap.add_argument("--out", default="output")
    ap.add_argument("--ctw-max", type=int, default=220)
    ap.add_argument("--prayer-max", type=int, default=200)
    ap.add_argument("--scripture-max", type=int, default=160)
    ap.add_argument("--cluster-words", type=int, default=150,
                    help="insert a blank between sermon slides separated by >= this many words of preaching")
    ap.add_argument("--sermon-blanks", choices=["each", "clusters"], default="each",
                    help="'each' = a blank after every sermon slide (default); 'clusters' = only between preaching clusters")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    sections, scriptures = parse_liturgy(a.liturgy)
    conf_tpl = load_template(a.templates, "Prayer of Confession & Assurance of Pardon.pro")
    scr_tpl  = load_template(a.templates, "Scripture Reading.pro")
    ser_tpl  = load_template(a.templates, "Sermon.pro", "Beloved week 1.pro")

    report = []
    def emit(name, tpl, chunks, intro, blanks_before=None, blank_after_each=False):
        pres_name = name[:-4] if name.endswith(".pro") else name
        if not chunks:
            report.append(f"  - {name}: SKIPPED (no content found)"); return
        if not tpl:
            report.append(f"  - {name}: SKIPPED (no template)"); return
        out = sg.build_element(tpl, chunks, intro_hint=intro, name=pres_name,
                               leading_blank=True, blanks_before=blanks_before,
                               blank_after_each=blank_after_each)
        path = os.path.join(a.out, name)
        open(path, "wb").write(out)
        extra = (len(chunks) if blank_after_each else len(blanks_before or set())) + 1
        report.append(f"  - {name}: {len(chunks)} content + {extra} blank slides")

    # Call to Worship (styled like the confession template, no intro slide)
    ctw = chunk_exchanges(sections.get("call_to_worship", []))
    emit("Call to Worship.pro", conf_tpl, ctw, intro=None)

    # Confession (+ Assurance if present in the doc)
    conf = chunk_prose(sections.get("confession", []), a.prayer_max)
    conf += chunk_prose(sections.get("assurance", []), a.prayer_max)
    emit("Prayer of Confession.pro", conf_tpl, conf, intro="Join us")

    # Sermon: a blank after each point by default (--sermon-blanks clusters keeps
    # the old cluster behaviour instead).
    if a.sermon:
        if a.sermon_blanks == "each":
            pts, _ = parse_sermon(a.sermon, 0)
            emit("Sermon.pro", ser_tpl, pts, intro=None, blank_after_each=True)
        else:
            pts, blanks = parse_sermon(a.sermon, a.cluster_words)
            emit("Sermon.pro", ser_tpl, pts, intro=None, blanks_before=blanks)

    # Scripture: NOT generated here (kept in ProPresenter's Bible tool for the
    # licensed NRSV). We only surface the reference to type in.
    nt = [r for r, _ in scriptures if "lesson" in r.lower()]
    scripture_ref = nt[0] if nt else (scriptures[0][0] if scriptures else None)

    print("Generated in", a.out + "/:")
    print("\n".join(report))
    if scripture_ref:
        clean = re.sub(r'^\s*(nt|ot)\s+lesson\s*[-\u2013:]*\s*', '', scripture_ref, flags=re.I).strip()
        print("\nDO IN PROPRESENTER (Bible tool, NRSV):", clean)

if __name__ == "__main__":
    main()
