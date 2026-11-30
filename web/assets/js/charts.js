/*
 * charts.js
 * ---------
 * 純 SVG 圖表（不使用外部套件）：分組長條圖、水平長條圖、折線圖、堆疊長條圖。
 * 所有圖形元素帶 data-tip 屬性，滑鼠移上去會顯示提示框。
 * 對外公開為 Charts。
 */
(function (global) {
  "use strict";

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const f3 = (x) => (x == null || isNaN(x) ? "–" : x.toFixed(3));

  // ---- 提示框 ----
  function bindTips(root) {
    const tip = document.getElementById("chart-tip");
    if (!tip || !root) return;
    root.addEventListener("mousemove", (e) => {
      const t = e.target.closest("[data-tip]");
      if (!t) { tip.style.display = "none"; return; }
      tip.innerHTML = t.getAttribute("data-tip");
      tip.style.display = "block";
      const x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      const y = e.clientY + 16 + tip.offsetHeight > window.innerHeight ? e.clientY - tip.offsetHeight - 10 : e.clientY + 16;
      tip.style.left = x + "px"; tip.style.top = y + "px";
    });
    root.addEventListener("mouseleave", () => { tip.style.display = "none"; });
  }

  // 只有上方圓角的長條（貼齊基準線）
  function barPath(x, y, w, h, r) {
    if (h <= 0.5) return `M${x},${y + h}h${w}`;
    r = Math.min(r, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }
  // 水平長條（右側圓角，起點在 x0）
  function hbarPath(x0, y, len, h, r) {
    const dir = len >= 0 ? 1 : -1, L = Math.abs(len);
    if (L <= 0.5) return `M${x0},${y}v${h}`;
    r = Math.min(r, h / 2, L);
    const x1 = x0 + dir * L;
    return `M${x0},${y}H${x1 - dir * r}Q${x1},${y} ${x1},${y + r}V${y + h - r}Q${x1},${y + h} ${x1 - dir * r},${y + h}H${x0}Z`;
  }

  // ---- 分組長條圖 ----
  // opts: { cats: [{label, sub}], series: [{name, color, values}], max, height, ref: [value per cat] | number, refLabel, fmt, yLabel }
  function groupedBar(el, opts) {
    const nLines = Math.max(1, ...opts.cats.map((c) => (c.lines ? c.lines.length : 1 + (c.sub ? 1 : 0))));
    const W = opts.width || 640, H = opts.height || 300, ml = 40, mr = 10, mt = 14, mb = 18 + nLines * 14;
    const max = opts.max || Math.max(...opts.series.flatMap((s) => s.values)) || 1;
    const nC = opts.cats.length, nS = opts.series.length;
    const cw = (W - ml - mr) / nC, gap = 2, bw = Math.min(26, (cw * 0.78 - gap * (nS - 1)) / nS);
    const Y = (v) => mt + (H - mt - mb) * (1 - v / max);
    const fmt = opts.fmt || f3;
    let g = "";
    const ticks = opts.ticks || [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
    ticks.forEach((t) => {
      g += `<line class="grid" x1="${ml}" x2="${W - mr}" y1="${Y(t)}" y2="${Y(t)}"/><text class="tick" x="${ml - 6}" y="${Y(t) + 4}" text-anchor="end">${opts.tickFmt ? opts.tickFmt(t) : +t.toFixed(2)}</text>`;
    });
    opts.cats.forEach((c, i) => {
      const x0 = ml + i * cw + (cw - (bw * nS + gap * (nS - 1))) / 2;
      opts.series.forEach((s, j) => {
        const v = s.values[i];
        const x = x0 + j * (bw + gap), y = Y(Math.max(0, v));
        const tip = `<b>${esc(c.tipLabel || c.label)}</b><br>${esc(s.name)}：${fmt(v)}${s.tips && s.tips[i] ? "<br>" + s.tips[i] : ""}`;
        g += `<path class="bar" d="${barPath(x, y, bw, Y(0) - y, 4)}" fill="${s.color}" data-tip="${esc(tip)}"/>`;
        if (opts.showValues) g += `<text class="val-label" x="${x + bw / 2}" y="${y - 3}" text-anchor="middle">${opts.valueFmt ? opts.valueFmt(v) : fmt(v)}</text>`;
        // 透明的大範圍感應區
        g += `<rect x="${x - 1}" y="${mt}" width="${bw + 2}" height="${H - mt - mb}" fill="transparent" data-tip="${esc(tip)}"/>`;
      });
      if (opts.ref != null) {
        const rv = Array.isArray(opts.ref) ? opts.ref[i] : opts.ref;
        if (rv != null) g += `<line class="ref-line" x1="${ml + i * cw + 4}" x2="${ml + (i + 1) * cw - 4}" y1="${Y(rv)}" y2="${Y(rv)}" data-tip="${esc(`${opts.refLabel || "參考線"}：${fmt(rv)}`)}"/>`;
      }
      const lines = c.lines || [c.label].concat(c.sub ? [c.sub] : []);
      lines.forEach((ln, li) => {
        const last = li === lines.length - 1 && lines.length > 1;
        g += `<text class="${last ? "tick" : "cat-label"}" x="${ml + i * cw + cw / 2}" y="${H - mb + 16 + li * 14}" text-anchor="middle">${esc(ln)}</text>`;
      });
    });
    g += `<line class="base" x1="${ml}" x2="${W - mr}" y1="${Y(0)}" y2="${Y(0)}"/>`;
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
    bindTips(el);
  }

  // ---- 水平長條圖（文件向量組成）----
  // items: [{label, value, color, tip}]
  function hbar(el, items, opts) {
    opts = opts || {};
    const rowH = 20, W = opts.width || 520, ml = 120, mr = 50, mt = 4;
    const H = mt + items.length * rowH + 8;
    const max = Math.max(...items.map((d) => d.value)) || 1;
    const X = (v) => ml + (v / max) * (W - ml - mr);
    let g = "";
    items.forEach((d, i) => {
      const y = mt + i * rowH;
      g += `<text class="cat-label" x="${ml - 8}" y="${y + 14}" text-anchor="end" style="font-family:var(--mono)">${esc(d.label)}</text>`;
      g += `<path class="bar" d="${hbarPath(ml, y + 4, X(d.value) - ml, rowH - 8, 3)}" fill="${d.color}" data-tip="${esc(d.tip || "")}"/>`;
      g += `<text class="val-label" x="${X(d.value) + 4}" y="${y + 14}">${d.value.toFixed(2)}</text>`;
      g += `<rect x="0" y="${y}" width="${W}" height="${rowH}" fill="transparent" data-tip="${esc(d.tip || "")}"/>`;
    });
    g += `<line class="base" x1="${ml}" x2="${ml}" y1="${mt}" y2="${H - 4}"/>`;
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
    bindTips(el);
  }

  // ---- 折線圖 ----
  // opts: { xs: [x...], series: [{name, color, values, dash}], xLabel, yLabel, yFmt, xFmt, logX, height, width, ref:{value,label}, steps }
  function lineChart(el, opts) {
    const W = opts.width || 640, H = opts.height || 280, ml = opts.ml || 56, mr = 16, mt = 14, mb = 40;
    const xs = opts.xs, all = opts.series.flatMap((s) => s.values).concat(opts.ref ? [opts.ref.value] : []);
    const yMax = opts.yMax || (Math.max(...all) * 1.08 || 1), yMin = 0;
    const lx = (v) => (opts.logX ? Math.log10(v) : v);
    const x0 = lx(opts.xMin != null ? opts.xMin : Math.min(...xs)), x1 = lx(opts.xMax != null ? opts.xMax : Math.max(...xs));
    const X = (v) => ml + ((lx(v) - x0) / (x1 - x0 || 1)) * (W - ml - mr);
    const Y = (v) => mt + (H - mt - mb) * (1 - (v - yMin) / (yMax - yMin));
    const yFmt = opts.yFmt || ((v) => +v.toFixed(2)), xFmt = opts.xFmt || ((v) => v);
    let g = "";
    const nt = 5;
    for (let k = 0; k <= nt; k++) {
      const v = yMin + (yMax - yMin) * k / nt;
      g += `<line class="grid" x1="${ml}" x2="${W - mr}" y1="${Y(v)}" y2="${Y(v)}"/><text class="tick" x="${ml - 6}" y="${Y(v) + 4}" text-anchor="end">${yFmt(v)}</text>`;
    }
    (opts.xTicks || xs).forEach((v) => { g += `<text class="tick" x="${X(v)}" y="${H - mb + 16}" text-anchor="middle">${xFmt(v)}</text>`; });
    if (opts.xLabel) g += `<text class="axis-label" x="${(ml + W - mr) / 2}" y="${H - 6}" text-anchor="middle">${esc(opts.xLabel)}</text>`;
    if (opts.yLabel) g += `<text class="axis-label" x="${ml}" y="${mt - 4}" text-anchor="start">${esc(opts.yLabel)}</text>`;
    if (opts.ref) g += `<line class="ref-line" x1="${ml}" x2="${W - mr}" y1="${Y(opts.ref.value)}" y2="${Y(opts.ref.value)}"/><text class="ref-text" x="${W - mr - 4}" y="${Y(opts.ref.value) - 5}" text-anchor="end">${esc(opts.ref.label)}</text>`;
    opts.series.forEach((s) => {
      const pts = s.values.map((v, i) => [X(xs[i]), Y(v)]);
      let d;
      if (opts.steps) {
        d = pts.map((p, i) => (i ? `L${p[0].toFixed(1)},${pts[i - 1][1].toFixed(1)}L${p[0].toFixed(1)},${p[1].toFixed(1)}` : `M${p[0].toFixed(1)},${p[1].toFixed(1)}`)).join("");
      } else d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("");
      g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""} stroke-linejoin="round"/>`;
      if (!opts.noDots) pts.forEach((p, i) => {
        const tip = `<b>${esc(s.name)}</b><br>${esc(opts.xName || "x")}：${xFmt(xs[i])}<br>${esc(opts.yName || "y")}：${(opts.tipFmt || yFmt)(s.values[i])}${s.tips && s.tips[i] ? "<br>" + s.tips[i] : ""}`;
        g += `<circle class="pt" cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="4" fill="${s.color}" stroke="#FFFDF8" stroke-width="1.5" data-tip="${esc(tip)}"/>`;
      });
    });
    if (opts.marks) opts.marks.forEach((m) => {
      g += `<line x1="${X(m.x)}" x2="${X(m.x)}" y1="${mt}" y2="${H - mb}" stroke="${m.color}" stroke-width="1" stroke-dasharray="2 3" opacity="0.7" data-tip="${esc(m.tip || "")}"/>`;
    });
    g += `<line class="base" x1="${ml}" x2="${W - mr}" y1="${Y(0)}" y2="${Y(0)}"/>`;
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
    bindTips(el);
  }

  // ---- 堆疊水平長條（時間拆解）----
  // rows: [{label, parts:[{name, value, color}]}]
  function stackedBar(el, rows, opts) {
    opts = opts || {};
    const rowH = 34, W = opts.width || 640, ml = opts.labelWidth || 90, mr = 70, mt = 6;
    const H = mt + rows.length * rowH + 22;
    const max = opts.max || Math.max(...rows.map((r) => r.parts.reduce((s, p) => s + p.value, 0))) || 1;
    const X = (v) => (v / max) * (W - ml - mr);
    const fmt = opts.fmt || ((v) => v.toFixed(0));
    let g = "";
    [0, 0.25, 0.5, 0.75, 1].forEach((t) => {
      g += `<line class="grid" x1="${ml + X(t * max)}" x2="${ml + X(t * max)}" y1="${mt}" y2="${H - 20}"/><text class="tick" x="${ml + X(t * max)}" y="${H - 6}" text-anchor="middle">${fmt(t * max)}</text>`;
    });
    rows.forEach((r, i) => {
      const y = mt + i * rowH + 6;
      let x = ml, tot = 0;
      g += `<text class="cat-label" x="${ml - 8}" y="${y + 15}" text-anchor="end" style="font-weight:600">${esc(r.label)}</text>`;
      r.parts.forEach((p) => {
        const w = X(p.value);
        const tip = `<b>${esc(r.label)}</b> · ${esc(p.name)}<br>${fmt(p.value)}${opts.unit || ""}`;
        g += `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(0, w - 1).toFixed(1)}" height="${rowH - 12}" fill="${p.color}" rx="2" data-tip="${esc(tip)}"/>`;
        if (w > 34) g += `<text x="${(x + w / 2).toFixed(1)}" y="${y + 15}" text-anchor="middle" style="font-size:10px;fill:#fff;font-family:var(--mono);pointer-events:none">${fmt(p.value)}</text>`;
        x += w; tot += p.value;
      });
      g += `<text class="val-label" x="${x + 5}" y="${y + 15}">${fmt(tot)}${opts.unit || ""}</text>`;
    });
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
    bindTips(el);
  }

  global.Charts = { esc, f3, bindTips, groupedBar, hbar, lineChart, stackedBar };
})(window);
