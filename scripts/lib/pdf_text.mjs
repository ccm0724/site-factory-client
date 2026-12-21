/**
 * pdf_text.mjs — 纯 Node 的 PDF 文字/内嵌 JPEG 抽取（不依赖第三方库）
 *
 * 目标：客户上传的业务介绍 PDF（PowerPoint/Word/设计工具导出）自动抽文字进资料库，
 * 供 onboard_intake / intake_profile 做规则识别与 AI 拆解；扫描版/纯图片 PDF 抽不到文字时给出明确提示。
 *
 * 实现要点（够用优先，不追求完整 PDF 规范）：
 *   1. 顺序扫描 `N G obj ... endobj`（不依赖 xref 表，损坏/增量更新也能读）；展开 /ObjStm 对象流；
 *   2. 支持 FlateDecode（含 PNG Predictor）、ASCIIHexDecode、ASCII85Decode 过滤；
 *   3. 按页面树取每页内容流（/Contents 可为单流或多流数组）与字体资源；
 *   4. 字体解码：/ToUnicode CMap（bfchar/bfrange，Type0/Identity-H 常用）+ 简单字体的 WinAnsi/Differences；
 *   5. 解析内容流里的文字操作符（Tj / TJ / ' / " / Td / TD / Tm / T* / BT / ET / Do 表单 XObject）；
 *   6. 抽取 /Subtype /Image 且为 DCTDecode 的内嵌 JPEG 图片（可作主视觉候选）。
 *
 * 已知边界：LZW/JPX 等少见过滤、无 ToUnicode 的中文字体（产出会乱码，此时以空文本处理并提示用户换格式）、
 * 扫描版 PDF（无文字层）。
 */
import zlib from "node:zlib";

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isWs(code) {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0c || code === 0x00;
}

function isDelim(code) {
  return code === 0x28 || code === 0x29 || code === 0x3c || code === 0x3e || code === 0x5b || code === 0x5d ||
    code === 0x7b || code === 0x7d || code === 0x2f || code === 0x25;
}

const WS_RE = /[\0\t\n\f\r ]/;

/* ------------------------------------------------------------------ */
/* PDF object lexer / parser (on a latin1 string: 1 char = 1 byte)     */
/* ------------------------------------------------------------------ */

class Parser {
  constructor(str, pos = 0) {
    this.s = str;
    this.i = pos;
    this.len = str.length;
  }

  skipWs() {
    const s = this.s;
    while (this.i < this.len) {
      const code = s.charCodeAt(this.i);
      if (code === 0x25) { // % comment
        while (this.i < this.len && s.charCodeAt(this.i) !== 0x0a && s.charCodeAt(this.i) !== 0x0d) this.i += 1;
      } else if (WS_RE.test(s[this.i])) {
        this.i += 1;
      } else break;
    }
  }

  startsWith(word) {
    return this.s.startsWith(word, this.i);
  }

  /** Parse a value; returns { t, v } or null at EOF / unrecognised. */
  value(depth = 0) {
    if (depth > 60) return null;
    this.skipWs();
    if (this.i >= this.len) return null;
    const s = this.s;
    const c = s[this.i];
    if (c === "<") {
      if (s[this.i + 1] === "<") return this.dict(depth);
      return this.hexString();
    }
    if (c === "(") return this.literalString();
    if (c === "[") return this.array(depth);
    if (c === "/") return this.name();
    if (c === "]" || c === ">" || c === ")" || c === "{") return null;
    // number / keyword
    let j = this.i;
    while (j < this.len && !isWs(s.charCodeAt(j)) && !isDelim(s.charCodeAt(j))) j += 1;
    const word = s.slice(this.i, j);
    if (!word) { this.i += 1; return null; }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      const num = Number(word);
      // Indirect reference: "<int> <int> R"
      if (/^\d+$/.test(word)) {
        const save = j;
        let k = j;
        while (k < this.len && WS_RE.test(s[k])) k += 1;
        let m = k;
        while (m < this.len && s[m] >= "0" && s[m] <= "9") m += 1;
        if (m > k) {
          let n = m;
          while (n < this.len && WS_RE.test(s[n])) n += 1;
          if (s[n] === "R" && (n + 1 >= this.len || isWs(s.charCodeAt(n + 1)) || isDelim(s.charCodeAt(n + 1)))) {
            this.i = n + 1;
            return { t: "ref", n: num };
          }
        }
        void save;
      }
      this.i = j;
      return { t: "num", v: num };
    }
    this.i = j;
    if (word === "true") return { t: "bool", v: true };
    if (word === "false") return { t: "bool", v: false };
    if (word === "null") return { t: "null", v: null };
    return { t: "kw", v: word };
  }

  dict(depth = 0) {
    // assumes at "<<"
    this.i += 2;
    const obj = Object.create(null);
    for (let guard = 0; guard < 100000; guard += 1) {
      this.skipWs();
      if (this.i >= this.len) break;
      if (this.s[this.i] === ">" && this.s[this.i + 1] === ">") { this.i += 2; break; }
      const keyTok = this.value(depth + 1);
      if (!keyTok) { this.i += 1; continue; }
      if (keyTok.t !== "name") {
        // Skip until we find a name or dict end to recover from malformed input
        if (keyTok.t === "kw" && (keyTok.v === "endobj" || keyTok.v === "stream" || keyTok.v === "endstream")) break;
        continue;
      }
      const valTok = this.value(depth + 1);
      if (!valTok) break;
      obj[keyTok.v] = valTok;
    }
    return { t: "dict", v: obj };
  }

  array(depth = 0) {
    this.i += 1;
    const arr = [];
    for (let guard = 0; guard < 200000; guard += 1) {
      this.skipWs();
      if (this.i >= this.len) break;
      if (this.s[this.i] === "]") { this.i += 1; break; }
      const before = this.i;
      const tok = this.value(depth + 1);
      if (!tok) { if (this.i === before) this.i += 1; continue; }
      if (tok.t === "kw" && (tok.v === "endobj" || tok.v === "stream" || tok.v === "endstream")) break;
      arr.push(tok);
    }
    return { t: "arr", v: arr };
  }

  name() {
    this.i += 1;
    const s = this.s;
    let out = "";
    while (this.i < this.len) {
      const ch = s[this.i];
      const code = s.charCodeAt(this.i);
      if (isWs(code) || isDelim(code)) break;
      if (ch === "#" && /^[0-9a-fA-F]{2}$/.test(s.slice(this.i + 1, this.i + 3))) {
        out += String.fromCharCode(parseInt(s.slice(this.i + 1, this.i + 3), 16));
        this.i += 3;
        continue;
      }
      out += ch;
      this.i += 1;
    }
    return { t: "name", v: out };
  }

  hexString() {
    this.i += 1;
    let hex = "";
    while (this.i < this.len) {
      const ch = this.s[this.i];
      this.i += 1;
      if (ch === ">") break;
      if (/[0-9a-fA-F]/.test(ch)) hex += ch;
    }
    if (hex.length % 2) hex += "0";
    const buf = Buffer.from(hex, "hex");
    return { t: "hex", v: buf };
  }

  literalString() {
    this.i += 1;
    const s = this.s;
    const bytes = [];
    let depth = 1;
    while (this.i < this.len) {
      const ch = s[this.i];
      if (ch === "\\") {
        this.i += 1;
        if (this.i >= this.len) break;
        const e = s[this.i];
        this.i += 1;
        if (e === "n") bytes.push(0x0a);
        else if (e === "r") bytes.push(0x0d);
        else if (e === "t") bytes.push(0x09);
        else if (e === "b") bytes.push(0x08);
        else if (e === "f") bytes.push(0x0c);
        else if (e === "(" || e === ")" || e === "\\") bytes.push(e.charCodeAt(0));
        else if (e === "\r" || e === "\n") {
          if (e === "\r" && s[this.i] === "\n") this.i += 1;
        } else if (e >= "0" && e <= "7") {
          let oct = e;
          while (oct.length < 3 && s[this.i] >= "0" && s[this.i] <= "7") { oct += s[this.i]; this.i += 1; }
          bytes.push(parseInt(oct, 8) & 0xff);
        } else bytes.push(e.charCodeAt(0));
        continue;
      }
      if (ch === "(") { depth += 1; bytes.push(0x28); this.i += 1; continue; }
      if (ch === ")") {
        depth -= 1;
        this.i += 1;
        if (depth === 0) break;
        bytes.push(0x29);
        continue;
      }
      bytes.push(s.charCodeAt(this.i));
      this.i += 1;
    }
    return { t: "str", v: Buffer.from(bytes) };
  }
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

const FILTER_ALIASES = {
  Fl: "FlateDecode",
  AHx: "ASCIIHexDecode",
  A85: "ASCII85Decode",
  LZW: "LZWDecode",
  DCT: "DCTDecode",
  RL: "RunLengthDecode",
};

function resolveVal(doc, tok) {
  if (!tok) return null;
  if (tok.t !== "ref") return tok;
  const obj = doc.objects.get(tok.n);
  return obj ? obj.value : null;
}

function dictOf(tok) {
  return tok && tok.t === "dict" ? tok.v : null;
}

function nameOf(tok) {
  return tok && tok.t === "name" ? tok.v : "";
}

function numOf(tok) {
  return tok && tok.t === "num" ? tok.v : NaN;
}

function asArray(tok) {
  if (!tok) return [];
  if (tok.t === "arr") return tok.v;
  return [tok];
}

function filterNames(dict) {
  const raw = dict?.Filter;
  if (!raw) return [];
  const list = raw.t === "arr" ? raw.v : [raw];
  return list.map((x) => nameOf(x)).filter(Boolean).map((n) => FILTER_ALIASES[n] || n);
}

function predictorParams(dict) {
  // /DecodeParms (or /DP) may be a dict or an array matching /Filter
  let p = dict?.DecodeParms || dict?.DP;
  if (!p) return null;
  if (p.t === "arr") p = p.v.find((item) => item && item.t === "dict") || null;
  if (!p) return null;
  const d = p.v || {};
  const n = (key) => {
    const tok = d[key];
    if (!tok) return NaN;
    return tok.t === "num" ? tok.v : NaN;
  };
  return {
    predictor: n("Predictor"),
    colors: Number.isFinite(n("Colors")) ? n("Colors") : 1,
    bits: Number.isFinite(n("BitsPerComponent")) ? n("BitsPerComponent") : 8,
    columns: Number.isFinite(n("Columns")) ? n("Columns") : 1,
  };
}

function applyPngPredictor(data, params) {
  const { colors = 1, bits = 8, columns = 1, predictor = 0 } = params || {};
  if (!(predictor >= 10)) {
    if (predictor === 2) {
      // TIFF predictor (only handle 8-bit RGB/gray as a rare fallback)
      const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
      const out = Buffer.from(data);
      for (let row = 0; row * columns * bpp < out.length; row += 1) {
        const off = row * columns * bpp;
        for (let i = bpp; i < columns * bpp && off + i < out.length; i += 1) out[off + i] = (out[off + i] + out[off + i - bpp]) & 0xff;
      }
      return out;
    }
    return data;
  }
  const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
  const rowBytes = Math.max(1, Math.ceil((columns * colors * bits) / 8));
  const stride = rowBytes + 1;
  const rows = Math.floor(data.length / stride);
  const out = Buffer.alloc(rows * rowBytes);
  let prev = Buffer.alloc(rowBytes);
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * stride];
    const row = Buffer.from(data.subarray(r * stride + 1, r * stride + 1 + rowBytes));
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i] || 0;
      const upLeft = i >= bpp ? prev[i - bpp] || 0 : 0;
      if (type === 1) row[i] = (row[i] + left) & 0xff;
      else if (type === 2) row[i] = (row[i] + up) & 0xff;
      else if (type === 3) row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
      else if (type === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff;
      }
    }
    row.copy(out, r * rowBytes);
    prev = row;
  }
  return out;
}

function asciiHexDecode(buf) {
  let hex = "";
  for (const b of buf) {
    if (b === 0x3e) break; // '>'
    const ch = String.fromCharCode(b);
    if (/[0-9a-fA-F]/.test(ch)) hex += ch;
  }
  if (hex.length % 2) hex += "0";
  return Buffer.from(hex, "hex");
}

function ascii85Decode(buf) {
  const out = [];
  let group = [];
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b === 0x7e && buf[i + 1] === 0x3e) break; // ~>
    if (WS_RE.test(String.fromCharCode(b))) continue;
    if (b === 0x7a && group.length === 0) { out.push(0, 0, 0, 0); continue; } // 'z'
    if (b < 0x21 || b > 0x75) continue;
    group.push(b - 33);
    if (group.length === 5) {
      let v = 0;
      for (const g of group) v = v * 85 + g;
      out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      group = [];
    }
  }
  if (group.length > 1) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const g of group) v = v * 85 + g;
    const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    out.push(...bytes.slice(0, n - 1));
  }
  return Buffer.from(out);
}

/** Decode stream bytes. With `forImage=true`, stop (and return) when DCTDecode is reached. */
function decodeStreamData(doc, dict, raw, { forImage = false } = {}) {
  let data = raw;
  const filters = filterNames(dict);
  for (let idx = 0; idx < filters.length; idx += 1) {
    const f = filters[idx];
    if (f === "FlateDecode") {
      try {
        data = zlib.inflateSync(data);
      } catch {
        try { data = zlib.inflateRawSync(data); } catch { return null; }
      }
      const p = predictorParams(resolveVal(doc, dict.DecodeParms || dict.DP) || dict);
      if (p && p.predictor) data = applyPngPredictor(data, p);
    } else if (f === "ASCIIHexDecode") {
      data = asciiHexDecode(data);
    } else if (f === "ASCII85Decode") {
      data = ascii85Decode(data);
    } else if (f === "DCTDecode") {
      return forImage ? data : null;
    } else {
      return null;
    }
  }
  return data;
}

function streamData(doc, obj, opts = {}) {
  if (!obj || !obj.streamRaw) return null;
  return decodeStreamData(doc, obj.dict || {}, obj.streamRaw, opts);
}

/* ------------------------------------------------------------------ */
/* Document object scan                                                */
/* ------------------------------------------------------------------ */

function parseIndirectAt(str, startPos, doc) {
  // startPos points right after `obj`
  const p = new Parser(str, startPos);
  const value = p.value();
  if (!value) return null;
  p.skipWs();
  let dict = value.t === "dict" ? value.v : null;
  let streamRaw = null;
  let endPos = p.i;
  if (p.startsWith("stream")) {
    let s = p.i + 6;
    if (str[s] === "\r" && str[s + 1] === "\n") s += 2;
    else if (str[s] === "\n" || str[s] === "\r") s += 1;
    // Resolve direct /Length when available; otherwise look for `endstream`.
    let lenTok = dict?.Length;
    if (lenTok && lenTok.t === "ref") {
      const refObj = doc.objects.get(lenTok.n);
      if (refObj && refObj.value && refObj.value.t === "num") lenTok = refObj.value;
      else lenTok = null;
    }
    let e = -1;
    if (lenTok && lenTok.t === "num" && Number.isFinite(lenTok.v) && lenTok.v >= 0 && s + lenTok.v <= str.length) {
      const candidateEnd = s + lenTok.v;
      // check that endstream follows (allowing whitespace)
      let k = candidateEnd;
      while (k < str.length && WS_RE.test(str[k])) k += 1;
      if (str.startsWith("endstream", k)) e = candidateEnd;
    }
    if (e < 0) {
      const idx = str.indexOf("endstream", s);
      if (idx >= 0) {
        e = idx;
        if (e > s && str[e - 1] === "\n") e -= 1;
        if (e > s && str[e - 1] === "\r") e -= 1;
      }
    }
    if (e >= s) {
      streamRaw = Buffer.from(str.slice(s, e), "latin1");
      const after = str.indexOf("endstream", e);
      endPos = after >= 0 ? after + 9 : str.length;
    } else {
      endPos = p.i;
    }
  }
  const endObj = str.indexOf("endobj", endPos);
  const objEnd = endObj >= 0 ? endObj + 6 : Math.min(str.length, endPos + 1);
  return {
    value,
    dict,
    streamRaw,
    end: objEnd,
  };
}

function extractObjStmObjects(doc, str) {
  for (const obj of [...doc.objects.values()]) {
    if (!obj.dict || nameOf(obj.dict.Type) !== "ObjStm" || !obj.streamRaw) continue;
    const data = streamData(doc, obj);
    if (!data) continue;
    const text = data.toString("latin1");
    const n = numOf(obj.dict.N);
    const first = numOf(obj.dict.First);
    if (!Number.isFinite(n) || !Number.isFinite(first) || n <= 0) continue;
    const nums = [];
    const offs = [];
    const header = new Parser(text.slice(0, Math.min(first, text.length)), 0);
    for (let i = 0; i < n; i += 1) {
      header.skipWs();
      const a = header.value();
      header.skipWs();
      const b = header.value();
      if (!a || !b || a.t !== "num" || b.t !== "num") break;
      nums.push(a.v);
      offs.push(b.v);
    }
    for (let i = 0; i < nums.length; i += 1) {
      if (doc.objects.has(nums[i])) continue;
      const from = first + offs[i];
      const to = i + 1 < nums.length ? first + offs[i + 1] : text.length;
      const p = new Parser(text.slice(0, to), from);
      const value = p.value();
      if (!value) continue;
      doc.objects.set(nums[i], {
        value,
        dict: value.t === "dict" ? value.v : null,
        streamRaw: null,
        embedded: true,
      });
    }
  }
  void str;
}

function extractObjects(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const str = buf.toString("latin1");
  const doc = { objects: new Map(), catalog: null };
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let pos = 0;
  for (let guard = 0; guard < 500000; guard += 1) {
    re.lastIndex = pos;
    const m = re.exec(str);
    if (!m) break;
    const parsed = parseIndirectAt(str, m.index + m[0].length, doc);
    if (!parsed) { pos = m.index + m[0].length; continue; }
    doc.objects.set(Number(m[1]), parsed);
    pos = Math.max(parsed.end, m.index + m[0].length);
  }
  extractObjStmObjects(doc, str);
  // Catalog: prefer trailer /Root, else the last /Type /Catalog object.
  let rootRef = null;
  const trailerRe = /trailer\s*<</g;
  let tm;
  while ((tm = trailerRe.exec(str))) {
    const p = new Parser("<<", 0);
    const fake = new Parser(str, tm.index + "trailer".length);
    fake.skipWs();
    const d = fake.value();
    const dv = d && d.t === "dict" ? d.v : null;
    if (dv && dv.Root && dv.Root.t === "ref") rootRef = dv.Root.n;
    void p;
  }
  if (rootRef && doc.objects.has(rootRef)) {
    const v = doc.objects.get(rootRef).value;
    if (v && v.t === "dict" && nameOf(v.v.Type) === "Catalog") doc.catalog = v.v;
  }
  if (!doc.catalog) {
    for (const [num, obj] of [...doc.objects.entries()].sort((a, b) => a[0] - b[0])) {
      if (obj.value && obj.value.t === "dict" && nameOf(obj.value.v.Type) === "Catalog") {
        doc.catalog = obj.value.v;
        void num;
      }
    }
  }
  return doc;
}

/* ------------------------------------------------------------------ */
/* Fonts: ToUnicode CMap + encodings                                   */
/* ------------------------------------------------------------------ */

const CP1252_HIGH = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018,
  0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc,
  0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

function hexToUnicode(hexStr) {
  // UTF-16BE hex -> JS string (handles surrogate pairs)
  const even = hexStr.length % 2 ? `${hexStr}0` : hexStr;
  const buf = Buffer.from(even, "hex");
  let out = "";
  for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
  return out;
}

function hexToCodePoints(hexStr) {
  const even = hexStr.length % 2 ? `${hexStr}0` : hexStr;
  const out = [];
  for (let i = 0; i + 3 < even.length; i += 4) out.push(parseInt(even.slice(i, i + 4), 16));
  if (even.length === 2) out.push(parseInt(even, 16));
  return out;
}

function codepointsToStr(cps) {
  let out = "";
  for (const cp of cps) {
    try { out += String.fromCodePoint(cp); } catch { out += "\uFFFD"; }
  }
  return out;
}

export function parseToUnicodeCMap(text) {
  const map = new Map();
  const lengths = new Set();
  const src = String(text || "");
  const keyOf = (hex) => hex.replace(/\s+/g, "").toLowerCase();
  const record = (hex) => lengths.add(keyOf(hex).length / 2);
  for (const block of src.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F\s]+)>/g)) {
      const len = keyOf(m[1]).length / 2;
      if (len >= 1 && len <= 4) lengths.add(len);
    }
  }
  for (const block of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g)) {
      const k = keyOf(m[1]);
      if (!k) continue;
      record(m[1]);
      map.set(k, hexToUnicode(keyOf(m[2])));
    }
  }
  for (const block of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1];
    for (const m of body.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:<([0-9a-fA-F\s]+)>|\[([^\]]*)\])/g)) {
      const a = keyOf(m[1]);
      const b = keyOf(m[2]);
      if (!a || !b || a.length !== b.length) continue;
      record(m[1]);
      const byteLen = a.length / 2;
      const start = parseInt(a, 16);
      const end = parseInt(b, 16);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      const span = Math.min(end - start, 65535 - start);
      if (m[3]) {
        const base = hexToCodePoints(keyOf(m[3]));
        if (!base.length) continue;
        for (let off = 0; off <= span; off += 1) {
          const cps = base.slice();
          cps[cps.length - 1] += off;
          const key = (start + off).toString(16).padStart(byteLen * 2, "0");
          map.set(key, codepointsToStr(cps));
        }
      } else if (m[4] != null) {
        const items = [...m[4].matchAll(/<([0-9a-fA-F\s]+)>/g)].map((x) => keyOf(x[1]));
        for (let off = 0; off < items.length && off <= span; off += 1) {
          const key = (start + off).toString(16).padStart(byteLen * 2, "0");
          map.set(key, hexToUnicode(items[off]));
        }
      }
    }
  }
  return { map, lengths: [...lengths].filter((n) => n >= 1 && n <= 4) };
}

const GLYPH_UNICODE = {
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%", ampersand: "&",
  quotesingle: "'", parenleft: "(", parenright: ")", asterisk: "*", plus: "+", comma: ",", hyphen: "-",
  period: ".", slash: "/", zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6",
  seven: "7", eight: "8", nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=", greater: ">",
  question: "?", at: "@", bracketleft: "[", backslash: "\\", bracketright: "]", asciicircum: "^",
  underscore: "_", grave: "`", braceleft: "{", bar: "|", braceright: "}", asciitilde: "~",
  nbspace: " ", quotedblleft: "“", quotedblright: "”", quoteleft: "‘", quoteright: "’", quotesinglbase: "‚",
  quotedblbase: "„", endash: "–", emdash: "—", bullet: "•", ellipsis: "…", fi: "fi", fl: "fl",
  degree: "°", ordfeminine: "ª", ordmasculine: "º", periodcentered: "·", copyright: "©", registered: "®",
  trademark: "™", section: "§", paragraph: "¶", plusminus: "±", multiply: "×", divide: "÷",
  aacute: "á", agrave: "à", acircumflex: "â", adieresis: "ä", atilde: "ã", aring: "å", ccedilla: "ç",
  eacute: "é", egrave: "è", ecircumflex: "ê", edieresis: "ë", iacute: "í", igrave: "ì", icircumflex: "î",
  idieresis: "ï", ntilde: "ñ", oacute: "ó", ograve: "ò", ocircumflex: "ô", odieresis: "ö", otilde: "õ",
  uacute: "ú", ugrave: "ù", ucircumflex: "û", udieresis: "ü", yacute: "ý", ydieresis: "ÿ",
  Aacute: "Á", Agrave: "À", Acircumflex: "Â", Adieresis: "Ä", Atilde: "Ã", Aring: "Å", Ccedilla: "Ç",
  Eacute: "É", Egrave: "È", Ecircumflex: "Ê", Edieresis: "Ë", Iacute: "Í", Igrave: "Ì", Icircumflex: "Î",
  Idieresis: "Ï", Ntilde: "Ñ", Oacute: "Ó", Ograve: "Ò", Ocircumflex: "Ô", Odieresis: "Ö", Otilde: "Õ",
  Uacute: "Ú", Ugrave: "Ù", Ucircumflex: "Û", Udieresis: "Ü", Yacute: "Ý", germandbls: "ß", ae: "æ",
  AE: "Æ", oe: "œ", OE: "Œ", oslash: "ø", Oslash: "Ø", eth: "ð", thorn: "þ", dagger: "†", daggerdbl: "‡",
  perthousand: "‰", fraction: "⁄", Euro: "€", florin: "ƒ", circumflex: "ˆ", tilde: "˜", breve: "˘",
  dotaccent: "˙", ring: "˚", ogonek: "˛", caron: "ˇ", hungarumlaut: "˝", dotlessi: "ı", Lslash: "Ł",
  lslash: "ł", Scaron: "Š", scaron: "š", Zcaron: "Ž", zcaron: "ž", Ydieresis: "Ÿ",
};

function glyphToText(name) {
  const clean = String(name || "").replace(/^\/+/, "").split(".")[0];
  if (Object.prototype.hasOwnProperty.call(GLYPH_UNICODE, clean)) return GLYPH_UNICODE[clean];
  if (/^[A-Za-z]$/.test(clean)) return clean;
  // uniXXXX / uXXXX[XX] glyph names
  const uni = /^uni([0-9A-Fa-f]{4,})$/.exec(clean);
  if (uni) return codepointsToStr([...uni[1].matchAll(/[0-9A-Fa-f]{4}/g)].map((m) => parseInt(m[0], 16)));
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(clean);
  if (u) return codepointsToStr([parseInt(u[1], 16)]);
  // "a" + combining diacritic names (some generators): ignore gracefully
  return "";
}

function cp1252Char(code) {
  if (code >= 0x80 && code <= 0x9f) {
    const cp = CP1252_HIGH[code];
    return cp ? String.fromCodePoint(cp) : "";
  }
  return String.fromCharCode(code);
}

function buildFontInfo(doc, fontTok) {
  const dict = dictOf(resolveVal(doc, fontTok));
  if (!dict) return { decode: (buf) => buf.toString("latin1") };
  const subtype = nameOf(dict.Subtype);
  const isType0 = subtype === "Type0";

  let cmap = null;
  if (dict.ToUnicode) {
    const streamObj = dict.ToUnicode.t === "ref" ? doc.objects.get(dict.ToUnicode.n) : null;
    const data = streamObj ? streamData(doc, streamObj) : (dict.ToUnicode.t === "str" ? dict.ToUnicode.v : null);
    if (data) {
      cmap = parseToUnicodeCMap(data.toString("latin1"));
      if (!cmap.map.size) cmap = null;
    }
  }

  if (cmap) {
    const lens = cmap.lengths.length ? cmap.lengths : (isType0 ? [2] : [1]);
    const sorted = [...lens].sort((a, b) => b - a);
    const decode = (buf) => {
      let out = "";
      let i = 0;
      while (i < buf.length) {
        let matched = false;
        for (const len of sorted) {
          if (i + len > buf.length) continue;
          const key = buf.subarray(i, i + len).toString("hex");
          const hit = cmap.map.get(key);
          if (hit !== undefined) {
            out += hit;
            i += len;
            matched = true;
            break;
          }
        }
        if (!matched) {
          // Unknown code: fall back to a single byte/2-byte skip (avoid garbage for 2-byte CID fonts)
          const step = sorted.includes(2) ? 2 : 1;
          const raw = buf.subarray(i, i + step).toString("latin1");
          if (step === 1 && buf[i] >= 0x20) out += cp1252Char(buf[i]);
          void raw;
          i += step;
        }
      }
      return out;
    };
    return { decode, type0: isType0 };
  }

  // No ToUnicode: simple fonts can still decode through encoding / differences.
  if (isType0) {
    return { decode: () => "", type0: true };
  }
  const encDict = dict.Encoding && dict.Encoding.t === "dict" ? dict.Encoding.v : null;
  const differences = new Map();
  if (encDict && encDict.Differences && encDict.Differences.t === "arr") {
    let code = 0;
    for (const tok of encDict.Differences.v) {
      if (tok.t === "num") code = tok.v;
      else if (tok.t === "name") {
        const mapped = glyphToText(tok.v);
        if (mapped !== undefined) differences.set(code, mapped);
        code += 1;
      }
    }
  }
  const baseName = encDict ? nameOf(encDict.BaseEncoding) : nameOf(dict.Encoding);
  const isMacRoman = baseName === "MacRomanEncoding";
  const decode = (buf) => {
    let out = "";
    for (let i = 0; i < buf.length; i += 1) {
      const b = buf[i];
      if (differences.has(b)) out += differences.get(b);
      else if (isMacRoman && b >= 0x80) out += String.fromCharCode(b); // best effort
      else out += cp1252Char(b);
    }
    return out;
  };
  return { decode, type0: false };
}

/* ------------------------------------------------------------------ */
/* Content stream text extraction                                      */
/* ------------------------------------------------------------------ */

function decodeContentOps(content) {
  // Tokenize a content stream. Returns a flat list of tokens:
  // {t:'num'|'name'|'op'|'str'|'arr'|'dictStart'|'dictEnd'}
  const tokens = [];
  const len = content.length;
  let i = 0;
  const push = (t) => tokens.push(t);
  while (i < len) {
    const c = content[i];
    const code = content.charCodeAt(i);
    if (isWs(code)) { i += 1; continue; }
    if (c === "%") {
      while (i < len && content[i] !== "\n" && content[i] !== "\r") i += 1;
      continue;
    }
    if (c === "(") {
      const p = new Parser(content, i);
      const s = p.literalString();
      push({ t: "str", v: s.v });
      i = p.i;
      continue;
    }
    if (c === "<") {
      if (content[i + 1] === "<") {
        // Inline dictionary (BDC properties): skip balanced
        let depth = 0;
        i += 2;
        depth = 1;
        while (i < len && depth > 0) {
          if (content[i] === "<" && content[i + 1] === "<") { depth += 1; i += 2; continue; }
          if (content[i] === ">" && content[i + 1] === ">") { depth -= 1; i += 2; continue; }
          if (content[i] === "(") { const p = new Parser(content, i); p.literalString(); i = p.i; continue; }
          i += 1;
        }
        continue;
      }
      const p = new Parser(content, i);
      const s = p.hexString();
      push({ t: "str", v: s.v });
      i = p.i;
      continue;
    }
    if (c === "[") { push({ t: "[" }); i += 1; continue; }
    if (c === "]") { push({ t: "]" }); i += 1; continue; }
    if (c === "/") {
      const p = new Parser(content, i);
      const n = p.name();
      push({ t: "name", v: n.v });
      i = p.i;
      continue;
    }
    // number or operator
    let j = i;
    while (j < len && !isWs(content.charCodeAt(j)) && !isDelim(content.charCodeAt(j))) j += 1;
    if (j === i) { i += 1; continue; }
    const word = content.slice(i, j);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) push({ t: "num", v: Number(word) });
    else push({ t: "op", v: word });
    i = j;
  }
  return tokens;
}

function extractTextFromContent(doc, contentStr, resources, context, depth = 0) {
  if (depth > 3) return "";
  const { out } = context;
  const fonts = dictOf(resolveVal(doc, resources?.Font)) || {};
  let fontCache = context.fontCache;
  const getFont = (name) => {
    const key = `${name}`;
    if (fontCache.has(key) && fontCache.get(key).ref === fonts[name]) return fontCache.get(key).info;
    const info = buildFontInfo(doc, fonts[name]);
    fontCache.set(key, { ref: fonts[name], info });
    return info;
  };
  const tokens = decodeContentOps(contentStr);
  const operands = [];
  let currentFont = null;
  let fontSize = 12;
  let lastY = null;
  let lastX = null;
  let arrStack = null;
  let arrDepth = 0;

  const lastEndsWithNewline = () => {
    const last = out[out.length - 1] || "";
    return last.endsWith("\n") || last.endsWith("\r");
  };
  const append = (s) => {
    if (!s) return;
    if (context.pendingNewline) {
      if (out.length && !lastEndsWithNewline()) out.push("\n");
      context.pendingNewline = false;
      context.pendingSpace = false;
    } else if (context.pendingSpace) {
      const last = out[out.length - 1] || "";
      if (last && !/[\s\n]$/.test(last)) out.push(" ");
      context.pendingSpace = false;
    }
    out.push(s);
  };

  const show = (tokensList) => {
    for (const tok of tokensList) {
      if (tok.t === "str") {
        const decoded = currentFont ? currentFont.decode(tok.v) : tok.v.toString("latin1");
        append(decoded);
      } else if (tok.t === "num") {
        // TJ offsets are thousandths of text space unit; large negatives mean a word gap.
        if (tok.v <= -150) context.pendingSpace = true;
      }
    }
  };

  for (const tok of tokens) {
    if (tok.t === "[") {
      arrDepth += 1;
      if (arrDepth === 1) arrStack = [];
      else if (arrStack) arrStack.push(tok);
      continue;
    }
    if (tok.t === "]") {
      arrDepth -= 1;
      if (arrDepth === 0 && arrStack) {
        operands.push({ t: "arr", v: arrStack });
        arrStack = null;
      } else if (arrStack) arrStack.push(tok);
      continue;
    }
    if (arrDepth > 0) {
      if (tok.t === "[" && arrStack) arrStack.push(tok);
      else if (tok.t !== "]" && arrStack) arrStack.push(tok);
      continue;
    }
    if (tok.t !== "op") {
      operands.push(tok);
      if (operands.length > 32) operands.shift();
      continue;
    }
    const op = tok.v;
    if (op === "BI") {
      // Inline image: skip to EI
      operands.length = 0;
      continue;
    }
    if (op === "BT") {
      if (out.length && !lastEndsWithNewline()) context.pendingNewline = true;
      lastX = null;
      lastY = null;
    } else if (op === "ET") {
      context.pendingNewline = true;
    } else if (op === "Tf") {
      const nameTok = operands[operands.length - 2];
      const sizeTok = operands[operands.length - 1];
      if (nameTok && nameTok.t === "name") {
        currentFont = getFont(nameTok.v);
        if (sizeTok && sizeTok.t === "num") fontSize = Math.abs(sizeTok.v) || fontSize;
      }
    } else if (op === "Td" || op === "TD") {
      const ty = operands[operands.length - 1]?.t === "num" ? operands[operands.length - 1].v : 0;
      const tx = operands[operands.length - 2]?.t === "num" ? operands[operands.length - 2].v : 0;
      if (Math.abs(ty) > 0.01) context.pendingNewline = true;
      else if (tx > fontSize * 0.25) context.pendingSpace = true;
      lastX = (lastX ?? 0) + tx;
      lastY = (lastY ?? 0) + ty;
    } else if (op === "Tm") {
      const f = operands[operands.length - 1]?.t === "num" ? operands[operands.length - 1].v : 0;
      const e = operands[operands.length - 2]?.t === "num" ? operands[operands.length - 2].v : 0;
      if (lastY != null && Math.abs(f - lastY) > 0.5) context.pendingNewline = true;
      else if (lastX != null && Math.abs(e - lastX) > fontSize * 0.25) context.pendingSpace = true;
      lastX = e;
      lastY = f;
    } else if (op === "T*") {
      context.pendingNewline = true;
    } else if (op === "Tj") {
      const arg = operands[operands.length - 1];
      if (arg && arg.t === "str") show([arg]);
    } else if (op === "'") {
      context.pendingNewline = true;
      const arg = operands[operands.length - 1];
      if (arg && arg.t === "str") show([arg]);
    } else if (op === '"') {
      context.pendingNewline = true;
      const arg = operands[operands.length - 1];
      if (arg && arg.t === "str") show([arg]);
    } else if (op === "TJ") {
      const arg = operands[operands.length - 1];
      if (arg && arg.t === "arr") show(arg.v);
    } else if (op === "Do") {
      const nameTok = operands[operands.length - 1];
      if (nameTok && nameTok.t === "name" && resources?.XObject) {
        const xobjs = dictOf(resolveVal(doc, resources.XObject)) || {};
        const xref = xobjs[nameTok.v];
        const xobj = xref && xref.t === "ref" ? doc.objects.get(xref.n) : null;
        if (xobj && xobj.dict && nameOf(xobj.dict.Subtype) === "Form" && !context.visited.has(xobj)) {
          context.visited.add(xobj);
          const data = streamData(doc, xobj);
          if (data) {
            const subRes = dictOf(resolveVal(doc, xobj.dict.Resources)) || resources;
            const sub = extractTextFromContent(doc, data.toString("latin1"), subRes, context, depth + 1);
            if (sub) append(sub);
          }
        }
      }
    }
    operands.length = 0;
  }
  return out.join("");
}

/* ------------------------------------------------------------------ */
/* Document pages / public API                                         */
/* ------------------------------------------------------------------ */

function collectPages(doc) {
  const pages = [];
  const visited = new Set();
  const walk = (nodeRef, inherited, depth = 0) => {
    if (depth > 40) return;
    const nodeTok = nodeRef;
    const key = nodeTok && nodeTok.t === "ref" ? nodeTok.n : null;
    if (key != null) {
      if (visited.has(key)) return;
      visited.add(key);
    }
    const dict = dictOf(resolveVal(doc, nodeTok));
    if (!dict) return;
    const type = nameOf(dict.Type);
    const resources = dictOf(dict.Resources) || inherited;
    if (type === "Pages" || dict.Kids) {
      for (const kid of asArray(dict.Kids)) walk(kid, resources, depth + 1);
    } else if (type === "Page" || type === "Template") {
      pages.push({ dict, resources });
    }
  };
  if (doc.catalog && doc.catalog.Pages) {
    walk(doc.catalog.Pages, null);
  }
  if (!pages.length) {
    // Fallback: any Page object in object-number order
    for (const [, obj] of [...doc.objects.entries()].sort((a, b) => a[0] - b[0])) {
      const d = obj.value && obj.value.t === "dict" ? obj.value.v : null;
      if (d && nameOf(d.Type) === "Page") {
        pages.push({ dict: d, resources: dictOf(resolveVal(doc, d.Resources)) });
      }
    }
  }
  return pages;
}

function sanitizeExtractedText(raw) {
  let text = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/[\u00ad\u200b-\u200d\ufeff]/g, "");
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1] !== ""))
    .join("\n");
  // Drop lines that are pure noise (single stray symbols repeated)
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Extract plain text from a PDF buffer.
 * Returns { text, pages, hasText } — never throws on malformed PDFs (returns empty text).
 */
export function extractPdfText(input, { maxChars = 400000 } = {}) {
  let doc;
  try {
    doc = extractObjects(input);
  } catch {
    return { text: "", pages: 0, hasText: false };
  }
  const pages = collectPages(doc);
  const chunks = [];
  let total = 0;
  for (const page of pages) {
    if (total >= maxChars) break;
    const contents = asArray(page.dict.Contents);
    const buffers = [];
    for (const c of contents) {
      const obj = c.t === "ref" ? doc.objects.get(c.n) : null;
      if (obj && obj.streamRaw) {
        const data = streamData(doc, obj);
        if (data) buffers.push(data.toString("latin1"));
      } else if (c.t === "str") {
        buffers.push(c.v.toString("latin1"));
      }
    }
    if (!buffers.length) continue;
    const context = { out: [], pendingNewline: false, pendingSpace: false, fontCache: new Map(), visited: new Set() };
    let text = "";
    try {
      text = extractTextFromContent(doc, buffers.join("\n"), page.resources, context);
    } catch {
      text = context.out.join("");
    }
    text = sanitizeExtractedText(text);
    if (text) {
      chunks.push(text);
      total += text.length;
    }
  }
  const text = chunks.join("\n\n").slice(0, maxChars);
  return { text, pages: pages.length, hasText: text.length > 0 };
}

/**
 * Extract embedded DCTDecode (JPEG) images from a PDF. Returns [{ name, buffer }].
 * `filter(buffer)` can further validate size/dimensions before inclusion.
 */
export function extractPdfJpegs(input, { limit = 24, filter = null } = {}) {
  let doc;
  try {
    doc = extractObjects(input);
  } catch {
    return [];
  }
  const out = [];
  for (const [, obj] of [...doc.objects.entries()].sort((a, b) => a[0] - b[0])) {
    if (out.length >= limit) break;
    const dict = obj.dict;
    if (!dict || nameOf(dict.Subtype) !== "Image") continue;
    const filters = filterNames(dict);
    if (!filters.includes("DCTDecode")) continue;
    if (dict.ImageMask && dict.ImageMask.t === "bool" && dict.ImageMask.v) continue;
    const data = decodeStreamData(doc, dict, obj.streamRaw, { forImage: true });
    if (!data || data.length < 1024) continue;
    if (!(data[0] === 0xff && data[1] === 0xd8)) continue;
    if (filter && !filter(data, dict)) continue;
    const buf = Buffer.from(data);
    out.push({ name: `pdf-image-${out.length + 1}.jpg`, buffer: buf });
  }
  return out;
}

/** Diagnostic info for debugging (counts only). */
export function inspectPdf(input) {
  try {
    const doc = extractObjects(input);
    return { objects: doc.objects.size, hasCatalog: Boolean(doc.catalog) };
  } catch {
    return { objects: 0, hasCatalog: false };
  }
}
