/**
 * zip 装包测试：stored 与 deflate 两种压法都要能装上。
 *
 * 为什么单独一个文件：node 有 zlib，可以真的生成两种压法的 zip；
 * 而 plugin.js 的 inflateAll 用的是浏览器的 DecompressionStream('deflate-raw')，
 * node 24+ 的 node:stream/web 里就有同名实现，直接挂到 globalThis 上，
 * 让被测代码走它真正会走的那条分支，不写替身、不猜行为。
 *
 * 跑法：node tools/test_zip.mjs
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_PATH = path.join(here, '..', 'app', 'js', 'plugin.js');

// node 原生就带 DecompressionStream（stream/web），不需要替身
if (typeof globalThis.DecompressionStream !== 'function') {
  const web = await import('node:stream/web');
  globalThis.DecompressionStream = web.DecompressionStream;
  globalThis.Blob = globalThis.Blob || (await import('node:buffer')).Blob;
  globalThis.Response = globalThis.Response || (await import('node:undici')).Response;
}

let pass = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name); }
}
function eq(got, want, name) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name + ': got ' + a + ' / want ' + b); }
}
function group(t) { console.log('\n' + t); }

/* ---------------- 内存版 localStorage ---------------- */
function makeStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key(i) { return Array.from(m.keys())[i] ?? null; },
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); },
    clear() { m.clear(); },
  };
}

/**
 * @param {object} [storage] 传入则复用它（模拟重启：同一份 localStorage，
 *   只是模块重新求值）；不传则新建一份干净的。
 */
function freshPlugins(storage) {
  globalThis.localStorage = storage || makeStorage();
  const P = loadPluginModule();
  return P;
}

function loadPluginModule() {
  delete require.cache[require.resolve(PLUGIN_PATH)];
  return require(PLUGIN_PATH);
}

/* ---------------- 手工拼 zip（存 / 压 都支持） ---------------- */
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

/**
 * @param {{name:string,text:string}[]} entries
 * @param {boolean} compress true → deflate（method 8），false → stored（method 0）
 */
function makeZip(entries, compress) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(e.text, 'utf8');
    const data = compress ? zlib.deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);       // UTF-8 flag
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += 30 + nameBuf.length + data.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cd, eocd]);
}

/** 造一个 File 似的对象：只需要 name + arrayBuffer() */
function fileOf(buf, name = 'plug.zip') {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { name, arrayBuffer: () => Promise.resolve(ab) };
}

const MANIFEST = {
  id: 'zip-demo',
  name: '压缩包示例',
  version: '1.0.0',
  apiVersion: 1,
  category: 'utility',
  enabledByDefault: true,
  settings: {},
  configSchema: {},
};
const INDEX_JS = `module.exports = {
  setup(api) { },
  hooks: {
    'stream.chunk'(p) { return { text: p.text + '#z' }; }
  }
};`;

function entriesOf(layout) {
  const pre = layout ? 'pkg/' : '';
  return [
    { name: pre + 'plugin.json', text: JSON.stringify(MANIFEST) },
    { name: pre + 'index.js', text: INDEX_JS },
  ];
}

/* ================= 正式测试 ================= */
for (const compress of [false, true]) {
  const label = compress ? 'deflate（压缩）' : 'stored（不压缩）';
  group('zip 装包 — ' + label);

  const P = freshPlugins();
  const zip = makeZip(entriesOf(false), compress);

  const res = await new Promise((resolve) => {
    P.installFromZip(fileOf(zip), resolve);
  });

  ok(res && res.ok, '装包成功');
  eq(res && res.message, '已装上「压缩包示例」', '返回装上的名字');

  const d = P.describe('zip-demo');
  ok(!!d, '列表里能查到');
  ok(d && d.enabled, '默认启用');
  eq(d && d.source, 'user', '来源是 user');
  eq(P.invokeSync('stream.chunk', { text: 'a' }), { text: 'a#z' }, '钩子生效');

  // 重载（模拟重启）：复用同一份 localStorage，只让模块重新求值
  const P2 = freshPlugins(globalThis.localStorage);
  const again = await P2.boot();
  ok(again && again.loaded >= 1, '重载后仍在列表里');
  eq(P2.invokeSync('stream.chunk', { text: 'b' }), { text: 'b#z' }, '重载后钩子仍生效');
}

group('zip 装包 — 坏包要被挡下');
{
  const P = freshPlugins();
  // 只有 plugin.json，没有 index.js
  let r = await new Promise((res) => {
    P.installFromZip(fileOf(makeZip([{ name: 'plugin.json', text: JSON.stringify(MANIFEST) }], false)), res);
  });
  ok(r && !r.ok, '缺 index.js 拒绝');
  ok(/index\.js/.test(r.error || ''), '报错点名 index.js：' + (r && r.error));

  let r2 = await new Promise((res) => {
    P.installFromZip(fileOf(makeZip([
      { name: 'plugin.json', text: '{not json' },
      { name: 'index.js', text: INDEX_JS },
    ], false)), res);
  });
  ok(r2 && !r2.ok, '坏 JSON 拒绝');
  ok(/JSON/i.test(r2.error || ''), '报错点名 JSON');
}

group('zip 装包 — 允许一层目录包装');
{
  const P = freshPlugins();
  const r = await new Promise((res) => {
    P.installFromZip(fileOf(makeZip(entriesOf(true), true)), res);
  });
  ok(r && r.ok, '一层目录 + deflate 能装上');
}

console.log('\n' + '='.repeat(56));
if (failures.length) {
  console.log('FAILED  ' + failures.length + ' 项');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
} else {
  console.log('PASSED  ' + pass + ' 项全部通过');
}
