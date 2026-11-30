#!/usr/bin/env node
/*
 * run_experiments.js
 * ------------------
 * 在 Node 中以「真的磁碟」（NodeDisk，寫到暫存資料夾）執行 BSBI 與 SPIMI 的全部實驗，
 * 與網頁使用同一份程式（web/assets/js/*.js），結果寫入 web/data/results-summary.json，
 * 網頁的「效能比較」區塊直接顯示這份數據。
 *
 *   E1 主要比較：全部 21,578 篇、記憶體上限 1 MB，重複 5 次取中位數
 *   E2 記憶體上限：128 KB … 8 MB
 *   E4 文件數增加：取前 1,000／2,500／5,000／10,000／21,578 篇真實新聞，記憶體上限 1 MB
 *   E5 BSBI 排序寫法的影響：打包數值排序 vs. 一般比較函式排序
 *   E6 一致性檢查與兩個錯誤示範（各 block 自己編 termID、合併時不去重）
 *   E7 檢索測試：10 組查詢 × single / AND / OR，三份索引比對
 *   E8 實作複雜度：各方法的程式行數
 *
 * 用法：node --expose-gc scripts/run_experiments.js [--quick]
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const JS = path.join(ROOT, "web", "assets", "js");
const DATA = path.join(ROOT, "web", "data");
["ir-core.js", "disk.js", "index-core.js", "experiments.js"].forEach((f) => require(path.join(JS, f)));
const { NodeDisk } = require("./node-disk.js");

const QUICK = process.argv.includes("--quick");
const gc = global.gc || (() => {});
if (!global.gc) console.warn("（提示：加上 node --expose-gc 才能量測 heap 用量）");

const docs = JSON.parse(fs.readFileSync(path.join(DATA, "corpus.json"), "utf8")).documents;
const median = (a) => { const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const KB = 1024, MB = 1024 * 1024;
const fmtB = (b) => (b >= MB ? (b / MB).toFixed(2) + " MB" : (b / KB).toFixed(1) + " KB");

// 量測 heap：開始前 gc 記錄基準；每個 block 滿的時候（以及合併期間）先 gc 再取樣，
// 得到的是「還活著的物件」佔用量。gc 很花時間，所以量 heap 的那一次不計時。
function heapProbe() {
  for (let k = 0; k < 4; k++) gc();          // 多做幾次：ArrayBuffer 的外部記憶體要到之後的 GC 才會真正釋放
  const m0 = process.memoryUsage();
  const base = m0.heapUsed + m0.arrayBuffers;
  let peak = 0;
  return {
    probe: () => { gc(); const m = process.memoryUsage(); peak = Math.max(peak, m.heapUsed + m.arrayBuffers - base); },
    peak: () => peak,
  };
}

function measureHeap(method, source, cfg) {
  if (!global.gc) return null;
  const disk = new NodeDisk();
  const hp = heapProbe();
  IndexCore[method](source, Object.assign({ disk, prefix: method, probe: hp.probe }, cfg));
  disk.destroy();
  return hp.peak();
}

// 執行一次（一種方法），回傳精簡後的結果
function runOne(method, source, cfg) {
  const disk = new NodeDisk();
  const t0 = performance.now();
  const r = IndexCore[method](source, Object.assign({ disk, prefix: method }, cfg));
  const wall = performance.now() - t0;
  const out = {
    wall, time: r.time, nBlocks: r.nBlocks, interFiles: r.interFiles, interBytes: r.interBytes,
    indexBytes: r.merged.indexBytes, dictBytes: r.merged.dictBytes, postingsBytes: r.merged.postingsBytes,
    vocab: r.vocab, postings: r.merged.nPostings, crossDups: r.merged.crossDups, memory: r.memory,
    io: Object.assign({}, disk.stats),
    pairs: r.totalPairs, tokens: r.tokens, doublings: r.doublings, dupSkips: r.dupSkips,
    blocks: r.blocks.map((b) => ({ docFrom: b.docFrom, docTo: b.docTo, bytes: b.bytes, terms: b.terms, uniquePairs: b.uniquePairs, pairs: b.pairs, tokens: b.tokens })),
  };
  if (cfg.keepIndex) out._disk = disk; else disk.destroy();
  return out;
}

// 交替順序重複 reps 次（先各暖機一次），每個數值取中位數
function runRepeated(source, cfg, reps) {
  ["bsbi", "spimi"].forEach((m) => runOne(m, source, cfg));      // 暖機（JIT）
  const runs = { bsbi: [], spimi: [] };
  for (let k = 0; k < reps; k++) {
    (k % 2 ? ["spimi", "bsbi"] : ["bsbi", "spimi"]).forEach((m) => runs[m].push(runOne(m, source, cfg)));
  }
  const res = {};
  ["bsbi", "spimi"].forEach((m) => {
    const rs = runs[m], r = Object.assign({}, rs[0]);
    r.wall = median(rs.map((x) => x.wall));
    r.time = {};
    Object.keys(rs[0].time).forEach((k) => { r.time[k] = median(rs.map((x) => x.time[k])); });
    r.timeMin = Math.min(...rs.map((x) => x.time.total));
    r.timeMax = Math.max(...rs.map((x) => x.time.total));
    r.heapPeak = measureHeap(m, source, cfg);
    r.reps = reps;
    res[m] = r;
  });
  return res;
}

function line(label, r) {
  const b = r.bsbi, s = r.spimi;
  console.log(`${label.padEnd(16)} BSBI ${b.time.total.toFixed(0).padStart(6)} ms ${String(b.nBlocks).padStart(4)} blk ${fmtB(b.interBytes).padStart(10)} peak ${fmtB(b.memory.peak).padStart(9)} heap ${fmtB(b.heapPeak || 0).padStart(9)} | ` +
    `SPIMI ${s.time.total.toFixed(0).padStart(6)} ms ${String(s.nBlocks).padStart(4)} blk ${fmtB(s.interBytes).padStart(10)} peak ${fmtB(s.memory.peak).padStart(9)} heap ${fmtB(s.heapPeak || 0).padStart(9)}`);
}
const strip = (r) => { const o = Object.assign({}, r); if (o.blocks && o.blocks.length > 40) o.blocks = undefined; return o; };

function countLoc() {
  const src = fs.readFileSync(path.join(JS, "index-core.js"), "utf8");
  const region = (name) => {
    const m = src.match(new RegExp(`// #region ${name}\\n([\\s\\S]*?)// #endregion ${name}`));
    const lines = m[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
    return lines.length;
  };
  const merge = src.match(/function kWayMerge[\s\S]*?\n  }\n/)[0].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).length;
  const dict = src.match(/function writeDictionary[\s\S]*?\n  }\n/)[0].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).length;
  return { part1: region("PART1"), bsbi: region("BSBI"), spimi: region("SPIMI"), sharedMerge: merge + dict };
}

function main() {
  const out = { generatedAt: new Date().toISOString(), node: process.version, platform: `${os.platform()} ${os.arch()}`, cpu: (os.cpus()[0] || {}).model, quick: QUICK };
  const src1 = Experiments.makeSource(docs);
  const R = QUICK ? 2 : 5;

  // ---- 語料統計 ----
  const base = IndexCore.InvertedIndex.build(src1);
  out.corpus = { docs: docs.length, tokens: base.nTokens, vocab: base.dict.size, postings: base.nPostings };
  console.log("語料：", out.corpus);

  // ---- E1 ----
  console.log("\n== E1 主要比較（1 MB） ==");
  out.main = runRepeated(src1, { budgetBytes: 1 * MB }, R);
  line("1 MB", out.main);
  Object.keys(out.main.bsbi.time).forEach((k) => console.log("  BSBI", k, out.main.bsbi.time[k].toFixed(1)));
  Object.keys(out.main.spimi.time).forEach((k) => console.log("  SPIMI", k, out.main.spimi.time[k].toFixed(1)));

  // ---- E2 ----
  console.log("\n== E2 記憶體上限 ==");
  out.budget = [];
  [128, 256, 512, 1024, 2048, 4096, 8192].forEach((kb) => {
    const r = runRepeated(src1, { budgetBytes: kb * KB }, QUICK ? 1 : 3);
    line(`${kb} KB`, r);
    out.budget.push({ kb, bsbi: strip(r.bsbi), spimi: strip(r.spimi) });
  });

  // ---- E4 ----
  console.log("\n== E4 文件數增加（1 MB） ==");
  out.scale = [];
  (QUICK ? [1000, 5000, docs.length] : [1000, 2500, 5000, 10000, docs.length]).forEach((n) => {
    const src = Experiments.makeSource(docs, { limit: n });
    const r = runRepeated(src, { budgetBytes: 1 * MB }, QUICK ? 1 : 3);
    line(`${n} 篇`, r);
    out.scale.push({ docs: src.n, bsbi: strip(r.bsbi), spimi: strip(r.spimi) });
  });

  // ---- E5 ----
  console.log("\n== E5 BSBI 排序寫法 ==");
  out.sortMode = [];
  [5000, docs.length].forEach((c) => {
    const src = Experiments.makeSource(docs, { limit: c });
    const reps = QUICK ? 1 : 3;
    const packed = runRepeated(src, { budgetBytes: 1 * MB }, reps);
    const generic = [];
    runOne("bsbi", src, { budgetBytes: 1 * MB, sortMode: "generic" });
    for (let k = 0; k < reps; k++) generic.push(runOne("bsbi", src, { budgetBytes: 1 * MB, sortMode: "generic" }));
    const g = { time: {} };
    Object.keys(generic[0].time).forEach((k) => { g.time[k] = median(generic.map((x) => x.time[k])); });
    console.log(`${c} 篇 packed sort ${packed.bsbi.time.sort.toFixed(0)} ms / total ${packed.bsbi.time.total.toFixed(0)}；generic sort ${g.time.sort.toFixed(0)} ms / total ${g.time.total.toFixed(0)}；SPIMI total ${packed.spimi.time.total.toFixed(0)}`);
    out.sortMode.push({ docs: src.n, packed: packed.bsbi.time, generic: g.time, spimi: packed.spimi.time });
  });

  // ---- E6 / E7 ----
  console.log("\n== E6 一致性 ==");
  const disk = new NodeDisk();
  const cfg = { disk, budgetBytes: 1 * MB };
  IndexCore.bsbi(src1, Object.assign({ prefix: "bsbi" }, cfg));
  IndexCore.spimi(src1, Object.assign({ prefix: "spimi" }, cfg));
  const cons = Experiments.checkConsistency(disk, base);
  console.log(JSON.stringify(cons.fp), "BSBI=SPIMI:", cons.bsbiVsSpimi.equal, "BSBI=記憶體:", cons.bsbiVsMemory.equal);
  const iB = new IndexCore.DiskIndex(disk, "bsbi"), iS = new IndexCore.DiskIndex(disk, "spimi");
  const rt = Experiments.retrievalTest({ bsbi: iB, spimi: iS, memory: base });
  out.consistency = cons;
  out.retrieval = rt.map((r) => ({ id: r.q.id, text: r.q.text, group: r.q.group, terms: r.qTerms, single: r.single, and: { n: r.and.n, cmp: r.and.cmp, same: r.and.same, order: r.and.order }, or: { n: r.or.n, cmp: r.or.cmp, same: r.or.same }, same: r.same }));
  rt.forEach((r) => console.log(r.q.id, r.q.text.padEnd(26), "AND", r.and.n.join("/"), "OR", r.or.n.join("/"), r.same ? "一致" : "不一致"));

  // 錯誤示範
  out.bugs = {};
  [["localTermIds", { bugLocalTermIds: true }, "bsbi"], ["noDedupe", { bugNoDedupe: true }, "spimi"]].forEach(([name, flag, m]) => {
    const p = "bug-" + name;
    IndexCore[m](src1, Object.assign({ disk, prefix: p, budgetBytes: 1 * MB }, flag));
    const ib = new IndexCore.DiskIndex(disk, p);
    const cmp = IndexCore.compareIndexes(ib, base);
    const rr = Experiments.retrievalTest({ bug: ib, memory: base });
    const badQ = rr.filter((r) => !r.same).map((r) => ({ id: r.q.id, text: r.q.text, and: r.and.n, or: r.or.n, single: r.single }));
    out.bugs[name] = { method: m, mismatches: cmp.mismatches, terms: cmp.terms, examples: cmp.examples, badQueries: badQ };
    console.log(`錯誤示範 ${name}：${cmp.mismatches} / ${cmp.terms} 個詞的 postings 不同；${badQ.length} 組查詢結果不同`);
  });
  disk.destroy();

  out.loc = countLoc();
  console.log("\n程式行數：", out.loc);
  fs.writeFileSync(path.join(DATA, "results-summary.json"), JSON.stringify(out));
  console.log("→ web/data/results-summary.json");
}

main();
