/*
 * app.js
 * ------
 * 網頁主程式：載入語料 → 建立 Part 1 的記憶體索引 → 以目前的記憶體上限即時執行
 * BSBI 與 SPIMI（寫到虛擬磁碟）→ 繪製各區塊。第 04 節的效能數據來自
 * scripts/run_experiments.js 在 Node 中以實體檔案量測的 data/results-summary.json。
 */
(function () {
  "use strict";
  const { esc } = Charts;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const fmtInt = (n) => Number(n).toLocaleString("en-US");
  const KB = 1024, MB = 1024 * 1024;
  const fmtB = (b) => (b >= MB ? (b / MB).toFixed(2) + " MB" : b >= KB ? (b / KB).toFixed(1) + " KB" : b + " B");
  const fmtMs = (x) => (x >= 1000 ? (x / 1000).toFixed(2) + " s" : x.toFixed(x < 10 ? 1 : 0) + " ms");
  const ratio = (a, b) => (a / b).toFixed(2);
  const C = { bsbi: "#eb6834", spimi: "#2a78d6" };
  const BUDGETS = [256, 512, 1024, 2048, 4096];
  const NAME = { bsbi: "BSBI", spimi: "SPIMI", memory: "記憶體索引" };
  const S = { rq: { page: 0 }, traceTerm: "oil" };

  async function fetchJSON(u) { const r = await fetch(u); if (!r.ok) throw new Error(u + " " + r.status); return r.json(); }

  async function init() {
    const [corpus, res] = await Promise.all([fetchJSON("data/corpus.json"), fetchJSON("data/results-summary.json").catch(() => null)]);
    S.docs = corpus.documents; S.res = res;
    S.source = Experiments.makeSource(S.docs);
    S.base = IndexCore.InvertedIndex.build(S.source);
    $("#run-budget").innerHTML = BUDGETS.map((k) => `<option value="${k}"${k === 1024 ? " selected" : ""}>${k >= 1024 ? k / 1024 + " MB" : k + " KB"}</option>`).join("");
    initBasic();
    $("#run-term").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#run-go").click(); });
    $("#run-go").addEventListener("click", () => {
      $("#run-go").disabled = true; $("#run-go").textContent = "建立中…";
      setTimeout(() => { runLive(); renderRetrieval(); $("#run-go").disabled = false; $("#run-go").textContent = "重新建立兩份索引"; }, 20);
    });
    runLive();
    renderCompare();
    initRetrieval();
    initModal();
    $("#loading").style.display = "none";
    initNavHighlight();
  }

  // 共用
  const docOf = (id) => S.docs[(id - 1) % S.docs.length];
  const docTitle = (d) => d.title || d.body.split("\n")[0].slice(0, 90);
  function plist(arr, total, max) {
    max = max || 10;
    const a = Array.from(arr).slice(0, max);
    const n = total == null ? arr.length : total;
    return `<span class="plist">${a.join(", ")}${n > a.length ? `<span class="more">, … (共 ${fmtInt(n)} 個)</span>` : ""}</span>`;
  }
  function table(head, rows, opts) {
    opts = opts || {};
    return `<table class="data"><thead><tr>${head.map((h) => `<th${h.num ? ' class="num"' : ""}>${h.t || h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody>${opts.foot || ""}</table>`;
  }
  const seg = (id, cb) => {
    $(id).addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      $$(id + " button").forEach((x) => x.classList.toggle("on", x === b));
      cb(b.dataset.v);
    });
  };
  const segVal = (id) => $$(id + " button").find((b) => b.classList.contains("on")).dataset.v;

  function highlight(text, terms) {
    const set = new Set(terms);
    let out = "", last = 0, m;
    const re = /[A-Za-z](?:\.[A-Za-z])+\.?|[A-Za-z][A-Za-z0-9'\-]*[A-Za-z0-9]|[A-Za-z]/g;
    while ((m = re.exec(text)) !== null) {
      const tok = IRCore.tokenize(m[0])[0];
      if (tok && set.has(tok)) { out += esc(text.slice(last, m.index)) + "<mark>" + esc(m[0]) + "</mark>"; last = m.index + m[0].length; }
    }
    return out + esc(text.slice(last));
  }
  function snippet(d, terms) {
    const set = new Set(terms);
    const sents = IRCore.splitSentences(d.body);
    let s = sents.find((x) => IRCore.terms(x).some((t) => set.has(t))) || sents[0] || "";
    if (s.length > 220) s = s.slice(0, 220) + "…";
    return highlight(s, terms);
  }

  function openDoc(id, terms) {
    const d = docOf(id);
    $("#modal-title").innerHTML = highlight(docTitle(d), terms || []);
    $("#modal-meta").textContent = `docID ${id} · NEWID ${d.id} · ${d.date} · topics: ${d.topics.join(", ") || "無"}`;
    $("#modal-body").innerHTML = highlight(d.body, terms || []);
    $("#modal").classList.add("open");
  }
  function initModal() {
    $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal" || e.target.closest(".close")) $("#modal").classList.remove("open"); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("#modal").classList.remove("open"); });
  }

  // -------------------------------------------------------------------
  // 01 資料集與實驗設計
  // -------------------------------------------------------------------

  // -------------------------------------------------------------------
  // 01 Part 1
  // -------------------------------------------------------------------
  function initBasic() {
    const b = S.base;
    $("#ov-stats").innerHTML = [
      [fmtInt(b.nDocs), "篇新聞"],
      [fmtInt(b.nTokens), "個索引詞（token）"],
      [fmtInt(b.dict.size), "個不重複的詞（vocabulary）"],
      [fmtInt(b.nPostings), "個 postings"],
    ].map(([v, l]) => `<div class="stat-block"><strong>${v}</strong><span>${l}</span></div>`).join("");
    $("#basic-example").innerHTML = table(["Term", { t: "df", num: true }, "Postings List（docID）"],
      ["information", "retrieval", "system", "algorithm"].map((t) => `<tr><td class="term">${t}</td><td class="num">${b.df(t)}</td><td>${plist(b.postings(t))}</td></tr>`));
    const voc = b.vocabulary().map((t) => ({ t, df: b.df(t) })).sort((x, y) => y.df - x.df || (x.t < y.t ? -1 : 1));
    const drawVoc = () => {
      const f = $("#voc-filter").value.trim().toLowerCase();
      const rows = f ? voc.filter((x) => x.t.startsWith(f)) : voc;
      $("#voc-table").innerHTML = table([{ t: "#", num: true }, "Term", { t: "df", num: true }, "Postings（前 6 個）"],
        rows.slice(0, 100).map((x, i) => `<tr><td class="num">${i + 1}</td><td class="term">${esc(x.t)}</td><td class="num">${fmtInt(x.df)}</td><td>${plist(b.postings(x.t), null, 6)}</td></tr>`));
      $("#voc-meta").textContent = `共 ${fmtInt(rows.length)} 個詞${rows.length > 100 ? "，依 df 顯示前 100 個" : ""}。`;
    };
    $("#voc-filter").addEventListener("input", drawVoc);
    drawVoc();
    seg("#bq-mode", doBasicQuery);
    $("#bq-go").addEventListener("click", doBasicQuery);
    ["#bq-a", "#bq-b"].forEach((s) => $(s).addEventListener("keydown", (e) => { if (e.key === "Enter") doBasicQuery(); }));
    $("#bq-results").addEventListener("click", (e) => { const li = e.target.closest("li[data-id]"); if (li) openDoc(+li.dataset.id, S.bqTerms); });
    doBasicQuery();
  }

  function doBasicQuery() {
    const mode = segVal("#bq-mode");
    const ta = IRCore.terms($("#bq-a").value)[0], tb = IRCore.terms($("#bq-b").value)[0];
    S.bqTerms = [ta, tb].filter(Boolean);
    if (!ta || (mode !== "single" && !tb)) { $("#bq-summary").textContent = "請輸入非停用詞。"; $("#bq-results").innerHTML = ""; return; }
    const r = IndexCore.booleanQuery(S.base, mode === "single" ? [ta] : [ta, tb], mode);
    const lab = mode === "single" ? `<strong>${esc(ta)}</strong>` : `<strong>${esc(ta)}</strong> ${mode.toUpperCase()} <strong>${esc(tb)}</strong>`;
    $("#bq-summary").innerHTML = `${lab}：` + r.terms.map((t) => `df(${esc(t.term)}) = ${t.df}`).join("、") + ` → <strong>${fmtInt(r.docs.length)}</strong> 篇` +
      (mode === "single" ? `。postings list：${plist(r.docs, null, 20)}` : `（兩個 postings 用雙指標合併，比較 ${fmtInt(r.cmp)} 次）`);
    $("#bq-results").innerHTML = r.docs.slice(0, 10).map((id) => {
      const d = docOf(id);
      return `<li data-id="${id}" style="cursor:pointer"><span class="r">${id}</span><span class="t">${esc(docTitle(d).slice(0, 90))}</span><span class="small muted">${esc(d.topics.slice(0, 2).join(","))}</span></li>`;
    }).join("") + (r.docs.length > 10 ? `<li><span class="t muted">… 另有 ${fmtInt(r.docs.length - 10)} 篇</span></li>` : "") || `<li><span class="t muted">沒有符合的文件。</span></li>`;
  }

  // -------------------------------------------------------------------
  // 02 / 03：即時執行 BSBI 與 SPIMI
  // -------------------------------------------------------------------
  function runLive() {
    const cfg = { budgetBytes: +$("#run-budget").value * KB };
    S.traceTerm = IRCore.terms($("#run-term").value)[0] || "oil";
    if (!S.base.df(S.traceTerm)) S.traceTerm = "oil";
    $("#run-term").value = S.traceTerm;
    $$(".tt-name").forEach((e) => { e.textContent = S.traceTerm; });
    const disk = new Disk.VirtualDisk();
    const run = Experiments.runBoth(S.source, Object.assign({ trace: true, memEvery: 20, traceTerm: S.traceTerm }, cfg), disk);
    S.run = run; S.cfg = cfg;
    S.idx = { bsbi: new IndexCore.DiskIndex(disk, "bsbi"), spimi: new IndexCore.DiskIndex(disk, "spimi"), memory: S.base };
    $("#run-meta").textContent = `記憶體上限 ${fmtB(cfg.budgetBytes)}：瀏覽器中 BSBI ${fmtMs(run.bsbi.time.total)}、SPIMI ${fmtMs(run.spimi.time.total)}。兩份最終索引都已寫入虛擬磁碟，大小${run.bsbi.merged.indexBytes === run.spimi.merged.indexBytes ? "相同（" + fmtB(run.bsbi.merged.indexBytes) + "）" : "不同！"}。`;
    renderBSBI();
    renderSPIMI();
  }

  function mergeTrace(el, r, label) {
    const tr = r.merged.trace;
    if (!tr) { el.innerHTML = `<p class="empty-state">「${esc(S.traceTerm)}」不在字典中。</p>`; return; }
    el.innerHTML = tr.parts.map((p) => `<div class="merge-row"><span class="lab">${label} ${p.block}</span><span>df ${p.df}　${plist(p.head, p.df, 8)}</span></div>`).join("") +
      `<div class="merge-row total"><span class="lab">合併後</span><span>「${esc(tr.term)}」df = ${tr.df}（${tr.parts.length} 個 block 串接${tr.parts.reduce((s, p) => s + p.df, 0) !== tr.df ? `，去掉 ${tr.parts.reduce((s, p) => s + p.df, 0) - tr.df} 個跨 block 重複的 docID` : ""}）</span></div>` +
      `<p class="small muted" style="margin-top:8px">全部 ${fmtInt(r.vocab)} 個詞合併完成；${r.nBlocks} 個 block 檔同時開啟，合併時需要 ${r.nBlocks + 1} 個 ${IndexCore.IO_BUF / 1024} KB 緩衝區。` +
      `${r.merged.crossDups ? `有 ${fmtInt(r.merged.crossDups)} 個 docID 因為文件被切在兩個 block 而重複，合併時去掉。` : "文件沒有被切開，沒有跨 block 的重複 docID。"}</p>`;
  }

  function memChart(el, timeline, series, budget) {
    const xs = timeline.map((p) => p[0]);
    Charts.lineChart(el, {
      xs, series: series.map((s) => ({ name: s.name, color: s.color, values: timeline.map(s.get), width: 1.6 })),
      noDots: true, height: 240, width: 620, yFmt: (v) => fmtB(v), xLabel: "已讀入的文件數",
      xTicks: [1, 5000, 10000, 15000, 20000], ref: budget ? { value: budget, label: "上限 " + fmtB(budget) } : null,
    });
  }


  const statGrid = (items) => items.map(([v, l]) => `<div class="stat-block"><strong>${v}</strong><span>${l}</span></div>`).join("");

  function renderBSBI() {
    const r = S.run.bsbi, tr = r.trace, T = esc(S.traceTerm);
    $("#b-stats").innerHTML = statGrid([
      [r.nBlocks, "個 block（中間檔）"], [fmtInt(r.totalPairs), "個 (termID, docID) pairs"],
      [fmtB(r.interBytes), "中間檔總大小"], [fmtB(r.merged.indexBytes), "最終索引大小"],
    ]);
    $("#b-blocks-hint").innerHTML = `記憶體一次只放得下 ${fmtInt(Math.floor(S.cfg.budgetBytes / 8))} 個 pairs（每個 8 bytes），滿了就把這一批寫到磁碟、清空，換下一個 block。` +
      `但 term → termID 字典不能清空，否則下一個 block 的編號會對不起來；它會隨著新詞一直長大，目前是 ${fmtB(r.memory.termIdDict)}，不受記憶體上限控制。右邊兩欄是 ${T} 在每個 block 的 pairs 數與篇數。`;
    $("#b-blocks").innerHTML = table([{ t: "Block", num: true }, "docID 範圍", { t: "pairs", num: true }, { t: "檔案大小", num: true }, { t: `${T}<br>pairs`, num: true }, { t: `${T}<br>篇數`, num: true }],
      r.blocks.map((b, i) => `<tr><td class="num">${i + 1}</td><td class="mono">${b.docFrom} – ${b.docTo}</td><td class="num">${fmtInt(b.pairs)}</td><td class="num">${fmtB(b.bytes)}</td><td class="num">${fmtInt(b.traceRaw)}</td><td class="num">${fmtInt(b.traceDf)}</td></tr>`));
    const tup = (x) => `<tr${x[3] ? ' class="hl"' : ""}><td class="term">${esc(x[0])}</td><td class="tuple">(<span class="tid">${x[1]}</span>, ${x[2]})</td></tr>`;
    if (!tr.pairs.length) { $("#b-pairs-hint").textContent = `Block 1 中沒有「${S.traceTerm}」。`; $("#b-pairs").innerHTML = ""; $("#b-sorted").innerHTML = ""; }
    else {
      const d = docOf(tr.winDoc), tid = tr.pairs.find((x) => x[3])[1];
      $("#b-pairs-hint").innerHTML = `${T} 第一次出現在第 ${tr.winDoc} 篇（${esc(docTitle(d).slice(0, 50))}），它的 termID 是 <strong>${tid}</strong>，所有 block 都用這個號碼。` +
        `左表是這篇產生的 pairs（讀入順序），${T} 出現兩次就有兩個 pair；右表是 Block 1 排序後 ${T} 附近的 pairs。` +
        `<br>為什麼要排序？pairs 是照讀入順序產生的，同一個詞散在各處（左表的兩個 ${T} 中間夾著其他詞）；依 termID、docID 排序後，${T} 的 pairs 全部連在一起、docID 由小到大，Step 4 才能掃一遍就收成 postings，block 檔也依 termID 排好，Step 5 才能循序合併。`;
      $("#b-pairs").innerHTML = table(["term", "排序前"], tr.pairs.map(tup));
      $("#b-sorted").innerHTML = table(["term", "排序後"], tr.sorted.map(tup)) + (tr.sortedMore ? `<p class="small muted">… ${T} 還有 ${fmtInt(tr.sortedMore)} 個 pairs</p>` : "");
    }
    const pt = tr.partial.find((x) => x[4]);
    $("#b-partial-hint").innerHTML = pt ? `排序後從頭掃一遍，相同 termID 收成一串。Block 1 裡 ${T} 有 ${fmtInt(pt[5])} 個 pairs，去掉同篇重複後是 <strong>${fmtInt(pt[2])} 篇</strong>。上下兩列是 termID 相鄰的詞。` : "";
    $("#b-partial").innerHTML = table(["term", { t: "termID", num: true }, { t: "pairs", num: true }, { t: "df", num: true }, "postings"],
      tr.partial.map((x) => `<tr${x[4] ? ' class="hl"' : ""}><td class="term">${esc(x[0])}</td><td class="num">${x[1]}</td><td class="num">${fmtInt(x[5])}</td><td class="num">${x[2]}</td><td>${plist(x[3], x[2], 8)}</td></tr>`));
    mergeTrace($("#b-merge"), r, "Block");
  }

  function renderSPIMI() {
    const r = S.run.spimi, tr = r.trace, T = esc(S.traceTerm);
    $("#s-stats").innerHTML = statGrid([
      [r.nBlocks, "個 block（partial index）"], [fmtInt(r.dupSkips), "次略過同文件重複詞"],
      [fmtB(r.interBytes), "中間檔總大小"], [fmtB(r.merged.indexBytes), "最終索引大小"],
    ]);
    const ACT = { new: "新增", dup: "略過", append: "加入", double: "加倍" };
    $("#s-events-hint").innerHTML = `同一個 ${T}，在 SPIMI 裡不用 termID，也不產生 pairs：每次讀到它，就直接到字典裡它的那一項更新 postings。` +
      `文件是照 docID 順序讀入的，每次都加在尾端，所以 postings 自然由小到大（2, 6, 8, 26…），不必像 BSBI 那樣排序；同一篇重複出現，只要看尾端是不是這一篇就能略過。`;
    $("#s-events").innerHTML = table([{ t: "docID", num: true }, "動作", { t: "postings 長度", num: true }, { t: "容量", num: true }, "說明"],
      tr.events.map((e) => `<tr><td class="num">${e[0]}</td><td><span class="act ${e[2]}">${ACT[e[2]]}</span></td><td class="num">${e[3]}</td><td class="num">${e[4]}</td><td class="small">${{
        new: "字典還沒有這個詞：新增一項，postings 起始容量 2",
        dup: "postings 尾端已經是這篇：略過（同篇只記一次）",
        append: "把 docID 加到 postings 尾端",
        double: "postings 滿了：容量加倍後再加入",
      }[e[2]]}</td></tr>`));
    memChart($("#s-mem"), r.timeline, [{ name: "字典 + postings", color: C.spimi, get: (p) => p[1] }], S.cfg.budgetBytes);
    $("#s-mem-note").innerHTML = `用量一碰到上限就把字典寫到磁碟、清空，所以呈鋸齒狀，共寫出 ${r.nBlocks} 個 partial index。每個三角形就是一個 block。` +
      `SPIMI 清空時整本字典都清掉，什麼都不用保留，所以用量始終不超過上限；BSBI 則必須一直保留 term → termID 字典（目前 ${fmtB(S.run.bsbi.memory.termIdDict)}）。兩者處理大量文件的方式都是「分批建立 → 寫到磁碟 → 最後合併」。`;
    const pt = tr.partial.find((x) => x[4]);
    $("#s-partial-hint").innerHTML = pt ? `寫出前只排序「詞」，${T} 依字母排在相鄰的詞之間。Block 1 裡 ${T} 有 <strong>${fmtInt(pt[1])} 篇</strong>（與 BSBI 的 Block 1 不同，因為兩者 block 的切點不同）。oil 的 postings 預留了 ${pt[2]} 格（容量），佔 ${fmtB(pt[2] * 4)}，只是整個 block ${fmtB(S.cfg.budgetBytes)} 記憶體的一小部分，其餘是其他上萬個詞。各 block 的篇數：${r.blocks.map((b) => b.traceDf).join("、")}。` : "";
    $("#s-partial").innerHTML = table(["term", { t: "df", num: true }, { t: "容量（格）", num: true }, "postings"],
      tr.partial.map((x) => `<tr${x[4] ? ' class="hl"' : ""}><td class="term">${esc(x[0])}</td><td class="num">${x[1]}</td><td class="num">${x[2]}</td><td>${plist(x[3], x[1], 8)}</td></tr>`));
    mergeTrace($("#s-merge"), r, "Block");
    renderDiff();
  }

  // 依實測最小與最大規模外推：時間、block 數依文件數線性；詞彙量依 Heaps' law V = K·N^β
  function scaleExtrap() {
    const sc = S.res.scale, f = sc[0], l = sc[sc.length - 1];
    const beta = Math.log(l.bsbi.vocab / f.bsbi.vocab) / Math.log(l.docs / f.docs);
    const per = l.bsbi.memory.termIdDict / l.bsbi.vocab;
    return [1e5, 1e6].map((n) => {
      const vocab = l.bsbi.vocab * Math.pow(n / l.docs, beta);
      return { n, vocab, beta, tb: n * l.bsbi.time.total / l.docs, ts: n * l.spimi.time.total / l.docs,
        bb: Math.ceil(n * l.bsbi.nBlocks / l.docs), bs: Math.ceil(n * l.spimi.nBlocks / l.docs), dict: vocab * per, index: l.bsbi.indexBytes * n / l.docs };
    });
  }

  function renderScaleFinding() {
    const sc = S.res.scale, f = sc[0], l = sc[sc.length - 1], m = scaleExtrap()[1];
    $("#scale-finding").innerHTML = `<p><strong>時間大致隨文件數線性成長，但 block 數、合併成本與 BSBI 的字典會跟著放大。</strong>` +
      `實測 ${fmtInt(f.docs)} → ${fmtInt(l.docs)} 篇，BSBI ${fmtMs(f.bsbi.time.total)} → ${fmtMs(l.bsbi.time.total)}、SPIMI ${fmtMs(f.spimi.time.total)} → ${fmtMs(l.spimi.time.total)}；` +
      `灰色兩列是依這個趨勢外推的粗估（詞彙量依 Heaps' law，約 N<sup>${m.beta.toFixed(2)}</sup>）。</p>` +
      `<p>到 100 萬篇時可能遇到的問題：(1) 約 ${fmtInt(m.bb)}／${fmtInt(m.bs)} 個 block 要同時合併，每個都要一個讀取緩衝區，磁碟也要在數百個檔案間來回讀，必須分多輪合併；` +
      `(2) BSBI 的 termID 字典約 ${fmtB(m.dict)}，不能清空，會壓縮能給 pairs 的記憶體；(3) SPIMI 每個 block 都重存詞，中間檔越來越大；` +
      `(4) 索引沒有壓縮，約 ${fmtB(m.index)}，可以用 docID 間距加 variable-byte 編碼縮小。</p>`;
  }

  function renderDiff() {
    const b = S.run.bsbi, s = S.run.spimi, T = esc(S.traceTerm);
    const bp = b.trace.partial.find((x) => x[4]), sp = s.trace.partial.find((x) => x[4]);
    const sumTerms = s.blocks.reduce((x, y) => x + y.terms, 0);
    const rows = [
      ["讀到一個詞時", `查 termID（${T} → ${b.trace.pairs.length ? b.trace.pairs.find((x) => x[3])[1] : "–"}），寫一個 pair`, `直接到字典裡 ${T} 那一項，把 docID 加到尾端`],
      ["同一篇重複出現", "照樣寫 pair，排序後才去掉", "看尾端是同一篇就略過"],
      ["要排序什麼", `全部 pairs（共 ${fmtInt(b.totalPairs)} 個）`, `只排每個 block 的詞（共 ${fmtInt(sumTerms)} 個）`],
      [`Block 1 的 ${T}`, bp ? `${fmtInt(bp[5])} 個 pairs → 去重後 ${bp[2]} 篇（Block 1 讀到第 ${fmtInt(b.blocks[0].docTo)} 篇）` : "–", sp ? `直接是 ${sp[1]} 篇（Block 1 讀到第 ${fmtInt(s.blocks[0].docTo)} 篇，比 BSBI 多）` : "–"],
      ["寫出 block 後", "pairs 清空，termID 字典保留", "整本字典清空"],
      ["block 數", b.nBlocks, s.nBlocks],
      [`最終 ${T} 的 df`, b.merged.trace ? fmtInt(b.merged.trace.df) : "–", s.merged.trace ? fmtInt(s.merged.trace.df) : "–"],
    ];
    $("#diff-table").innerHTML = table(["", "BSBI", "SPIMI"], rows.map((x) => `<tr><td><strong>${x[0]}</strong></td><td class="small">${x[1]}</td><td class="small">${x[2]}</td></tr>`), {});
    $("#diff-note").innerHTML = `最大的差異：BSBI 先把詞換成 termID、寫成 pairs，再靠<strong>排序</strong>把同一個詞整理在一起；SPIMI 用詞本身當鍵，讀到就<strong>直接加進</strong>它的 postings。做法不同，最後的索引完全相同。`;
  }

  // -------------------------------------------------------------------
  // 04 效能比較（Node 實測）
  // -------------------------------------------------------------------
  function renderCompare() {
    const R = S.res;
    if (!R) { $("#cmp-table").innerHTML = `<p class="empty-state">找不到 data/results-summary.json，請先執行 <code>node --expose-gc scripts/run_experiments.js</code>。</p>`; return; }
    $("#cmp-env").textContent = `量測環境：Node ${R.node}，${R.platform}；主要比較重複 ${R.main.bsbi.reps} 次取中位數。`;
    const b = R.main.bsbi, s = R.main.spimi, L = R.loc;
    const row = (label, vb, vs, note, cmp) => {
      const w = cmp ? (cmp[0] < cmp[1] ? 0 : cmp[0] > cmp[1] ? 1 : -1) : -1;
      const cls = cmp ? "num" : "small";
      return `<tr><td>${label}</td><td class="${cls}${w === 0 ? " best" : ""}">${vb}</td><td class="${cls}${w === 1 ? " best" : ""}">${vs}</td><td class="small">${note || ""}</td></tr>`;
    };
    const bMem = b.memory.allocated + b.memory.termIdDict;
    $("#cmp-table").innerHTML = `<table class="data"><thead><tr><th>比較項目</th><th class="num">BSBI</th><th class="num">SPIMI</th><th>說明</th></tr></thead><tbody>` + [
      row("Index construction time", fmtMs(b.time.total), fmtMs(s.time.total), `其中排序：BSBI ${fmtMs(b.time.sort)}（全部 pairs）、SPIMI ${fmtMs(s.time.sort)}（只排詞）`, [b.time.total, s.time.total]),
      row("Memory usage（建構階段）", fmtB(bMem), fmtB(s.memory.buildPeak), `BSBI = pairs 緩衝區 ${fmtB(b.memory.allocated)} + termID 字典 ${fmtB(b.memory.termIdDict)}`, [bMem, s.memory.buildPeak]),
      row("Memory usage（Node 實測 heap）", fmtB(b.heapPeak), fmtB(s.heapPeak), "含 JavaScript 物件開銷", [b.heapPeak, s.heapPeak]),
      row("Number of blocks", b.nBlocks, s.nBlocks, "", [b.nBlocks, s.nBlocks]),
      row("Intermediate files", `${b.interFiles} 個 · ${fmtB(b.interBytes)}`, `${s.interFiles} 個 · ${fmtB(s.interBytes)}`, "SPIMI 每個 block 都存一次詞的字串；BSBI 只存 4 bytes 的 termID", [b.interBytes, s.interBytes]),
      row("Final index size", fmtB(b.indexBytes), fmtB(s.indexBytes), "完全相同（同一種格式、同樣的內容）", [b.indexBytes, s.indexBytes]),
      row("Implementation complexity", `${L.bsbi} 行；需全域 termID 字典、pairs 排序`, `${L.spimi} 行；不需 termID，但 postings 要動態加倍`, "兩者共用合併程式 " + L.sharedMerge + " 行"),
    ].join("") + `</tbody></table><p class="small muted">紅字為較小（較好）的一方。</p>`;
    const g = R.sortMode[R.sortMode.length - 1];
    $("#cmp-finding").innerHTML = `<p><strong>理論上 SPIMI 不用排序 pairs，應該比較快；但在這份實作中 BSBI 比較快，因為排序並不是瓶頸。</strong>` +
      `BSBI 把 pair 打包成一個數字，用內建的數值排序，${fmtInt(b.pairs)} 個 pairs 只花 ${fmtMs(b.time.sort)}，約佔總時間 ${Math.round(b.time.sort / b.time.total * 100)}%；` +
      `SPIMI 雖然不用排序 pairs，但每換一個 block 都要為每個詞重新建立物件與陣列，中間檔也比較大，這些成本超過了它省下的排序時間。</p>` +
      `<p>對照實驗：BSBI 改用一般的寫法排序（[termID, docID] 陣列 + 比較函式），排序時間從 ${fmtMs(g.packed.sort)} 增為 ${fmtMs(g.generic.sort)}，總時間 ${fmtMs(g.generic.total)}，就比 SPIMI（${fmtMs(g.spimi.total)}）慢了，符合理論上的預期。所以兩者誰快，取決於排序是不是主要成本。</p>`;

    const sc = R.scale;
    $("#scale-hint").innerHTML = `依 NEWID 順序取前 ${sc.map((x) => fmtInt(x.docs)).join("、")} 篇真實新聞，分別建立索引。`;
    $("#scale-table").innerHTML = table([{ t: "文件數", num: true }, { t: "詞彙量", num: true }, { t: "BSBI 時間", num: true }, { t: "SPIMI 時間", num: true }, { t: "block 數 B／S", num: true }, { t: "BSBI termID 字典", num: true }],
      sc.map((x) => `<tr><td class="num">${fmtInt(x.docs)}</td><td class="num">${fmtInt(x.bsbi.vocab)}</td><td class="num${x.bsbi.time.total < x.spimi.time.total ? " best" : ""}">${fmtMs(x.bsbi.time.total)}</td><td class="num${x.spimi.time.total < x.bsbi.time.total ? " best" : ""}">${fmtMs(x.spimi.time.total)}</td>` +
        `<td class="num">${x.bsbi.nBlocks}／${x.spimi.nBlocks}</td><td class="num">${fmtB(x.bsbi.memory.termIdDict)}</td></tr>`).concat(scaleExtrap().map((x) =>
        `<tr class="dim-row"><td class="num">${fmtInt(x.n)}（外推）</td><td class="num">約 ${fmtInt(Math.round(x.vocab))}</td><td class="num">約 ${fmtMs(x.tb)}</td><td class="num">約 ${fmtMs(x.ts)}</td><td class="num">約 ${fmtInt(x.bb)}／${fmtInt(x.bs)}</td><td class="num">約 ${fmtB(x.dict)}</td></tr>`)));
    Charts.lineChart($("#scale-chart"), {
      xs: sc.map((x) => x.docs),
      series: ["bsbi", "spimi"].map((k) => ({ name: NAME[k], color: C[k], values: sc.map((x) => x[k].time.total / 1000),
        tips: sc.map((x) => `${x[k].nBlocks} 個 block`) })),
      xMin: 0, yMax: 5 * Math.ceil(Math.max(...sc.map((x) => Math.max(x.bsbi.time.total, x.spimi.time.total) / 1000)) / 5 * 10 + 1e-9) / 10,   // 5 格、每格 0.1 秒的倍數
      xTicks: [0, 5000, 10000, 15000, 20000], xFmt: (v) => fmtInt(v), yFmt: (v) => v.toFixed(1) + " s",
      xLabel: "文件數", yLabel: "建構時間（秒）", xName: "文件數", yName: "時間", tipFmt: (v) => v.toFixed(2) + " s",
      height: 280, width: 820, ml: 56,
    });
    renderScaleFinding();
  }

  // -------------------------------------------------------------------
  // 05 檢索測試
  // -------------------------------------------------------------------
  function initRetrieval() {
    $("#rq-form").addEventListener("submit", (e) => { e.preventDefault(); S.rq.page = 0; doQuery(); });
    seg("#rq-mode", () => { S.rq.page = 0; doQuery(); });
    seg("#rq-index", () => { S.rq.page = 0; doQuery(); });
    $("#rq-results").addEventListener("click", (e) => { const r = e.target.closest(".result"); if (r) openDoc(+r.dataset.id, S.rq.terms); });
    $("#rq-pager").addEventListener("click", (e) => { const b = e.target.closest("button[data-p]"); if (!b) return; S.rq.page = +b.dataset.p; doQuery(); });
    $("#rt-table").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-q]"); if (!tr) return; $("#rq-input").value = tr.dataset.q; S.rq.page = 0; doQuery(); $("#rq-input").scrollIntoView({ behavior: "smooth", block: "center" }); });
    $("#rq-input").value = "oil price";
    renderRetrieval();
  }

  function renderRetrieval() {
    const rt = Experiments.retrievalTest(S.idx);
    const ok = (x) => (x ? '<span class="ok">✓</span>' : '<span class="ng">✗</span>');
    $("#rt-table").innerHTML = table(["", "查詢", "Single-term（各詞 df）", { t: "AND", num: true }, { t: "OR", num: true }, "一致"],
      rt.map((r) => `<tr class="clickable" data-q="${esc(r.q.text)}"><td class="mono small">${r.q.id}</td><td><strong>${esc(r.q.text)}</strong></td>` +
        `<td class="small">${r.single.map((x) => `<span class="mono">${esc(x.term)}</span> ${x.df.join("／")}`).join("<br>")}</td>` +
        `<td class="num">${r.and.n.join(" ／ ")}</td><td class="num">${r.or.n.join(" ／ ")}</td><td>${ok(r.same)}</td></tr>`));
    const fp = ["bsbi", "spimi", "memory"].map((k) => IndexCore.fingerprint(S.idx[k]).hash);
    const allSame = rt.every((r) => r.same) && fp[0] === fp[1] && fp[1] === fp[2];
    $("#rt-finding").innerHTML = `<p><strong>${allSame ? "三份索引的檢索結果完全一致。" : "有結果不一致！"}</strong>除了測試查詢，也把每份索引的全部詞與 postings 計算雜湊值，三者都是 <span class="mono">${fp[0]}</span>，代表每一個詞的 postings 都相同。` +
      `作業建議的 5 組查詢在 1987 年財經新聞中較少出現（例如 information retrieval 只有 ${rt[0].and.n[0]} 篇），所以另外加了 Q6–Q10 路透社常見主題。</p>` +
      `<p class="small">開發時曾出現的不一致：(1) 每個 block 各自編 termID，合併時把不同的詞串在一起 → 改成全域共用 termID；(2) 記憶體滿時文件被切在兩個 block，合併後出現重複 docID → 合併時與上一個 docID 相同就跳過。</p>`;
    doQuery();
  }

  function doQuery() {
    const text = $("#rq-input").value.trim(), mode = segVal("#rq-mode"), which = segVal("#rq-index");
    const qTerms = IRCore.terms(text);
    S.rq.terms = qTerms;
    if (!qTerms.length) { $("#rq-count").textContent = "請輸入至少一個非停用詞。"; $("#rq-results").innerHTML = ""; $("#rq-pager").innerHTML = ""; return; }
    const t0 = performance.now();
    const r = IndexCore.booleanQuery(S.idx[which], qTerms, mode);
    const ms = performance.now() - t0;
    const others = ["bsbi", "spimi", "memory"].map((k) => IndexCore.booleanQuery(S.idx[k], qTerms, mode).docs);
    const same = others.every((d) => d.length === r.docs.length && d.every((x, i) => x === r.docs[i]));
    const termInfo = r.terms.map((t) => `<span class="mono">${esc(t.term)}</span> df ${fmtInt(t.df)}`).join("、");
    const op = mode === "single" ? "single-term" : mode.toUpperCase();
    $("#rq-count").innerHTML = `${NAME[which]}・${op}：${termInfo} → <strong>${fmtInt(r.docs.length)}</strong> 篇（${ms.toFixed(2)} ms${mode !== "single" ? `，比較 ${fmtInt(r.cmp)} 次` : ""}）　` +
      (same ? '<span class="ok">✓ 三份索引結果相同</span>' : '<span class="ng">✗ 三份索引結果不同</span>');
    const per = 10, pages = Math.ceil(r.docs.length / per), p = Math.min(S.rq.page, Math.max(0, pages - 1));
    $("#rq-results").innerHTML = r.docs.slice(p * per, p * per + per).map((id, i) => {
      const d = docOf(id);
      return `<article class="result" data-id="${id}"><div class="result-head"><span class="result-rank">${p * per + i + 1}</span><span class="result-title">${highlight(docTitle(d), qTerms)}</span><span class="result-score">docID ${id}</span></div>
        <div class="result-meta"><span class="mono">NEWID ${esc(d.id)}</span>・${esc(d.date)}・${d.topics.map((t) => `<span class="topic-tag">${esc(t)}</span>`).join(" ") || '<span class="topic-tag">無主題</span>'}</div>
        <div class="result-snippet">${snippet(d, qTerms)}</div></article>`;
    }).join("") || `<p class="empty-state">沒有符合的文件。</p>`;
    $("#rq-pager").innerHTML = pages > 1 ? `<button type="button" class="ghost" data-p="${p - 1}" ${p === 0 ? "disabled" : ""}>上一頁</button><span>${p + 1} / ${pages}</span><button type="button" class="ghost" data-p="${p + 1}" ${p >= pages - 1 ? "disabled" : ""}>下一頁</button><span class="muted small">依 docID 排序（布林檢索不計分）</span>` : "";
  }

  // -------------------------------------------------------------------
  // 07 結論
  // -------------------------------------------------------------------

  function initNavHighlight() {
    const links = $$(".section-nav a");
    const secs = links.map((a) => document.querySelector(a.getAttribute("href")));
    const onScroll = () => {
      let cur = 0;
      secs.forEach((s, i) => { if (s.getBoundingClientRect().top < 120) cur = i; });
      links.forEach((a, i) => a.classList.toggle("active", i === cur));
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  init().catch((e) => {
    console.error(e);
    $("#loading").textContent = "載入失敗：" + e.message + "（請透過網頁伺服器開啟，直接開啟檔案會被瀏覽器擋下）";
  });
})();
