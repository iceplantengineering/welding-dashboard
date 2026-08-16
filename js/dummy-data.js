/* ════════════════════════════════════════════════════════════
 * dummy-data.js — VIナンバー生成・ダミーマスタデータ
 * 車体溶接工程モニタリングダッシュボード
 * ════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* ── 乱数ユーティリティ（シード固定 → 再現性のあるシミュレーション）──
   * mulberry32: 軽量・高速なシード付き疑似乱数生成器。
   * Date.now() を使わず明示的にシードを渡すため、リセット時に
   * 同一シードから再現、別シードで挙動変化、のどちらも可能。 */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ── 乱数分布ヘルパー ── */

  /** [min, max) の一様乱数 */
  function uniform(rnd, min, max) {
    return min + rnd() * (max - min);
  }

  /** 平均μ・標準偏差σの正規乱数（Box-Muller法）。±2秒の分散表現に使用 */
  function gaussian(rnd, mu, sigma) {
    const u1 = Math.max(rnd(), 1e-12);
    const u2 = rnd();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return mu + z * sigma;
  }

  /** 指数分布乱数。平均 mean のポアソン到着間隔（MTBFモデルの停止発生に使用）
   *  P(間隔>t) = exp(-t/mean)。偶然短い間隔・たまに長い間隔、という
   *  実設備の故障間隔の性質を再現する。 */
  function exponential(rnd, mean) {
    return -mean * Math.log(1 - Math.max(rnd(), 1e-12));
  }

  /* ════════════════════════════════════════════════════════════
   * VIナンバー（車体識別番号）生成
   * ════════════════════════════════════════════════════════════
   * 形式（12桁）:
   *   [車種コード 3桁][年式 1桁][工場コード 2桁][連番 5桁][チェックデジット 1桁]
   *   例: "SX3" + "6" + "KN" + "00042" + "7"  →  SX36KN000427
   *
   * チェックデジット: モジュラス10/ウェイト3（ISBNやクレジットカードと
   * 同系の方式）。各桁に右から 3,1,3,1,… の重みを掛けて総和を取り、
   * 「総和 × 9 mod 10」を検査桁とする（桁落ち・入力ミスを高率で検出）。
   */
  var MODEL_CODES = [
    { code: 'SX3', name: 'サクシード',  type: 'セダン' },
    { code: 'HV7', name: 'ハイランダー', type: 'SUV' },
    { code: 'CT2', name: 'コースター',  type: '1BOX' },
    { code: 'RM8', name: 'ラウム',      type: 'コンパクト' }
  ];

  var PLANT_CODES = [
    { code: 'KN', name: '関東工場' },
    { code: 'KG', name: '近畿工場' },
    { code: 'KY', name: '九州工場' }
  ];

  /** チェックデジット計算（モジュラス10/ウェイト3、右から重み3・1交互）
   * @param {string} body - 検査桁を除いた11桁の文字列（英字はA=10…Z=35に換算） */
  function calcCheckDigit(body) {
    var sum = 0;
    var weight = 3; // 末尾（チェックデジットの直前）から重み3で開始
    for (var i = body.length - 1; i >= 0; i--) {
      var ch = body[i];
      var v = /[0-9]/.test(ch) ? +ch : ch.charCodeAt(0) - 55; // A=10, B=11, …
      sum += v * weight;
      weight = (weight === 3) ? 1 : 3;
    }
    return String((sum * 9) % 10);
  }

  /** VIナンバー発番
   * @param {function} rnd  - 乱数生成器
   * @param {number}   seq  - 生産連番（1始まり）
   * @param {object}   opts - model/plant を明示指定可能（テスト用） */
  function generateVIN(rnd, seq, opts) {
    opts = opts || {};
    var model = opts.model || MODEL_CODES[Math.floor(rnd() * MODEL_CODES.length)];
    var plant = opts.plant || PLANT_CODES[Math.floor(rnd() * PLANT_CODES.length)];
    var yearDigit = String(3 + Math.floor(rnd() * 4)); // 年式: 3=2023年 … 6=2026年
    var seq5 = String(seq % 100000).padStart(5, '0');
    var body11 = model.code + yearDigit + plant.code + seq5;
    return {
      vi: body11 + calcCheckDigit(body11),   // 完成VIナンバー（12桁）
      modelCode: model.code,
      modelName: model.name,
      modelType: model.type,
      plantCode: plant.code,
      plantName: plant.name,
      yearDigit: yearDigit,
      seq: seq
    };
  }

  /** VIナンバーの検証（トレーサビリティ検索・デバッグ用） */
  function validateVIN(vi) {
    if (!/^[A-Z0-9]{12}$/.test(vi)) return false;
    return calcCheckDigit(vi.slice(0, 11)) === vi.slice(11);
  }

  /* ── 停止理由マスタ（ダミー） ──
   * MTBFモデルで停止が発生した際に、リアリティのある理由を付与。 */
  var STOP_REASONS = [
    { code: 'E-TP',   label: 'ティーチングポジションズレ', mttf: 1.0 },
    { code: 'E-GUN',  label: '溶接ガンチップ磨耗交換',     mttf: 1.0 },
    { code: 'E-ARM',  label: 'ロボットアーム干渉検出',     mttf: 0.6 },
    { code: 'E-SRV',  label: 'サーボ過負荷警報',           mttf: 0.5 },
    { code: 'E-VAC',  label: 'ワーク吸着エラー',           mttf: 0.7 },
    { code: 'E-CLMP', label: '治具クランプ不完全',         mttf: 0.5 },
    { code: 'E-COM',  label: 'PLC通信タイムアウト',        mttf: 0.3 }
  ];

  /** 重み付き抽選で停止理由を1件選ぶ */
  function pickStopReason(rnd) {
    var total = STOP_REASONS.reduce(function (s, r) { return s + r.mttf; }, 0);
    var x = rnd() * total;
    for (var i = 0; i < STOP_REASONS.length; i++) {
      x -= STOP_REASONS[i].mttf;
      if (x <= 0) return STOP_REASONS[i];
    }
    return STOP_REASONS[0];
  }

  /* ── グローバル公開（app.js / simulator.js は古典的スクリプト連携） ── */
  var DummyData = {
    mulberry32: mulberry32,
    uniform: uniform,
    gaussian: gaussian,
    exponential: exponential,
    calcCheckDigit: calcCheckDigit,
    generateVIN: generateVIN,
    validateVIN: validateVIN,
    pickStopReason: pickStopReason,
    MODEL_CODES: MODEL_CODES,
    PLANT_CODES: PLANT_CODES,
    STOP_REASONS: STOP_REASONS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = DummyData;   // Node.jsでの検証テスト用
  } else {
    window.DummyData = DummyData; // ブラウザ
  }
})();
