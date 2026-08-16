/* ════════════════════════════════════════════════════════════
 * fallback-charts.js — Chart.js フォールバックレンダラ
 *
 * index.html の CDN 読み込みが失敗した環境（オフライン・社内プロキシ等）
 * でもグラフが描画されるよう、Chart.js と同じ new/update インターフェースで
 * 内蔵SVGレンダラを提供する。Chart.js が使える場合は何もしない。
 *
 * 対応チャート: line（折れ線・塗りなし）/ doughnut（ゲージ）のみ。
 * 本ダッシュボードの用途に最小限定。
 * ════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  if (typeof window === 'undefined') return;
  if (window.__CHARTJS_OK__ && typeof window.Chart !== 'undefined') return; // Chart.jsが使える → 何もしない

  var SVGNS = 'http://www.w3.org/2000/svg';
  var CSS = {
    ink2:  '#c3c2b7',   /* 軸ラベル */
    ink3:  '#898781',   /* 補助 */
    grid:  '#2c2c2a',   /* グリッド線（1px solid） */
    font:  '11px system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif'
  };

  function el(name, attrs) {
    var n = document.createElementNS(SVGNS, name);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }

  /* ── 折れ線チャート ──
   * spec: { labels:[], series:[{label, color, data:[]}] } */
  function renderLine(canvas, spec, W, H) {
    var padL = 52, padR = 14, padT = 12, padB = 30;
    var iw = W - padL - padR, ih = H - padT - padB;

    /* Y軸スケール: 0固定・データ最大値を切り上げて綺麗な目盛りに */
    var maxV = 0;
    spec.series.forEach(function (s) {
      s.data.forEach(function (v) { if (v > maxV) maxV = v; });
    });
    var step = niceStep(maxV || 1);
    var yMax = Math.ceil((maxV * 1.08) / step) * step;

    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, width: '100%', height: H });
    svg.style.display = 'block';

    /* 横グリッド + Y軸目盛り（右寄せ・tabular） */
    var ticks = Math.min(5, Math.round(yMax / step));
    for (var i = 0; i <= ticks; i++) {
      var vy = padT + ih - (ih * i / ticks);
      svg.appendChild(el('line', { x1: padL, y1: vy, x2: W - padR, y2: vy, stroke: CSS.grid, 'stroke-width': 1 }));
      var txt = el('text', { x: padL - 8, y: vy + 4, 'text-anchor': 'end', fill: CSS.ink3, 'font-size': 10.5 });
      txt.style.fontVariantNumeric = 'tabular-nums';
      txt.textContent = fmtNum(step * i);
      svg.appendChild(txt);
    }

    /* X軸ラベル（先頭・中央・末尾の3箇所のみ — ラベル過密を避ける） */
    var n = spec.labels.length;
    [0, Math.floor((n - 1) / 2), n - 1].forEach(function (idx, k) {
      if (idx < 0 || !spec.labels[idx]) return;
      var vx = padL + (iw * (n <= 1 ? 0 : idx / (n - 1)));
      var anchor = k === 0 ? 'start' : (k === 2 ? 'end' : 'middle');
      var t = el('text', { x: vx, y: H - 8, 'text-anchor': anchor, fill: CSS.ink3, 'font-size': 10.5 });
      t.textContent = spec.labels[idx];
      svg.appendChild(t);
    });

    /* 系列（2px・丸角。塗りなし — 単純折れ線） */
    spec.series.forEach(function (s) {
      if (!s.data.length) return;
      var pts = s.data.map(function (v, idx) {
        var x = padL + (iw * (s.data.length <= 1 ? 0 : idx / (s.data.length - 1)));
        var y = padT + ih - ih * (v / yMax);
        return x.toFixed(1) + ',' + y.toFixed(1);
      });
      svg.appendChild(el('polyline', {
        points: pts.join(' '), fill: 'none', stroke: s.color,
        'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'
      }));
      /* 終点マーカー（≥8px・サーフェスリング付き） */
      var lastV = s.data[s.data.length - 1];
      var lx = padL + iw, ly = padT + ih - ih * (lastV / yMax);
      svg.appendChild(el('circle', { cx: lx, cy: ly, r: 5, fill: '#14181d' }));
      svg.appendChild(el('circle', { cx: lx, cy: ly, r: 4, fill: s.color }));
    });

    return svg;
  }

  /* ── ドーナツ（ゲージ） ── */
  function renderDoughnut(canvas, spec, W, H) {
    var cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 22, r = R - 17;
    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, width: '100%', height: H });
    svg.style.display = 'block';

    /* トラック（ベース） */
    svg.appendChild(arcPath(cx, cy, R, r, 0, Math.PI * 2, '#1b2129', false));

    var total = spec.data.reduce(function (a, b) { return a + b; }, 0) || 1;
    var a0 = -Math.PI / 2;
    spec.data.forEach(function (v, i) {
      if (v <= 0) return;
      var a1 = a0 + Math.PI * 2 * (v / total);
      /* 2pxのサーフェンスギャップ: 少し内側に縮める */
      svg.appendChild(arcPath(cx, cy, R, r, a0 + 0.02, a1 - 0.02, spec.colors[i], true));
      a0 = a1;
    });

    /* 中央に最新値 */
    var t1 = el('text', { x: cx, y: cy - 4, 'text-anchor': 'middle', fill: '#ffffff', 'font-size': 21, 'font-weight': 700 });
    t1.textContent = spec.center || '';
    svg.appendChild(t1);
    var t2 = el('text', { x: cx, y: cy + 16, 'text-anchor': 'middle', fill: CSS.ink3, 'font-size': 11 });
    t2.textContent = spec.centerSub || '';
    svg.appendChild(t2);

    return svg;
  }

  function arcPath(cx, cy, R, r, a0, a1, color, withGap) {
    var large = (a1 - a0) > Math.PI ? 1 : 0;
    var x0 = cx + R * Math.cos(a0), y0 = cy + R * Math.sin(a0);
    var x1 = cx + R * Math.cos(a1), y1 = cy + R * Math.sin(a1);
    var x2 = cx + r * Math.cos(a1), y2 = cy + r * Math.sin(a1);
    var x3 = cx + r * Math.cos(a0), y3 = cy + r * Math.sin(a0);
    var d = 'M' + x0 + ',' + y0 +
            ' A' + R + ',' + R + ' 0 ' + large + ' 1 ' + x1 + ',' + y1 +
            ' L' + x2 + ',' + y2 +
            ' A' + r + ',' + r + ' 0 ' + large + ' 0 ' + x3 + ',' + y3 + ' Z';
    return el('path', { d: d, fill: color, stroke: '#14181d', 'stroke-width': withGap ? 2 : 0 });
  }

  /* ── 補助 ── */
  function niceStep(maxV) {
    var pow = Math.pow(10, Math.floor(Math.log10(maxV)));
    var f = maxV / pow;
    var nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return (nf * pow) / 5;   /* 目盛り5本になるよう調整 */
  }

  function fmtNum(v) {
    if (v >= 100) return String(Math.round(v));
    if (v >= 10)  return String(Math.round(v * 10) / 10);
    return String(Math.round(v * 100) / 100);
  }

  /* ── Chart互換ラッパ ──
   * new FallbackChart(canvas, config).update(data) のみサポート。 */
  function FallbackChart(canvas, config) {
    this.canvas = canvas;
    this.config = config;
    this.data = config.data || { labels: [], datasets: [] };
    canvas.style.position = 'relative';
    this.update(this.data);
  }

  FallbackChart.prototype.update = function (data) {
    /* Chart.js互換: 引数なし呼び出しでは this.data を使い直描画。
     * 引数あり（初期化時）は this.data を差し替える。 */
    if (data && data.datasets) this.data = data;
    var canvas = this.canvas;
    var parent = canvas.parentElement;
    if (!parent) return;   // DOM接続前（テスト・初期化順の安全ガード）
    var W = Math.max(320, parent.clientWidth || 640);
    var H = parseInt(canvas.getAttribute('height') || '300', 10);
    var type = this.config.type;

    /* 既存のフォールバックSVGを除去（canvas自体は非表示化して保持） */
    canvas.style.display = 'none';
    var old = parent.querySelector('.fb-svg');
    if (old) old.remove();

    var svg;
    if (type === 'doughnut') {
      var colors = data.datasets[0].backgroundColor;
      var center = (this.config.options && this.config.options.plugins &&
                    this.config.options.plugins.centerText) || {};
      svg = renderDoughnut(canvas, {
        data: data.datasets[0].data,
        colors: Array.isArray(colors) ? colors : [colors],
        center: center.text || '',
        centerSub: center.sub || ''
      }, W, H);
    } else {
      svg = renderLine(canvas, {
        labels: data.labels || [],
        series: (data.datasets || []).map(function (ds) {
          return { label: ds.label, color: Array.isArray(ds.borderColor) ? ds.borderColor[0] : ds.borderColor, data: ds.data || [] };
        })
      }, W, H);
    }
    svg.classList.add('fb-svg');
    parent.appendChild(svg);
  };

  FallbackChart.prototype.destroy = function () {
    var parent = this.canvas.parentElement;
    if (!parent) return;
    var old = parent.querySelector('.fb-svg');
    if (old) old.remove();
  };

  window.Chart = FallbackChart;
  window.__FALLBACK_CHARTS__ = true;
})();
