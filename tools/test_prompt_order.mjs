/**
 * 系统提示词顺序测试：插件段落在不在该在的位置。
 *
 * 背景：1.29 真机上 `prompt.sections` 注入的内容跑到了 system 最前面，
 * 角色设定和【规则】被推到尾部。根因是 core 用了 priority 100（最大值）、
 * 插件用 90，而引擎按升序拼接 —— 数字小的在前，插件就跑到 core 前面了。
 *
 * 这个测试不打网络、不需要 Key：直接调 Engine.buildSystemPrompt，
 * 用断言核对 §1.4 的三条硬要求。
 *
 * 跑法：node tools/test_prompt_order.mjs
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');

let pass = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name); }
}
function group(t) { console.log('\n' + t); }

/* ---------------- 环境替身 ---------------- */
// engine.js 一加载就会摸 window / localStorage / fetch，先把台子搭好
function makeStorage() {
  const m = new Map();
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); },
    clear() { m.clear(); },
    get length() { return m.size; },
    key(i) { return Array.from(m.keys())[i] ?? null; },
  };
}
globalThis.localStorage = makeStorage();
globalThis.window = globalThis;

function loadEngine() {
  const p = path.join(ROOT, 'app', 'js', 'engine.js');
  delete require.cache[require.resolve(p)];
  require(p);                       // engine.js 只挂 window.Engine，不 module.exports
  return globalThis.Engine;
}
function loadPlugins() {
  globalThis.localStorage = makeStorage();
  const p = path.join(ROOT, 'app', 'js', 'plugin.js');
  delete require.cache[require.resolve(p)];
  return require(p);
}

/* ---------------- 手工拼 stored zip（installFromZip 只认真 zip） ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(e.text, 'utf8');
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8);            // method 0 = stored
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(raw.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, raw);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(raw.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + raw.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
/** 造一个 File 似的对象：installFromZip 只用到 name + arrayBuffer() */
function fileOf(buf, name = 'plug.zip') {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { name, arrayBuffer: () => Promise.resolve(ab) };
}

const PROMPT_INJECT_SRC = fs.readFileSync(
  path.join(ROOT, 'app', 'plugins', 'prompt-inject', 'index.js'), 'utf8');
const PROMPT_INJECT_MANIFEST = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'app', 'plugins', 'prompt-inject', 'plugin.json'), 'utf8'));

/**
 * 装上的 id 固定为 prompt-inject —— 内置插件在 node 里扫不到（没有 fetch 'plugins/manifest.json'），
 * 所以这里用它的真实源码走 installFromZip 的真实路径，行为与内置完全一致。
 */
async function installPromptInject(P, position) {
  const m = Object.assign({}, PROMPT_INJECT_MANIFEST, {
    settings: { text: INJECTED, position: position },
  });
  const res = await new Promise((resolve) => {
    P.installFromZip(fileOf(makeZip([
      { name: 'plugin.json', text: JSON.stringify(m) },
      { name: 'index.js', text: PROMPT_INJECT_SRC },
    ])), resolve);
  });
  if (!res || !res.ok) throw new Error('装包失败：' + (res && (res.error || res.message)));
  P.setConfig('prompt-inject', { text: INJECTED, position: position });
  // 清单里 enabledByDefault 是 false —— 装完必须显式启用，否则 Plugins.active 为 false，
  // 引擎直接跳过钩子（这是设计如此，不是 bug）。
  const on = P.setEnabled('prompt-inject', true);
  if (!on) throw new Error('启用失败：' + JSON.stringify(P.describe('prompt-inject') && P.describe('prompt-inject').reason));
}

async function freshWith(position) {
  const P = loadPlugins();
  globalThis.Plugins = P;
  globalThis.window.Plugins = P;
  await P.boot();
  await installPromptInject(P, position);
  return P;
}

const INJECTED = 'ACC-TEST-写作偏好';
const CHAR = { name: 'Acc', desc: '一个话很少的审计员。', first: '……' };

/* ---------------- 测试 1：无插件时是原始提示词 ---------------- */
group('无插件时提示词保持原样');
{
  globalThis.Plugins = undefined;
  globalThis.window.Plugins = undefined;
  const Engine = loadEngine();
  const out = Engine.buildSystemPrompt(CHAR, '你', '', [], '', '', '');
  ok(out.indexOf('【角色名】') >= 0, '有【角色名】');
  ok(out.indexOf('【规则】') > out.indexOf('【角色名】'), '【规则】在【角色名】之后');
  ok(out.indexOf(INJECTED) < 0, '没有插件内容');
  ok(typeof out === 'string' && out.length > 100, '提示词非空');
}

/* ---------------- 测试 2：position=end（默认）插件在最后 ---------------- */
group('position=end：插件在【规则】之后');
{
  const P = await freshWith('end');
  ok(P.active === true, 'Plugins.active 为 true');

  const Engine = loadEngine();
  const out = Engine.buildSystemPrompt(CHAR, '你', '', [], '', '', '');

  const iRules = out.indexOf('【规则】');
  const iInject = out.indexOf(INJECTED);
  const iRole = out.indexOf('【角色名】');

  ok(iRules >= 0, '【规则】在');
  ok(iInject >= 0, '注入内容在');
  ok(iRole < iRules, '【角色名】在【规则】之前（骨架顺序没被打乱）');
  ok(iRules < iInject, '【规则】在注入内容之前 —— 插件落在最后');

  // 打出来看真实顺序，交付时要贴
  console.log('\n--- 改后 system（position=end）顺序 ---');
  out.split('\n').forEach((ln, i) => {
    if (!ln.trim()) return;
    const mark = ln.includes(INJECTED) ? ' <<< 插件'
      : /^【[^】]+】/.test(ln) ? ' <<<' : '';
    console.log(String(i).padStart(2, ' ') + ' | ' + ln.slice(0, 46) + mark);
  });
}

/* ---------------- 测试 3：position=beforeRules 插件跑到最前 ---------------- */
group('position=beforeRules：插件在最前面，且【角色名】/【规则】相对顺序不变');
{
  await freshWith('beforeRules');

  const Engine = loadEngine();
  const out = Engine.buildSystemPrompt(CHAR, '你', '', [], '', '', '');

  const iInject = out.indexOf(INJECTED);
  const iRoles = out.indexOf('你正在扮演一个角色');
  const iRole = out.indexOf('【角色名】');
  const iRules = out.indexOf('【规则】');

  ok(iInject === 0, '注入内容在字符串最开头（priority=-1）');
  ok(iInject < iRoles, '插件在「你正在扮演一个角色」之前');
  ok(iRole < iRules, '【角色名】仍在【规则】之前 —— 骨架顺序不变');
  ok(out.split(INJECTED).length - 1 === 1, '注入内容只出现一次');

  console.log('\n--- 改后 system（position=beforeRules）顺序 ---');
  out.split('\n').forEach((ln, i) => {
    if (!ln.trim()) return;
    const mark = ln.includes(INJECTED) ? ' <<< 插件'
      : /^【[^】]+】/.test(ln) ? ' <<<' : '';
    console.log(String(i).padStart(2, ' ') + ' | ' + ln.slice(0, 46) + mark);
  });
}

/* ---------------- 测试 4：两个 position 的结果确实不同 ---------------- */
group('两种 position 产出不同字符串');
{
  await freshWith('end');
  const a = loadEngine().buildSystemPrompt(CHAR, '你', '', [], '', '', '');
  await freshWith('beforeRules');
  const b = loadEngine().buildSystemPrompt(CHAR, '你', '', [], '', '', '');

  ok(a !== b, '两次结果字符串不同');
  ok(a.indexOf(INJECTED) > 0, 'end 的注入不在开头');
  ok(b.indexOf(INJECTED) === 0, 'beforeRules 的注入在开头');
}

/* ---------------- 测试 5：同 priority 稳定 ---------------- */
group('同 priority 的段落按到达顺序稳定');
{
  const P = loadPlugins();
  globalThis.Plugins = P;
  globalThis.window.Plugins = P;
  await P.boot();

  // 三个插件都用 200，看谁先到
  const mkSrc = (tag) => `
    module.exports = {
      setup: function(api){},
      hooks: { 'prompt.sections': function(p){
        var s = Array.isArray(p.sections) ? p.sections.slice() : [];
        s.push({ id: '${tag}', text: 'SAME-${tag}', priority: 200 });
        return { sections: s };
      } }
    };`;
  for (const tag of ['A', 'B', 'C']) {
    const res = await new Promise((resolve) => {
      P.installFromZip(fileOf(makeZip([
        { name: 'plugin.json', text: JSON.stringify({
          id: 'same-' + tag.toLowerCase(), name: 'same ' + tag, version: '1.0.0',
          apiVersion: 1, category: 'utility',
        }) },
        { name: 'index.js', text: mkSrc(tag) },
      ])), resolve);
    });
    if (!res || !res.ok) throw new Error('装 same-' + tag + ' 失败：' + (res && res.error));
  }
  const out = loadEngine().buildSystemPrompt(CHAR, '你', '', [], '', '', '');
  const ia = out.indexOf('SAME-A');
  const ib = out.indexOf('SAME-B');
  const ic = out.indexOf('SAME-C');
  ok(ia >= 0 && ib >= 0 && ic >= 0, '三段都在');
  ok(ia < ib && ib < ic, 'A → B → C 按装载顺序');
}

/* ---------------- 收尾 ---------------- */
console.log('\n' + (failures.length ? 'FAILED  ' + failures.length + ' 项' : 'ALL PASS  ' + pass + ' 项'));
if (failures.length) {
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
