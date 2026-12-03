// DSH media-preset 插件：memory-mcp 媒体规范进 system prompt（媒体管道 v5）。
//
// 规范文案的维护在 memory-mcp（chat_media_preset），本插件是薄集成层：
// 在 system-prompt/assemble waterfall（官方异步缝隙——section text provider 是
// 同步签名，HTTP 拉取只能走这里）里拉预设段，push 为独立 section。架构仿
// rolecard-mcp 的 persona 插件（C:\rolecard-mcp\dsh-plugin\rolecard-persona.mjs，
// 两仓共同范式）：
//   · 每 step 重新装配 + 实时拉取 ⇒ memory 侧改文案下一回合立即生效，零重启；
//   · 失败兜底 = 上次成功拉取缓存（规范短暂滞后远好于消失）；无缓存时跳过
//     注入（规范缺失不阻塞对话——与人格不同，缺它不致命，不注占位）；
//   · 文本不变时 DSH project 层自动不重复提交 system 事件（KV 前缀稳定）。
//   · 常驻 system 层：与平台 preset（qq-chat/wx-chat persona）合并后同层注入，
//     不随对话上下文稀释（这是 v4 管线 turn-prompt 注入做不到的）。
//
// 拉取路径（rootUrl 自描述直连）：**直调 memory-mcp 回环 HTTP**——config 零参数
//（回环约定地址内联，与 memory http-api.js 端口默认同源），启动时 GET /v1/bootstrap
// 拉取连接配置（toolCallPath/adapterId/secret——gateway.json 单源，memory 热加载
// 自动跟随），之后 HMAC 签名直调。
// env 逃生门：MEMORY_ROOT_URL（memory-mcp 换端口又不想重装 bundle 时用）。
//
// 响应信封（memory gateway-v1.js toolsCall）：{ v:1, callId, ok, data:{ sections:[{name,text,priority}] } }
// —— sections 按 priority 升序拼接为一个 section 文本（与网关管线 decorator 的
// 全量拼接语义一致）。

import { createHmac, createHash, randomBytes } from 'node:crypto'

export const name = 'memory-preset'

export const inject = ['systemPrompt']

const SECTION_NAME = 'memory-preset'

// 与 memory-mcp src/http-api.js 的硬编码端口默认同源（两仓共同约定）。
const DEFAULT_ROOT_URL = 'http://127.0.0.1:7181'

/** HMAC 签名（与网关出站 tool.call 同源公式：v1 = hmac_sha256(secret, ts + "\n" + nonce + "\n" + sha256(body))）。 */
function sign(secret, body) {
  const ts = Date.now()
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  return {
    'x-timestamp': String(ts),
    'x-nonce': nonce,
    'x-signature': `v1=${createHmac('sha256', secret).update(`${ts}\n${nonce}\n${bodyHash}`).digest('hex')}`,
  }
}

/**
 * 拉取 /v1/bootstrap（免认证——拿 secret 前无法签名；memory 回环守卫兜底）
 * 并返回 { toolCallPath, adapterId, secret }。失败抛错由调用方降级。
 */
async function fetchBootstrap({ rootUrl, timeoutMs }) {
  const res = await fetch(`${rootUrl.replace(/\/+$/, '')}/v1/bootstrap`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`bootstrap HTTP ${res.status}`)
  const payload = await res.json()
  if (payload?.v !== 1 || typeof payload?.secret !== 'string' || !payload.secret
    || typeof payload?.adapterId !== 'string' || !payload.adapterId
    || typeof payload?.toolCallPath !== 'string') {
    throw new Error('bootstrap 响应形状不符')
  }
  return { toolCallPath: payload.toolCallPath, adapterId: payload.adapterId, secret: payload.secret }
}

/** 拉取媒体规范（HMAC 直调 memory tool.call——memory 侧纯 HMAC 鉴权，无 turnToken）→ sections 拼为一段文本。 */
async function fetchRendered({ rootUrl, boot, timeoutMs }) {
  const body = JSON.stringify({
    v: 1,
    callId: `dsh-media-preset-${Date.now()}-${randomBytes(4).toString('hex')}`,
    // chat_media_preset 无会话依赖（system 装配无回合上下文），不传假值。
    tool: 'chat_media_preset',
    args: {},
  })
  const res = await fetch(`${rootUrl.replace(/\/+$/, '')}${boot.toolCallPath}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-adapter-id': boot.adapterId,
      ...sign(boot.secret, body),
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`memory HTTP ${res.status}`)
  const payload = await res.json()
  if (payload?.v !== 1 || payload?.ok !== true || !Array.isArray(payload?.data?.sections)) {
    throw new Error(`memory 响应形状不符（ok=${payload?.ok}）`)
  }
  const sections = payload.data.sections
    .filter((section) => typeof section?.text === 'string' && section.text.trim())
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
  return sections.map((section) => section.text.trim()).join('\n\n') || null
}

/**
 * 注册 assemble waterfall 监听器：拉预设 → push 媒体规范 section。
 * @param ctx - 顶层 entry 挂载的 scope 上下文。
 * @param config - 全部可选覆盖（yml 零 config 也能跑）：{ rootUrl?, timeoutMs?, order? }。
 */
export function apply(ctx, config) {
  const rootUrl = String(config?.rootUrl ?? process.env.MEMORY_ROOT_URL ?? DEFAULT_ROOT_URL)
  const timeoutMs = Number(config?.timeoutMs ?? 2000)
  const order = Number.isFinite(config?.order) ? Number(config.order) : 2

  // bootstrap 缓存：apply 时尽力预拉（memory 未起则留空，waterfall 内每次重试——
  // 保证 memory-mcp 迟到场景最终自愈，而不是插件启动时判死）。
  let boot = null
  let lastGood = null
  let lastErrorStamp = 0

  ctx.effect(() => ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
    let text = null
    try {
      if (!boot) boot = await fetchBootstrap({ rootUrl, timeoutMs })
      text = await fetchRendered({ rootUrl, boot, timeoutMs })
      if (text === null) {
        // 业务空（media 未装配/规范清空）：正确状态——清掉 lastGood 并跳过注入
        //（规范已失效，不得用旧文本兜底，否则清空后旧规范无限复活）。
        lastGood = null
        return next()
      }
      lastGood = text
    } catch (error) {
      const message = String(error?.message ?? error)
      // 凭据失效自愈：gateway.json 热加载轮换 secret 后，旧 boot 缓存 401 永久
      // 失败——必须清缓存重拉 bootstrap。
      if (/HTTP 401|E_AUTH|签名/.test(message)) {
        boot = null
      }
      // 节流日志：同类错误每 60s 最多一条，避免每 step 刷屏。
      const now = Date.now()
      if (now - lastErrorStamp > 60_000) {
        lastErrorStamp = now
        console.error(`[memory-preset] 拉取失败（${lastGood ? '用缓存兜底' : '本轮跳过注入'}）：${message}`)
      }
      text = lastGood
    }
    if (!text) return next()
    assembly.sections.push({ name: SECTION_NAME, order, text })
    return next()
  }), 'memory-preset.assemble()')
}
