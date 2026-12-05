// 角色卡模块测试（2026-12-04 rolecard-mcp 并入 memory 的回归钉）。
// 覆盖：名字净化/目录逃逸防护、文件夹化契约（roles/<名>/index.md + img/）、
// mtime+size 缓存击穿、readState 存在性校验、render 截断、一代/二代分段、切换校验。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRoleStore, sanitizeRoleName } from '../src/service/role-store.js';
import {
  parseRoleSections,
  roleCharStats,
  selectRoleText,
} from '../src/service/role-card.js';
import { createRoleService } from '../src/service/role-service.js';

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✖ ${name}\n    ${error?.stack ?? error}`);
  }
}

function makeService(overrides = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'role-mig-'));
  const rolesDir = path.join(base, 'roles');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(rolesDir, { recursive: true });
  const writeCard = (name, content) => {
    fs.mkdirSync(path.join(rolesDir, name), { recursive: true });
    fs.writeFileSync(path.join(rolesDir, name, 'index.md'), content, 'utf8');
  };
  const CARD = '# 傲娇助手\n\n## 你是谁 〔二代〕\n- 才、才不是为了你写的设定！\n\n## 分条方式 〔一代〕\n- 空格分隔 [SILENT]\n';
  writeCard('傲娇助手', CARD);
  writeCard('冷淡学长', '# 冷淡学长\n\n## 你是谁\n- 话很少。\n');
  const store = createRoleStore({ rolesDir, stateDir, ...overrides.store });
  const service = createRoleService({ store, config: overrides.config });
  return { base, rolesDir, stateDir, store, service, writeCard };
}

console.log('\n── 角色卡模块（迁移回归）──');

await check('sanitizeRoleName：保留中英数与连字符，剥离路径符号', () => {
  assert.equal(sanitizeRoleName('鲸鱼娘-2_a'), '鲸鱼娘-2_a');
  assert.equal(sanitizeRoleName('../../etc/passwd'), 'etcpasswd');
  assert.equal(sanitizeRoleName('a/b\\c'), 'abc');
});

await check('目录逃逸：current-role.json 指向越界角色按未设置处理', () => {
  const { store, stateDir } = makeService();
  fs.writeFileSync(path.join(stateDir, 'current-role.json'),
    JSON.stringify({ role: '../../../../Users/Public/x' }), 'utf8');
  assert.equal(store.current(), null, '越界角色必须被判为不存在');
});

await check('文件夹化契约：listRoles 只认含 index.md 的目录', () => {
  const { store, rolesDir } = makeService();
  fs.mkdirSync(path.join(rolesDir, '空文件夹'), { recursive: true });
  assert.deepEqual(store.listRoles(), ['傲娇助手', '冷淡学长']);
});

await check('缓存击穿：同名原地重写（size 变化）立即生效', () => {
  const { store, rolesDir } = makeService();
  const file = path.join(rolesDir, '傲娇助手', 'index.md');
  assert.ok(store.readRole('傲娇助手').includes('才不是为了你'));
  fs.writeFileSync(file, '# 傲娇助手\n\n## 你是谁\n- 改过之后的人设。\n', 'utf8');
  assert.ok(store.readRole('傲娇助手').includes('改过之后的人设'), 'size 变化必须击穿缓存');
});

await check('readState：指向不存在/被删的卡 → 未设置', () => {
  const { store, rolesDir } = makeService();
  store.setCurrent('冷淡学长');
  assert.equal(store.current(), '冷淡学长');
  fs.rmSync(path.join(rolesDir, '冷淡学长', 'index.md'));
  assert.equal(store.current(), null, '卡被删后 current 必须失效');
});

await check('一代/二代分段：模式标记剥离 + 只取适用小节', () => {
  const text = '# 卡\n\n## 你是谁 〔二代〕\n- 二代内容\n\n## 分条 〔一代〕\n- 一代内容\n';
  const v2 = selectRoleText(text, 'v2');
  assert.ok(v2.includes('二代内容') && !v2.includes('一代内容'));
  assert.ok(!v2.includes('〔二代〕'), '模式标记注入前必须剥离');
  const v1 = selectRoleText(text, 'v1');
  assert.ok(v1.includes('一代内容') && !v1.includes('二代内容'));
  const stats = roleCharStats(text);
  assert.ok(stats.v2Only > 0 && stats.v1Only > 0);
});

await check('CRLF 卡片：解析结果与 LF 逐字节一致（标题不退化成正文）', () => {
  const crlf = '# 傲娇助手\r\n\r\n## 你是谁 〔二代〕\r\n- 二代\r\n';
  const lf = crlf.replaceAll('\r\n', '\n');
  assert.equal(selectRoleText(crlf, 'v2'), selectRoleText(lf, 'v2'));
  assert.ok(parseRoleSections(crlf).some((s) => s.heading === '你是谁'));
});

await check('service.render：人格段拼接 + 超限截断 + 空角色空段', () => {
  const { service } = makeService();
  service.setCurrent({ name: '傲娇助手' });
  const out = service.render({});
  assert.equal(out.blocks.length, 1);
  assert.ok(out.blocks[0].text.startsWith('【人格】'));
  const svc2 = makeService();
  svc2.service.setCurrent({ name: '傲娇助手' });
  const tiny = createRoleService({
    store: svc2.store,
    config: { maxChars: 30 },
  });
  const cut = tiny.render({});
  assert.equal(cut.truncated, true);
  assert.ok(cut.blocks[0].text.endsWith('…（已截断）'));
  assert.deepEqual(service.render({ name: '不存在' }).blocks, []);
});

await check('service.get：返回 imgFolder 契约（目录存在才带字段）', () => {
  const { service, rolesDir } = makeService();
  assert.equal(service.get({ name: '冷淡学长' }).imgFolder, undefined);
  const imgDir = path.join(rolesDir, '傲娇助手', 'img');
  fs.mkdirSync(imgDir, { recursive: true });
  assert.equal(service.get({ name: '傲娇助手' }).imgFolder, imgDir);
});

await check('service.setCurrent：不存在的卡抛错（含可用列表）', () => {
  const { service } = makeService();
  assert.throws(() => service.setCurrent({ name: '幽灵' }), /角色不存在：幽灵/);
  service.setCurrent({ name: '冷淡学长' });
  assert.equal(service.current(), '冷淡学长');
});

await check('长卡缓存有界：反复写读不泄漏（CACHE_MAX_ENTRIES）', () => {
  const { store, rolesDir } = makeService();
  const file = path.join(rolesDir, '傲娇助手', 'index.md');
  for (let i = 0; i < 200; i += 1) {
    fs.writeFileSync(file, `# 傲娇助手\n\n## 你是谁\n- ${'很长的设定'.repeat(50)}-${i}\n`, 'utf8');
    store.readRole('傲娇助手');
  }
  assert.ok(store.stats().cacheEntries <= 64, `缓存必须封顶：${store.stats().cacheEntries}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
