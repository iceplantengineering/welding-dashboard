/* DOMスタブ検証 — Node.jsで実行（ブラウザ不要）
 * 使い方: node test/dom-test.js
 * app.js が必要とするすべてのDOM IDが index.html に存在し、
 * 主要描画パスが例外なく通ることを確認する。 */
'use strict';
const fs = require('fs');
const path = require('path');

/* ── 超軽量DOMスタブ ── */
class StubNode {
  constructor(tag) {
    this.tagName = (tag || 'div').toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.classList = {
      _set: new Set(),
      add(...c) { c.forEach(x => this._set.add(x)); },
      remove(...c) { c.forEach(x => this._set.delete(x)); },
      toggle(c, force) { if (force === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (force) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    };
    this.textContent = '';
    this.innerHTML = '';
    this.parentNode = null;
    this.parentElement = null;
    this.value = '';
    this.clientWidth = 800;
    this._listeners = {};
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = String(v); }
  getAttribute(k) { return this.attributes[k] != null ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  appendChild(n) {
    if (n && n._isFragment) {
      n.children.forEach(c => { c.parentNode = this; c.parentElement = this; this.children.push(c); });
      n.children = []; return n;
    }
    n.parentNode = this; n.parentElement = this; this.children.push(n); return n;
  }
  remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); } }
  addEventListener(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); }
  querySelector(sel) { return this._queryAll(sel)[0] || null; }
  querySelectorAll(sel) { return this._queryAll(sel); }
  _queryAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (matches(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  get firstChild() { return this.children[0] || null; }
}
function matches(n, sel) {
  // ID / class / tag / [data-...]属性 の単純セレクタのみ対応（本検証で必要な範囲）
  if (sel.startsWith('#')) return n.attributes['id'] === sel.slice(1);
  if (sel.startsWith('.')) return n.classList.contains(sel.slice(1));
  const attr = sel.match(/^([a-z-]+)\[([a-z-]+)(?:="([^"]*)")?\]$/i);
  if (attr) {
    if (n.tagName !== attr[1].toUpperCase()) return false;
    const key = attr[2];
    if (attr[3] === undefined) return n.attributes[key] !== undefined;
    return n.attributes[key] === attr[3];
  }
  return n.tagName === sel.toUpperCase();
}
class StubFragment extends StubNode { constructor() { super('#fragment'); this._isFragment = true; } }
function createDocumentFragment() { return new StubFragment(); }

/* HTMLをパースしてID付き要素を全部スタブ化（属性・テキストは簡易抽出） */
function parseHTMLIds(html) {
  const ids = new Set();
  const re = /id="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) ids.add(m[1]);
  return ids;
}

/* テーブル系IDには tbody を含む最小ツリーを与える（querySelector('tbody') が通るように） */
function buildTableTree(id) {
  const table = getOrCreateRaw(id, 'table');
  const tbody = new StubNode('tbody');
  const thead = new StubNode('thead');
  table.appendChild(thead);
  table.appendChild(tbody);
  return table;
}
function getOrCreateRaw(id, tag) {
  if (!elements[id]) {
    const n = new StubNode(tag);
    n.setAttribute('id', id);
    elements[id] = n;
  }
  return elements[id];
}

/* ── window/document グローバル ── */
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const idsInHTML = parseHTMLIds(html);

const elements = {};
function getOrCreate(id) {
  if (!elements[id]) {
    const n = new StubNode('div');
    n.setAttribute('id', id);
    elements[id] = n;
  }
  return elements[id];
}

global.document = {
  createElement: (t) => new StubNode(t),
  createElementNS: (ns, t) => { const n = new StubNode(t); n.namespaceURI = ns; return n; },
  createTextNode: (t) => { const n = new StubNode('#text'); n.textContent = t; return n; },
  createDocumentFragment,
  getElementById: (id) => {
    // テーブル系IDは tbody 付きツリーを構築
    if (/^(trace-table|log-table|equipment-table|power-breakdown-table)$/.test(id)) return buildTableTree(id);
    return getOrCreate(id);
  },
  querySelector: (sel) => sel.startsWith('#') ? global.document.getElementById(sel.slice(1)) : null,
  querySelectorAll: () => []
};
global.requestAnimationFrame = (fn) => 0;   // frame()を起動させない
global.performance = { now: () => Date.now() };
global.addEventListener = () => {};
global.window = global;
try { global.navigator = { userAgent: 'node-test' }; } catch (e) { /* Node 22のgetterは無視 */ }

/* Chart.js スタブ（コンストラクタ/update呼び出しを記録） */
const chartCalls = [];
global.__CHARTJS_OK__ = false;
global.Chart = function (canvas, config) {
  this.canvas = canvas; this.config = config;
  this.data = config.data || { labels: [], datasets: [{ data: [] }] };
  chartCalls.push({ type: config.type, canvas: canvas.getAttribute('id') });
  this.update = () => {}; this.resize = () => {}; this.destroy = () => {};
};
global.Chart.defaults = { color: '', borderColor: '', font: {} };

/* チャートcanvasには実HTMLどおり .chart-wrap 親を与える
 * （フォールバックSVGは parentElement 直下に描画されるため） */
['power-chart', 'equip-power-chart', 'co2-chart', 'co2-rate-chart'].forEach(id => {
  const wrap = new StubNode('div');
  wrap.classList.add('chart-wrap');
  const canvas = new StubNode('canvas');
  canvas.setAttribute('id', id);
  canvas.setAttribute('height', '300');
  wrap.appendChild(canvas);
  elements[id] = canvas;
});

/* ── 依存スクリプトを読み込んで app.js を実行 ── */
const load = (p) => new Function('window', 'document', 'Chart', 'requestAnimationFrame', 'performance', 'navigator',
  fs.readFileSync(path.join(__dirname, '..', p), 'utf8'))(global, global.document, global.Chart, global.requestAnimationFrame, global.performance, global.navigator);

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail++; console.log('  ✗ FAIL: ' + name + (detail ? ' — ' + detail : '')); }
};

console.log('=== A. index.html の構造 ===');
check('言語=ja', /<html lang="ja">/.test(html));
check('CSS link', /css\/style\.css/.test(html));
check('スクリプト読み込み順 (dummy→sim→fallback→app)',
  (() => {
    // <script src=...> タグの出現順で判定（コメント内の言及を誤検出しない）
    const pos = ['js/dummy-data.js', 'js/simulator.js', 'js/fallback-charts.js', 'js/app.js']
      .map(s => html.indexOf('<script src="' + s + '"'));
    return pos.every((v, i) => (i === 0 || v > pos[i - 1]) && v > 0);
  })());
check('Chart.js CDNタグがdummy-dataより前',
  html.indexOf('chart.umd.min.js') < html.indexOf('<script src="js/dummy-data.js"'));
const tabsInHTML = (html.match(/class="tab-btn/g) || []).length;
check('タブ5個', tabsInHTML === 5, tabsInHTML + '個');
const panelsInHTML = (html.match(/class="panel/g) || []).length;
check('パネル5個', panelsInHTML === 5, panelsInHTML + '個');
['panel-status', 'panel-power', 'panel-co2', 'panel-trace', 'panel-log'].forEach(id => {
  check('パネル ' + id + ' 存在', idsInHTML.has(id));
});

console.log('=== B. app.js が必要とするDOM ID がすべてHTMLに存在 ===');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
// dom['xxx'] 形式と getElementById('xxx') / $('xxx') 形式を抽出
const needed = new Set();
let mm;
const re1 = /\['([a-z0-9-]+)'\]/g;      // 配列リテラルのID列挙
while ((mm = re1.exec(appSrc))) {
  if (/^[a-z]+(-[a-z]+)*$/.test(mm[1])) needed.add(mm[1]);
}
const re2 = /getElementById\('([a-z0-9-]+)'\)/g;
while ((mm = re2.exec(appSrc))) needed.add(mm[1]);
const re3 = /\$\('([a-z0-9-]+)'\)/g;
while ((mm = re3.exec(appSrc))) needed.add(mm[1]);
// 動的生成ID (wp-val-WR1 等) は静的HTMLに無くてよい → 接頭辞で除外
const staticNeeded = [...needed].filter(id => !/^(wp-val|wp-bar|wp-sub)-/.test(id) && id !== 'layout-svg' || id === 'layout-svg');
let missing = staticNeeded.filter(id => !idsInHTML.has(id) && !['power-chart', 'equip-power-chart', 'co2-chart', 'co2-rate-chart', 'trace-table', 'log-table', 'equipment-table', 'power-breakdown-table'].includes(id) ? false : false);
// 上の除外ロジックがややこしいので素直に: HTML内IDまたはcanvas ID列挙に含まれるか
const canvasIds = ['power-chart', 'equip-power-chart', 'co2-chart', 'co2-rate-chart'];
const tableIds = ['trace-table', 'log-table', 'equipment-table', 'power-breakdown-table'];
missing = staticNeeded.filter(id => !idsInHTML.has(id));
const missingButCanvas = missing.filter(id => canvasIds.includes(id) || tableIds.includes(id));
const trulyMissing = missing.filter(id => !canvasIds.includes(id) && !tableIds.includes(id));
check('DOM ID 過不足なし', trulyMissing.length === 0,
  trulyMissing.length ? '不足: ' + trulyMissing.join(', ') : staticNeeded.size + '個確認（canvas/tableは動的取得）');

console.log('=== C. スクリプト実行（初期化パス） ===');
try {
  load('js/dummy-data.js');
  load('js/simulator.js');
  load('js/fallback-charts.js');
  load('js/app.js');
  check('app.js 初期化で例外なし', true);
} catch (e) {
  check('app.js 初期化で例外なし', false, e.message + '\n' + (e.stack || '').split('\n').slice(0, 4).join('\n'));
}

/* Chart生成: テスト環境では window.__CHARTJS_OK__=false のため
 * fallback-charts.js が window.Chart を FallbackChart に差し替える。
 * よって「Chartスタブまたはフォールバックのどちらかで4チャート」が正しい挙動。 */
const fallbackUsed = typeof global.window.Chart === 'function' && global.window.__FALLBACK_CHARTS__ === true;
// フォールバックSVGは canvas.parentElement 直下に .fb-svg として追加される
const fbSvgCount = ['power-chart', 'equip-power-chart', 'co2-chart', 'co2-rate-chart']
  .filter(id => {
    const cv = elements[id];
    if (!cv || !cv.parentElement) return false;
    return cv.parentElement.children.some(c => c.classList && c.classList.contains('fb-svg'));
  }).length;
check('4チャート生成 (Chart.jsスタブ or フォールバック)', chartCalls.length === 4 || fbSvgCount === 4,
  chartCalls.length ? 'Chartスタブ×' + chartCalls.length : 'フォールバックSVG×' + fbSvgCount);
if (fallbackUsed) check('フォールバック: 4枚すべてSVG描画', fbSvgCount === 4, fbSvgCount + '枚');
check('DummyData 公開', typeof global.DummyData === 'object' && typeof global.DummyData.generateVIN === 'function');
check('WeldSim 公開', typeof global.WeldSim === 'object' && typeof global.WeldSim.Simulator === 'function');

/* レイアウトSVGが構築されているか（nodeの子要素が追加されたか） */
const layout = getOrCreate('layout-svg');
check('SVGレイアウト構築済', layout.children.length > 0, layout.children.length + '要素');

/* タブ切替ハンドラが登録されているか */
const tabBtns = document.querySelectorAll('.tab-btn');
// スタブでは class を付与できないためHTMLの実IDベースで確認
check('tab-btn IDがHTML側で定義', ['tab-status', 'tab-power', 'tab-co2', 'tab-trace', 'tab-log'].every(i => idsInHTML.has(i)));

/* 検索欄・速度ボタン */
check('trace-search 存在', idsInHTML.has('trace-search'));
check('速度ボタン 1/2/5/10 存在', ['1', '2', '5', '10'].every(sp => new RegExp('data-speed="' + sp + '"').test(html)));

console.log('\n═══════ 結果: ' + pass + ' passed / ' + fail + ' failed ═══════');
process.exit(fail ? 1 : 0);
