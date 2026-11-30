/*
 * index-core.js
 * -------------
 * 本次作業的核心：三種建立倒排索引（inverted index）的方法，以及布林檢索。
 *
 *   Part 1  InvertedIndex   全部放在記憶體中的基本倒排索引（比較基準）
 *   Part 2  bsbi()          Blocked Sort-Based Indexing
 *   Part 3  spimi()         Single-Pass In-Memory Indexing
 *           kWayMerge       兩者共用的「多路合併」骨架（min-heap）
 *           DiskIndex       從磁碟讀回最終索引（字典常駐記憶體、postings 依位移讀取）
 *           布林檢索        intersect / union（兩個指標的線性合併）
 *
 * 文件來源 source 的介面：{ n, docID(i), terms(i) }，terms(i) 會做斷詞與前處理，
 * 兩種方法都呼叫同一個 source，前處理完全相同。
 *
 * 記憶體上限（budgetBytes）以「資料結構實際佔用的位元組」計算：
 *   BSBI ：每個 (termID, docID) pair 8 bytes（打包成一個 Float64）
 *          另有跨 block 共用的 term → termID 字典：詞長 + 8 bytes／詞
 *   SPIMI：每個字典項目 詞長 + 16 bytes；postings 為 Uint32Array，
 *          起始容量 2，滿了就加倍（容量 × 4 bytes）
 * 兩者都在記憶體達到上限時立刻把目前的 block 寫到磁碟（可能切在文件中間，
 * 合併時會把跨 block 重複的 docID 去掉）。
 *
 * 磁碟檔案格式（little-endian）：
 *   BSBI  block：[termID u32][df u32][docID u32 × df] …   依 termID 排序
 *   SPIMI block：[len u16][term UTF-8][df u32][docID u32 × df] … 依 term 排序
 *   最終索引（兩者相同）：
 *     <prefix>.postings  [docID u32 × df] …
 *     <prefix>.dict      [詞數 u32]，每個詞 [len u16][term][df u32][offset u32]，依 term 排序
 *
 * 純 JavaScript，網頁與 Node 共用。對外公開為 IndexCore。
 */
(function (global) {
  "use strict";
  const { ByteWriter, ByteReader, utf8Len } = global.Disk;

  const DOC_SPACE = 33554432;          // 2^25：pair = termID × 2^25 + docID（docID < 3,355 萬）
  const PAIR_BYTES = 8;
  const TERMID_ENTRY = 8;              // BSBI 的 term → termID 字典：每詞額外 8 bytes
  const SPIMI_ENTRY = 16;              // SPIMI 字典項目：詞長 + 16 bytes
  const SPIMI_INIT_CAP = 2;            // SPIMI postings 起始容量
  const IO_BUF = 16384;                // 讀寫緩衝區 16 KB
  const nowFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  // -------------------------------------------------------------------
  // 小工具：min-heap
  // -------------------------------------------------------------------
  class MinHeap {
    constructor(less) { this.a = []; this.less = less; }
    get size() { return this.a.length; }
    peek() { return this.a[0]; }
    push(x) {
      const a = this.a; a.push(x);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!this.less(a[i], a[p])) break;
        [a[i], a[p]] = [a[p], a[i]]; i = p;
      }
    }
    pop() {
      const a = this.a, top = a[0], last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < a.length && this.less(a[l], a[m])) m = l;
          if (r < a.length && this.less(a[r], a[m])) m = r;
          if (m === i) break;
          [a[i], a[m]] = [a[m], a[i]]; i = m;
        }
      }
      return top;
    }
  }

  // #region PART1
  // ===================================================================
  // Part 1：基本的倒排索引（全部在記憶體）
  //   Dictionary：term → { df, postings 的位置 }，查詢時先查字典
  //   Postings  ：每個 term 一串遞增的 docID
  // ===================================================================
  class InvertedIndex {
    constructor() { this.dict = new Map(); this.nDocs = 0; this.nTokens = 0; }
    static build(source) {
      const idx = new InvertedIndex();
      for (let i = 0; i < source.n; i++) {
        const docID = source.docID(i), ts = source.terms(i);
        idx.nTokens += ts.length;
        ts.forEach((t) => {
          let p = idx.dict.get(t);
          if (!p) { p = []; idx.dict.set(t, p); }
          if (p[p.length - 1] !== docID) p.push(docID);   // 同一文件只記一次
        });
        idx.nDocs++;
      }
      return idx;
    }
    vocabulary() { return Array.from(this.dict.keys()).sort(); }
    terms() { return this.vocabulary(); }
    df(t) { const p = this.dict.get(t); return p ? p.length : 0; }
    postings(t) { return this.dict.get(t) || []; }
    get nPostings() { let s = 0; this.dict.forEach((p) => { s += p.length; }); return s; }
  }
  // #endregion PART1

  // -------------------------------------------------------------------
  // 共用：寫出最終索引（postings 檔 + 依 term 排序的 dictionary 檔）
  // -------------------------------------------------------------------
  function writeDictionary(disk, prefix, entries, ioBuf) {
    entries.sort((a, b) => (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
    const w = new ByteWriter(disk, prefix + ".dict", ioBuf);
    w.u32(entries.length);
    entries.forEach((e) => { w.str(e.term); w.u32(e.df); w.u32(e.offset); });
    return w.close();
  }

  // -------------------------------------------------------------------
  // 共用：k 路合併。readRec(reader) 讀一筆 partial postings，key 是排序鍵。
  // 同一個 key 在多個 block 出現時，依 block 順序串接（block 依 docID 遞增，
  // 串接後仍然有序）；跨 block 的重複 docID（文件被切在兩個 block）去掉。
  // -------------------------------------------------------------------
  function kWayMerge(disk, blockFiles, readRec, less, nameOf, opts) {
    const ioBuf = opts.ioBuf || IO_BUF, prefix = opts.prefix;
    const readers = blockFiles.map((f) => new ByteReader(disk, f, ioBuf));
    const heap = new MinHeap((a, b) => (a.key === b.key ? a.b < b.b : less(a.key, b.key)));
    const advance = (b) => { if (!readers[b].eof()) { const r = readRec(readers[b]); r.b = b; heap.push(r); } };
    readers.forEach((_, b) => advance(b));
    const out = new ByteWriter(disk, prefix + ".postings", ioBuf);
    const entries = [];
    let crossDups = 0, nPostings = 0;
    let traced = null;
    while (heap.size) {
      const first = heap.pop(), group = [first];
      while (heap.size && heap.peek().key === first.key) group.push(heap.pop());
      const term = nameOf(first.key, first.b);
      const offset = out.offset;
      let df = 0, last = -1;
      group.forEach((g) => {
        for (let i = 0; i < g.docs.length; i++) {
          const d = g.docs[i];
          if (d === last && !opts.bugNoDedupe) { crossDups++; continue; }
          out.u32(d); last = d; df++;
        }
      });
      nPostings += df;
      entries.push({ term, df, offset });
      if (opts.traceTerm && term === opts.traceTerm) {
        traced = { term, parts: group.map((g) => ({ block: g.b + 1, df: g.docs.length, head: Array.from(g.docs.slice(0, 8)) })), df };
      }
      group.forEach((g) => advance(g.b));
      if (opts.probe && (entries.length & 4095) === 0) opts.probe();
    }
    const postingsBytes = out.close();
    const dictBytes = writeDictionary(disk, prefix, entries, ioBuf);
    let dictMem = 0;
    entries.forEach((e) => { dictMem += utf8Len(e.term) + 8; });
    return {
      nTerms: entries.length, nPostings, crossDups, postingsBytes, dictBytes,
      indexBytes: postingsBytes + dictBytes, fanIn: blockFiles.length,
      mergeMem: (blockFiles.length + 1) * ioBuf + dictMem, trace: traced,
    };
  }

  // #region BSBI
  // ===================================================================
  // Part 2：BSBI
  //   Step 1 依記憶體上限（或固定文件數）把文件切成 blocks
  //   Step 2 產生 (termID, docID) pairs；termID 由全域字典指派，所有 block 一致
  //   Step 3 依 termID、docID 排序（pair 打包成 termID × 2^25 + docID，數值排序即可）
  //   Step 4 排序後掃一遍：相同 termID 收成一串 postings（去掉同文件重複）→ 寫入磁碟
  //   Step 5 多路合併所有 block
  // ===================================================================
  function bsbi(source, opts) {
    opts = opts || {};
    const disk = opts.disk, P = opts.prefix || "bsbi", now = opts.now || nowFn;
    const budget = opts.budgetBytes || 0, perBlock = opts.docsPerBlock || 0, ioBuf = opts.ioBuf || IO_BUF;
    const cap = budget ? Math.max(1, Math.floor(budget / PAIR_BYTES)) : 0;
    let buf = new Float64Array(cap || 65536), n = 0;
    let termMap = new Map(), terms = [];
    const blockTerms = [];                         // 錯誤示範用：每個 block 自己的 termID → term
    let dictMem = 0, peakMem = 0, totalPairs = 0;
    const T = { tokenize: 0, pairs: 0, sort: 0, write: 0, merge: 0 };
    const blocks = [], timeline = [], memEvery = opts.memEvery || 0;
    const tt = opts.traceTerm;                       // 展示用：追蹤某一個詞走過每個步驟
    const tr = opts.trace ? { term: tt, winDoc: null, pairs: [], sorted: [], partial: [] } : null;
    let blockDocFrom = null, curDoc = null, blockDocs = 0;

    function flush() {
      if (!n) return;
      if (opts.probe) opts.probe();                                  // 量測用：block 滿的時候
      let t = now();
      const view = buf.subarray(0, n);
      if (opts.sortMode === "generic") {
        // 對照組：一般寫法，pairs 是 [termID, docID] 陣列，用比較函式排序
        const arr = new Array(n);
        for (let i = 0; i < n; i++) { const tid = Math.floor(view[i] / DOC_SPACE); arr[i] = [tid, view[i] - tid * DOC_SPACE]; }
        arr.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        for (let i = 0; i < n; i++) view[i] = arr[i][0] * DOC_SPACE + arr[i][1];
      } else view.sort();                                            // Step 3：數值排序 = 先 termID 再 docID
      T.sort += now() - t;
      const traceTid = tt === undefined ? undefined : termMap.get(tt);
      if (tr && blocks.length === 0 && traceTid !== undefined) {
        // 排序後追蹤詞的 pairs 連在一起：取它前後各 2 筆
        let s0 = 0;
        while (s0 < n && Math.floor(view[s0] / DOC_SPACE) < traceTid) s0++;
        let e0 = s0;
        while (e0 < n && Math.floor(view[e0] / DOC_SPACE) === traceTid) e0++;
        for (let i = Math.max(0, s0 - 2); i < Math.min(n, Math.min(e0, s0 + 10) + 2); i++) {
          const tid = Math.floor(view[i] / DOC_SPACE);
          tr.sorted.push([terms[tid], tid, view[i] - tid * DOC_SPACE, tid === traceTid]);
        }
        tr.sortedMore = Math.max(0, e0 - s0 - 10);
      }
      t = now();
      const file = `${P}.block${blocks.length + 1}`;
      const w = new ByteWriter(disk, file, ioBuf);
      let i = 0, nTermsB = 0, uniq = 0;
      let docsBuf = new Uint32Array(1024);
      let traceRaw = 0, traceDf = 0, prevRec = null, wantNext = false;
      while (i < n) {                                                // Step 4
        const tid = Math.floor(view[i] / DOC_SPACE);
        const iStart = i;
        const end = (tid + 1) * DOC_SPACE;
        let k = 0, last = -1;
        while (i < n && view[i] < end) {
          const d = view[i] - tid * DOC_SPACE;
          if (d !== last) {
            if (k === docsBuf.length) { const nb = new Uint32Array(k * 2); nb.set(docsBuf); docsBuf = nb; }
            docsBuf[k++] = d; last = d;
          }
          i++;
        }
        w.u32(tid); w.u32(k); w.u32s(docsBuf, 0, k);
        if (tid === traceTid) { traceRaw = i - iStart; traceDf = k; }
        if (tr && blocks.length === 0) {
          const rec = [terms[tid], tid, k, Array.from(docsBuf.slice(0, Math.min(10, k))), tid === traceTid, i - iStart];
          if (wantNext) { tr.partial.push(rec); wantNext = false; }
          if (tid === traceTid) { if (prevRec) tr.partial.push(prevRec); tr.partial.push(rec); wantNext = true; }
          prevRec = rec;
        }
        nTermsB++; uniq += k;
      }
      const bytes = w.close();
      T.write += now() - t;
      blocks.push({ file, docFrom: blockDocFrom, docTo: curDoc, pairs: n, uniquePairs: uniq, terms: nTermsB, bytes, traceRaw, traceDf });
      totalPairs += n;
      n = 0; blockDocFrom = null; blockDocs = 0;
      if (opts.bugLocalTermIds) { blockTerms.push(terms); termMap = new Map(); terms = []; }
    }

    for (let i = 0; i < source.n; i++) {
      let t = now();
      const ts = source.terms(i), docID = source.docID(i);           // Step 1：循序讀入文件
      T.tokenize += now() - t;
      if (perBlock && blockDocs >= perBlock) flush();
      if (tr && blocks.length === 0 && tr.winDoc === null && ts.includes(tt)) tr.winDoc = docID;
      t = now();
      for (let j = 0; j < ts.length; j++) {                          // Step 2
        if (budget && n === cap) flush();                            // 記憶體滿了：寫出目前的 block
        if (!budget && n === buf.length) { const nb = new Float64Array(buf.length * 2); nb.set(buf); buf = nb; }
        if (blockDocFrom === null) blockDocFrom = docID;
        const tok = ts[j];
        let id = termMap.get(tok);
        if (id === undefined) { id = terms.length; terms.push(tok); termMap.set(tok, id); dictMem += utf8Len(tok) + TERMID_ENTRY; }
        buf[n++] = id * DOC_SPACE + docID; curDoc = docID;
        if (tr && blocks.length === 0 && tr.winDoc === docID && tr.pairs.length < 16) tr.pairs.push([tok, id, docID, tok === tt]);
      }
      T.pairs += now() - t;
      curDoc = docID; blockDocs++;
      const mem = n * PAIR_BYTES + dictMem;
      if (mem > peakMem) peakMem = mem;
      if (memEvery && i % memEvery === 0) timeline.push([i + 1, n * PAIR_BYTES, dictMem]);
    }
    flush();
    if (opts.bugLocalTermIds) blockTerms.push(terms);
    const allocated = (budget ? cap : buf.length) * PAIR_BYTES;

    // Step 5：合併。最終字典的詞名由 termID 查回（全域字典）
    let t = now();
    const readRec = (r) => { const key = r.u32(), df = r.u32(); return { key, docs: r.u32s(df) }; };
    const nameOf = opts.bugLocalTermIds ? (tid, b) => blockTerms[b][tid] : (tid) => terms[tid];
    const merged = kWayMerge(disk, blocks.map((b) => b.file), readRec, (a, b) => a < b, nameOf,
      { prefix: P, ioBuf, traceTerm: opts.traceTerm, bugNoDedupe: opts.bugNoDedupe, probe: opts.probe });
    T.merge = now() - t;
    T.total = T.tokenize + T.pairs + T.sort + T.write + T.merge;

    const interBytes = blocks.reduce((s, b) => s + b.bytes, 0);
    if (!opts.keepBlocks) blocks.forEach((b) => disk.remove(b.file));
    const termIdDictMem = opts.bugLocalTermIds ? 0 : dictMem;
    return {
      method: "bsbi", prefix: P, time: T, blocks, nBlocks: blocks.length, interFiles: blocks.length, interBytes,
      totalPairs, vocab: merged.nTerms, merged, trace: tr, timeline,
      memory: {
        buildPeak: peakMem, allocated, termIdDict: termIdDictMem,
        mergePeak: merged.mergeMem + termIdDictMem,
        peak: Math.max(allocated + termIdDictMem, merged.mergeMem + termIdDictMem),
      },
    };
  }
  // #endregion BSBI

  // #region SPIMI
  // ===================================================================
  // Part 3：SPIMI
  //   Step 1 循序讀入文件
  //   Step 2 遇到 term：字典沒有 → 新增項目；已有 → 把 docID 加到 postings 尾端
  //          （尾端已經是同一篇文件就跳過）。postings 滿了就加倍。
  //   Step 3 記憶體用量達到上限 → 字典的詞排序後寫成 partial index，清空記憶體
  //   Step 4 多路合併所有 partial index
  //   不需要產生、也不需要排序 (termID, docID) pairs；也不需要全域的 termID。
  // ===================================================================
  function spimi(source, opts) {
    opts = opts || {};
    const disk = opts.disk, P = opts.prefix || "spimi", now = opts.now || nowFn;
    const budget = opts.budgetBytes || 0, perBlock = opts.docsPerBlock || 0, ioBuf = opts.ioBuf || IO_BUF;
    let dict = new Map(), mem = 0, peakMem = 0;
    const T = { tokenize: 0, insert: 0, sort: 0, write: 0, merge: 0 };
    const blocks = [], timeline = [], memEvery = opts.memEvery || 0;
    const tt = opts.traceTerm;
    const tr = opts.trace ? { term: tt, events: [], partial: [] } : null;
    let nEntriesTotal = 0, doublings = 0, dupSkips = 0, tokens = 0;
    let blockDocFrom = null, curDoc = null, blockDocs = 0, blockTokens = 0;

    function flush() {
      if (!dict.size) return;
      if (opts.probe) opts.probe();                                  // 量測用：block 滿的時候
      let t = now();
      const keys = Array.from(dict.keys()).sort();                   // 只排序「詞」，不排序 pairs
      T.sort += now() - t;
      t = now();
      const file = `${P}.block${blocks.length + 1}`;
      const w = new ByteWriter(disk, file, ioBuf);
      let postings = 0;
      for (let i = 0; i < keys.length; i++) {
        const e = dict.get(keys[i]);
        w.str(keys[i]); w.u32(e.n); w.u32s(e.p, 0, e.n);
        postings += e.n;
      }
      const bytes = w.close();
      T.write += now() - t;
      if (tr && blocks.length === 0) {
        const at = keys.indexOf(tt);
        if (at >= 0) keys.slice(Math.max(0, at - 1), at + 2).forEach((k) => { const e = dict.get(k); tr.partial.push([k, e.n, e.p.length, Array.from(e.p.slice(0, Math.min(10, e.n))), k === tt]); });
      }
      blocks.push({ file, docFrom: blockDocFrom, docTo: curDoc, tokens: blockTokens, uniquePairs: postings, terms: keys.length, bytes, mem, traceDf: dict.has(tt) ? dict.get(tt).n : 0 });
      dict = new Map(); mem = 0; blockDocFrom = null; blockDocs = 0; blockTokens = 0;
    }

    for (let i = 0; i < source.n; i++) {
      let t = now();
      const ts = source.terms(i), docID = source.docID(i);           // Step 1
      T.tokenize += now() - t;
      if (perBlock && blockDocs >= perBlock) flush();
      t = now();
      for (let j = 0; j < ts.length; j++) {                          // Step 2
        const tok = ts[j];
        let e = dict.get(tok), act;
        if (e && e.p[e.n - 1] === docID) {                           // 同一文件已記錄過：跳過
          dupSkips++;
          if (tr && tok === tt && tr.events.length < 24) { const le = tr.events[tr.events.length - 1]; if (!(le && le[2] === "dup" && le[0] === docID)) tr.events.push([docID, tok, "dup", e.n, e.p.length, blocks.length + 1]); }
          continue;
        }
        // Step 3：先算這次需要多少記憶體；超過上限就把目前的 block 寫出去
        const inc = !e ? utf8Len(tok) + SPIMI_ENTRY + SPIMI_INIT_CAP * 4 : e.n === e.p.length ? e.n * 4 : 0;
        if (budget && inc && mem + inc > budget && dict.size) { flush(); e = undefined; }
        if (blockDocFrom === null) blockDocFrom = docID;
        if (!e) {
          e = { p: new Uint32Array(SPIMI_INIT_CAP), n: 1 };
          e.p[0] = docID; dict.set(tok, e);
          mem += utf8Len(tok) + SPIMI_ENTRY + SPIMI_INIT_CAP * 4; nEntriesTotal++; act = "new";
        } else {
          if (e.n === e.p.length) {
            const np = new Uint32Array(e.n * 2); np.set(e.p);
            mem += e.n * 4; e.p = np; doublings++; act = "double";
          } else act = "append";
          e.p[e.n++] = docID;
        }
        curDoc = docID;
        if (mem > peakMem) peakMem = mem;
        if (tr && tok === tt && tr.events.length < 24) tr.events.push([docID, tok, act, e.n, e.p.length, blocks.length + 1]);
      }
      T.insert += now() - t;
      tokens += ts.length; blockTokens += ts.length;
      curDoc = docID; blockDocs++;
      if (memEvery && i % memEvery === 0) timeline.push([i + 1, mem]);
    }
    flush();

    let t = now();
    const readRec = (r) => { const key = r.str(), df = r.u32(); return { key, docs: r.u32s(df) }; };
    const merged = kWayMerge(disk, blocks.map((b) => b.file), readRec, (a, b) => a < b, (k) => k,
      { prefix: P, ioBuf, traceTerm: opts.traceTerm, bugNoDedupe: opts.bugNoDedupe, probe: opts.probe });
    T.merge = now() - t;
    T.total = T.tokenize + T.insert + T.sort + T.write + T.merge;

    const interBytes = blocks.reduce((s, b) => s + b.bytes, 0);
    if (!opts.keepBlocks) blocks.forEach((b) => disk.remove(b.file));
    return {
      method: "spimi", prefix: P, time: T, blocks, nBlocks: blocks.length, interFiles: blocks.length, interBytes,
      tokens, nEntriesTotal, doublings, dupSkips, vocab: merged.nTerms, merged, trace: tr, timeline,
      memory: { buildPeak: peakMem, allocated: peakMem, mergePeak: merged.mergeMem, peak: Math.max(peakMem, merged.mergeMem) },
    };
  }
  // #endregion SPIMI

  // ===================================================================
  // 從磁碟讀回最終索引：字典整個讀進記憶體，postings 依 offset 讀取
  // ===================================================================
  class DiskIndex {
    constructor(disk, prefix) {
      this.disk = disk; this.prefix = prefix;
      const r = new ByteReader(disk, prefix + ".dict", IO_BUF);
      const n = r.u32();
      this.dict = new Map();
      for (let i = 0; i < n; i++) { const t = r.str(), df = r.u32(), off = r.u32(); this.dict.set(t, [df, off]); }
      this.reads = 0;
    }
    terms() { return Array.from(this.dict.keys()); }   // 字典檔本身已依 term 排序
    df(t) { const e = this.dict.get(t); return e ? e[0] : 0; }
    postings(t) {
      const e = this.dict.get(t);
      if (!e) return new Uint32Array(0);
      const b = this.disk.readAt(this.prefix + ".postings", e[1], e[0] * 4);
      this.reads++;
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), out = new Uint32Array(e[0]);
      for (let i = 0; i < e[0]; i++) out[i] = dv.getUint32(i * 4, true);
      return out;
    }
  }

  // ===================================================================
  // 布林檢索：postings 都是遞增的 docID，用兩個指標線性合併
  // ===================================================================
  function intersect(a, b, st) {
    const out = [];
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (st) st.cmp++;
      if (a[i] === b[j]) { out.push(a[i]); i++; j++; } else if (a[i] < b[j]) i++; else j++;
    }
    return out;
  }
  function union(a, b, st) {
    const out = [];
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (st) st.cmp++;
      if (j >= b.length || (i < a.length && a[i] < b[j])) out.push(a[i++]);
      else if (i >= a.length || b[j] < a[i]) out.push(b[j++]);
      else { out.push(a[i]); i++; j++; }
    }
    return out;
  }

  // mode："and" | "or" | "single"（single：只用第一個詞）
  function booleanQuery(index, qTerms, mode) {
    const uniq = Array.from(new Set(qTerms));
    const st = { cmp: 0 };
    const lists = uniq.map((t) => ({ term: t, list: index.postings(t) }));
    const info = lists.map((l) => ({ term: l.term, df: l.list.length }));
    if (!lists.length) return { terms: info, docs: [], cmp: 0 };
    if (mode === "single") return { terms: info.slice(0, 1), docs: Array.from(lists[0].list), cmp: 0 };
    let docs;
    if (mode === "and") {
      const order = lists.slice().sort((x, y) => x.list.length - y.list.length);   // 由短到長，結果最快縮小
      docs = Array.from(order[0].list);
      for (let k = 1; k < order.length && docs.length; k++) docs = intersect(docs, order[k].list, st);
      return { terms: info, docs, cmp: st.cmp, order: order.map((o) => o.term) };
    }
    docs = Array.from(lists[0].list);
    for (let k = 1; k < lists.length; k++) docs = union(docs, lists[k].list, st);
    return { terms: info, docs, cmp: st.cmp };
  }

  // ===================================================================
  // 一致性檢查
  // ===================================================================
  function fingerprint(index) {
    let h = 0x811c9dc5, nT = 0, nP = 0;
    const mix = (x) => { h ^= x; h = Math.imul(h, 0x01000193) >>> 0; };
    index.terms().slice().sort().forEach((t) => {
      for (let i = 0; i < t.length; i++) mix(t.charCodeAt(i));
      mix(0);
      const p = index.postings(t);
      for (let i = 0; i < p.length; i++) { mix(p[i] & 0xff); mix((p[i] >>> 8) & 0xff); mix((p[i] >>> 16) & 0xff); mix(p[i] >>> 24); }
      mix(0xff); nT++; nP += p.length;
    });
    return { hash: h.toString(16).padStart(8, "0"), terms: nT, postings: nP };
  }

  function compareIndexes(a, b) {
    const all = new Set(a.terms().concat(b.terms()));
    const bad = [];
    let onlyA = 0, onlyB = 0;
    all.forEach((t) => {
      const pa = a.postings(t), pb = b.postings(t);
      if (!pa.length) onlyB++;
      if (!pb.length) onlyA++;
      let same = pa.length === pb.length;
      for (let i = 0; same && i < pa.length; i++) same = pa[i] === pb[i];
      if (!same) bad.push({ term: t, dfA: pa.length, dfB: pb.length });
    });
    return { terms: all.size, mismatches: bad.length, onlyA, onlyB, examples: bad.slice(0, 8), equal: bad.length === 0 };
  }

  global.IndexCore = {
    DOC_SPACE, PAIR_BYTES, TERMID_ENTRY, SPIMI_ENTRY, SPIMI_INIT_CAP, IO_BUF,
    MinHeap, InvertedIndex, bsbi, spimi, kWayMerge, DiskIndex,
    intersect, union, booleanQuery, fingerprint, compareIndexes,
  };
})(typeof window !== "undefined" ? window : globalThis);
