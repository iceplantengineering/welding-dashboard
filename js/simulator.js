/* ════════════════════════════════════════════════════════════
 * simulator.js — 溶接ライン シミュレーションエンジン
 * 車体溶接工程モニタリングダッシュボード
 *
 * ライン構成:
 *   パーツローディングロボット ×1
 *   → 溶接ジグ(治具) ×1 + 溶接ロボット ×4（並行稼働）
 *   → パーツアンローディングロボット ×1
 *
 * サイクル: ローディング → 溶接(4台並行) → アンローディング → 繰返し
 *
 * 停止モデル:
 *   全ロボット共通 MTBF=300秒・稼働率95%
 *   → MTTR = 300×0.05/0.95 ≒ 15.79秒
 *   故障間隔は指数分布（稼働時間ベースでカウント）。
 *   停止した設備が工程の关键設備ならライン（のそのフェーズ）は待機。
 * ════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var DD = (typeof window !== 'undefined') ? window.DummyData : require('./dummy-data.js');

  /* ── シミュレーション定数（仕様書どおり） ── */
  var SPEC = {
    NOMINAL_CYCLE_TIME: 120,      // 公称サイクルタイム [秒]
    LOADING_TIME: 10,             // ローディング公称 [秒]
    LOADING_SIGMA: 2,             //   ±2秒の分散（正規分布 σ=2 を±2σでクリップ）
    UNLOADING_TIME: 10,           // アンローディング公称 [秒]
    UNLOADING_SIGMA: 2,
    WELD_TIME_PER_POINT: 3.5,     // 1点 = 溶接3秒 + エアカット0.5秒 [秒/点]
    MTBF: 300,                    // 平均故障間隔 [秒]（指数分布・稼働時間ベース）
    AVAILABILITY: 0.95,           // 稼働率95%
    CO2_FACTOR_WH: 0.00045,       // 排出係数 [kgCO2/Wh]
    CHART_WINDOW: 300             // 折れ線グラフの表示窓 [サンプル=秒]
  };
  /* MTTR（平均修復時間）= MTBF × (1-A) / A ≒ 15.79秒 — 修復時間も指数分布 */
  SPEC.MTTR = SPEC.MTBF * (1 - SPEC.AVAILABILITY) / SPEC.AVAILABILITY;

  /* ── 溶接ロボット定義（打点数は仕様固定） ── */
  var WELD_ROBOTS = [
    { id: 'WR1', name: '溶接ロボット #1', points: 23 },
    { id: 'WR2', name: '溶接ロボット #2', points: 26 },
    { id: 'WR3', name: '溶接ロボット #3', points: 18 },
    { id: 'WR4', name: '溶接ロボット #4', points: 30 }  // 律速: 30点×3.5秒=105秒
  ];
  var PHASE_WELD_TIME = 30 * SPEC.WELD_TIME_PER_POINT;   // = 105秒
  var TOTAL_POINTS_PER_UNIT = 23 + 26 + 18 + 30;         // = 97点/台

  /* ── 消費電力モデル [kW]（仕様書どおり） ── */
  var POWER = {
    weldRobot:   { working: 10.0, idle: 0.8 },
    handleRobot: { working: 4.0,  idle: 0.5 },
    jig:         { clamped: 2.0,  released: 0.3 }
  };
  /* kgCO2/kWh = 0.00045 kg/Wh × 1000（レート表示用の換算係数） */
  var CO2_PER_KWH = SPEC.CO2_FACTOR_WH * 1000;   // 0.45 kg/kWh

  /* ════════════════════════════════════════════════════════════
   * Simulator
   * ════════════════════════════════════════════════════════════ */
  function Simulator(seed) {
    this.reset(seed || 20260816);
  }

  Simulator.prototype.reset = function (seed) {
    if (typeof seed === 'number') this.rnd = DD.mulberry32(seed);
    var rnd = this.rnd;
    var self = this;

    /* 状態（累積値） */
    this.simTime = 0;             // シミュレーション経過時間 [秒]
    this.cycleCount = 0;          // 完成サイクル数 = 完成車体数
    this.seq = 0;                 // VI連番
    this.energyKWh = 0;           // 積算電力量 [kWh]
    this.co2Kg = 0;               // 累積CO2 [kg]
    this.powerSamples = [];       // {t, kw} 1秒毎サンプル（窓管理つき）
    this.cycleHistory = [];       // 実績サイクルタイム
    this.trace = [];              // トレーサビリティ記録
    this.events = [];             // イベントログ
    this.stopCountTotal = 0;
    this.runSecTotal = 0;         // 全設備の稼働時間の総和（設備秒）
    this.downSecTotal = 0;        // 全設備の停止時間の総和（設備秒）
    this.repairLog = [];          // 修復時間実績（MTTR集計用）
    this.lastPowerKw = 0;
    this.lastPowerPerEquip = {};

    /* ── 設備インスタンス ──
     * nextFailure: 指数分布で引いた「次回停止までの稼働時間」。
     * 稼働率95%は 故障間隔300秒に対する修復15.79秒の比で実現される。 */
    this.equipments = {};
    this.order = [];
    [
      { id: 'LD',  name: 'パーツローディングロボット',   kind: 'handle' },
      { id: 'WR1', name: '溶接ロボット #1', kind: 'weld', points: 23 },
      { id: 'WR2', name: '溶接ロボット #2', kind: 'weld', points: 26 },
      { id: 'WR3', name: '溶接ロボット #3', kind: 'weld', points: 18 },
      { id: 'WR4', name: '溶接ロボット #4', kind: 'weld', points: 30 },
      { id: 'ULD', name: 'パーツアンローディングロボット', kind: 'handle' },
      { id: 'JIG', name: '溶接ジグ（治具）',            kind: 'jig' }
    ].forEach(function (def) {
      self.order.push(def.id);
      self.equipments[def.id] = {
        id: def.id, name: def.name, kind: def.kind,
        points: def.points || 0,
        state: 'idle',            // running | idle | down
        stateDetail: '待機',
        downReason: null,
        downStarted: null,
        nextFailure: DD.exponential(rnd, SPEC.MTBF),  // 次回停止まで [稼働秒]
        repairRemain: 0,          // 修復残時間 [秒]
        busy: false,              // 現フェーズで仕事を持つか（電力・状態表示に使用）
        donePoints: 0,            // 現サイクルの打点進捗 [点]（小数あり）
        weldRemain: 0,            // 溶接残作業 [秒] = 残点数×3.5
        runSec: 0,                // 累計稼働時間
        downSec: 0,               // 累計停止時間
        stopCount: 0              // 停止回数
      };
    });

    /* サイクル状態機械: loading → welding → unloading → 完成 → loading … */
    this.phase = 'loading';
    this.phaseRemain = 0;
    this.phaseTotal = 1;
    this.currentCycle = null;
    this._enterLoading(0);

    this._log('info', 'SYSTEM', 'シミュレーション開始 — サイクル: ローディング → 溶接(4台並行) → アンローディング');
  };

  /* ── ログ ── */
  Simulator.prototype._log = function (type, equipId, message) {
    this.events.push({
      t: this.simTime,
      time: this._fmtClock(this.simTime),
      type: type,                 // 'cycle' | 'stop' | 'info'
      equipId: equipId,
      equipName: (this.equipments[equipId] || {}).name || equipId,
      message: message
    });
    if (this.events.length > 3000) this.events.splice(0, 500);
  };

  Simulator.prototype._fmtClock = function (sec) {
    var s = Math.floor(sec);
    return String(Math.floor(s / 3600)).padStart(2, '0') + ':' +
           String(Math.floor((s % 3600) / 60) % 60).padStart(2, '0') + ':' +
           String(s % 60).padStart(2, '0');
  };

  /* ── フェーズ遷移 ──
   * overshoot: フェーズ完了を判定したチャンク内の余り時間 [秒]。
   * 次フェーズの所要時間から差し引くことで、1秒刻みのオーバーラン
   * がサイクルタイムに積み残らないようにする。 */

  /** ローディング開始: VIナンバー発番 + トレーサビリティ記録開始 */
  Simulator.prototype._enterLoading = function (overshoot) {
    var rnd = this.rnd;
    this.seq += 1;
    var vin = DD.generateVIN(rnd, this.seq);

    /* トレーサビリティ: 工程ごとのタイムスタンプを記録する単位 */
    this.currentCycle = {
      vi: vin,
      cycleNo: this.cycleCount + 1,
      startT: this.simTime,
      loadingStart: this.simTime,   // = ローディング開始
      weldStart: null,              // = 溶接開始（クランプ完了時）
      weldEnd: null,                // = 溶接完了（全打点終了）
      completeT: null,              // = アンローディング完了＝完成
      cycleTime: null,
      stopCount: 0,
      status: 'in-progress'
    };
    this.trace.push(this.currentCycle);

    this.equipments.LD.busy = true;
    this.equipments.JIG.busy = false;      // 解放状態で受け入れ
    this.equipments.ULD.busy = false;
    this.phase = 'loading';
    /* ローディング時間: 10秒 ±2秒の分散（正規分布 σ=2、±2σ=±4秒でクリップ） */
    var t = DD.gaussian(rnd, SPEC.LOADING_TIME, SPEC.LOADING_SIGMA);
    this.phaseTotal = Math.min(Math.max(t, SPEC.LOADING_TIME - 4), SPEC.LOADING_TIME + 4);
    this.phaseRemain = Math.max(0.1, this.phaseTotal - (overshoot || 0));
    this._log('cycle', 'LD', 'VI ' + vin.vi + '（' + vin.modelName + ' ' + vin.modelType +
              '・' + vin.plantName + '）ローディング開始');
  };

  /** 溶接開始: ジグクランプ、4ロボット並行で打点開始 */
  Simulator.prototype._enterWelding = function (overshoot) {
    var c = this.currentCycle;
    c.weldStart = this.simTime;

    this.equipments.LD.busy = false;
    this.equipments.JIG.busy = true;       // クランプ
    for (var i = 1; i <= 4; i++) {
      var wr = this.equipments['WR' + i];
      wr.busy = true;
      wr.donePoints = 0;
      /* 各ロボットの残作業 = 打点数 × 3.5秒。並行して消化し、
       * 全員が0になった時点で溶接フェーズ完了（律速は#4の105秒）。 */
      wr.weldRemain = wr.points * SPEC.WELD_TIME_PER_POINT - (overshoot || 0);
    }
    this.phase = 'welding';
    this.phaseTotal = PHASE_WELD_TIME;
    this._log('cycle', 'JIG', 'VI ' + c.vi.vi + ' クランプ完了 — 溶接開始（4ロボット並行・合計' +
              TOTAL_POINTS_PER_UNIT + '点）');
  };

  /** アンローディング開始: ジグ解放、打点完了 */
  Simulator.prototype._enterUnloading = function (overshoot) {
    var c = this.currentCycle;
    c.weldEnd = this.simTime;

    this.equipments.JIG.busy = false;      // 解放
    for (var i = 1; i <= 4; i++) this.equipments['WR' + i].busy = false;
    this.equipments.ULD.busy = true;

    this.phase = 'unloading';
    var t = DD.gaussian(this.rnd, SPEC.UNLOADING_TIME, SPEC.UNLOADING_SIGMA);
    this.phaseTotal = Math.min(Math.max(t, SPEC.UNLOADING_TIME - 4), SPEC.UNLOADING_TIME + 4);
    this.phaseRemain = Math.max(0.1, this.phaseTotal - (overshoot || 0));
    this._log('cycle', 'WR4', 'VI ' + c.vi.vi + ' 全打点完了 — アンローディング開始');
  };

  /** 完成: 実績CT記録 → 即座に次サイクルのローディングへ */
  Simulator.prototype._completeCycle = function (overshoot) {
    var c = this.currentCycle;
    c.completeT = this.simTime;
    c.cycleTime = Math.round((c.completeT - c.startT) * 10) / 10;
    c.status = 'completed';

    this.cycleCount += 1;
    this.cycleHistory.push(c.cycleTime);
    if (this.cycleHistory.length > 300) this.cycleHistory.shift();

    this.equipments.ULD.busy = false;
    this._log('cycle', 'ULD', 'VI ' + c.vi.vi + ' 完成（CT ' + c.cycleTime.toFixed(1) +
              '秒・停止' + c.stopCount + '回）— 累計 ' + this.cycleCount + ' 台');

    this._enterLoading(overshoot);
  };

  /* ── MTBF停止モデル ──
   * 故障間隔カウントは稼働中(busy)のみ進む。停止した設備は
   * 指数分布の修復時間（MTTR≒15.79秒、長尾は4倍でクリップ）後に復旧。
   * 停止が工程に与える影響はフェーズごと:
   *   loading   → LD停止ならローディング停止
   *   welding   → 各ロボットは自分の停止で自分の打点のみ停止。
   *               JIG停止（クランプ維持不能）は全ロボット停止。
   *   unloading → ULD停止ならアンローディング停止 */
  Simulator.prototype._updateFailures = function (dt) {
    var self = this;
    this.order.forEach(function (id) {
      var e = self.equipments[id];

      if (e.state === 'down') {
        /* 修復中 */
        e.downSec += dt;
        self.downSecTotal += dt;
        e.repairRemain -= dt;
        if (e.repairRemain <= 0) {
          e.state = e.busy ? 'running' : 'idle';
          var dur = self.simTime - e.downStarted;
          e.downReason = null;
          e.downStarted = null;
          self.repairLog.push(dur);
          self._log('stop', id, e.name + ' 復旧（停止 ' + dur.toFixed(1) + '秒）');
        }
        return;
      }

      if (e.busy) {
        e.runSec += dt;
        self.runSecTotal += dt;
        e.nextFailure -= dt;
        if (e.nextFailure <= 0) {
          /* 停止発生: 理由抽選 + 修復時間を指数分布で設定 */
          var reason = DD.pickStopReason(self.rnd);
          var mttr = Math.min(DD.exponential(self.rnd, SPEC.MTTR), SPEC.MTTR * 4);
          e.state = 'down';
          e.downReason = reason;
          e.downStarted = self.simTime;
          e.repairRemain = mttr;
          e.stopCount += 1;
          self.stopCountTotal += 1;
          if (self.currentCycle) self.currentCycle.stopCount += 1;
          e.nextFailure = DD.exponential(self.rnd, SPEC.MTBF);  // 次回間隔を再抽選
          self._log('stop', id, e.name + ' 停止 — ' + reason.label + '（' + reason.code +
                    '）復旧見込 ' + mttr.toFixed(1) + '秒');
        }
      }
    });
  };

  /* ── 消費電力サンプリング（1秒毎） ──
   * kW = Σ 設備別の状態電力。停止設備は0kW（非常停止想定）。
   * 積算電力量: kWh += kW × 1s / 3600（1kWh = 3600 kW·s）
   * CO2 [kg] = kWh × 0.45（= Wh × 0.00045）*/
  Simulator.prototype._samplePower = function () {
    var self = this;
    var total = 0;
    var perEquip = {};
    this.order.forEach(function (id) {
      var e = self.equipments[id];
      var kw = 0;
      if (e.state !== 'down') {
        if (e.kind === 'weld')        kw = e.busy ? POWER.weldRobot.working   : POWER.weldRobot.idle;
        else if (e.kind === 'handle') kw = e.busy ? POWER.handleRobot.working : POWER.handleRobot.idle;
        else if (e.kind === 'jig')    kw = e.busy ? POWER.jig.clamped         : POWER.jig.released;
      }
      perEquip[id] = kw;
      total += kw;
    });
    this.lastPowerPerEquip = perEquip;
    this.lastPowerKw = Math.round(total * 1000) / 1000;

    this.energyKWh += total / 3600;                        // 1サンプル = 1秒分 [kWh]
    this.co2Kg = this.energyKWh * CO2_PER_KWH;             // [kgCO2] = kWh × 0.45

    this.powerSamples.push({ t: this.simTime, kw: this.lastPowerKw });
    var cap = SPEC.CHART_WINDOW * 3;                     // 900サンプル（CO2累積用に余分に保持）
    if (this.powerSamples.length > cap) {
      this.powerSamples.splice(0, this.powerSamples.length - cap);
    }
  };

  /* ── メインステップ: simTimeをdt秒ぶん進める（内部は1秒刻み） ── */
  Simulator.prototype.step = function (dt) {
    var remain = dt;
    var guard = 0;
    while (remain > 1e-9 && guard < 100000) {
      guard += 1;
      var chunk = Math.min(remain, 1.0);
      remain -= chunk;
      this._advance(chunk);
    }
  };

  Simulator.prototype._advance = function (dt) {
    this.simTime += dt;

    /* 1) 停止・復旧の更新 */
    this._updateFailures(dt);

    /* 2) 表示用状態の導出 */
    this._updateVisualStates();

    /* 3) 電力サンプリング: 整数秒を跨いだら1サンプル */
    if (Math.floor(this.simTime) > Math.floor(this.simTime - dt)) {
      this._samplePower();
    }

    /* 4) 工程進行（フェーズごとの关键設備が停止なら待機） */
    if (this.phase === 'welding') {
      var jigDown = this.equipments.JIG.state === 'down';
      var allDone = true;
      for (var i = 1; i <= 4; i++) {
        var wr = this.equipments['WR' + i];
        /* 打点進捗: 自分が停止中、またはジグ停止なら進まない */
        if (wr.state !== 'down' && !jigDown) {
          wr.weldRemain = Math.max(0, wr.weldRemain - dt);
        }
        wr.donePoints = wr.points - wr.weldRemain / SPEC.WELD_TIME_PER_POINT;
        if (wr.weldRemain > 1e-9) allDone = false;
      }
      /* 全ロボットの打点完了 + ジグ復旧（解放動作のため）で次フェーズへ。
       * 完了時のオーバーラン時間は次フェーズから差し引く */
      if (allDone && this.equipments.JIG.state !== 'down') {
        var maxOver = 0;
        for (var j = 1; j <= 4; j++) {
          maxOver = Math.max(maxOver, -this.equipments['WR' + j].weldRemain);
        }
        this._enterUnloading(maxOver);
      }
    } else {
      /* loading / unloading: それぞれのロボットが停止ならタイマー停止 */
      var crit = (this.phase === 'loading') ? this.equipments.LD : this.equipments.ULD;
      if (crit.state !== 'down') {
        this.phaseRemain -= dt;
        if (this.phaseRemain <= 0) {
          var over = -this.phaseRemain;
          if (this.phase === 'loading')   this._enterWelding(over);
          else                            this._completeCycle(over);
        }
      }
    }
  };

  /* 表示用状態（busy → running/idle、down優先）と詳細文言の更新 */
  Simulator.prototype._updateVisualStates = function () {
    var phaseNames = { loading: 'ワーク搬入中', welding: '溶接中', unloading: 'ワーク搬出中' };
    this.order.forEach(function (id) {
      var e = this.equipments[id];
      if (e.state === 'down') {
        e.stateDetail = '停止: ' + e.downReason.label;
        return;
      }
      e.state = e.busy ? 'running' : 'idle';
      if (e.kind === 'jig') {
        e.stateDetail = e.busy ? 'クランプ中' : '解放';
      } else if (e.busy) {
        if (e.kind === 'weld' && this.phase === 'welding') {
          e.stateDetail = '溶接中 ' + Math.min(e.points, Math.floor(e.donePoints)) + '/' + e.points + '点';
        } else {
          e.stateDetail = phaseNames[this.phase] || '稼働中';
        }
      } else {
        e.stateDetail = '待機';
      }
    }, this);
  };

  /* ── 集計アクセサ（UIが参照する snapshots） ── */

  Simulator.prototype.getSummary = function () {
    var last5 = this.cycleHistory.slice(-5);
    var avgCt = last5.length
      ? Math.round(last5.reduce(function (a, b) { return a + b; }, 0) / last5.length * 10) / 10
      : null;
    /* 設備稼働率 = 稼働時間 / (稼働時間 + 停止時間) — MTBF/MTTR比から95%に収束 */
    var availability = (this.runSecTotal + this.downSecTotal) > 0
      ? (this.runSecTotal / (this.runSecTotal + this.downSecTotal)) * 100
      : 100;
    /* 進捗: weldingは全ロボットの最大残時間から、他はタイマーから */
    var progress = 0;
    if (this.phase === 'welding') {
      var maxRemain = 0;
      for (var i = 1; i <= 4; i++) {
        maxRemain = Math.max(maxRemain, this.equipments['WR' + i].weldRemain);
      }
      progress = 1 - maxRemain / PHASE_WELD_TIME;
    } else {
      progress = 1 - Math.max(0, this.phaseRemain) / (this.phaseTotal || 1);
    }
    return {
      simTime: this.simTime,
      clock: this._fmtClock(this.simTime),
      phase: this.phase,
      phaseLabel: { loading: 'ローディング', welding: '溶接', unloading: 'アンローディング' }[this.phase],
      progress: Math.min(1, Math.max(0, progress)),
      lineBlocked: this.order.some(function (id) {
        var e = this.equipments[id];
        return e.state === 'down' &&
          ((this.phase === 'loading' && id === 'LD') ||
           (this.phase === 'unloading' && id === 'ULD') ||
           (this.phase === 'welding' && (id === 'JIG' || id.indexOf('WR') === 0)));
      }, this),
      cycleCount: this.cycleCount,
      currentVI: this.currentCycle ? this.currentCycle.vi.vi : null,
      currentModel: this.currentCycle ? this.currentCycle.vi.modelName : null,
      avgCt: avgCt,
      lastCt: this.cycleHistory.length ? this.cycleHistory[this.cycleHistory.length - 1] : null,
      availability: availability,
      stopCount: this.stopCountTotal,
      powerKw: this.lastPowerKw,
      powerPerEquip: this.lastPowerPerEquip,
      energyKWh: this.energyKWh,
      co2Kg: this.co2Kg,
      weldPoints: this.cycleCount * TOTAL_POINTS_PER_UNIT
    };
  };

  Simulator.prototype.getPowerStats = function () {
    var n = this.powerSamples.length;
    if (!n) return { avg: 0, peak: 0, samples: 0, rate60: 0 };
    var sum = 0, peak = 0;
    for (var i = 0; i < n; i++) {
      sum += this.powerSamples[i].kw;
      if (this.powerSamples[i].kw > peak) peak = this.powerSamples[i].kw;
    }
    /* 直近60サンプルの平均電力 → CO2レート [kg/h] = kW × 0.45 */
    var m = Math.min(60, n);
    var s60 = 0;
    for (var k = n - m; k < n; k++) s60 += this.powerSamples[k].kw;
    var avg60 = s60 / m;
    return {
      avg: Math.round(sum / n * 100) / 100,
      peak: Math.round(peak * 100) / 100,
      samples: n,
      rate60: Math.round(avg60 * CO2_PER_KWH * 100) / 100
    };
  };

  Simulator.prototype.getMTTR = function () {
    if (!this.repairLog.length) return null;
    var sum = this.repairLog.reduce(function (a, b) { return a + b; }, 0);
    return Math.round(sum / this.repairLog.length * 10) / 10;
  };

  /* 公開 */
  var WeldSim = {
    Simulator: Simulator,
    SPEC: SPEC,
    POWER: POWER,
    CO2_PER_KWH: CO2_PER_KWH,
    WELD_ROBOTS: WELD_ROBOTS,
    PHASE_WELD_TIME: PHASE_WELD_TIME,
    TOTAL_POINTS_PER_UNIT: TOTAL_POINTS_PER_UNIT
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WeldSim;
  } else {
    window.WeldSim = WeldSim;
  }
})();
