// media-analyzer 专职模型路由测试（2026-11-25 三类媒体分模型）：
//   image→vision / voice→audio(ASR) / video→video 理解，各走各的专职模型；
//   失败语义：模型未配置（*-disabled）→ 保持 pending 等配置自动补解析；
//   素材取不到（no-xxx-data）/ 模型失败（xxx-failed）→ 标 failed 不无限重试；
//   file 类型无解析面 → kind-unsupported 直接 failed。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { openStore } from '../src/store/store-api.js';
import { createMediaService } from '../src/service/media-service.js';
import { createMediaAnalyzer } from '../src/service/media-analyzer.js';
import { createLlmProvider } from '../src/llm-provider.js';
import { createMediaModelAdapter } from '../src/service/model-supervisor.js';
// 真实样图（phash 解码需要真图——假 bytes 会抛内存异常导致 hash=null 跳过身份比对）
const SAMPLE_IMG = path.resolve('C:/memory-mcp/roles/鲸鱼娘/img/deepseek娘.png');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-mcp-media-anlz-'));
const SID = 'qq:private:398102999';
const mk = (c) => `ma_${c.repeat(12)}`;

async function open() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'db-'));
  const store = await openStore({ dir, backend: 'sqlite' });
  const mediaDir = path.join(dir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const service = createMediaService({ store, config: { mediaDir } });
  return { store, service, dir, mediaDir, close: () => store.close() };
}

/** 最小 LLM mock：/audio/transcriptions 返回转写文本；/chat/completions 返回 JSON 描述。 */
function startLlmMock({ transcript = '你好呀，最近怎么样？', visionJson = '{"desc":"测试图片","tags":["t1"]}', videoJson = '{"desc":"测试视频","tags":["v1"]}' } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(body).toString('latin1');
      if (req.url.endsWith('/audio/transcriptions')) {
        seen.push({ kind: 'asr', model: raw.includes('asr-model') ? 'asr-model' : (raw.includes('asr') ? 'asr' : '?') });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ text: transcript }));
        return;
      }
      const parsed = JSON.parse(Buffer.concat(body).toString());
      seen.push({ kind: 'chat', model: parsed.model, isVideo: JSON.stringify(parsed).includes('video_url') });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(parsed?.messages).includes('video_url') ? videoJson : visionJson } }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, seen, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close(),
  })));
}

/** 真实 provider 承载子配置语义（getter + 请求都走 createLlmProvider）。 */
function makeLlm(mockUrl, { vision = null, audio = null, video = null } = {}) {
  return createLlmProvider({ enabled: true, baseUrl: mockUrl, apiKey: 'sk-test', model: 'main-model', vision, audio, video });
}

test('voice 未配 audio 模型 → audio-disabled 保持 pending（等配置补解析）', async () => {
  const { service, close } = await open();
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('a'), kind: 'voice', ref: 'hello.wav' }] });
    const analyzer = createMediaAnalyzer({ service, llm: makeLlm('http://127.0.0.1:9/v1'), logger: () => {} });
    const r = await analyzer.analyzeOne(service.get(mk('a')));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'audio-disabled');
    assert.equal(service.get(mk('a')).status, 'pending', 'audio-disabled 绝不能标 failed');
  } finally {
    close();
  }
});

test('voice 配置 ASR → 转写写 desc（截断）+ textContent（全文）+ ready', async () => {
  const { service, close } = await open();
  const libDir = fs.mkdtempSync(path.join(TMP_ROOT, 'voice-lib-'));
  fs.writeFileSync(path.join(libDir, 'hello.wav'), Buffer.from('fake-wav-bytes'));
  const mock = await startLlmMock({ transcript: '这是一条超过十个字的语音转写内容用于验证全文与截断双写行为' });
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('b'), kind: 'voice', ref: 'hello.wav' }] });
    const analyzer = createMediaAnalyzer({
      service,
      llm: makeLlm(mock.url, { audio: { enabled: true, model: 'asr-model', libDir, timeoutMs: 3000 } }),
      logger: () => {},
    });
    const r = await analyzer.analyzeOne(service.get(mk('b')));
    assert.equal(r.ok, true, `应转写成功：${JSON.stringify(r)}`);
    const row = service.get(mk('b'));
    assert.equal(row.status, 'ready');
    assert.ok(row.desc.length <= 80, 'desc 截断到 maxDescChars');
    assert.ok(row.textContent.includes('语音转写'), 'textContent 保留转写全文');
    assert.equal(mock.seen.at(-1).model, 'asr-model', 'ASR 请求用专职模型');
  } finally {
    mock.close();
    close();
  }
});

test('voice 素材不存在 → no-audio-data，批处理标 failed（不无限重试）', async () => {
  const { service, close } = await open();
  const libDir = fs.mkdtempSync(path.join(TMP_ROOT, 'voice-lib2-'));
  const mock = await startLlmMock();
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('c'), kind: 'voice', ref: 'missing.wav' }] });
    const analyzer = createMediaAnalyzer({
      service,
      llm: makeLlm(mock.url, { audio: { enabled: true, model: 'asr', libDir, timeoutMs: 3000 } }),
      logger: () => {},
    });
    const r = await analyzer.analyzeOne(service.get(mk('c')));
    assert.equal(r.reason, 'no-audio-data');
    await analyzer.analyzeBatch();
    assert.equal(service.get(mk('c')).status, 'failed');
  } finally {
    mock.close();
    close();
  }
});

test('video 不进详情表（2026-11-25 裁定）；image 照常走 vision', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'v.png');
  fs.writeFileSync(img, Buffer.from('fake-image'));
  const mock = await startLlmMock();
  try {
    await service.ensureAssets({ sessionId: SID, media: [
      { id: mk('d'), kind: 'video', ref: 'clip.mp4' },
      { id: mk('e'), kind: 'image', fileRef: img, ref: 'https://x/v.png' },
    ] });
    const analyzer = createMediaAnalyzer({
      service,
      llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl-model', timeoutMs: 3000 } }),
      logger: () => {},
    });
    // 视频/文件登记即跳过：无行、无源文件、无占位符解析面
    assert.equal(service.get(mk('d')), null, 'video 不进收藏详情表（ensureAssets 跳过）');
    const ri = await analyzer.analyzeOne(service.get(mk('e')));
    assert.equal(ri.ok, true, `image 应解析成功：${JSON.stringify(ri)}`);
    assert.equal(service.get(mk('e')).status, 'ready');
    assert.equal(mock.seen.filter((s) => s.kind === 'chat').at(-1).model, 'vl-model', 'vision 请求用专职模型');
  } finally {
    mock.close();
    close();
  }
});

test('file 类型不进详情表（2026-11-25 裁定：登记即跳过）', async () => {
  const { service, close } = await open();
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('f'), kind: 'file', ref: 'doc.pdf' }] });
    assert.equal(service.get(mk('f')), null, 'file 不进收藏详情表（ensureAssets 跳过）');
  } finally {
    close();
  }
});

test('analyzeBatch：三类混合 pending，只解各自已配置的 kind，未配置的保持 pending', async () => {
  const { service, mediaDir, store, close } = await open();
  const libDir = fs.mkdtempSync(path.join(TMP_ROOT, 'voice-lib3-'));
  fs.writeFileSync(path.join(libDir, 'a.wav'), Buffer.from('wav'));
  const img = path.join(mediaDir, 'i.png');
  fs.writeFileSync(img, Buffer.from('img'));
  const mock = await startLlmMock();
  try {
    await service.ensureAssets({ sessionId: SID, media: [
      { id: mk('1'), kind: 'image', fileRef: img, ref: 'https://x/i.png' },
      { id: mk('2'), kind: 'voice', ref: 'a.wav' },
      { id: mk('3'), kind: 'video', ref: 'c.mp4' },
    ] });
    // 只配 vision + audio，video 不配 → video 保持 pending
    const analyzer = createMediaAnalyzer({
      store,
      service,
      llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 }, audio: { enabled: true, model: 'asr', libDir, timeoutMs: 3000 } }),
      logger: () => {},
    });
    const r = await analyzer.analyzeBatch();
    assert.equal(r.ok, 2, `image+voice 应成功，实际 ${JSON.stringify(r)}`);
    assert.equal(service.get(mk('1')).status, 'ready');
    assert.equal(service.get(mk('2')).status, 'ready');
    // 视频/文件不入详情表（2026-11-25 用户裁定）：登记时直接跳过，无行可查
    assert.equal(service.get(mk('3')), null, 'video 不进收藏详情表（ensureAssets 跳过）');
    const s = analyzer.stats();
    assert.deepEqual(s.analyzers, { vision: true, audio: true, video: false });
  } finally {
    mock.close();
    close();
  }
});

test('image 走 LLM 直通（裸 provider 旧形态）→ 兜底标注 via-llm-fallback', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'fallback.png');
  fs.writeFileSync(img, Buffer.from('img-fallback'));
  const mock = await startLlmMock({ visionJson: '{"desc":"兜底描述","tags":["fb"]}' });
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('7'), kind: 'image', fileRef: img, ref: 'https://x/f.png' }] });
    const analyzer = createMediaAnalyzer({
      service,
      llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }),
      logger: () => {},
    });
    const r = await analyzer.analyzeOne(service.get(mk('7')));
    assert.equal(r.ok, true);
    const row = service.get(mk('7'));
    assert.equal(row.status, 'ready');
    assert.equal(row.desc, '兜底描述');
    assert.ok(row.tags.includes('via-llm-fallback'), `应有兜底标注，实际 ${JSON.stringify(row.tags)}`);
  } finally {
    mock.close();
    close();
  }
});

test('vision-svc 模式：adapter 转发 hub.recognize，按命中源标注 via-saucenao（LLM 零调用）', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'anime.png');
  fs.writeFileSync(img, Buffer.from('img-anime'));
  const mock = await startLlmMock();
  let recognizeCalls = 0;
  const hub = {
    get visionReady() { return true; },
    async recognize() {
      recognizeCalls += 1;
      return { ok: true, desc: '动漫画面：角色 芙莉莲，出自《葬送的芙莉莲》', tags: ['芙莉莲'], source: 'saucenao' };
    },
  };
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('8'), kind: 'image', fileRef: img, ref: 'https://x/a.png' }] });
    const adapter = createMediaModelAdapter({ llm: makeLlm(mock.url, { vision: null }), hub });
    assert.equal(adapter.visionEnabled, true, 'vision-svc ready 时即使未配 LLM vision 也视为识图能力在位');
    const analyzer = createMediaAnalyzer({ service, llm: adapter, logger: () => {} });
    const r = await analyzer.analyzeOne(service.get(mk('8')));
    assert.equal(r.ok, true);
    assert.equal(recognizeCalls, 1, '应走 vision-svc 转发');
    const row = service.get(mk('8'));
    assert.equal(row.status, 'ready');
    assert.ok(row.desc.includes('芙莉莲'));
    assert.ok(row.tags.includes('via-saucenao'), `应按命中源标注，实际 ${JSON.stringify(row.tags)}`);
    assert.equal(mock.seen.filter((s) => s.kind === 'chat' && !s.isVideo).length, 0, 'LLM vision 零调用');
  } finally {
    mock.close();
    close();
  }
});

test('vision-svc 未命中 → 落回 LLM vision 兜底，标注 via-llm-fallback', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'miss.png');
  fs.writeFileSync(img, Buffer.from('img-miss'));
  const mock = await startLlmMock({ visionJson: '{"desc":"兜底描述","tags":["fb2"]}' });
  const hub = {
    get visionReady() { return true; },
    async recognize() { return { ok: false, reason: 'no-hit' }; },
  };
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('9'), kind: 'image', fileRef: img, ref: 'https://x/m.png' }] });
    const adapter = createMediaModelAdapter({ llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }), hub });
    const analyzer = createMediaAnalyzer({ service, llm: adapter, logger: () => {} });
    const r = await analyzer.analyzeOne(service.get(mk('9')));
    assert.equal(r.ok, true);
    const row = service.get(mk('9'));
    assert.equal(row.status, 'ready');
    assert.equal(row.desc, '兜底描述');
    assert.ok(row.tags.includes('via-llm-fallback'), `未命中应落回 LLM 兜底标注，实际 ${JSON.stringify(row.tags)}`);
    assert.equal(mock.seen.filter((s) => s.kind === 'chat' && !s.isVideo).length, 1, 'LLM vision 兜底应被调用一次');
  } finally {
    mock.close();
    close();
  }
});


/** mock identity：match 返回宽松触发候选（verdict=trigger），judgeIdentity 行为按参数注入。 */
function makeIdentityMock({ judge, judgeIdentity } = {}) {
  judge = judgeIdentity ?? judge;
  return {
    match: () => ({ best: { verdict: 'trigger', identityId: 'self_鲸鱼娘' }, matches: [{ identityId: 'self_鲸鱼娘', kind: 'self', verdict: 'trigger', overlap: 2, distance: 25, baseDesc: '蓝白鲸鱼', alias: ['鲸鱼娘'], featureTags: ['蓝色头发'] }] }),
    judgeIdentity: judge,
  };
}

test('身份语义判别：触发器命中 + judge 置信 >=0.7 → identityRef 落库 + desc 附身份确认', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'judge.png');
  fs.copyFileSync(SAMPLE_IMG, img);
  const mock = await startLlmMock({ visionJson: '{"desc":"蓝发女孩穿校服","tags":["photo"]}' });
  const identity = makeIdentityMock({
    judgeIdentity: async ({ candidates }) => {
      assert.equal(candidates[0].identityId, 'self_鲸鱼娘');
      assert.equal(candidates[0].featureTags[0], '蓝色头发', '候选带基准供语义比对');
      return { identityId: 'self_鲸鱼娘', matched: true, confidence: 0.9, reason: '发色服饰与基准吻合' };
    },
  });
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('1'), kind: 'image', fileRef: img, ref: 'https://x/j.png' }] });
    const analyzer = createMediaAnalyzer({ service, llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }), identity, logger: () => {} });
    const r = await analyzer.analyzeOne(service.get(mk('1')));
    assert.equal(r.ok, true);
    const row = service.get(mk('1'));
    assert.equal(row.identityRef, 'self_鲸鱼娘', '语义确认写 identityRef');
    assert.ok(row.desc.includes('身份确认：self_鲸鱼娘'), `desc 附身份确认标注，实际 ${row.desc}`);
    assert.ok(row.desc.includes('发色服饰与基准吻合'), '标注带判别理由');
  } finally {
    mock.close();
    close();
  }
});

test('身份语义判别：judge 否决 → 不标注；judge 失败 → 回退（trigger 级不标注）', async () => {
  const { service, mediaDir, close } = await open();
  const img1 = path.join(mediaDir, 'no1.png');
  const img2 = path.join(mediaDir, 'no2.png');
  fs.copyFileSync(SAMPLE_IMG, img1);
  fs.copyFileSync(SAMPLE_IMG, img2);
  const mock = await startLlmMock({ visionJson: '{"desc":"一只卡通的蓝色机器猫","tags":["photo"]}' });
  const rejected = makeIdentityMock({
    judgeIdentity: async () => ({ identityId: null, matched: false, confidence: 0.2, reason: '机器猫与鲸鱼娘不吻合' }),
  });
  const noJudge = makeIdentityMock({
    judgeIdentity: async () => { throw new Error('语义判别未装配'); },
  });
  try {
    await service.ensureAssets({ sessionId: SID, media: [
      { id: mk('2'), kind: 'image', fileRef: img1, ref: 'https://x/k.png' },
      { id: mk('3'), kind: 'image', fileRef: img2, ref: 'https://x/l.png' },
    ] });
    const a1 = createMediaAnalyzer({ service, llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }), identity: rejected, logger: () => {} });
    await a1.analyzeOne(service.get(mk('2')));
    const row1 = service.get(mk('2'));
    assert.equal(row1.identityRef, null, '否决不写 identityRef');
    assert.ok(!row1.desc.includes('疑似身份') && !row1.desc.includes('身份确认'), `LLM 否决后 desc 无标注，实际 ${row1.desc}`);
    const a2 = createMediaAnalyzer({ service, llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }), identity: noJudge, logger: () => {} });
    await a2.analyzeOne(service.get(mk('3')));
    const row2 = service.get(mk('3'));
    assert.ok(!row2.desc.includes('疑似身份'), `judge 失败时 trigger 级不给疑似标注（回退只认 candidate），实际 ${row2.desc}`);
  } finally {
    mock.close();
    close();
  }
});


test('身份比对：人物信号词 → all=true 全身份进判别（零重叠也触发 judge）', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'sig.png');
  fs.copyFileSync(SAMPLE_IMG, img);
  const mock = await startLlmMock({ visionJson: '{"desc":"一个穿着女仆装的女孩站在房间里","tags":["photo"]}' });
  let matchArgs = null;
  const identity = {
    match: (args) => { matchArgs = args; return { best: { verdict: 'trigger', identityId: 'self_鲸鱼娘' }, matches: [{ identityId: 'self_鲸鱼娘', kind: 'self', verdict: 'trigger', overlap: 0, distance: null, baseDesc: '蓝白鲸鱼', alias: ['鲸鱼娘'], featureTags: ['蓝色头发'] }] }; },
    judgeIdentity: async () => ({ identityId: 'self_鲸鱼娘', matched: true, confidence: 0.85, reason: '女仆装与基准吻合' }),
  };
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('4'), kind: 'image', fileRef: img, ref: 'https://x/s.png' }] });
    const analyzer = createMediaAnalyzer({ service, llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }), identity, logger: () => {} });
    const r = await analyzer.analyzeOne(service.get(mk('4')));
    assert.equal(r.ok, true);
    assert.equal(matchArgs.all, true, '人物信号 → all=true');
    const row = service.get(mk('4'));
    assert.equal(row.identityRef, 'self_鲸鱼娘', '语义确认写 identityRef');
  } finally { mock.close(); close(); }
});

test('身份比对：非人物图（风景/物品）零触发 → 无标注无 judge 调用', async () => {
  const { service, mediaDir, close } = await open();
  const img = path.join(mediaDir, 'plain.png');
  fs.copyFileSync(SAMPLE_IMG, img);
  const mock = await startLlmMock({ visionJson: '{"desc":"一张床上的鲸鱼形状枕头","tags":["photo"]}' });
  let judgeCalls = 0;
  const identity = {
    match: (args) => ({ best: null, matches: [] }),
    judgeIdentity: async () => { judgeCalls += 1; return { matched: false, confidence: 0, reason: 'no-trigger' }; },
  };
  try {
    await service.ensureAssets({ sessionId: SID, media: [{ id: mk('5'), kind: 'image', fileRef: img, ref: 'https://x/p.png' }] });
    const analyzer = createMediaAnalyzer({ service, llm: makeLlm(mock.url, { vision: { enabled: true, model: 'vl', timeoutMs: 3000 } }), identity, logger: () => {} });
    await analyzer.analyzeOne(service.get(mk('5')));
    assert.equal(judgeCalls, 0, 'matches 空不进 judge');
    const row = service.get(mk('5'));
    assert.ok(!row.desc.includes('疑似身份') && !row.desc.includes('身份确认'), '无标注');
  } finally { mock.close(); close(); }
});
