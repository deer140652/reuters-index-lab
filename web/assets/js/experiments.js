/*
 * experiments.js
 * --------------
 * 網頁與 Node 腳本共用的實驗流程：
 *   makeSource      把語料（或前 N 篇）包成 source 介面
 *   runBoth         以相同設定各跑一次 BSBI 與 SPIMI，並檢查兩份最終索引是否一致
 *   retrievalTest   以相同查詢在三份索引上做 single / AND / OR，比對結果
 *   QUERIES         檢索測試用的 10 組查詢
 *
 * 對外公開為 Experiments。
 */
(function (global) {
  "use strict";
  const { bsbi, spimi, DiskIndex, InvertedIndex, booleanQuery, fingerprint, compareIndexes } = global.IndexCore;

  // 作業建議的 5 組 + 路透社新聞常見主題 5 組
  const QUERIES = [
    { id: "Q1", text: "information retrieval", group: "作業建議" },
    { id: "Q2", text: "artificial intelligence", group: "作業建議" },
    { id: "Q3", text: "financial market", group: "作業建議" },
    { id: "Q4", text: "medical research", group: "作業建議" },
    { id: "Q5", text: "computer science", group: "作業建議" },
    { id: "Q6", text: "oil price", group: "路透社主題" },
    { id: "Q7", text: "wheat export", group: "路透社主題" },
    { id: "Q8", text: "interest rate", group: "路透社主題" },
    { id: "Q9", text: "trade deficit japan", group: "路透社主題" },
    { id: "Q10", text: "merger acquisition bank", group: "路透社主題" },
  ];

  const docText = (d) => (d.title ? d.title + ".\n  " : "") + d.body;

  /*
   * makeSource(docs, { limit, tokenize })
   *   依語料順序（NEWID 由小到大）取前 limit 篇，docID = 1 … N。
   *   不給 limit 就是全部 21,578 篇。規模實驗用不同的 limit 取真實文件的子集。
   */
  function makeSource(docs, opts) {
    opts = opts || {};
    const n = Math.min(opts.limit || docs.length, docs.length), tok = opts.tokenize || global.IRCore.terms;
    return { n, docID: (i) => i + 1, terms: (i) => tok(docText(docs[i])) };
  }

  // cfg：{ budgetBytes } 或 { docsPerBlock }，另可帶 trace、memEvery、traceTerm、keepBlocks
  function runBoth(source, cfg, disk, order) {
    const common = Object.assign({ disk }, cfg);
    const out = {};
    (order || ["bsbi", "spimi"]).forEach((m) => {
      out[m] = (m === "bsbi" ? bsbi : spimi)(source, Object.assign({ prefix: m }, common));
    });
    return out;
  }

  function checkConsistency(disk, baseline) {
    const iB = new DiskIndex(disk, "bsbi"), iS = new DiskIndex(disk, "spimi");
    const res = {
      fp: { bsbi: fingerprint(iB), spimi: fingerprint(iS) },
      bsbiVsSpimi: compareIndexes(iB, iS),
    };
    if (baseline) { res.fp.memory = fingerprint(baseline); res.bsbiVsMemory = compareIndexes(iB, baseline); }
    return res;
  }

  // 每個查詢：每個詞各自的 single-term 結果、AND、OR；三份索引的結果是否完全相同
  function retrievalTest(indexes, queries) {
    const names = Object.keys(indexes);
    return (queries || QUERIES).map((q) => {
      const qTerms = global.IRCore.terms(q.text);
      const row = { q, qTerms, single: [], and: null, or: null, same: true };
      const same = (rs) => rs.every((r) => r.docs.length === rs[0].docs.length && r.docs.every((d, i) => d === rs[0].docs[i]));
      qTerms.forEach((t) => {
        const rs = names.map((n) => booleanQuery(indexes[n], [t], "single"));
        const ok = same(rs);
        row.single.push({ term: t, df: rs.map((r) => r.docs.length), same: ok });
        row.same = row.same && ok;
      });
      ["and", "or"].forEach((mode) => {
        const rs = names.map((n) => booleanQuery(indexes[n], qTerms, mode));
        const ok = same(rs);
        row[mode] = { n: rs.map((r) => r.docs.length), cmp: rs[0].cmp, same: ok, docs: rs[0].docs, order: rs[0].order };
        row.same = row.same && ok;
      });
      return row;
    });
  }

  global.Experiments = { QUERIES, docText, makeSource, runBoth, checkConsistency, retrievalTest, InvertedIndex };
})(typeof window !== "undefined" ? window : globalThis);
