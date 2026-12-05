// voice-role-merge 归并测试（2026-12-03 身份特征体系）：chat_voice_synthesize 不传
// role 时优先用身份层 voiceRole（rolecard 切换时 gateway 代发落库的权威角色），
// 显式 role 覆盖身份层，无当前身份回落 undefined（voice-synth 内部再按
// personaKeywords 匹配——role-voice-scanner resolve 的 ?? 链已有覆盖）。
// 全离线：identity/voiceSynth 用 stub 记录 submit 收到的参数；走 invoke 免验签入口。
import assert from 'node:assert/strict';
import { createGatewayAuth, createGatewayV1 } from '../src/service/gateway-v1.js';

let passed = 0;
let failed = 0;

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`  ✔ ${name}`); })
    .catch((error) => { failed += 1; console.error(`  ✖ ${name}\n    ${error?.stack ?? error}`); });
}

/** 身份层 stub：按平台回 voiceRole，记录查询的平台序列。 */
function makeIdentity({ current } = {}) {
  return {
    askedPlatforms: [],
    currentIdentity(platform) {
      this.askedPlatforms.push(platform);
      return current ?? null;
    },
  };
}

/** voice-synth stub：记录 submit 参数，返回成功信封。 */
function makeVoiceSynth() {
  return {
    submits: [],
    async submit(args) {
      this.submits.push(args);
      return { ok: true, mediaId: 'ma_000000000001', role: args.role ?? '(none)', emotion: args.emotion, status: 'synthesizing', queueDepth: 0 };
    },
  };
}

function makeGateway({ identityCurrent } = {}) {
  const identity = makeIdentity({ current: identityCurrent });
  const voiceSynth = makeVoiceSynth();
  const gateway = createGatewayV1({
    auth: createGatewayAuth({ secret: 'gateway-shared-secret-0123456789', serviceId: 'test' }),
    identity,
    voiceSynth,
    logger: () => {},
  });
  return {
    identity,
    voiceSynth,
    // invoke 返回 {status, body} 信封——工具响应在 body 里（ok/error 由信封翻译层决定）
    call: async (tool, args, sessionKey) => {
      const out = await gateway.invoke({
        path: '/v1/tools/call',
        request: { v: 1, callId: `t-${tool}`, tool, args, sessionKey },
      });
      return out.body ?? out;
    },
  };
}

const tests = [
  () => check('不传 role：身份层 voiceRole 优先注入', async () => {
    const g = makeGateway({ identityCurrent: { identityId: 'self_鲸鱼娘', voiceRole: '鲸鱼娘' } });
    const res = await g.call('chat_voice_synthesize', { text: '草' }, 'qq:group:123');
    assert.equal(res.ok, true, `ok=false: ${JSON.stringify(res.error ?? {})}`);
    assert.equal(res.data?.role, '鲸鱼娘');
    assert.equal(g.voiceSynth.submits[0]?.role, '鲸鱼娘', 'submit 必须收到身份层 voiceRole');
    assert.deepEqual(g.identity.askedPlatforms, ['qq'], '按 sessionKey 平台前缀查身份层');
  }),

  () => check('显式 role 覆盖身份层（点名别的音色照常生效）', async () => {
    const g = makeGateway({ identityCurrent: { identityId: 'self_鲸鱼娘', voiceRole: '鲸鱼娘' } });
    const res = await g.call('chat_voice_synthesize', { text: '哼', role: '路人甲' }, 'qq:group:123');
    assert.equal(res.ok, true);
    assert.equal(g.voiceSynth.submits[0]?.role, '路人甲');
    assert.deepEqual(g.identity.askedPlatforms, [], '显式 role 时不查身份层');
  }),

  () => check('无当前身份：role 为 undefined（回落 voice-synth 关键词匹配）', async () => {
    const g = makeGateway({ identityCurrent: null });
    const res = await g.call('chat_voice_synthesize', { text: '嗯', personaKeywords: '傲娇 女声' }, 'qq:group:123');
    assert.equal(res.ok, true);
    assert.equal(g.voiceSynth.submits[0]?.role, undefined);
    assert.equal(g.voiceSynth.submits[0]?.personaKeywords, '傲娇 女声', 'personaKeywords 原样透传');
  }),

  () => check('wx 会话查 wx 平台身份（按 sessionKey 平台隔离）', async () => {
    const g = makeGateway({ identityCurrent: { identityId: 'self_鲸鱼娘', voiceRole: '鲸鱼娘' } });
    const res = await g.call('chat_voice_synthesize', { text: '微信也在' }, 'wx:group:9');
    assert.equal(res.ok, true);
    assert.ok(g.identity.askedPlatforms.includes('wx'), '身份查询平台=wx');
  }),

  () => check('voiceSynth 未装配：明确报错（装配遗漏可诊断）', async () => {
    const gateway = createGatewayV1({
      auth: createGatewayAuth({ secret: 'gateway-shared-secret-0123456789', serviceId: 'test' }),
      identity: makeIdentity({ current: { voiceRole: '鲸鱼娘' } }),
      logger: () => {},
    });
    const out = await gateway.invoke({
      path: '/v1/tools/call',
      request: { v: 1, callId: 't-none', tool: 'chat_voice_synthesize', args: { text: '喂' }, sessionKey: 'qq:group:1' },
    });
    const res = out.body ?? out;
    assert.equal(res.ok, false);
    assert.match(res.error?.message ?? '', /语音合成 worker 未装配/);
  }),
];

console.log('voice-role-merge 归并测试');
for (const run of tests) await run();
console.log(`ℹ pass ${passed} / fail ${failed}`);
process.exit(failed ? 1 : 0);
