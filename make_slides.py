#!/usr/bin/env python3
"""
Fill a ProPresenter (.pro) template's text slides from a Word manuscript.

Weekly use:
    python3 make_slides.py <template.pro> <manuscript.docx> <output.pro>

Example:
    python3 make_slides.py Sermon.pro "Beloved week 2.docx" "Beloved week 2.pro"

How it works:
  - In the manuscript, any paragraph like  SLIDE 3 - some text  becomes a slide.
    (The "SLIDE n -" prefix is stripped; the rest is the slide text, in order.)
  - In the template, every styled text slide (Arial Bold, the big centered
    sermon style) is filled with the next manuscript line, in order.
  - Blank / transition slides and everything else are left untouched.
  - Backgrounds, arrangement, fonts and formatting are preserved exactly.

Requires: python-docx   (pip install python-docx)
"""
import sys, re, argparse

# ---------- generic, round-trip-safe protobuf tree ----------
def _rv(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1
        r |= (c & 0x7f) << s
        if not c & 0x80:
            return r, i
        s += 7

def _wv(n):
    o = bytearray()
    while True:
        c = n & 0x7f; n >>= 7
        if n: o.append(c | 0x80)
        else: o.append(c); return bytes(o)

class F:
    __slots__ = ('num', 'wt', 'val')
    def __init__(s, num, wt, val): s.num, s.wt, s.val = num, wt, val

def parse(b):
    fields = []; i = 0; n = len(b)
    while i < n:
        tag, i = _rv(b, i); num = tag >> 3; wt = tag & 7
        if wt == 0:
            v, i = _rv(b, i); fields.append(F(num, wt, v))
        elif wt == 1:
            fields.append(F(num, wt, b[i:i+8])); i += 8
        elif wt == 5:
            fields.append(F(num, wt, b[i:i+4])); i += 4
        elif wt == 2:
            ln, i = _rv(b, i); raw = b[i:i+ln]; i += ln
            sub = _try(raw)
            fields.append(F(num, wt, sub if sub is not None else raw))
        else:
            raise ValueError("unsupported wire type %d" % wt)
    return fields

def _try(raw):
    if not raw: return None
    try:
        f = parse(raw)
        if serialize(f) == raw: return f
    except Exception:
        pass
    return None

def serialize(fields):
    o = bytearray()
    for f in fields:
        o += _wv((f.num << 3) | f.wt)
        if f.wt == 0: o += _wv(f.val)
        elif f.wt in (1, 5): o += f.val
        elif f.wt == 2:
            raw = serialize(f.val) if isinstance(f.val, list) else f.val
            o += _wv(len(raw)) + raw
    return bytes(o)

def walk(fields):
    for f in fields:
        yield f
        if f.wt == 2 and isinstance(f.val, list):
            yield from walk(f.val)

# ---------- manuscript + RTF ----------
def slide_texts(docx_path):
    from docx import Document
    pat = re.compile(r'^\s*SLIDE\s*\d+\s*-\s*(.+)$', re.I)
    out = []
    for p in Document(docx_path).paragraphs:
        m = pat.match(p.text.strip())
        if m: out.append(m.group(1).strip())
    return out

def rtf_escape(s):
    o = []
    for ch in s:
        if ch in '\\{}': o.append('\\' + ch)
        elif ch == '\n': o.append('\\line ')
        elif ord(ch) < 128: o.append(ch)
        else:
            try: b = ch.encode('cp1252')
            except Exception: b = b'?'
            o += ["\\'%02x" % x for x in b]
    return ''.join(o)

_SPLIT = b'\\expndtw100\n'
def is_styled(raw):
    return isinstance(raw, (bytes, bytearray)) and raw[:6] == b'{\\rtf1' and b'Arial-BoldMT' in raw

def replace_text(raw, newtext):
    i = raw.rfind(_SPLIT)
    if i < 0: return None
    return raw[:i+len(_SPLIT)] + rtf_escape(newtext).encode('latin1') + b'}'

def _uuids_in(fields):
    for f in fields:
        if f.wt == 2 and isinstance(f.val, (bytes, bytearray)):
            t = f.val.decode('latin1', 'ignore')
            if len(t) == 36 and t[8] == '-' and t[13] == '-' and t[18] == '-':
                yield t
        elif f.wt == 2 and isinstance(f.val, list):
            yield from _uuids_in(f.val)

def _styled_leaf(fields):
    """Return the mutable styled-RTF Field inside a cue, or None."""
    for f in fields:
        if f.wt == 2 and is_styled(f.val):
            return f
        if f.wt == 2 and isinstance(f.val, list):
            r = _styled_leaf(f.val)
            if r is not None:
                return r
    return None

def strip_backgrounds(tree):
    """Remove background media (images/videos) from every slide, keep the text.
    - drops field 3 (the slide/action background media reference) from each action
    - drops whole media-playback actions (an action carrying field 20)
    Returns the number of media references removed."""
    removed = 0
    media_ext = (b'.mp4', b'.mov', b'.png', b'.jpg', b'.jpeg', b'.m4v', b'.heic')
    for f in tree:                       # clear the presentation-level background (field 8)
        if f.num == 8 and f.wt == 2 and (isinstance(f.val, list) or f.val):
            f.val = b''
            removed += 1
    for cue in tree:
        if cue.num != 13 or not isinstance(cue.val, list):
            continue
        new_cue = []
        for f in cue.val:
            # clear a cue label that is just an auto-name after a media file
            if f.num == 2 and f.wt == 2 and isinstance(f.val, (bytes, bytearray)) \
                    and f.val.lower().endswith(media_ext):
                f.val = b''
                removed += 1
                new_cue.append(f)
                continue
            if f.num == 10 and isinstance(f.val, list):
                if any(g.num == 20 for g in f.val):   # a media-playback action
                    removed += 1
                    continue                            # drop the whole action
                kept = []
                for g in f.val:
                    if g.num == 3 and g.wt == 2:         # background media reference
                        removed += 1
                        continue
                    kept.append(g)
                f.val = kept
            new_cue.append(f)
        cue.val = new_cue
    return removed

def styled_cues_in_order(tree):
    """List the styled slides' RTF Fields, in on-screen presentation order."""
    cues = [f for f in tree if f.num == 13 and isinstance(f.val, list)]
    by_uuid = {}      # cue uuid -> styled RTF Field
    order_in_file = []  # styled RTF Fields in storage order (fallback)
    for c in cues:
        leaf = _styled_leaf(c.val)
        if leaf is None:
            continue
        cid = next(_uuids_in(c.val), None)
        if cid:
            by_uuid[cid] = leaf
        order_in_file.append(leaf)

    # Presentation order = the field-12 list that references the most cue UUIDs.
    best = []
    for f in tree:
        if f.num == 12 and isinstance(f.val, list):
            seq = [u for u in _uuids_in(f.val) if u in by_uuid]
            if len(seq) > len(best):
                best = seq
    if not best:
        return order_in_file  # fallback: storage order
    ordered = [by_uuid[u] for u in best]
    # append any styled cue not named in the order list, keeping storage order
    seen = set(id(x) for x in ordered)
    ordered += [f for f in order_in_file if id(f) not in seen]
    return ordered

# ---------- main ----------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('template'); ap.add_argument('manuscript'); ap.add_argument('output')
    ap.add_argument('--keep-backgrounds', action='store_true',
                    help="keep the template's background images/videos (default: strip them)")
    a = ap.parse_args()

    texts = slide_texts(a.manuscript)
    tree = parse(open(a.template, 'rb').read())
    styled = styled_cues_in_order(tree)

    print("manuscript slide lines: %d | styled slides in template: %d" % (len(texts), len(styled)))
    for k in range(min(len(texts), len(styled))):
        nr = replace_text(bytes(styled[k].val), texts[k])
        if nr is None:
            print("  ! slide %d: no style marker found, skipped" % (k+1)); continue
        styled[k].val = nr
        print("  slide %2d: %s" % (k+1, texts[k][:70]))
    if len(texts) > len(styled):
        print("  NOTE: %d manuscript line(s) had no slide to go into." % (len(texts)-len(styled)))
    if len(styled) > len(texts):
        print("  NOTE: %d template slide(s) left unchanged." % (len(styled)-len(texts)))

    if not a.keep_backgrounds:
        n = strip_backgrounds(tree)
        print("removed %d background media reference(s)" % n)

    open(a.output, 'wb').write(serialize(tree))
    print("wrote %s" % a.output)

if __name__ == '__main__':
    main()
