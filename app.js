/* Worship Slides engine — client-side port of slidegen.py.
   Reads .docx, edits ProPresenter .pro protobuf, clones slides to fit content.
   Works in the browser (attaches to window.WS) and in Node (module.exports). */
(function (root) {
  "use strict";

  // ---------------- protobuf: round-trip-safe generic tree ----------------
  function readVarint(b, i) {
    let r = 0, s = 0, c;
    do { c = b[i++]; r += (c & 0x7f) * Math.pow(2, s); s += 7; } while (c & 0x80);
    return [r, i];
  }
  function writeVarint(n, out) {
    for (;;) { let c = n & 0x7f; n = Math.floor(n / 128); if (n) out.push(c | 0x80); else { out.push(c); return; } }
  }
  function F(num, wt, val) { return { num, wt, val }; }

  function parse(b) {
    const fields = []; let i = 0; const n = b.length;
    while (i < n) {
      let tag; [tag, i] = readVarint(b, i);
      const num = Math.floor(tag / 8), wt = tag & 7;
      if (wt === 0) { let v; [v, i] = readVarint(b, i); fields.push(F(num, wt, v)); }
      else if (wt === 1) { fields.push(F(num, wt, b.slice(i, i + 8))); i += 8; }
      else if (wt === 5) { fields.push(F(num, wt, b.slice(i, i + 4))); i += 4; }
      else if (wt === 2) {
        let ln; [ln, i] = readVarint(b, i);
        const raw = b.slice(i, i + ln); i += ln;
        if (i > n) throw new Error("overrun");
        const sub = tryParse(raw);
        fields.push(F(num, wt, sub !== null ? sub : raw));
      } else throw new Error("wire " + wt);
    }
    if (i !== n) throw new Error("trailing");
    return fields;
  }
  function tryParse(raw) {
    if (raw.length === 0) return null;
    try { const f = parse(raw); if (bytesEqual(serialize(f), raw)) return f; } catch (e) {}
    return null;
  }
  function serialize(fields) {
    const out = [];
    for (const f of fields) {
      writeVarint(f.num * 8 + f.wt, out);
      if (f.wt === 0) writeVarint(f.val, out);
      else if (f.wt === 1 || f.wt === 5) for (const x of f.val) out.push(x);
      else if (f.wt === 2) {
        const raw = Array.isArray(f.val) ? serialize(f.val) : f.val;
        writeVarint(raw.length, out);
        for (const x of raw) out.push(x);
      }
    }
    return Uint8Array.from(out);
  }
  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // ---------------- latin1 / cp1252 / RTF ----------------
  function toLatin1(str) { const a = new Uint8Array(str.length); for (let i = 0; i < str.length; i++) a[i] = str.charCodeAt(i) & 0xff; return a; }
  function fromLatin1(b) { let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; }
  function startsWithRtf(b) { // b is Uint8Array: {\rtf1
    const m = [0x7b, 0x5c, 0x72, 0x74, 0x66, 0x31];
    if (b.length < 6) return false;
    for (let i = 0; i < 6; i++) if (b[i] !== m[i]) return false;
    return true;
  }
  function containsCf2(b) { // search for \cf2
    const m = [0x5c, 0x63, 0x66, 0x32];
    outer: for (let i = 0; i + 4 <= b.length; i++) { for (let j = 0; j < 4; j++) if (b[i + j] !== m[j]) continue outer; return true; }
    return false;
  }
  // Windows-1252 punctuation that isn't plain Latin-1
  const CP1252 = { 0x20ac:0x80,0x201a:0x82,0x0192:0x83,0x201e:0x84,0x2026:0x85,0x2020:0x86,0x2021:0x87,
    0x02c6:0x88,0x2030:0x89,0x0160:0x8a,0x2039:0x8b,0x0152:0x8c,0x017d:0x8e,0x2018:0x91,0x2019:0x92,
    0x201c:0x93,0x201d:0x94,0x2022:0x95,0x2013:0x96,0x2014:0x97,0x02dc:0x98,0x2122:0x99,0x0161:0x9a,
    0x203a:0x9b,0x0153:0x9c,0x017e:0x9e,0x0178:0x9f };
  function rtfEscape(s) {
    let o = "";
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (ch === "\\" || ch === "{" || ch === "}") o += "\\" + ch;
      else if (ch === "\n") o += "\\line ";
      else if (cp < 128) o += ch;
      else {
        let byte = null;
        if (cp >= 0xa0 && cp <= 0xff) byte = cp;
        else if (CP1252[cp] != null) byte = CP1252[cp];
        if (byte == null) o += "?";
        else o += "\\'" + byte.toString(16).padStart(2, "0");
      }
    }
    return o;
  }
  const CTRL = /(?:\s|\\[a-zA-Z]+-?\d* ?)*/y;
  function rtfSplit(blob) {
    const t = fromLatin1(blob);
    const i = t.lastIndexOf("\\cf2");
    if (i < 0) return null;
    let j = i + 4;
    CTRL.lastIndex = j;
    const m = CTRL.exec(t);
    const textStart = m ? CTRL.lastIndex : j;
    return [t.slice(0, textStart), "}"];
  }

  // ---------------- tree helpers ----------------
  const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
  function isBytes(v) { return v instanceof Uint8Array; }
  function cloneField(f) {
    if (f.wt === 2 && Array.isArray(f.val)) return F(f.num, f.wt, f.val.map(cloneField));
    return F(f.num, f.wt, isBytes(f.val) ? f.val.slice() : f.val);
  }
  function newUuid() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID().toUpperCase();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0, v = c === "x" ? r : (r & 0x3 | 0x8); return v.toString(16);
    }).toUpperCase();
  }
  function remapUuids(field) {
    const map = {};
    (function visit(fields) {
      for (const f of fields) {
        if (f.wt === 2 && isBytes(f.val)) {
          const t = fromLatin1(f.val);
          if (UUID_RE.test(t)) { if (!map[t]) map[t] = newUuid(); f.val = toLatin1(map[t]); }
        } else if (f.wt === 2 && Array.isArray(f.val)) visit(f.val);
      }
    })(field.val);
    return map;
  }
  function fieldBytes(f) {
    // Raw bytes even if the parser decoded a scalar as a sub-message (UUID strings
    // can look like valid protobuf).
    if (isBytes(f.val)) return f.val;
    if (Array.isArray(f.val)) return serialize(f.val);
    return new Uint8Array(0);
  }
  function cueId(cue) {
    for (const f of cue.val) if (f.num === 1 && Array.isArray(f.val))
      for (const g of f.val) if (g.num === 1 && g.wt === 2) return fromLatin1(fieldBytes(g));
    return null;
  }
  function allRtf(field, out) {
    if (field.wt === 2 && isBytes(field.val)) { if (startsWithRtf(field.val)) out.push(field); }
    else if (field.wt === 2 && Array.isArray(field.val)) for (const g of field.val) allRtf(g, out);
  }
  function findRtf(field) {
    const b = []; allRtf(field, b);
    for (const x of b) if (containsCf2(x.val)) return x;
    return b.length ? b[0] : null;
  }
  function hasTextRtf(cue) { const b = []; allRtf(cue, b); return b.some(x => containsCf2(x.val)); }
  function holdsRtfDirectly(msg) {
    return msg.some(h => h.num === 5 && h.wt === 2 && isBytes(h.val) && startsWithRtf(h.val));
  }
  function stripTextElements(field) {
    // Remove the whole text-box element (frame + text object) so a blank slide
    // is truly empty. The element is the node whose direct child is the text object.
    if (!(field.wt === 2 && Array.isArray(field.val))) return;
    field.val = field.val.filter(f => {
      if (f.wt === 2 && Array.isArray(f.val) &&
          f.val.some(g => g.wt === 2 && Array.isArray(g.val) && holdsRtfDirectly(g.val)))
        return false;                      // drop the entire element
      stripTextElements(f);
      return true;
    });
  }
  function clearCaps(fields) {
    // Remove capitalization so text renders as written: the base capitalization
    // (Attributes field 2) and every per-run custom_attributes override (Attributes
    // field 13) that carries its own capitalization (field 2). custom_attributes are
    // nested inside the Attributes message (field 3 of Text), not at the Text level.
    const isText = fields.some(f => f.num === 5 && f.wt === 2 && isBytes(f.val) && startsWithRtf(f.val));
    if (isText) for (const f of fields) {
      if (f.num === 3 && f.wt === 2 && Array.isArray(f.val)) {
        f.val = f.val.filter(g => {
          if (g.num === 2 && g.wt === 0) return false;                       // base capitalization
          if (g.num === 13 && g.wt === 2 && Array.isArray(g.val) && g.val.some(h => h.num === 2))
            return false;                                                     // a capitalization run
          return true;
        });
      }
    }
    for (const f of fields) if (f.wt === 2 && Array.isArray(f.val)) clearCaps(f.val);
  }
  function setText(cue, text, bold) {
    const leaf = findRtf(cue); if (!leaf) return false;
    const parts = rtfSplit(leaf.val); if (!parts) return false;
    const body = (bold ? "\\b " : "") + rtfEscape(text);   // bold cues the congregation's response
    leaf.val = toLatin1(parts[0] + body + parts[1]);
    return true;
  }
  function entryUuid(e) {
    if (e.num !== 2 || !Array.isArray(e.val)) return null;
    for (const h of e.val) if (h.num === 1 && h.wt === 2) return fromLatin1(fieldBytes(h));
    return null;
  }
  function orderList(tree) {
    const ids = new Set(tree.filter(f => f.num === 13).map(cueId));
    let best = null, bestN = -1;
    for (const f of tree) if (f.num === 12 && Array.isArray(f.val)) {
      const n = f.val.filter(e => ids.has(entryUuid(e))).length;
      if (n > bestN) { bestN = n; best = f; }
    }
    return best;
  }
  function orderEntryFor(ol, cid) { for (const e of ol.val) if (entryUuid(e) === cid) return e; return null; }
  function makeOrderEntry(proto, cid) {
    const e = cloneField(proto);
    for (const h of e.val) if (h.num === 1 && h.wt === 2) h.val = toLatin1(cid);
    return e;
  }

  // ---------------- strip backgrounds (port of make_slides.strip_backgrounds) ----------------
  const MEDIA_EXT = [".mp4", ".mov", ".png", ".jpg", ".jpeg", ".m4v", ".heic"];
  function endsWithMedia(b) { const t = fromLatin1(b).toLowerCase(); return MEDIA_EXT.some(x => t.endsWith(x)); }
  function stripBackgrounds(tree) {
    let removed = 0;
    for (const f of tree) {              // clear the presentation-level background (field 8)
      if (f.num === 8 && f.wt === 2 && (Array.isArray(f.val) || f.val.length)) { f.val = new Uint8Array(0); removed++; }
    }
    for (const cue of tree) {
      if (cue.num !== 13 || !Array.isArray(cue.val)) continue;
      const nc = [];
      for (const f of cue.val) {
        if (f.num === 2 && f.wt === 2 && isBytes(f.val) && endsWithMedia(f.val)) { f.val = new Uint8Array(0); removed++; nc.push(f); continue; }
        if (f.num === 10 && Array.isArray(f.val)) {
          if (f.val.some(g => g.num === 20)) { removed++; continue; }   // media action
          f.val = f.val.filter(g => !(g.num === 3 && g.wt === 2));      // background reference
        }
        nc.push(f);
      }
      cue.val = nc;
    }
    return removed;
  }

  // ---------------- strip ALL text formatting (let ProPresenter's theme drive the look) ----------------
  const PLAIN_PREFIX = "{\\rtf1\\ansi\\ansicpg1252\\cocoartf2870\n\\cocoatextscaling0\\cocoaplatform0{\\fonttbl}\n" +
    "{\\colortbl;\\red255\\green255\\blue255;\\red255\\green255\\blue255;}\n{\\*\\expandedcolortbl;;\\cssrgb\\c100000\\c100000\\c100000;}\n" +
    "\\pard\\pardirnatural\\qc\\partightenfactor0\n\\cf2 ";
  const PLAIN_EMPTY = "{\\rtf1\\ansi\\ansicpg1252\\cocoartf2870\n\\cocoatextscaling0\\cocoaplatform0{\\fonttbl}\n" +
    "{\\colortbl;\\red255\\green255\\blue255;}\n{\\*\\expandedcolortbl;;}\n}";
  function visibleRtfText(blob) { const p = rtfSplit(blob); if (!p) return ""; const s = fromLatin1(blob); return s.slice(p[0].length, -1); }
  function stripCue(fields, bold) {
    // Rewrite each text run to plain centered text (no font/size/caps/kerning)
    // AND empty the element's Attributes message, so no baked font, size, color,
    // capitalization, shadow, kerning or stroke survives. ProPresenter's theme /
    // template then controls the look entirely. (Emptying field 3 rather than
    // removing it keeps the message's structure intact; an empty Attributes means
    // "use defaults".) `bold` is re-applied intentionally for congregation
    // responses, so it survives the strip.
    const isText = fields.some(f => f.num === 5 && f.wt === 2 && isBytes(f.val) && startsWithRtf(f.val));
    if (isText) for (const f of fields) {
      if (f.num === 5 && f.wt === 2 && isBytes(f.val) && startsWithRtf(f.val)) {
        const t = visibleRtfText(f.val);
        f.val = toLatin1(t.trim() === "" ? PLAIN_EMPTY : PLAIN_PREFIX + (bold ? "\\b " : "") + t + "}");
      } else if (f.num === 3 && f.wt === 2 && Array.isArray(f.val)) {
        f.val = [];                                   // empty Attributes → all defaults
      }
    }
    for (const f of fields) if (f.wt === 2 && Array.isArray(f.val)) stripCue(f.val, bold);
  }
  function stripFormatting(fields) { stripCue(fields, false); }   // back-compat

  // ---------------- element builder ----------------
  function buildElement(templateBytes, chunks, introHint, name, leadingBlank, blanksBefore, blankAfterEach, stripFmt) {
    blanksBefore = blanksBefore || new Set();
    chunks = chunks.map(c => typeof c === "string" ? { text: c, bold: false } : c);
    const tree = parse(templateBytes);
    if (name) for (const f of tree) if (f.num === 3 && f.wt === 2) { f.val = toLatin1(name); break; }
    const cues = tree.filter(f => f.num === 13);
    const ol = orderList(tree);
    const orderedIds = ol.val.map(entryUuid).filter(Boolean);
    const byId = {}; for (const c of cues) byId[cueId(c)] = c;

    let introCue = null, proto = null;
    for (const cid of orderedIds) {
      const c = byId[cid]; if (!c) continue;
      const leaf = findRtf(c); const txt = leaf ? fromLatin1(leaf.val) : "";
      if (introHint && introCue === null && txt.toLowerCase().includes(introHint.toLowerCase())) introCue = c;
      else if (proto === null && hasTextRtf(c)) proto = c;
    }
    if (!proto) proto = cues.find(hasTextRtf);
    const protoEntry = orderEntryFor(ol, cueId(proto));

    const newCues = [], newOrder = [ol.val[0]], boldFlags = [];
    const makeBlank = () => { const c = cloneField(proto); remapUuids(c); setText(c, "", false); return c; };
    const push = (cue, entry, bold) => { newCues.push(cue); boldFlags.push(!!bold); newOrder.push(entry || makeOrderEntry(protoEntry, cueId(cue))); };
    if (leadingBlank) push(makeBlank(), null, false);
    if (introCue) push(introCue, orderEntryFor(ol, cueId(introCue)), false);
    chunks.forEach((ch, k) => {
      if (blanksBefore.has(k)) push(makeBlank(), null, false);
      const c = cloneField(proto); remapUuids(c); setText(c, ch.text, ch.bold); push(c, null, ch.bold);
      if (blankAfterEach) push(makeBlank(), null, false);
    });
    ol.val = newOrder;
    newCues.forEach((c, i) => { clearCaps(c.val); if (stripFmt) stripCue(c.val, boldFlags[i]); });

    const result = []; let inserted = false;
    for (const f of tree) {
      if (f.num === 13) { if (!inserted) { result.push(...newCues); inserted = true; } }
      else result.push(f);
    }
    let out = serialize(result);
    const t2 = parse(out); stripBackgrounds(t2); out = serialize(t2);
    return out;
  }

  // ---------------- docx -> paragraphs ----------------
  async function docxParagraphs(arrayBuffer, JSZipRef) {
    const zip = await JSZipRef.loadAsync(arrayBuffer);
    const xml = await zip.file("word/document.xml").async("string");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const paras = [];
    const pEls = doc.getElementsByTagNameNS(W, "p");
    for (const p of pEls) {
      let text = "";
      (function walk(node) {
        for (const ch of node.childNodes) {
          if (ch.nodeType !== 1) continue;
          const ln = ch.localName;
          if (ln === "t") text += ch.textContent;
          else if (ln === "br" || ln === "cr") text += "\n";
          else if (ln === "tab") text += "\t";
          else walk(ch);
        }
      })(p);
      const t = text.trim();
      if (t) paras.push(t);
    }
    return paras;
  }

  // ---------------- liturgy parsing + chunkers ----------------
  const HEADINGS = { "call to worship": "call_to_worship", "prayer of confession": "confession",
    "assurance of pardon": "assurance", "prayer of illumination": "illumination" };
  const SCRIPT_REF = /(psalm|psalms|lesson|\b[1-3]?\s?[A-Z][a-z]+\s+\d+:\d+)/i;
  const TRANSLATION = /\b(CEB|NIV|ESV|NRSV|KJV|NLT|MSG|NASB|RSV)\b/;
  function isScriptureHeading(t) {
    if (t.length > 60) return false;
    return SCRIPT_REF.test(t) && (TRANSLATION.test(t) || t.includes(":") || /lesson/i.test(t));
  }
  function parseLiturgy(paras) {
    const sections = {}, scriptures = [];
    let cur = null;
    for (const t of paras) {
      const low = t.toLowerCase().replace(/:$/, "");
      if (HEADINGS[low]) { const k = HEADINGS[low]; sections[k] = sections[k] || []; cur = sections[k]; continue; }
      if (isScriptureHeading(t)) { scriptures.push([t, []]); cur = scriptures[scriptures.length - 1][1]; continue; }
      if (cur) cur.push(t);
    }
    return { sections, scriptures };
  }
  function parseSermon(paras, clusterWords) {
    // Returns {texts, blanks}: a blank precedes a slide when >= clusterWords of
    // preaching separates it from the previous slide. clusterWords=0 disables.
    const re = /^\s*SLIDE\s*\d+\s*-\s*(.+)$/i;
    const texts = [], blanks = new Set(); let buf = 0;
    for (const t of paras) {
      const m = t.match(re);
      if (m) {
        if (texts.length && clusterWords && buf >= clusterWords) blanks.add(texts.length);
        texts.push(m[1].trim()); buf = 0;
      } else buf += t.split(/\s+/).filter(Boolean).length;
    }
    return { texts, blanks };
  }
  function sentencePack(text, maxlen) {
    const sents = (text.match(/[^.!?]*[.!?]+|\S[^.!?]*$/g) || []).map(s => s.trim()).filter(Boolean);
    const out = []; let cur = "";
    for (const s of sents) {
      if (cur && cur.length + 1 + s.length > maxlen) { out.push(cur); cur = s; }
      else cur = (cur + " " + s).trim();
    }
    if (cur) out.push(cur);
    return out;
  }
  function chunkProse(paras, maxlen) { const o = []; for (const p of (paras || [])) o.push(...sentencePack(p, maxlen)); return o; }

  // ---------------- responsive-reading roles (L: / P: / All:) ----------------
  // Normalize any role label a doc might use to a consistent L / P / All. Both
  // Advent readers (Reader One, Reader Two) collapse to L; the congregation
  // (People / Congregation) is P; everyone together (All / Together / Unison) is All.
  function normRole(s) {
    s = (s || "").trim().toLowerCase().replace(/[.:–-]+$/, "").trim();
    if (/^(all|together|unison|in unison|both)$/.test(s)) return "All";
    if (/^(people|congregation|cong|p)$/.test(s)) return "P";
    if (/^(leader|reader(\s+(one|two|1|2))?|l|one|two)$/.test(s)) return "L";
    return null;
  }
  const ROLE_LINE = /^\s*(Reader\s+(?:One|Two|1|2)|Leader|People|Congregation|Together|In Unison|Unison|All|Both|L|P)\s*[:.\u2013-]\s*(.*)$/i;
  // Split lines into [{role, text}] segments; a line with no label continues the
  // previous segment (so a response that wraps across lines stays one slide).
  function parseResponsive(lines) {
    const segs = [];
    for (const raw of (lines || [])) {
      const line = raw.trim(); if (!line) continue;
      const m = line.match(ROLE_LINE);
      if (m) segs.push({ role: normRole(m[1]), text: m[2].trim() });
      else if (segs.length) segs[segs.length - 1].text += " " + line;
      else segs.push({ role: null, text: line });
    }
    return segs.map(s => ({ role: s.role, text: s.text.trim() })).filter(s => s.text);
  }
  function hasRoles(segs) { return segs.some(s => s.role); }
  // Segments -> [{text, bold}]: label prefixes the first slide of a segment;
  // the congregation's part (P / All) is bold on every slide of that segment.
  function segChunks(segs, maxlen) {
    const out = [];
    for (const s of segs) {
      const bold = s.role === "P" || s.role === "All";
      const label = s.role ? s.role + ": " : "";
      sentencePack(s.text, maxlen).forEach((p, i) => out.push({ text: (i === 0 ? label : "") + p, bold }));
    }
    return out;
  }
  // Build responsive chunks from raw lines, falling back to plain prose when the
  // doc has no role labels at all.
  function liturgyChunks(lines, maxlen) {
    const segs = parseResponsive(lines);
    return hasRoles(segs) ? segChunks(segs, maxlen) : chunkProse(lines, maxlen);
  }

  function cleanRef(ref) { return ref.replace(/^\s*(nt|ot)\s+lesson\s*[-–:]*\s*/i, "").trim(); }

  // Parse pasted Bible-Gateway text into [{n, text}]. Robust to the reference
  // header, section headings and footnotes: it keeps the longest run of
  // consecutive verse numbers, so stray numbers (like "James 3") are ignored.
  function parseScripture(raw) {
    let text = raw.split(/\n\s*(?:Footnotes|Cross references)\b/i)[0]; // drop footnote tail
    text = text.replace(/\[[A-Za-z0-9]+\]/g, " ");                      // footnote markers [a]
    // A verse number is a standalone 1-3 digit run that STARTS a verse: preceded by
    // a sentence/line boundary and followed by the verse text (any non-digit that
    // isn't decimal/ref punctuation). We no longer restrict which character may begin
    // the verse, so verses opening with a curly quote, dash or ellipsis are detected.
    const BOUND = new Set([".", "?", "!", ":", ";", '"', "”", "’", "'", ")", "]", "\n", "—", "–", "»", "…"]);
    const re = /(?<!\d)(\d{1,3})(?!\d)/g;
    const cands = []; let m;
    while ((m = re.exec(text))) {
      const s = m.index, e = s + m[1].length;
      const after = text.slice(e).match(/^\s*(\S)/);
      if (!after) continue;
      if (/[.,:\d]/.test(after[1])) continue;        // 3.5 / 1,000 / 3:16 — not a verse marker
      let k = s - 1; while (k >= 0 && text[k] === " ") k--;   // preceding non-space char
      const boundary = k < 0 || BOUND.has(text[k]);
      cands.push({ n: parseInt(m[1], 10), s, e, boundary });
    }
    // Greedy ascending chain that tolerates small gaps (a missed marker or a
    // combined "17-18" verse) and skips stray in-text numbers (which decrease or
    // jump far). Far more robust than requiring a strictly consecutive run: one
    // undetected number no longer truncates every verse after it.
    function chainFrom(list, i) {
      const chain = [list[i]]; let last = list[i].n;
      for (let j = i + 1; j < list.length; j++) {
        const n = list[j].n;
        if (n > last && n <= last + 3) { chain.push(list[j]); last = n; }
      }
      return chain;
    }
    function bestChain(list) {
      let best = [];
      for (let i = 0; i < list.length; i++) { const c = chainFrom(list, i); if (c.length > best.length) best = c; }
      return best;
    }
    let best = bestChain(cands.filter(c => c.boundary));
    if (best.length < 2) best = bestChain(cands);                      // fallback if no punctuation
    const verses = [];
    for (let i = 0; i < best.length; i++) {
      const start = best[i].e, end = i + 1 < best.length ? best[i + 1].s : text.length;
      const t = text.slice(start, end).replace(/\s+/g, " ").trim();
      if (t) verses.push({ n: best[i].n, text: t });
    }
    return verses;
  }

  // Build a scripture .pro from pasted text: one verse per slide, verse number
  // prefixed, with a leading blank.
  function buildScripture(templateBytes, rawText, name, stripFmt) {
    const verses = parseScripture(rawText);
    const slides = verses.map(v => v.n + " " + v.text);
    return { bytes: buildElement(templateBytes, slides, null, name || "Scripture Reading", true, null, false, stripFmt), count: slides.length };
  }

  // ---------------- Advent candle readings ----------------
  const MONTHS = "january|february|march|april|may|june|july|august|september|october|november|december";
  const ADVENT_DATE = new RegExp("\\b(" + MONTHS + ")\\s+\\d{1,2}(st|nd|rd|th)?,?\\s*\\d{4}", "i");
  const ADVENT_ROLE = /^\s*(Reader One|Reader Two|Reader 1|Reader 2|Congregation|Leader|People|All)\s*:/i;
  // Split a season doc into [{label, parts:[{role,text}]}], one entry per dated Sunday.
  function parseAdvent(paras) {
    const weeks = []; let cur = null;
    for (const t of paras) {
      if (ADVENT_DATE.test(t) && !ADVENT_ROLE.test(t) && t.length < 90) {
        weeks.push({ label: t, parts: [] }); cur = weeks[weeks.length - 1]; continue;
      }
      if (!cur) continue;
      const m = t.match(ADVENT_ROLE);
      if (m) cur.parts.push({ role: m[1].trim(), text: t.slice(m[0].length).trim() });
      else if (cur.parts.length) cur.parts[cur.parts.length - 1].text += " " + t;  // continuation line
    }
    return weeks.filter(w => w.parts.length);
  }
  function buildAdvent(templateBytes, week, name, stripFmt) {
    const segs = week.parts.map(part => ({
      role: normRole(part.role),
      // drop the "(Light the N candle…)" stage direction — it's for the reader, not the screen
      text: part.text.replace(/^\s*\([^)]*\b(candle|light)\b[^)]*\)\s*/i, "").trim()
    })).filter(s => s.text);
    const chunks = segChunks(segs, 220);
    return { bytes: buildElement(templateBytes, chunks, null, name || "Advent Reading", true, null, false, stripFmt), count: chunks.length };
  }

  // Build every element from parsed docs. opts: {prayerMax, ctwMax}
  function generateAll(liturgyParas, sermonParas, templates, opts) {
    opts = opts || {};
    const prayerMax = opts.prayerMax || 200;
    const lead = opts.leadingBlank !== false;               // leading blank on by default
    const strip = opts.stripFormatting === true;
    const clusterWords = opts.clusterWords != null ? opts.clusterWords : 150;
    const { sections, scriptures } = parseLiturgy(liturgyParas);
    const files = [];
    // File names must match the Planning Center item names exactly for sync.
    const ctw = sections.call_to_worship || [];
    if (ctw.length) files.push({ name: "Call To Worship.pro",
      bytes: buildElement(templates.confession, liturgyChunks(ctw, prayerMax), null, "Call To Worship", lead, null, false, strip) });
    const confLines = sections.confession || [];
    if (confLines.length) files.push({ name: "Prayer of Confession.pro",
      bytes: buildElement(templates.confession, liturgyChunks(confLines, prayerMax), "Join us", "Prayer of Confession", lead, null, false, strip) });
    const assurLines = sections.assurance || [];
    if (assurLines.length) files.push({ name: "Assurance of Pardon.pro",
      bytes: buildElement(templates.confession, liturgyChunks(assurLines, prayerMax), null, "Assurance of Pardon", lead, null, false, strip) });
    if (sermonParas && sermonParas.length) {
      const afterEach = opts.blankAfterEach === true;
      const { texts, blanks } = parseSermon(sermonParas, afterEach ? 0 : clusterWords);
      if (texts.length) files.push({ name: "Sermon.pro",
        bytes: buildElement(templates.sermon, texts, null, "Sermon", lead, blanks, afterEach, strip) });
    }
    if (opts.adventWeek) {
      const a = buildAdvent(templates.confession, opts.adventWeek, "Advent Reading", strip);
      if (a.count) files.push({ name: "Advent Reading.pro", bytes: a.bytes });
    }
    const nt = scriptures.find(s => /lesson/i.test(s[0]));
    const scriptureRef = nt ? cleanRef(nt[0]) : (scriptures.length ? cleanRef(scriptures[0][0]) : null);
    return { files, scriptureRef };
  }

  root.WS = { parse, serialize, buildElement, stripBackgrounds, stripFormatting, stripCue, docxParagraphs,
    parseLiturgy, parseSermon, generateAll, parseScripture, buildScripture, parseAdvent, buildAdvent,
    normRole, parseResponsive, segChunks, liturgyChunks,
    cueId, findRtf, orderList, entryUuid, rtfSplit, fromLatin1 };
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));

if (typeof module !== "undefined" && module.exports) module.exports = (typeof globalThis !== "undefined" ? globalThis : this).WS;
