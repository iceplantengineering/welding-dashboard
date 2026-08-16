/* ════════════════════════════════════════════════════════════
 * app.js — ダッシュボードUI制御
 * 車体溶接工程モニタリングダッシュボード
 *
 * 構成:
 *   1. タブ切替
 *   2. シミュレーションドライバ（速度切替・一時停止・リセット）
 *   3. 稼働状況タブ（SVGレイアウト図・KPI・打点進捗・設備一覧）
 *   4. 消費電力タブ（Chart.js折れ線・設備別バー・内訳テーブル）
 *   5. CO2タブ（累積ゲージ・レート折れ線）
 *   6. トレーサビリティタブ（VIテーブル・検索/フィルタ）
 *   7. イベントログタブ
 * ════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var DD = window.DummyData;
  var WS = window.WeldSim;
  var SPEC = WS.SPEC;

  /* カテゴリカル色（dataviz検証済み順序・dark surface用） */
  var C = {
    blue:    '#3987e5',   /* 総電力・LD */
    orange:  '#d95926',   /* WR1 */
    aqua:    '#199e70',   /* WR2・累積CO2 */
    yellow:  '#c98500',   /* WR3・CO2レート */
    magenta: '#d55181',   /* WR4 */
    gray:    '#898781'    /* 強調以外 (de-emphasis) */
  };
  var EQUIP_COLOR = { LD: C.blue, WR1: C.orange, WR2: C.aqua, WR3: C.yellow, WR4: C.magenta, ULD: C.blue, JIG: C.gray };
  var STATE_LABEL = { running: '稼働', idle: '待機', down: '停止', error: 'エラー' };

  /* ══════════ DOMハンドル ══════════ */
  function $(id) { return document.getElementById(id); }
  var dom = {};
  ['elapsed-time', 'line-status', 'kpi-cycle-phase', 'kpi-cycle-elapsed', 'kpi-cycle-bar',
   'kpi-current-vi', 'kpi-cycle-count', 'kpi-ct-avg', 'kpi-ct-last', 'kpi-availability',
   'kpi-stops', 'kpi-built', 'kpi-weld-points', 'layout-svg', 'weld-progress',
   'equipment-table', 'kpi-power-now', 'kpi-power-avg', 'kpi-power-peak', 'kpi-energy',
   'kpi-energy-rate', 'kpi-power-samples', 'power-breakdown-table', 'kpi-co2-total', 'kpi-co2-rate',
   'kpi-co2-per-unit', 'kpi-co2-trees', 'kpi-log-total', 'kpi-log-down', 'kpi-log-cycles',
   'kpi-log-mttr', 'kpi-log-mtbf', 'trace-search', 'trace-filter', 'trace-count',
   'trace-table', 'log-search', 'log-filter', 'log-table', 'footer-note', 'pause-btn', 'reset-btn'
  ].forEach(function (id) { dom[id] = $(id); });

  /* ══════════ 1. タブ切替 ══════════ */
  var tabBtns = Array.prototype.slice.call(document.querySelectorAll('.tab-btn'));
  tabBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      tabBtns.forEach(function (b) {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      document.querySelectorAll('.panel').forEach(function (p) {
        p.classList.toggle('active', p.id === btn.getAttribute('aria-controls'));
        if (p.id === btn.getAttribute('aria-controls')) p.removeAttribute('hidden');
        else p.setAttribute('hidden', '');
      });
      /* タブ切替直後にグラフを再フィット（非表示パネル内ではCanvasがsize 0になる対策） */
      requestAnimationFrame(refitCharts);
    });
  });

  /* ══════════ 2. シミュレーションドライバ ══════════ */
  var sim = new WS.Simulator(20260816);
  var speed = 1;
  var paused = false;
  var lastTick = null;

  /* 60fpsでrAFを回し、実経過時間 × speed をシミュレーションに投入。
   * 大きなdtで一気に進めるとフェーズ遷移のオーバーランが荒れるため、
   * 1フレームあたりの投入量を2秒(×speed)に制限。 */
  function frame(ts) {
    if (lastTick === null) lastTick = ts;
    var realDt = (ts - lastTick) / 1000;   // 秒
    lastTick = ts;
    if (!paused && realDt > 0) {
      var simDt = Math.min(realDt, 0.25) * speed;   // バックグラウンド復帰時の暴走防止
      sim.step(simDt);
    }
    render();
    requestAnimationFrame(frame);
  }

  /* 速度ボタン */
  var speedBtns = Array.prototype.slice.call(document.querySelectorAll('.speed-btn[data-speed]'));
  speedBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      speed = +btn.dataset.speed;
      speedBtns.forEach(function (b) { b.classList.toggle('active', b === btn); });
    });
  });
  var defaultSpeedBtn = speedBtns.filter(function (b) { return b.dataset.speed === '1'; })[0];
  if (defaultSpeedBtn) defaultSpeedBtn.classList.add('active');

  dom['pause-btn'].addEventListener('click', function () {
    paused = !paused;
    this.setAttribute('aria-pressed', String(paused));
    this.textContent = paused ? '▶ 再開' : '⏸ 一時停止';
  });

  dom['reset-btn'].addEventListener('click', function () {
    sim.reset(Math.floor(Math.random() * 1e9));   // 新シードで再スタート
    charts.power && charts.power.update(emptyLineData());
    charts.equipPower && charts.equipPower.update(emptyEquipData());
    charts.co2 && charts.co2.update(emptyLineData());
    charts.co2Rate && charts.co2Rate.update(emptyLineData());
  });

  /* ══════════ 3. SVG設備レイアウト図 ══════════
   * 流れ: 左 コンベア → LD → [JIG + WR1..4 囲み] → ULD → 右 コンベア */

  var SVGNS = 'http://www.w3.org/2000/svg';
  function sv(name, attrs, text) {
    var n = document.createElementNS(SVGNS, name);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  }

  /* ノード座標定義（viewBox 1120×560） */
  var LAYOUT = {
    conveyorY: 280,
    nodes: {
      LD:  { x: 130,  y: 200, w: 150, h: 110, label: 'ローディング', sub: 'LOADING ROBOT' },
      JIG: { x: 470,  y: 330, w: 180, h: 92,  label: '溶接ジグ',    sub: 'WELDING JIG' },
      WR1: { x: 350,  y: 60,  w: 130, h: 92,  label: '溶接 #1',     sub: '23点' },
      WR2: { x: 495,  y: 60,  w: 130, h: 92,  label: '溶接 #2',     sub: '26点' },
      WR3: { x: 640,  y: 60,  w: 130, h: 92,  label: '溶接 #3',     sub: '18点' },
      WR4: { x: 785,  y: 60,  w: 130, h: 92,  label: '溶接 #4',     sub: '30点' },
      ULD: { x: 1020, y: 200, w: 150, h: 110, label: 'アンローディング', sub: 'UNLOADING ROBOT' }
    }
  };

  var svgRefs = {};   // id → {group, statusTxt, detailTxt, bar, barBg, part}

  function buildLayout() {
    var svg = dom['layout-svg'];
    svg.innerHTML = '';

    /* 溶接ステーションの囲み */
    svg.appendChild(sv('rect', { x: 322, y: 30, width: 620, height: 420, rx: 12, class: 'ly-zone' }));
    var zoneLabel = sv('text', { x: 340, y: 50, class: 'ly-sublabel' }, 'WELDING STATION — 4 ROBOTS PARALLEL');
    svg.appendChild(zoneLabel);

    /* コンベア（メインライン） */
    svg.appendChild(sv('line', { x1: 20, y1: LAYOUT.conveyorY, x2: 1100, y2: LAYOUT.conveyorY, class: 'ly-conveyor' }));
    svg.appendChild(sv('line', { x1: 20, y1: LAYOUT.conveyorY, x2: 1100, y2: LAYOUT.conveyorY, class: 'ly-conveyor-dash' }));
    svg.appendChild(sv('text', { x: 24, y: 264, class: 'ly-sublabel' }, '▶ BODY CONVEYOR'));

    /* ワーク（車体パネル）流れ: welding中はジグ上、それ以外はコンベア上を移動 */
    var part = sv('g', { class: 'ly-part-flow' });
    part.appendChild(sv('rect', { x: -26, y: -16, width: 52, height: 32, rx: 5, class: 'ly-part' }));
    part.appendChild(sv('circle', { cx: -13, cy: 18, r: 5, class: 'ly-part' }));
    part.appendChild(sv('circle', { cx: 13,  cy: 18, r: 5, class: 'ly-part' }));
    svg.appendChild(part);

    /* 設備ノード */
    sim.order.forEach(function (id) {
      var def = LAYOUT.nodes[id];
      if (!def) return;
      var g = sv('g', { class: 'equip-node', 'data-id': id, 'data-state': 'idle' });
      g.appendChild(sv('rect', { x: def.x, y: def.y, width: def.w, height: def.h, rx: 8, class: 'node-box' }));
      g.appendChild(sv('text', { x: def.x + def.w / 2, y: def.y + 22, 'text-anchor': 'middle', class: 'node-name' }, def.label));
      g.appendChild(sv('text', { x: def.x + def.w / 2, y: def.y + 36, 'text-anchor': 'middle', class: 'node-detail' }, def.sub));

      var statusTxt = sv('text', { x: def.x + def.w / 2, y: def.y + def.h - 12, 'text-anchor': 'middle', class: 'node-status-txt' }, '待機');
      g.appendChild(statusTxt);
      var detailTxt = sv('text', { x: def.x + def.w / 2, y: def.y + 56, 'text-anchor': 'middle', class: 'node-detail' }, '');
      g.appendChild(detailTxt);

      /* 打点プログレスバー（溶接ロボットのみ） */
      var bar = null, barBg = null;
      if (id.indexOf('WR') === 0) {
        barBg = sv('rect', { x: def.x + 14, y: def.y + def.h - 34, width: def.w - 28, height: 8, rx: 4, class: 'node-bar-bg' });
        bar   = sv('rect', { x: def.x + 14, y: def.y + def.h - 34, width: 0, height: 8, rx: 4, class: 'node-bar' });
        g.appendChild(barBg);
        g.appendChild(bar);
      }

      /* ロボットアームの簡易アイコン（円+関節） */
      var armCx = def.x + def.w / 2, armCy = def.y + 66;
      if (id === 'LD' || id === 'ULD' || id.indexOf('WR') === 0) {
        g.appendChild(sv('circle', { cx: armCx - 18, cy: armCy + 6, r: 9, fill: 'none', stroke: '#3d4650', 'stroke-width': 2 }));
        g.appendChild(sv('circle', { cx: armCx + 4,  cy: armCy - 2, r: 7, fill: 'none', stroke: '#3d4650', 'stroke-width': 2 }));
        g.appendChild(sv('line', { x1: armCx - 12, y1: armCy + 3, x2: armCx + 1, y2: armCy, stroke: '#3d4650', 'stroke-width': 2 }));
        g.appendChild(sv('line', { x1: armCx + 6, y1: armCy + 1, x2: armCx + 20, y2: armCy + 10, stroke: '#3d4650', 'stroke-width': 2 }));
      }

      svg.appendChild(g);
      svgRefs[id] = { group: g, statusTxt: statusTxt, detailTxt: detailTxt, bar: bar, def: def };
    });

    /* ワーク位置はsvg直下で管理 */
    svgRefs.__part = part;
  }

  function updateLayout(sum) {
    sim.order.forEach(function (id) {
      var e = sim.equipments[id];
      var ref = svgRefs[id];
      if (!ref) return;
      ref.group.setAttribute('data-state', e.state);
      ref.group.classList.toggle('down-pulse', e.state === 'down');
      ref.statusTxt.textContent = STATE_LABEL[e.state] + (e.state === 'down' ? '・' + e.downReason.code : '');
      ref.detailTxt.textContent = e.stateDetail;
      if (ref.bar) {
        var pct = e.points ? Math.min(100, (e.donePoints / e.points) * 100) : 0;
        ref.bar.setAttribute('width', String(((ref.def.w - 28) * pct) / 100));
        ref.bar.setAttribute('fill', e.state === 'down' ? '#d03b3b' : EQUIP_COLOR[id]);
      }
    });

    /* ワーク位置アニメーション: フェーズと進捗からX座標を補間 */
    var part = svgRefs.__part;
    if (part) {
      var p = 0;
      if (sum.phase === 'loading')        p = 60 + 100 * sum.progress;         // 左→ジグ前
      else if (sum.phase === 'welding')   p = 160 + 320 * sum.progress;        // ステーション内
      else                                 p = 480 + 480 * sum.progress;       // ジグ→右端
      var y = (sum.phase === 'welding') ? 300 : LAYOUT.conveyorY;
      part.setAttribute('transform', 'translate(' + p.toFixed(1) + ',' + y + ')');
    }
  }

  /* ══════════ 4. チャート（Chart.js / フォールバック共用ラッパ） ══════════ */
  var charts = {};
  var chartReady = typeof window.Chart !== 'undefined';

  function chartDefaults() {
    if (!chartReady || window.__FALLBACK_CHARTS__) return;
    Chart.defaults.color = '#898781';
    Chart.defaults.borderColor = '#2c2c2a';
    Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif';
    Chart.defaults.font.size = 11;
    Chart.defaults.animation.duration = 0;
  }

  function baseScales(yTitle) {
    var s = {
      x: { ticks: { maxTicksLimit: 8, maxRotation: 0 }, grid: { display: false } },
      y: { beginAtZero: true, ticks: { maxTicksLimit: 6 }, title: { display: !!yTitle, text: yTitle } }
    };
    return s;
  }

  function emptyLineData() {
    return { labels: [], datasets: [{ label: '', data: [] }] };
  }
  function emptyEquipData() {
    return { labels: [], datasets: [{ data: [] }] };
  }

  function initCharts() {
    if (!chartReady) return;

    /* 総電力 折れ線 */
    charts.power = new Chart($('power-chart'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [{
          label: '総消費電力 (kW)',
          data: [],
          borderColor: C.blue,
          backgroundColor: 'rgba(57,135,229,0.10)',
          borderWidth: 2, pointRadius: 0, pointHitRadius: 12,
          tension: 0.25, fill: true
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },   /* 単一系列 → 凡例なし（カード見出しで命名済） */
          tooltip: { callbacks: { label: function (ctx) { return ctx.parsed.y.toFixed(2) + ' kW'; } } }
        },
        scales: baseScales('kW')
      }
    });

    /* 設備別電力 横棒（名目カテゴリ → 強調1色+de-emphasisではなく設備識別色。
       ※ 設備は固定7系列の識別なのでカテゴリカル扱い） */
    charts.equipPower = new Chart($('equip-power-chart'), {
      type: 'bar',
      data: {
        labels: [],
        datasets: [{ label: '現在電力 (kW)', data: [], backgroundColor: [], borderWidth: 0 }]
      },
      options: {
        indexAxis: 'y',
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: function (ctx) { return ctx.parsed.x.toFixed(2) + ' kW'; } } }
        },
        scales: {
          x: { beginAtZero: true, title: { display: true, text: 'kW' }, ticks: { maxTicksLimit: 6 } },
          y: { grid: { display: false } }
        }
      }
    });

    /* 累積CO2 折れ線 */
    charts.co2 = new Chart($('co2-chart'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [{
          label: '累積CO₂ (kg)',
          data: [],
          borderColor: C.aqua,
          backgroundColor: 'rgba(25,158,112,0.10)',
          borderWidth: 2, pointRadius: 0, pointHitRadius: 12,
          tension: 0.25, fill: true
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: function (ctx) { return ctx.parsed.y.toFixed(3) + ' kg'; } } }
        },
        scales: baseScales('kg')
      }
    });

    /* CO2レート 折れ線 */
    charts.co2Rate = new Chart($('co2-rate-chart'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [{
          label: '排出レート (kg/h)',
          data: [],
          borderColor: C.yellow,
          backgroundColor: 'rgba(201,133,0,0.10)',
          borderWidth: 2, pointRadius: 0, pointHitRadius: 12,
          tension: 0.25, fill: true
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: function (ctx) { return ctx.parsed.y.toFixed(2) + ' kg/h'; } } }
        },
        scales: baseScales('kg/h')
      }
    });

    if (window.__FALLBACK_CHARTS__) {
      dom['footer-note'].textContent = 'オフラインモード: 内蔵SVGレンダラで描画中（Chart.js CDN未到達）';
    } else {
      dom['footer-note'].textContent = 'Chart.js ' + (Chart.version || '') + ' — CDN読み込み済み';
    }
  }

  function refitCharts() {
    if (!chartReady) return;
    Object.keys(charts).forEach(function (k) { charts[k].resize && charts[k].resize(); });
  }
  window.addEventListener('resize', refitCharts);

  /* ══════════ 5. 描画ループ ══════════ */
  var RENDER_EVERY = 0.25;    // UI更新間隔 [実秒] — 4fpsで十分
  var lastRender = -1;
  var lastTraceCount = -1;
  var lastLogCount = -1;

  function render() {
    var now = performance.now() / 1000;
    if (now - lastRender < RENDER_EVERY) return;
    lastRender = now;

    var sum = sim.getSummary();
    var pstat = sim.getPowerStats();

    /* ヘッダー */
    dom['elapsed-time'].textContent = sum.clock;
    var badge = dom['line-status'].querySelector('.status-badge');
    if (paused) {
      badge.dataset.state = 'paused';
      badge.querySelector('.txt').textContent = '一時停止';
      badge.querySelector('.ico').textContent = '⏸';
    } else if (sum.lineBlocked) {
      badge.dataset.state = 'down';
      badge.querySelector('.txt').textContent = 'ライン停止';
      badge.querySelector('.ico').textContent = '■';
    } else {
      badge.dataset.state = 'running';
      badge.querySelector('.txt').textContent = '稼働中';
      badge.querySelector('.ico').textContent = '▶';
    }

    /* ── 稼働状況タブ ── */
    dom['kpi-cycle-phase'].textContent = sum.phaseLabel + (sum.lineBlocked ? '（停止中）' : '');
    dom['kpi-cycle-elapsed'].textContent =
      '経過 ' + Math.round(sum.phaseElapsed) + ' 秒 / フェーズ規定 ' + Math.round(sum.phaseTotal) + ' 秒';
    var bar = dom['kpi-cycle-bar'];
    bar.style.width = (sum.progress * 100).toFixed(1) + '%';
    bar.classList.toggle('done', sum.phase === 'unloading' && sum.progress > 0.95);

    dom['kpi-current-vi'].textContent = sum.currentVI || '―';
    dom['kpi-cycle-count'].textContent = '次号機 ' + (sum.cycleCount + 1) + ' 号目・' + (sum.currentModel || '');
    dom['kpi-ct-avg'].textContent = sum.avgCt != null ? sum.avgCt.toFixed(1) : '―';
    dom['kpi-ct-last'].textContent = '直近 ' + (sum.lastCt != null ? sum.lastCt.toFixed(1) + ' 秒' : '―') +
      ' / 公称 ' + SPEC.NOMINAL_CYCLE_TIME + ' 秒';
    dom['kpi-availability'].textContent = sum.availability.toFixed(1);
    dom['kpi-stops'].textContent = '停止 ' + sum.stopCount + ' 回（MTBF ' + SPEC.MTBF + '秒・稼働率95%モデル）';
    dom['kpi-built'].textContent = String(sum.cycleCount);
    dom['kpi-weld-points'].textContent = '総打点数 ' + sum.weldPoints.toLocaleString() + ' 点（97点/台）';

    updateLayout(sum);
    renderWeldProgress();
    renderEquipTable();

    /* ── 消費電力タブ ── */
    dom['kpi-power-now'].textContent = sum.powerKw.toFixed(2);
    dom['kpi-power-avg'].textContent = pstat.avg.toFixed(2);
    dom['kpi-power-peak'].textContent = pstat.peak.toFixed(2);
    dom['kpi-energy'].textContent = sum.energyKWh.toFixed(3);
    var hours = sum.simTime / 3600;
    dom['kpi-energy-rate'].textContent = hours > 0.02
      ? '平均 ' + (sum.energyKWh / hours).toFixed(2) + ' kWh/時' : '平均 ― kWh/時';
    dom['kpi-power-samples'].textContent = 'サンプル数 ' + pstat.samples.toLocaleString() + '（1秒毎）';

    updatePowerCharts(sum, pstat);
    renderPowerBreakdown(sum);

    /* ── CO2タブ ── */
    dom['kpi-co2-total'].textContent = sum.co2Kg.toFixed(3);
    dom['kpi-co2-rate'].textContent = pstat.rate60.toFixed(2);
    dom['kpi-co2-per-unit'].textContent = sum.cycleCount ? (sum.co2Kg / sum.cycleCount).toFixed(3) : '―';
    dom['kpi-co2-trees'].textContent = (sum.co2Kg / 8.6).toFixed(0);

    updateCO2Charts(sum, pstat);

    /* ── トレーサビリティ（差分更新: 新規行が増えた時だけ再構築） ── */
    if (sim.trace.length !== lastTraceCount) {
      lastTraceCount = sim.trace.length;
      renderTrace();
    }

    /* ── イベントログ（差分更新） ── */
    if (sim.events.length !== lastLogCount) {
      lastLogCount = sim.events.length;
      renderLogs();
      dom['kpi-log-total'].textContent = String(sim.events.length);
      dom['kpi-log-down'].textContent = String(sim.stopCountTotal);
      dom['kpi-log-cycles'].textContent = String(sim.cycleCount);
      var mttr = sim.getMTTR();
      dom['kpi-log-mttr'].textContent = mttr != null ? mttr.toFixed(1) : '―';
      var mtbf = sim.stopCountTotal > 1 ? (sim.runSecTotal / sim.stopCountTotal) : null;
      dom['kpi-log-mtbf'].textContent = mtbf != null ? '実績MTBF ' + Math.round(mtbf) + ' 秒' : '実績MTBF ― 秒';
    }
  }

  /* ── 打点進捗（稼働状況タブ左下） ── */
  function renderWeldProgress() {
    var host = dom['weld-progress'];
    if (!host.childElementCount) {
      var html = '';
      ['WR1', 'WR2', 'WR3', 'WR4'].forEach(function (id) {
        var e = sim.equipments[id];
        html +=
          '<div class="weld-prog-row">' +
            '<div class="weld-prog-head">' +
              '<span class="weld-prog-name"><span class="dot" style="background:' + EQUIP_COLOR[id] + '"></span>' +
                sim.equipments[id].name + '（' + e.points + '点）</span>' +
              '<span class="weld-prog-val" id="wp-val-' + id + '">0 / ' + e.points + '</span>' +
            '</div>' +
            '<div class="weld-prog-track"><div class="weld-prog-fill" id="wp-bar-' + id + '" style="background:' + EQUIP_COLOR[id] + '"></div></div>' +
            '<div class="weld-prog-sub" id="wp-sub-' + id + '">待機中 — ' + (e.points * SPEC.WELD_TIME_PER_POINT).toFixed(1) + '秒/サイクル</div>' +
          '</div>';
      });
      host.innerHTML = html;
    }
    ['WR1', 'WR2', 'WR3', 'WR4'].forEach(function (id) {
      var e = sim.equipments[id];
      var done = Math.min(e.points, Math.floor(e.donePoints));
      var pct = (e.donePoints / e.points) * 100;
      var bar = document.getElementById('wp-bar-' + id);
      bar.style.width = Math.min(100, pct).toFixed(1) + '%';
      bar.style.background = e.state === 'down' ? '#d03b3b' : EQUIP_COLOR[id];
      document.getElementById('wp-val-' + id).textContent = done + ' / ' + e.points +
        '（' + Math.min(100, pct).toFixed(0) + '%）';
      var sub = document.getElementById('wp-sub-' + id);
      if (e.state === 'down') {
        sub.textContent = '停止中 — ' + e.downReason.label;
      } else if (sim.phase === 'welding' && e.busy) {
        var remain = e.weldRemain / SPEC.WELD_TIME_PER_POINT;
        sub.textContent = '残り ' + remain.toFixed(1) + ' 点（' + (e.weldRemain).toFixed(0) + '秒）';
      } else if (e.busy) {
        sub.textContent = '準備中…';
      } else {
        sub.textContent = '待機中 — ' + (e.points * SPEC.WELD_TIME_PER_POINT).toFixed(1) + '秒/サイクル';
      }
    });
  }

  /* ── 設備状態一覧テーブル ── */
  function renderEquipTable() {
    var tbody = dom['equipment-table'].querySelector('tbody');
    if (!tbody.childElementCount) {
      /* 初回のみ行を生成（5列）。innerHTMLパースに頼らず createElement で構築 */
      sim.order.forEach(function (id) {
        var tr = document.createElement('tr');
        tr.dataset.id = id;
        for (var c = 0; c < 5; c++) {
          var td = document.createElement('td');
          if (c === 0) td.className = 'vi';
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      });
    }
    sim.order.forEach(function (id, i) {
      var e = sim.equipments[id];
      var tr = tbody.children[i];
      var cells = tr.children;
      cells[0].textContent = e.name;
      /* 状態チップ: 要素を生成してクラスとラベルを設定（静的クラス名のみ） */
      cells[1].textContent = '';
      var chip = document.createElement('span');
      chip.className = 'chip c-' + e.state;
      chip.textContent = STATE_LABEL[e.state];
      cells[1].appendChild(chip);
      cells[2].textContent = e.stateDetail;
      cells[3].textContent = fmtHMS(e.runSec);
      cells[4].textContent = fmtHMS(e.downSec) + '（' + e.stopCount + '回）';
    });
  }

  function fmtHMS(sec) {
    var s = Math.floor(sec);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h > 0) return h + '時間' + String(m).padStart(2, '0') + '分';
    if (m > 0) return m + '分' + String(s % 60).padStart(2, '0') + '秒';
    return (s % 60) + '秒';
  }

  /* ── 電力チャート更新 ── */
  var POWER_NAMES = {
    LD: 'ローディング', WR1: '溶接#1', WR2: '溶接#2', WR3: '溶接#3', WR4: '溶接#4',
    ULD: 'アンローディング', JIG: '溶接ジグ'
  };

  function updatePowerCharts(sum, pstat) {
    if (!chartReady) return;
    var win = sim.powerSamples.slice(-SPEC.CHART_WINDOW);
    var labels = win.map(function (s) { return fmtClockShort(s.t); });
    charts.power.data.labels = labels;
    charts.power.data.datasets[0].data = win.map(function (s) { return s.kw; });
    charts.power.update('none');

    /* 設備別横棒: 色は設備固定（色は系列ではなく実体に紐付く） */
    var eq = sum.powerPerEquip;
    var ids = sim.order;
    charts.equipPower.data.labels = ids.map(function (id) { return POWER_NAMES[id]; });
    charts.equipPower.data.datasets[0].data = ids.map(function (id) { return (eq[id] || 0); });
    charts.equipPower.data.datasets[0].backgroundColor = ids.map(function (id) {
      return sim.equipments[id].state === 'down' ? '#3a3f46' : EQUIP_COLOR[id];
    });
    charts.equipPower.update('none');
  }

  function renderPowerBreakdown(sum) {
    var tbody = dom['power-breakdown-table'].querySelector('tbody');
    if (!tbody.childElementCount) {
      /* 初回のみ行を生成（4列）— innerHTMLパースに頼らない構築 */
      sim.order.forEach(function () {
        var tr = document.createElement('tr');
        for (var c = 0; c < 4; c++) {
          var td = document.createElement('td');
          if (c === 0) td.className = 'vi';
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      });
    }
    var eq = sum.powerPerEquip;
    sim.order.forEach(function (id, i) {
      var e = sim.equipments[id];
      var tr = tbody.children[i];
      /* 積算: 状態電力×稼働時間の近似（runSec=busy時間, 待機=simTime-runSec, 停止=0） */
      var idleSec = Math.max(0, sum.simTime - e.runSec - e.downSec);
      var wh = 0;
      if (e.kind === 'weld')        wh = (e.runSec * WS.POWER.weldRobot.working + idleSec * WS.POWER.weldRobot.idle) / 3600;
      else if (e.kind === 'handle') wh = (e.runSec * WS.POWER.handleRobot.working + idleSec * WS.POWER.handleRobot.idle) / 3600;
      else                          wh = (e.runSec * WS.POWER.jig.clamped + idleSec * WS.POWER.jig.released) / 3600;
      tr.children[0].textContent = e.name;
      tr.children[1].textContent = '';
      var chip = document.createElement('span');
      chip.className = 'chip c-' + e.state;
      chip.textContent = STATE_LABEL[e.state];
      tr.children[1].appendChild(chip);
      tr.children[2].textContent = (eq[id] || 0).toFixed(2) + ' kW';
      tr.children[3].textContent = (wh / 1000).toFixed(3) + ' kWh';
    });
  }

  /* ── CO2チャート更新 ── */
  var co2Accum = [];   /* {t, kg} 表示窓（レートは移動平均から再計算） */
  function updateCO2Charts(sum, pstat) {
    if (!chartReady) return;
    var win = sim.powerSamples.slice(-SPEC.CHART_WINDOW);
    if (win.length !== co2Accum.length || (win.length && co2Accum.length && win[win.length - 1].t !== co2Accum[co2Accum.length - 1].t)) {
      /* 窓内の累積CO2を構築: 各サンプル kW×(1/3600)h×0.45kg/kWh を先頭から積算 */
      var acc = 0;
      co2Accum = win.map(function (s) {
        acc += s.kw / 3600 * WS.CO2_PER_KWH;
        return { t: s.t, kg: acc };
      });
    }
    var labels = co2Accum.map(function (s) { return fmtClockShort(s.t); });
    charts.co2.data.labels = labels;
    charts.co2.data.datasets[0].data = co2Accum.map(function (s) { return s.kg; });
    charts.co2.update('none');

    /* レート: 60秒移動平均のkW×0.45 [kg/h] を1サンプル毎に計算 */
    var rate = [];
    for (var i = 0; i < win.length; i++) {
      var m = Math.min(60, i + 1);
      var s = 0;
      for (var k = i - m + 1; k <= i; k++) s += win[k].kw;
      rate.push(Math.round(((s / m) * WS.CO2_PER_KWH) * 100) / 100);
    }
    charts.co2Rate.data.labels = labels;
    charts.co2Rate.data.datasets[0].data = rate;
    charts.co2Rate.update('none');
  }

  function fmtClockShort(sec) {
    var s = Math.floor(sec);
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }

  /* ══════════ 6. トレーサビリティ ══════════ */
  function fmtDate(simSec) {
    /* シミュレーション時間を実時計表示に変換（開始=システム時刻と想定） */
    var d = new Date(TRACER_EPOCH + simSec * 1000);
    return d.toLocaleTimeString('ja-JP', { hour12: false });
  }
  var TRACER_EPOCH = Date.now();

  function renderTrace() {
    var q = (dom['trace-search'].value || '').trim().toLowerCase();
    var filter = dom['trace-filter'].value;

    var rows = sim.trace.slice().reverse().filter(function (c) {
      if (filter === 'completed' && c.status !== 'completed') return false;
      if (filter === 'in-progress' && c.status !== 'in-progress') return false;
      if (!q) return true;
      var hay = (c.vi.vi + ' ' + c.vi.modelName + ' ' + c.vi.modelType + ' ' + c.vi.plantName + ' ' + c.status).toLowerCase();
      return hay.indexOf(q) !== -1;
    });

    dom['trace-count'].textContent = sim.trace.length + ' 件中 ' + rows.length + ' 件表示';

    var tbody = dom['trace-table'].querySelector('tbody');
    tbody.innerHTML = '';
    var frag = document.createDocumentFragment();

    rows.slice(0, 300).forEach(function (c) {
      var tr = document.createElement('tr');
      var tds = [
        c.vi.vi,
        c.vi.modelName,
        c.loadingStart != null ? fmtDate(c.loadingStart) : '―',
        c.weldStart != null ? fmtDate(c.weldStart) : '―',
        c.weldEnd != null ? fmtDate(c.weldEnd) : '―',
        c.completeT != null ? fmtDate(c.completeT) : '―',
        c.cycleTime != null ? c.cycleTime.toFixed(1) + ' 秒' : '―',
        c.status === 'completed'
          ? '<span class="chip c-done">完成</span>'
          : '<span class="chip c-wip">製作中</span>'
      ];
      tds.forEach(function (v, i) {
        var td = document.createElement('td');
        if (i === 0) td.className = 'vi';
        if (i === 7) td.innerHTML = v;       // chip のみ内部生成（静的テンプレート）
        else td.textContent = v;
        frag.appendChild(tr).appendChild(td);
      });
      frag.appendChild(tr);
    });
    if (!rows.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 8;
      td.className = 'empty-note';
      td.textContent = '該当するレコードがありません';
      tr.appendChild(td);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  dom['trace-search'].addEventListener('input', renderTrace);
  dom['trace-filter'].addEventListener('change', renderTrace);

  /* ══════════ 7. イベントログ ══════════ */
  var LOG_TYPE_LABEL = { cycle: 'サイクル', stop: '停止・復旧', info: '情報' };
  function renderLogs() {
    var q = (dom['log-search'].value || '').trim().toLowerCase();
    var filter = dom['log-filter'].value;

    var rows = sim.events.slice().reverse().filter(function (ev) {
      if (filter !== 'all' && ev.type !== filter) return false;
      if (!q) return true;
      return (ev.equipName + ' ' + ev.message + ' ' + LOG_TYPE_LABEL[ev.type]).toLowerCase().indexOf(q) !== -1;
    });

    var tbody = dom['log-table'].querySelector('tbody');
    tbody.innerHTML = '';
    var frag = document.createDocumentFragment();
    rows.slice(0, 200).forEach(function (ev) {
      var tr = document.createElement('tr');
      [ev.time, '', ev.equipName, ev.message].forEach(function (v, i) {
        var td = document.createElement('td');
        if (i === 1) {
          td.innerHTML = '<span class="chip log-' + ev.type + '">' + LOG_TYPE_LABEL[ev.type] + '</span>';
        } else {
          td.textContent = v;
        }
        tr.appendChild(td);
      });
      frag.appendChild(tr);
    });
    if (!rows.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'empty-note';
      td.textContent = '該当するログがありません';
      tr.appendChild(td);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  dom['log-search'].addEventListener('input', renderLogs);
  dom['log-filter'].addEventListener('change', renderLogs);

  /* ══════════ 起動 ══════════ */
  buildLayout();
  chartDefaults();
  initCharts();
  renderTrace();
  renderLogs();
  requestAnimationFrame(frame);
})();
