#!/usr/bin/env python3
"""Worship slide generator engine (local fallback + reference for the web app).
Builds ProPresenter .pro files for Call to Worship, Confession & Assurance,
Scripture, and Sermon from Word docs, cloning template slides to fit content."""
import re, uuid, copy
from make_slides import parse, serialize, F, rtf_escape

# ---------- generic tree helpers ----------
def is_uuid(t):
    return len(t) == 36 and t[8] == '-' and t[13] == '-' and t[18] == '-' and t[23] == '-'

def clone_field(f):
    if f.wt == 2 and isinstance(f.val, list):
        return F(f.num, f.wt, [clone_field(g) for g in f.val])
    v = f.val
    return F(f.num, f.wt, bytes(v) if isinstance(v, (bytes, bytearray)) else v)

def remap_uuids(field):
    """Give every UUID in a cloned subtree a fresh value (consistently)."""
    mapping = {}
    def visit(fields):
        for f in fields:
            if f.wt == 2 and isinstance(f.val, (bytes, bytearray)):
                t = f.val.decode('latin1', 'ignore')
                if is_uuid(t):
                    mapping.setdefault(t, str(uuid.uuid4()).upper())
                    f.val = mapping[t].encode()
            elif f.wt == 2 and isinstance(f.val, list):
                visit(f.val)
    visit(field.val)
    return mapping

def field_bytes(f):
    """Raw bytes of a length-delimited field, even if the parser opportunistically
    decoded it as a sub-message (a UUID string can look like valid protobuf)."""
    if isinstance(f.val, (bytes, bytearray)):
        return bytes(f.val)
    if isinstance(f.val, list):
        return serialize(f.val)
    return b''

def cue_id(cue):
    for f in cue.val:
        if f.num == 1 and isinstance(f.val, list):
            for g in f.val:
                if g.num == 1 and g.wt == 2:
                    return field_bytes(g).decode('latin1')
    return None

def _all_rtf(field, out):
    if field.wt == 2 and isinstance(field.val, (bytes, bytearray)):
        if field.val[:6] == b'{\\rtf1':
            out.append(field)
    elif field.wt == 2 and isinstance(field.val, list):
        for g in field.val:
            _all_rtf(g, out)

def find_rtf(field):
    """Return the RTF block that holds visible text (has a \\cf2 colour run),
    falling back to the first RTF block if none is styled."""
    blocks = []
    _all_rtf(field, blocks)
    for b in blocks:
        if b'\\cf2' in b.val:
            return b
    return blocks[0] if blocks else None

def has_text_rtf(cue):
    blocks = []
    _all_rtf(cue, blocks)
    return any(b'\\cf2' in b.val for b in blocks)

def _holds_rtf_directly(msg):
    return any(h.num == 5 and h.wt == 2 and isinstance(h.val, (bytes, bytearray))
               and h.val[:6] == b'{\\rtf1' for h in msg)

def strip_text_elements(fields):
    """Remove the whole text-box element (its frame + text object) so a blank
    slide is truly empty. The element is the node whose direct child is the
    text object (the message that directly holds the RTF)."""
    keep = []
    for f in fields:
        if f.wt == 2 and isinstance(f.val, list):
            is_element = any(g.wt == 2 and isinstance(g.val, list) and _holds_rtf_directly(g.val)
                             for g in f.val)
            if is_element:
                continue                  # drop the entire element (box + text)
            strip_text_elements(f.val)
        keep.append(f)
    fields[:] = keep

def clear_caps(fields):
    """Remove ProPresenter's capitalization transform so slides render exactly as
    written. In Text.attributes (field 3) that means the base capitalization
    (field 2) AND every per-run custom_attributes override (field 13) that carries
    a capitalization (its own field 2). Per the schema, custom_attributes are
    nested INSIDE the Attributes message, not at the Text level."""
    is_text = any(f.num == 5 and f.wt == 2 and isinstance(f.val, (bytes, bytearray))
                  and f.val[:6] == b'{\\rtf1' for f in fields)
    if is_text:
        for f in fields:
            if f.num == 3 and f.wt == 2 and isinstance(f.val, list):   # Attributes
                attrs = []
                for g in f.val:
                    if g.num == 2 and g.wt == 0:
                        continue                                       # base capitalization
                    if g.num == 13 and g.wt == 2 and isinstance(g.val, list) \
                            and any(h.num == 2 for h in g.val):
                        continue                                       # a capitalization run
                    attrs.append(g)
                f.val = attrs
    for f in fields:
        if f.wt == 2 and isinstance(f.val, list):
            clear_caps(f.val)

# split an RTF blob into (prefix-up-to-text, suffix) so we can swap the visible text
_CTRL = re.compile(r'(?:\s|\\[a-zA-Z]+-?\d* ?)*')
def rtf_split(blob):
    t = blob.decode('latin1')
    i = t.rfind('\\cf2')
    if i < 0:
        return None
    j = i + 4
    m = _CTRL.match(t, j)          # consume trailing formatting controls
    text_start = m.end() if m else j
    return t[:text_start], '}'

def set_text(cue, newtext):
    leaf = find_rtf(cue)
    if leaf is None:
        return False
    parts = rtf_split(leaf.val)
    if parts is None:
        return False
    prefix, suffix = parts
    leaf.val = (prefix + rtf_escape(newtext) + suffix).encode('latin1')
    return True

def entry_uuid(e):
    """A cue-order entry is `2 { 1: cue_uuid }`; return that uuid or None."""
    if e.num != 2 or not isinstance(e.val, list):
        return None
    for h in e.val:
        if h.num == 1 and h.wt == 2:
            return field_bytes(h).decode('latin1')
    return None

def order_list(tree):
    """Return the field-12 message that holds the presentation's cue order."""
    best = None; best_n = -1
    ids = {cue_id(c) for c in tree if c.num == 13}
    for f in tree:
        if f.num == 12 and isinstance(f.val, list):
            n = sum(1 for e in f.val if entry_uuid(e) in ids)
            if n > best_n:
                best_n, best = n, f
    return best

def order_entry_for(ol, cid):
    for e in ol.val:
        if entry_uuid(e) == cid:
            return e
    return None

def make_order_entry(proto_entry, cid):
    e = clone_field(proto_entry)
    for h in e.val:
        if h.num == 1 and h.wt == 2:
            h.val = cid.encode()
    return e

# ---------- element builder ----------
def build_element(template_bytes, chunks, intro_hint="Join us", strip_bg=True, name=None,
                  leading_blank=False, blanks_before=None, blank_after_each=False):
    """Return .pro bytes: keep the template's intro slide, then one cloned
    content slide per chunk, in order. A leading blank and blanks before the
    chunk indices in `blanks_before` give operators a clean slide to click to."""
    blanks_before = blanks_before or set()
    tree = parse(template_bytes)
    if name:
        for f in tree:
            if f.num == 3 and f.wt == 2:
                f.val = name.encode('latin1'); break
    cues = [f for f in tree if f.num == 13]
    ol = order_list(tree)
    ordered_ids = [entry_uuid(e) for e in ol.val if entry_uuid(e)]
    by_id = {cue_id(c): c for c in cues}

    # classify intro vs content by presentation order
    intro_cue = None; content_proto = None
    for cid in ordered_ids:
        c = by_id.get(cid)
        if not c: continue
        leaf = find_rtf(c)
        txt = leaf.val.decode('latin1') if leaf else ''
        if intro_hint and intro_hint.lower() in txt.lower() and intro_cue is None:
            intro_cue = c
        elif content_proto is None and has_text_rtf(c):
            content_proto = c
    if content_proto is None:
        content_proto = next(c for c in cues if has_text_rtf(c))

    proto_entry = order_entry_for(ol, cue_id(content_proto))

    # build new cues
    new_cues = []
    header = ol.val[0]                       # arrangement header entry (field 1)
    new_order = [header]

    def make_blank():
        # Keep an empty text box (like ProPresenter's own blank slides), just no text.
        c = clone_field(content_proto); remap_uuids(c); set_text(c, "")
        return c

    def push(cue, entry=None):
        new_cues.append(cue)
        new_order.append(entry if entry is not None else make_order_entry(proto_entry, cue_id(cue)))

    if leading_blank:
        push(make_blank())
    if intro_cue is not None:
        push(intro_cue, order_entry_for(ol, cue_id(intro_cue)))
    for k, ch in enumerate(chunks):
        if k in blanks_before:
            push(make_blank())
        c = clone_field(content_proto); remap_uuids(c); set_text(c, ch)
        push(c)
        if blank_after_each:
            push(make_blank())
    ol.val = new_order

    for c in new_cues:            # render exactly as written (no forced caps)
        clear_caps(c.val)

    # splice cues back into the tree (order among field-13 is irrelevant)
    result = []; inserted = False
    for f in tree:
        if f.num == 13:
            if not inserted:
                result.extend(new_cues); inserted = True
        else:
            result.append(f)
    out = serialize(result)
    if strip_bg:
        from make_slides import strip_backgrounds
        t2 = parse(out); strip_backgrounds(t2); out = serialize(t2)
    return out
