// identity-service 单测（2026-12-03 身份特征体系）：特征文件 CRUD、幂等注册、
// protected 拒删、双路比对（phash confirmed/candidate + 语义标签重叠）、
// enrollFromFolder（stub vision）、目录约定 <mediaDir>/<platform>/role/。
// 全离线 + 临时目录，用真实 phash 文件（同图必 confirmed）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentityService } from '../src/service/identity-service.js';
import { phashFromFile } from '../src/service/image-phash.js';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-test-'));
let passed = 0;
let failed = 0;

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`  ✔ ${name}`); })
    .catch((error) => { failed += 1; console.error(`  ✖ ${name}\n    ${error?.stack ?? error}`); });
}

function makeSvc({ vision, judge, embed } = {}) {
  const mediaDir = path.join(TMP_ROOT, `case-${Math.random().toString(36).slice(2, 8)}`);
  const rolesDir = path.join(TMP_ROOT, `roles-${Math.random().toString(36).slice(2, 8)}`);
  const svc = createIdentityService({ mediaDir, rolesDir, vision, judge, embed, logger: () => {} });
  return { svc, mediaDir, rolesDir };
}

// 真实样图：任取一张固定图片抽 phash，同图比对必须 confirmed
// （2026-12-04 rolecard 并入 memory：图集随 roles/ 迁至本仓）
const SAMPLE_IMG = path.resolve('C:/memory-mcp/roles/鲸鱼娘/img/deepseek娘.png');
const hasSample = fs.existsSync(SAMPLE_IMG);

const enprefix = `en-${Math.random().toString(36).slice(2, 6)}-`;
const tests = [

  () => check('match all：人物信号兜底——零重叠身份也出 trigger 候选进语义判别', async () => {
    const { svc } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'], baseDesc: '蓝白配色的圆胖鲸鱼形象' });
    const none = svc.match({ platform: 'qq', desc: '一碗热腾腾的红烧牛肉面', tags: [] });
    assert.equal(none.best, null, '无关图零触发');
    const all = svc.match({ platform: 'qq', desc: '一碗热腾腾的红烧牛肉面', tags: [], all: true });
    assert.ok(all.best, 'all=true 全身份出候选');
    assert.equal(all.best.verdict, 'trigger', '兜底候选 verdict=trigger');
  }),

  () => check('match vector：余弦 >=0.6 触发、维度失配跳过、无向量不影响', async () => {
    const { svc } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'], baseDesc: '基准', vector: [1, 0, 0] });
    const hit = svc.match({ platform: 'qq', desc: '无关', tags: [], vector: [0.9, 0.43589, 0] });
    assert.equal(hit.best.verdict, 'trigger', '高相似度触发');
    assert.ok(Math.abs(hit.best.vectorSim - 0.9) < 0.01, `vectorSim 回传，实际 ${hit.best.vectorSim}`);
    const miss = svc.match({ platform: 'qq', desc: '无关', tags: [], vector: [0, 1, 0] });
    assert.equal(miss.best, null, '零相似度不触发');
    const dim = svc.match({ platform: 'qq', desc: '无关', tags: [], vector: [1, 0] });
    assert.equal(dim.best, null, '维度失配静默跳过');
  }),

  () => check('enroll 向量化：embed 注入落库 vector；特征刷新无 embed 作废旧向量', async () => {
    if (!hasSample) return;
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, enprefix));
    fs.copyFileSync(SAMPLE_IMG, path.join(dir, 'a.png'));
    const vec = [0.1, 0.2, 0.3];
    let seenInput = '';
    let embedOn = true;
    const { svc } = makeSvc({
      vision: async () => ({ desc: '蓝白鲸鱼形象', tags: [] }),
      embed: async ({ inputs }) => { seenInput = inputs[0]; return embedOn ? [vec] : null; },
    });
    await svc.enrollFromFolder({ platform: 'qq', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'], baseDesc: '蓝白基准', folder: dir });
    assert.ok(seenInput.includes('蓝白基准'), 'baseDesc 进 embedding 输入');
    assert.deepEqual(svc.get('qq', 'self_鲸鱼娘').vector, vec, 'vector 落盘');
    // 特征刷新（二次 enroll embed 不产出）→ 旧向量作废（特征与向量永不错配）
    embedOn = false;
    await svc.enrollFromFolder({ platform: 'qq', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'], baseDesc: '新基准', folder: dir });
    assert.equal(svc.get('qq', 'self_鲸鱼娘').vector, undefined, '刷新无新向量 → 旧向量作废');
  }),
  () => check('match loose：词元 ≥2 / phash ≤30 触发器级（verdict=trigger），严格模式不受影响', async () => {
    const { svc } = makeSvc();
    svc.register({
      platform: 'qq', kind: 'self', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'],
      baseDesc: '蓝白配色的圆胖鲸鱼形象', featureTags: ['蓝色头发', '白色女仆装'],
    });
    const strict = svc.match({ platform: 'qq', desc: '一只卡通的蓝色小动物', tags: [] });
    assert.equal(strict.best, null, '严格模式 overlap=2 不出候选');
    const loose = svc.match({ platform: 'qq', desc: '一只蓝色鲸鱼玩具', tags: [], loose: true });
    assert.ok(loose.best, 'loose 模式 overlap=2 出触发候选');
    assert.equal(loose.best.verdict, 'trigger', 'verdict=trigger（仅供语义判别）');
    const loose3 = svc.match({ platform: 'qq', desc: '蓝色头发穿白色女仆装的鲸鱼', tags: [], loose: true });
    assert.equal(loose3.best.verdict, 'candidate', 'overlap>=3 保持 candidate');
  }),

  () => check('judgeIdentity：judge 未注入报错、注入后透传判别结果、无触发短路', async () => {
    const { svc: noJudge } = makeSvc();
    await assert.rejects(() => noJudge.judgeIdentity({ desc: 'x', candidates: [{ identityId: 'self_a' }] }), /语义判别未装配/);
    let seen = null;
    const { svc } = makeSvc({ judge: async (args) => { seen = args; return { identityId: 'self_鲸鱼娘', matched: true, confidence: 0.9, reason: '特征吻合' }; } });
    const out = await svc.judgeIdentity({
      desc: '蓝发女孩校服',
      tags: ['photo'],
      candidates: [{ identityId: 'self_鲸鱼娘', kind: 'self', alias: ['鲸鱼娘'], baseDesc: '蓝白鲸鱼', featureTags: ['蓝色头发'] }],
    });
    assert.equal(out.matched, true);
    assert.equal(out.confidence, 0.9);
    assert.equal(seen.candidates[0].identityId, 'self_鲸鱼娘');
    assert.equal(seen.candidates[0].featureTags[0], '蓝色头发', '候选带特征标签供语义比对');
    const short = await svc.judgeIdentity({ desc: '', candidates: [] });
    assert.equal(short.matched, false, 'no-trigger 短路');
  }),
  () => check('register + get：字段落库与规范化（alias 去重、baseDesc 截断）', async () => {
    const { svc } = makeSvc();
    const reg = svc.register({
      platform: 'qq', kind: 'other', identityId: '10001_小六',
      alias: ['小六', '小六', ''], baseDesc: 'x'.repeat(3000), featureTags: ['眼镜'],
    });
    assert.equal(reg.ok, true);
    const data = svc.get('qq', '10001_小六');
    assert.deepEqual(data.alias, ['小六'], '空串与重复 alias 去重');
    assert.equal(data.baseDesc.length, 2000, 'baseDesc 硬上限 2000');
    assert.equal(data.kind, 'other');
    assert.equal(data.protected, false, '非 self 不受保护');
  }),

  () => check('self 身份：protected 恒真 + remove 拒删（E_PROTECTED）', async () => {
    const { svc } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'] });
    const data = svc.get('qq', 'self_鲸鱼娘');
    assert.equal(data.protected, true, 'self 前缀自动受保护');
    assert.throws(() => svc.remove('qq', 'self_鲸鱼娘'), (e) => e.code === 'E_PROTECTED');
    // 非 self 可删（remove 返回布尔）
    svc.register({ platform: 'qq', kind: 'other', identityId: '10001_小六' });
    assert.equal(svc.remove('qq', '10001_小六'), true);
    assert.equal(svc.get('qq', '10001_小六'), null);
  }),

  () => check('self 身份跨平台共享：qq 注册 → wx 直接可见（单特征文件）', async () => {
    const { svc, rolesDir } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_a', alias: ['甲'], baseDesc: '共享基准' });
    assert.equal(svc.get('wx', 'self_a')?.baseDesc, '共享基准', 'wx 免注册读到 qq 写入的身份');
    assert.ok(fs.existsSync(path.join(rolesDir, 'a', 'identity', 'identity.json')), '特征文件单份落角色夹');
    assert.equal(fs.readdirSync(path.join(rolesDir, 'a', 'identity')).length, 1, '不产生平台分文件');
    // wx 写穿同样全局生效
    svc.register({ platform: 'wx', kind: 'self', identityId: 'self_a', alias: ['乙'] });
    assert.deepEqual(svc.get('qq', 'self_a').alias, ['甲', '乙'], 'wx 写穿后 qq 缓存同步新引用');
  }),

  () => check('activate + currentIdentity：平台隔离的当前身份', async () => {
    const { svc } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_a' });
    svc.register({ platform: 'wx', kind: 'self', identityId: 'self_b' });
    svc.activate({ platform: 'qq', identityId: 'self_a' });
    svc.activate({ platform: 'wx', identityId: 'self_b' });
    assert.equal(svc.currentIdentity('qq')?.identityId, 'self_a');
    assert.equal(svc.currentIdentity('wx')?.identityId, 'self_b');
    assert.equal(svc.currentIdentity('tg'), null, '未激活平台返回 null');
    assert.throws(() => svc.activate({ platform: 'qq', identityId: 'self_x' }), /不存在/);
  }),

  () => check('幂等注册：字段级合并（phashes/alias 并集，非空文本覆盖）', async () => {
    const { svc } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_a', alias: ['甲'], baseDesc: '第一版', featureTags: ['蓝白'] });
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_a', alias: ['乙'], baseDesc: '第二版', featureTags: ['呆毛'] });
    const data = svc.get('qq', 'self_a');
    assert.deepEqual(data.alias, ['甲', '乙'], 'alias 并集');
    assert.deepEqual(data.featureTags, ['蓝白', '呆毛'], 'featureTags 并集');
    assert.equal(data.baseDesc, '第二版', '非空文本覆盖');
  }),

  () => check('match：同图 phash 秒判 confirmed（真实样图）', async () => {
    if (!hasSample) { console.log('    （跳过：样图不存在）'); return; }
    const { svc } = makeSvc();
    const ph = phashFromFile(SAMPLE_IMG);
    const hash = typeof ph === 'string' ? ph : ph?.hash;
    assert.ok(hash, '样图必须能抽出 phash');
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_鲸鱼娘' });
    svc.addPhashes('qq', 'self_鲸鱼娘', [hash]);
    const hit = svc.match({ platform: 'qq', phash: hash });
    assert.equal(hit.best?.verdict, 'confirmed');
    assert.equal(hit.best?.identityId, 'self_鲸鱼娘');
    // 跨平台共享（2026-12-04 平台合并）：tg 免注册直接识别同一 self 身份
    const cross = svc.match({ platform: 'tg', phash: hash });
    assert.equal(cross.best?.verdict, 'confirmed', 'self 特征全局一份，tg 也能秒判');
    assert.equal(cross.best?.identityId, 'self_鲸鱼娘');
    // 无匹配：全新空库（独立 rolesDir）没有身份时 best 为空
    const miss = makeSvc().svc.match({ platform: 'tg', phash: hash });
    assert.equal(miss.best ?? null, null);
  }),

  () => check('match：语义标签重叠（≥3 个共同标签 → candidate）', async () => {
    const { svc } = makeSvc();
    svc.register({ platform: 'qq', kind: 'self', identityId: 'self_鲸鱼娘', featureTags: ['鲸鱼娘', '蓝白', '呆毛', '女仆'] });
    const hit = svc.match({ platform: 'qq', desc: '', tags: ['鲸鱼娘', '蓝白', '呆毛'] });
    assert.equal(hit.best?.verdict, 'candidate');
    // 完全不相干：无判定（注意 tokenize 对中文词产出 整词+二元组，单标签即 3 token；
    // 这里用不相干词保证零交集）
    const miss = svc.match({ platform: 'qq', desc: '', tags: ['猫娘'] });
    assert.equal(miss.best ?? null, null);
  }),

  () => check('enrollFromFolder：真实图集批量抽特征 + self 自动激活 + 目录约定', async () => {
    const imgDir = 'C:/memory-mcp/roles/鲸鱼娘/img';
    if (!fs.existsSync(imgDir)) { console.log('    （跳过：图集不存在）'); return; }
    let visionCalls = 0;
    const { svc, rolesDir } = makeSvc({ vision: async () => { visionCalls += 1; return { desc: `描述${visionCalls}`, tags: ['测试'] }; } });
    const r = await svc.enrollFromFolder({ platform: 'qq', identityId: 'self_鲸鱼娘', alias: ['鲸鱼娘'], baseDesc: '基准', voiceRole: '鲸鱼娘', folder: imgDir });
    assert.equal(r.ok, true);
    assert.ok(r.images >= 1, '至少抽到一张图');
    assert.equal(r.withDesc, r.images, 'stub vision 全部出描述');
    assert.equal(svc.currentIdentity('qq')?.identityId, 'self_鲸鱼娘', 'self_ 前缀自动激活');
    assert.equal(svc.get('qq', 'self_鲸鱼娘').voiceRole, '鲸鱼娘');
    // 目录约定（2026-12-04 存储归一 + 平台合并）：self_ → rolesDir/<角色名>/identity/identity.json
    const file = path.join(rolesDir, '鲸鱼娘', 'identity', 'identity.json');
    assert.ok(fs.existsSync(file), `特征文件必须落 ${file}`);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok((persisted.imgs ?? []).length >= 1);
    assert.ok((persisted.phashes ?? []).length >= 1);
    // featureTags 收敛为真标签（2026-12-04）：imgs[].tags 短标签直收 + 卡面参数；
    // desc 词元不做聚合（句式模板噪音无法自动去噪，文字路主力是 baseDesc 词元）
    assert.ok((persisted.featureTags ?? []).includes('测试'), 'imgs[].tags 直接词在列');
    assert.ok((persisted.featureTags ?? []).length <= 20, '上限 20');
  }),

  () => check('enrollFromFolder：文件夹不存在/无图报错、vision 失败不阻塞 phash', async () => {
    const { svc } = makeSvc({ vision: async () => { throw new Error('vision down'); } });
    // async 方法 → reject（assert.throws 捕不到 Promise rejection）
    await assert.rejects(
      () => svc.enrollFromFolder({ platform: 'qq', identityId: 'self_x', folder: 'C:/不存在的目录' }),
      /img 文件夹不存在/,
    );
    const empty = fs.mkdtempSync(path.join(TMP_ROOT, 'empty-'));
    await assert.rejects(
      () => svc.enrollFromFolder({ platform: 'qq', identityId: 'self_x', folder: empty }),
      /没有图片/,
    );
    if (!hasSample) return;
    // 单文件目录 + vision 挂掉：phash 仍落库
    const one = fs.mkdtempSync(path.join(TMP_ROOT, 'one-'));
    fs.copyFileSync(SAMPLE_IMG, path.join(one, 'a.png'));
    const r = await svc.enrollFromFolder({ platform: 'qq', identityId: 'self_one', folder: one });
    assert.equal(r.ok, true);
    assert.equal(r.withDesc, 0, 'vision 失败无描述');
    assert.ok((svc.get('qq', 'self_one').phashes ?? []).length === 1, 'phash 不受 vision 故障影响');
  }),

  () => check('remove 保留文件夹（图集素材源不连带删）', async () => {
    // remove 只删 index/特征文件；identity 层的 remove 删的是特征文件——
    // 非 self 特征文件落 state（media/<platform>/role/），self 落角色夹（remove 对
    // self 拒删 E_PROTECTED，删角色卡连夹删是角色卡层语义）。
    const { svc, mediaDir } = makeSvc();
    svc.register({ platform: 'qq', kind: 'other', identityId: '10001_小六' });
    const file = path.join(mediaDir, 'qq', 'role', '10001_小六.json');
    assert.ok(fs.existsSync(file));
    svc.remove('qq', '10001_小六');
    assert.equal(fs.existsSync(file), false, '特征文件随 remove 删除');
  }),
];

console.log('identity-service 单测');
for (const run of tests) await run();
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
console.log(`ℹ pass ${passed} / fail ${failed}`);
process.exit(failed ? 1 : 0);
