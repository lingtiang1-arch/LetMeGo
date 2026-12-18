#!/usr/bin/env node
/* ==========================================================================
 * bench_plugin.cjs —— stream.chunk 热路径开销实测（交接文档 §4 P1-6）
 * --------------------------------------------------------------------------
 * 要回答一个问题：装了插件之后，每个 SSE 分片那一次 invokeSync 到底贵不贵？
 * 对比三档：
 *   A 完全没有插件（Plugins.active === false，纯判断直通）
 *   B 装了 1 个 no-op 插件
 *   C 装了 8 个 no-op 插件（恶劣情况）
 *
 * 跑法：node tools/bench_plugin.cjs
 * ========================================================================== */

const path = require('path');
const PLUGIN_PATH = path.join(__dirname, '..', 'app', 'js', 'plugin.js');

// plugin.js 顶层会摸 localStorage 和 setTimeout
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

function fresh() {
  delete require.cache[require.resolve(PLUGIN_PATH)];
  return require(PLUGIN_PATH);
}

function install(P, id) {
  return P.registerPlugin({
    id,
    manifestRaw: { id, name: id, version: '1.0.0', apiVersion: 1, category: 'utility' },
    source: 'user',
    loadSource: () => "module.exports={hooks:{'stream.chunk':function(p){return {text:p.text}}}};",
  });
}

const N = 200000;   // 模拟 20 万个分片（一段长回复大约几百到几千个分片，这里故意放大）
const payload = { text: 'x', full: 'abc' };

function bench(label, fn) {
  // 预热，避免 JIT 把首轮算进来
  for (let i = 0; i < 20000; i++) fn();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N; i++) fn();
  const ns = Number(process.hrtime.bigint() - t0);
  const perOp = ns / N;
  console.log(
    '  ' + label.padEnd(28) +
    (ns / 1e6).toFixed(1).padStart(9) + ' ms 总计   ' +
    perOp.toFixed(1).padStart(7) + ' ns/次'
  );
  return perOp;
}

console.log('stream.chunk 热路径：' + N.toLocaleString() + ' 次调用\n');

// A. 没有插件 —— 模拟宿主里的真实判断
{
  const P = fresh();
  P.boot();
  console.log('A 无插件（active=false 直通）');
  var a = bench('window.Plugins && active', () => {
    if (globalThis.Plugins && P.active && P.invokeSync) {
      const out = P.invokeSync('stream.chunk', payload);
      if (out && typeof out.text === 'string') return out.text;
    }
  });
  console.log('    active =', P.active);
}

// B. 1 个插件
{
  const P = fresh();
  install(P, 'only');
  P.boot();
  console.log('\nB 装 1 个 no-op 插件');
  var b = bench('一次 invokeSync', () => {
    if (globalThis.Plugins && P.active && P.invokeSync) {
      const out = P.invokeSync('stream.chunk', payload);
      if (out && typeof out.text === 'string') return out.text;
    }
  });
}

// C. 8 个插件
{
  const P = fresh();
  for (let i = 0; i < 8; i++) install(P, 'p' + i);
  P.boot();
  console.log('\nC 装 8 个 no-op 插件');
  var c = bench('一次 invokeSync', () => {
    if (globalThis.Plugins && P.active && P.invokeSync) {
      const out = P.invokeSync('stream.chunk', payload);
      if (out && typeof out.text === 'string') return out.text;
    }
  });
}

console.log('\n结论线：');
console.log('  无插件直通 = ' + a.toFixed(1) + ' ns/次 —— 相当于一次属性读到数组长度判断，可忽略。');
console.log('  1 插件     = ' + b.toFixed(1) + ' ns/次');
console.log('  8 插件     = ' + c.toFixed(1) + ' ns/次');
console.log('  换算：1000 个分片的额外开销 = ' + ((c - a) * 1000 / 1e6).toFixed(3) + ' ms（8 插件情形）。');
