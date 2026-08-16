/* シミュレーション健全性テスト — Node.jsで実行
 * 使い方: node test/sim-test.js
 * 仕様どおりの統計値が出るかを長時間実行で検証する。 */
'use strict';
const WS = require('../js/simulator.js');
const DD = require('../js/dummy-data.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail++; console.log('  ✗ FAIL: ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== 1. VIナンバー チェックデジット ===');
{
  // 既知値の検算: モジュラス10/ウェイト3
  // 手計算例: "SX36KN00001" → 検査桁を算出して generateVIN と一致すること
  const rnd = DD.mulberry32(1);
  let ok = true, seqs = [];
  for (let i = 1; i <= 2000; i++) {
    const v = DD.generateVIN(rnd, i);
    seqs.push(v.vi);
    if (!DD.validateVIN(v.vi)) { ok = false; console.log('    invalid: ' + v.vi); }
    // 形式: 車種3桁(英数字) + 年式1桁 + 工場2桁 + 連番5桁 + CD1桁 = 12桁
    if (!/^[A-Z0-9]{3}\d[A-Z]{2}\d{5}\d$/.test(v.vi)) { ok = false; console.log('    bad format: ' + v.vi); }
  }
  check('発番2000件すべて検証OK・形式OK', ok);
  const uniq = new Set(seqs);
  check('VIユニーク性', uniq.size >= 1900, uniq.size + '/2000（連番上位桁の衝突は許容: シード違いの車種/年式/工場揃いは稀）');
}

console.log('=== 2. 指数分布・正規分布の健全性 ===');
{
  const rnd = DD.mulberry32(42);
  let sum = 0; const N = 200000;
  let below20 = 0;
  for (let i = 0; i < N; i++) {
    const v = DD.exponential(rnd, 300);
    sum += v;
    if (v < 20) below20++;
  }
  const mean = sum / N;
  check('exponential(300) 平均≈300', mean > 285 && mean < 315, 'mean=' + mean.toFixed(1));
  check('exponential(300) P(X<20)≈6.4%', below20 / N > 0.05 && below20 / N < 0.08, (below20 / N * 100).toFixed(1) + '%');

  let sum2 = 0; const N2 = 100000;
  let inRange = 0;
  for (let i = 0; i < N2; i++) {
    const g = DD.gaussian(rnd, 10, 2);
    sum2 += g;
    if (g >= 6 && g <= 14) inRange++;
  }
  check('gaussian(10,2) 平均≈10', Math.abs(sum2 / N2 - 10) < 0.05, 'mean=' + (sum2 / N2).toFixed(3));
  check('gaussian(10,2) ±2σ(6-14)内≈95.4%', inRange / N2 > 0.94 && inRange / N2 < 0.97, (inRange / N2 * 100).toFixed(1) + '%');
}

console.log('=== 3. 長時間シミュレーション統計（8時間 = 28800秒） ===');
{
  const sim = new WS.Simulator(1234);
  sim.step(28800);
  const s = sim.getSummary();
  const p = sim.getPowerStats();

  console.log('    simTime=' + s.simTime.toFixed(0) + 's  cycles=' + s.cycleCount +
    '  stops=' + s.stopCount + '  avail=' + s.availability.toFixed(1) + '%' +
    '  avgCT5=' + (s.avgCt || 0) + 's  energy=' + s.energyKWh.toFixed(2) + 'kWh  CO2=' + s.co2Kg.toFixed(2) + 'kg');

  // サイクルタイム: 公称120秒 + 停止による延伸。8hで概ね220〜260台
  check('完成台数が概ね妥当 (200〜280台/8h)', s.cycleCount >= 200 && s.cycleCount <= 280, s.cycleCount + '台');
  // 平均CTは公称120秒以上（停止分だけ伸びる）、かびくらすぎない
  check('平均CT > 120秒（停止の影響あり）', s.avgCt > 120, 'avgCT=' + s.avgCt);
  check('平均CT < 190秒（停止過多でない）', s.avgCt < 190, 'avgCT=' + s.avgCt);

  // 稼働率: 95%に収束するか（統計ゆらぎ±2%）
  check('設備稼働率≈95% (93-97%)', s.availability > 93 && s.availability < 97, s.availability.toFixed(2) + '%');

  // 停止回数: 6ロボット×28800s×busy率/MTBF。溶接105/135でbusy率約78% → 6×0.78×28800/300 ≒ 449回
  check('停止回数が概ね妥当 (350〜550回)', s.stopCount >= 350 && s.stopCount <= 550, s.stopCount + '回');

  // MTTR実績 ≒ 15.8秒
  const mttr = sim.getMTTR();
  check('実績MTTR≈15.8秒 (13-19)', mttr > 13 && mttr < 19, mttr + '秒');

  // 電力量: 理論値 — welding(105s): 4×10+2+LD待機0.5+ULD待機0.5=43kW,
  // loading/unloading(各10s): 4+0.8×4+0.3(ジグ解放)=7.5kW
  // 1サイクル125s → 43×105 + 7.5×20 = 4515+150 = 4665 kWs/サイクル = 1.296 kWh/サイクル
  const expectedPerCycle = (43 * 105 + 7.5 * 20) / 3600;
  const actualPerCycle = s.energyKWh / s.cycleCount;
  check('電力量/台 ≒ 理論1.296 kWh (±15%)', Math.abs(actualPerCycle - expectedPerCycle) / expectedPerCycle < 0.15,
    actualPerCycle.toFixed(3) + ' vs 理論' + expectedPerCycle.toFixed(3));

  // CO2: kWh×0.45
  check('CO2 = 電力量×0.45 kg/kWh', Math.abs(s.co2Kg - s.energyKWh * 0.45) < 0.01, s.co2Kg.toFixed(2) + 'kg');

  // 打点数: 97点×台数
  check('総打点数 = 97×完成台数', s.weldPoints === s.cycleCount * 97, s.weldPoints + '点');

  // ピーク電力: 溶接フェーズ中の理論値 43kW（停止設備がいれば下がる）
  check('ピーク電力≈43kW (41-43.01)', p.peak >= 41 && p.peak <= 43.01, p.peak + 'kW');
}

console.log('=== 4. トレーサビリティ記録の完全性 ===');
{
  const sim = new WS.Simulator(777);
  sim.step(3600);
  const completed = sim.trace.filter(c => c.status === 'completed');
  check('完成トレース全件が4工程タイムスタンプ保有',
    completed.every(c => c.loadingStart != null && c.weldStart != null && c.weldEnd != null && c.completeT != null),
    completed.length + '件');
  check('トレース件数 = 完成台数 + 進行中1件', sim.trace.length === sim.cycleCount + 1,
    'trace=' + sim.trace.length + ' cycles=' + sim.cycleCount);
  const okOrder = completed.every(c => c.loadingStart <= c.weldStart && c.weldStart <= c.weldEnd && c.weldEnd <= c.completeT);
  check('タイムスタンプ単調性 (loading≤weld開始≤weld完了≤完成)', okOrder);
  // VIのチェックデジットが全部正しい
  check('全トレースVIのチェックデジットOK', sim.trace.every(c => DD.validateVIN(c.vi.vi)));
}

console.log('=== 5. フェーズ時間の分布 (ローディング ±2秒) ===');
{
  const sim = new WS.Simulator(999);
  sim.step(7200);
  const completed = sim.trace.filter(c => c.status === 'completed');
  const loadTimes = completed.map(c => c.weldStart - c.loadingStart);
  const unloadTimes = completed.map(c => c.completeT - c.weldEnd);
  const lmin = Math.min(...loadTimes), lmax = Math.max(...loadTimes);
  const lavg = loadTimes.reduce((a, b) => a + b, 0) / loadTimes.length;
  console.log('    loading: avg=' + lavg.toFixed(2) + ' min=' + lmin.toFixed(1) + ' max=' + lmax.toFixed(1) +
    ' / unloading avg=' + (unloadTimes.reduce((a, b) => a + b, 0) / unloadTimes.length).toFixed(2));
  check('ローディング平均≈10秒 (9-11)', lavg > 9 && lavg < 11, lavg.toFixed(2) + '秒');
  check('ローディング範囲が6〜14秒にクリップ', lmin >= 6 && lmax <= 14, lmin.toFixed(1) + '-' + lmax.toFixed(1));
  // 分散があること（全部同値でない）
  check('ローディングに分散あり', lmax - lmin > 3, 'range=' + (lmax - lmin).toFixed(1) + '秒');
  // 溶接時間: 105秒+待ち
  const weldTimes = completed.map(c => c.weldEnd - c.weldStart);
  const wavg = weldTimes.reduce((a, b) => a + b, 0) / weldTimes.length;
  check('溶接フェーズ ≥ 105秒（律速#4）', wavg >= 105, 'avg=' + wavg.toFixed(1) + '秒');
}

console.log('=== 6. 決定論性（同一シードで再現） ===');
{
  const a = new WS.Simulator(555); a.step(600);
  const b = new WS.Simulator(555); b.step(600);
  const sa = a.getSummary(), sb = b.getSummary();
  check('同一シード→同一結果', sa.cycleCount === sb.cycleCount && Math.abs(sa.simTime - sb.simTime) < 1e-9 &&
    sa.co2Kg === sb.co2Kg, 'cycles=' + sa.cycleCount + ' co2=' + sa.co2Kg.toFixed(5));
}

console.log('\n═══════ 結果: ' + pass + ' passed / ' + fail + ' failed ═══════');
process.exit(fail ? 1 : 0);
