#!/usr/bin/env node
/* ==========================================================================
 * test_plugin.mjs —— app/js/plugin.js 的离线单测
 * --------------------------------------------------------------------------
 * 为什么用 .mjs + createRequire：plugin.js 是浏览器 IIFE（也会在末尾挂
 * module.exports），所以 Node 里直接 require 就能拿到同一个对象。
 *
 * 覆盖交接文档 §4 的 P1-5：
 *   1. normalizeManifest 四类问题文案
 *   2. invokeSync 无注册时原样返回
 *   3. collect 按 priority 排序、同优先级保持装载顺序
 *   4. registerHook 同优先级稳定
 *   5. invokeAsync 超时
 *   6. __reset() 后 active === false
 *   7. 恶意插件抛错不影响别人，rec.error 记下
 *
 * 跑法：node tools/test_plugin.mjs      （零依赖，不加测试框架）
 * ========================================================================== */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_PATH = path.join(here, '..', 'app', 'js', 'plugin.js');

/* ---------------------------------------------------------------- 迷你 harness */

let pass = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    failures.push({ name, detail });
    console.log('  FAIL ' + name + (detail ? '\n       ' + detail : ''));
  }
}

function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, name, a === e ? '' : 'got ' + a + ' / want ' + e);
}

function group(title) {
  console.log('\n' + title);
}

/* ---------------------------------------------------------------- 假宿主环境 */

/**
 * plugin.js 是 (function(root){...})(window || globalThis)，顶层会摸
 * root.localStorage 和 root.setTimeout。Node 里没有 localStorage，
 * 这里给一个最小的内存版，让状态持久化路径也跑到。
 */
function freshPlugins() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  // 每次换一份干净的模块实例（require 有缓存，所以删掉重载）
  delete require.cache[require.resolve(PLUGIN_PATH)];
  return require(PLUGIN_PATH);
}

/** 造一个最小可用清单 */
function manifest(extra) {
  return Object.assign({
    id: 'demo',
    name: '示例',
    version: '1.0.0',
    apiVersion: 1,
    category: 'utility',
  }, extra || {});
}

/**
 * 装一个插件：直接给源码字符串，走 new Function 求值的真实路径。
 * 这样才能真的验到「语法错 / setup 抛错 / 钩子抛错」这几类。
 */
function install(P, id, source, extra) {
  return P.registerPlugin({
    id,
    manifestRaw: manifest(Object.assign({ id }, extra || {})),
    source: 'user',
    loadSource: () => source,
  });
}

/* ================================================================ 1. 清单校验 */

group('1. normalizeManifest 问题文案');

{
  const P = freshPlugins();

  const a = P.normalizeManifest({ name: 'x' }, {});
  ok(a.problems.some((p) => p.indexOf('缺少 id') === 0), '缺 id 报「缺少 id」', a.problems.join('|'));

  const b = P.normalizeManifest({ id: '-bad id' });
  ok(b.problems.some((p) => p.indexOf('id 只能包含') === 0), '非法 id 报「id 只能包含…」', b.problems.join('|'));

  const c = P.normalizeManifest({ id: 'okid', apiVersion: 9 });
  ok(c.problems.some((p) => p.indexOf('插件要求 API v9') === 0), '高版本报「插件要求 API v…」', c.problems.join('|'));

  const d = P.normalizeManifest({ id: 'okid', category: 'nope' });
  ok(d.problems.some((p) => p.indexOf('未知分类') === 0), '未知分类有提示', d.problems.join('|'));
  eq(d.manifest.category, 'utility', '未知分类回落到 utility');

  // 不可用的三种情况必须判死，其它只警告
  ok(P.isManifestUsable(P.normalizeManifest({}).manifest, P.normalizeManifest({}).problems) === false, '缺 id 判死');
  ok(P.isManifestUsable(P.normalizeManifest({ id: 'okid', version: '' }).manifest,
    P.normalizeManifest({ id: 'okid', version: '' }).problems) === true, '缺 version 不判死');
}

/* ================================================================ 2. 直通 */

group('2. 无插件时 invokeSync / collect 直通');

{
  const P = freshPlugins();
  const payload = { text: 'hello' };
  ok(P.invokeSync('stream.chunk', payload) === payload, 'invokeSync 无注册返回同一对象');
  eq(P.collect('ui.panel', payload), [], 'collect 无注册返回空数组');
  ok(P.active === false, '没有插件时 active 为 false');
}

/* ================================================================ 3/4. 排序 */

group('3. collect 排序 + 同优先级稳定');

{
  const P = freshPlugins();

  // 装三个插件，优先级故意打乱
  install(P, 'p-high', `module.exports={hooks:{'ui.panel':function(){return 'high'}}};`, { id: 'p-high' });
  install(P, 'p-low', `module.exports={hooks:{'ui.panel':{fn:function(){return 'low'},priority:10}}};`, { id: 'p-low' });
  install(P, 'p-mid', `module.exports={hooks:{'ui.panel':{fn:function(){return 'mid'},priority:50}}};`, { id: 'p-mid' });
  install(P, 'p-high2', `module.exports={hooks:{'ui.panel':function(){return 'high2'}}};`, { id: 'p-high2' });

  await P.boot();
  // p-high/p-high2 用默认 50，p-low=10，p-mid=50 → 10 最先；
  // 同为 50 的按装载顺序（high 先于 high2），mid 虽也是 50 但装载最晚。
  const got = P.collect('ui.panel', {}).map((r) => r.value);
  // low=10 先；high/high2/mid 都是 50，按注册顺序 high(0) → mid(2) → high2(3)
  eq(got, ['low', 'high', 'mid', 'high2'], 'collect 按 priority 升序，同优先级保持装载顺序');
}

group('4. registerHook 同优先级稳定（独立验证）');

{
  const P = freshPlugins();
  install(P, 'a', `module.exports={setup:function(api){api.on('llm.request',function(){return {who:'a'}})}};`, { id: 'a' });
  install(P, 'b', `module.exports={setup:function(api){api.on('llm.request',function(){return {who:'b'}})}};`, { id: 'b' });
  await P.boot();
  const out = P.invokeSync('llm.request', { body: {} });
  // 浅合并：后返回的覆盖先返回的，所以最终是 b
  eq(out.who, 'b', '同优先级按装载顺序合并，后者覆盖');
}

/* ================================================================ 5. 超时 */

group('5. invokeAsync 超时');

{
  const P = freshPlugins();
  // 一个永远不 resolve 的钩子
  install(P, 'slow', `module.exports={hooks:{'ui.panel':function(){return new Promise(function(){})}}};`, { id: 'slow' });
  await P.boot();

  const t0 = Date.now();
  const out = await P.invokeAsync('ui.panel', { keep: 1 });
  const dt = Date.now() - t0;

  ok(dt >= P.HOOK_TIMEOUT_MS - 50, '超时至少等到 HOOK_TIMEOUT_MS（实际 ' + dt + 'ms）');
  eq(out, { keep: 1 }, '超时后返回原始 payload');
  ok(P.logs().some((l) => l.text.indexOf('超时') >= 0), '日志里记了超时');
}

/* ================================================================ 6. __reset */

group('6. __reset 清空');

{
  const P = freshPlugins();
  install(P, 'x', `module.exports={};`, { id: 'x' });
  await P.boot();
  ok(P.active === true, 'reset 前 active 为 true');
  P.__reset();
  ok(P.active === false, 'reset 后 active 为 false');
  eq(P.list(), [], 'reset 后列表为空');
}

/* ================================================================ 7. 隔离 */

group('7. 恶意/坏插件不影响别人');

{
  const P = freshPlugins();

  // 1) 语法错
  const badSyntax = install(P, 'syntax', `module.exports = {{{ ;`, { id: 'syntax' });
  const r1 = P.loadPlugin('syntax');
  ok(r1.ok === false, '语法错的插件 loadPlugin 返回失败');
  ok(!!badSyntax.error || !!P.describe('syntax').error, '语法错记进了 error 字段');

  // 2) setup 抛错
  install(P, 'setupboom', `module.exports={setup:function(){throw new Error('boom')}};`, { id: 'setupboom' });
  const r2 = P.loadPlugin('setupboom');
  ok(r2.ok === false, 'setup 抛错 loadPlugin 返回失败');
  ok(String(P.describe('setupboom').error).indexOf('boom') >= 0, 'setup 抛错原因记进 error');

  // 3) 钩子运行时抛错：不能影响同一钩子上的正常插件
  install(P, 'hookboom', `module.exports={hooks:{'stream.chunk':function(){throw new Error('kaboom')}}};`, { id: 'hookboom' });
  install(P, 'good', `module.exports={hooks:{'stream.chunk':function(p){return {text:p.text+'!'}}}};`, { id: 'good' });
  P.loadPlugin('hookboom');
  P.loadPlugin('good');

  const merged = P.invokeSync('stream.chunk', { text: 'hi' });
  eq(merged.text, 'hi!', '抛错的钩子被跳过，正常插件仍然生效');
  ok(P.logs().some((l) => l.level === 'error' && l.text.indexOf('kaboom') >= 0), '抛错记进了日志');

  // 4) 宿主不能因为插件全炸而 active 卡死
  P.__reset();
  ok(P.active === false, '全清之后 active 回到 false');
}

/* ================================================================ 8. 启停 */

group('8. setEnabled 开关');

{
  const P = freshPlugins();
  install(P, 'sw', `module.exports={hooks:{'message.beforeSave':function(p){return {content:p.content+'#tag'}}}};`, { id: 'sw' });
  await P.boot();

  eq(P.invokeSync('message.beforeSave', { content: 'a' }).content, 'a#tag', '开启时钩子生效');
  P.setEnabled('sw', false);
  eq(P.invokeSync('message.beforeSave', { content: 'a' }).content, 'a', '关闭后钩子立刻摘除');
  P.setEnabled('sw', true);
  eq(P.invokeSync('message.beforeSave', { content: 'a' }).content, 'a#tag', '再打开又能生效');
}

/* ================================================================ 9. 存储隔离 */

group('9. api.storage 前缀隔离');

{
  const P = freshPlugins();
  const code = `module.exports={setup:function(api){api.storage.set('k','v-'+api.id)}};`;
  install(P, 'one', code, { id: 'one' });
  install(P, 'two', code, { id: 'two' });
  await P.boot();
  eq(globalThis.localStorage.getItem('lmg_plugin_one_k'), '"v-one"', 'one 的存储前缀正确');
  eq(globalThis.localStorage.getItem('lmg_plugin_two_k'), '"v-two"', 'two 的存储前缀正确');
}

/* ================================================================ 汇总 */

console.log('\n' + '='.repeat(56));
if (failures.length) {
  console.log('FAILED  ' + failures.length + ' 项失败，' + pass + ' 项通过');
  for (const f of failures) console.log('  - ' + f.name + (f.detail ? ': ' + f.detail : ''));
  process.exit(1);
} else {
  console.log('PASSED  ' + pass + ' 项全部通过');
}
