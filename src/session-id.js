// 会话标识的中性化。
//
// 这个服务是平台无关的：它只认 `platform:scope:id`，从不解析 platform 的语义。
// 平台桥接（qq-bridge / 未来的微信桥接）负责把自家会话号映射成这个形状：
//   qq:group:123456     QQ 群
//   qq:private:654321   QQ 私聊
//   wx:room:xxxxx       未来的微信群
// 映射规则不进本服务，这样新平台接入时不用改这里。

const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const SCOPE_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export const MAX_SESSION_ID_LENGTH = 200;
export const MAX_RAW_ID_LENGTH = 128;

// 控制字符与换行会让日志、提示词注入变形，一律拒绝。
// 用码点判断而不是正则字面量：字面上写控制字符会让这个文件变成"二进制"，难以审阅与 diff。
function hasControlChars(text) {
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export class SessionIdError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionIdError';
  }
}

/** 校验并规范化 sessionId；不合法直接抛错（不做静默截断，避免两条记忆落到同一个键上）。 */
export function normalizeSessionId(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new SessionIdError('sessionId 不能为空');
  if (text.length > MAX_SESSION_ID_LENGTH) {
    throw new SessionIdError(`sessionId 过长（${text.length} > ${MAX_SESSION_ID_LENGTH}）：${text.slice(0, 40)}…`);
  }
  const parts = text.split(':');
  // 多消费端收编：4 段 = platform:consumerId:kind:id（会话绑消费端，如
  // `qq:svc-a3f2b9c1d4e5:group:123`）；3 段为旧口径（存量数据照常读写）。
  if (parts.length !== 3 && parts.length !== 4) {
    throw new SessionIdError(`sessionId 必须是 platform:scope:id 或 platform:consumerId:scope:id，实际 ${parts.length} 段：${text}`);
  }
  const consumerId = parts.length === 4 ? parts[1].trim().toLowerCase() : null;
  const [platform, scope, id] = (parts.length === 4 ? [parts[0], parts[2], parts[3]] : parts)
    .map((part) => part.trim());
  const lowerPlatform = platform.toLowerCase();
  const lowerScope = scope.toLowerCase();
  if (!PLATFORM_RE.test(lowerPlatform)) {
    throw new SessionIdError(`platform 段不合法（仅允许字母开头 + 字母数字_-，最长 32）：${platform}`);
  }
  if (consumerId !== null) {
    // consumerId 段复用 scope 词法（登记 hash id `svc-xxxx` 天然满足）。
    // 上限 64（2026-11-29）：wx 消费端登记 id 是 secrets-gen 默认长 hash
    // （svc-<32hex> = 36 字符），32 上限把它拒了——wx 全部记忆/媒体请求
    // E_ACTION 失败（qq 短 id 无感）。放宽是存量数据的超集，无迁移风险。
    if (!SCOPE_RE.test(consumerId)) {
      throw new SessionIdError(`consumerId 段不合法（仅允许字母开头 + 字母数字_-，最长 64）：${consumerId}`);
    }
  }
  if (!SCOPE_RE.test(lowerScope)) {
    throw new SessionIdError(`scope 段不合法（仅允许字母开头 + 字母数字_-，最长 64）：${scope}`);
  }
  if (!id) throw new SessionIdError('id 段不能为空');
  if (id.length > MAX_RAW_ID_LENGTH) {
    throw new SessionIdError(`id 段过长（${id.length} > ${MAX_RAW_ID_LENGTH}）`);
  }
  if (hasControlChars(id)) throw new SessionIdError('id 段不能包含控制字符');
  return consumerId !== null
    ? `${lowerPlatform}:${consumerId}:${lowerScope}:${id}`
    : `${lowerPlatform}:${lowerScope}:${id}`;
}

/** 拼装 sessionId（三个字段各自可来自平台桥接的原始值）。 */
export function makeSessionId(platform, scope, id) {
  return normalizeSessionId(`${platform}:${scope}:${id}`);
}

export function isValidSessionId(value) {
  try {
    normalizeSessionId(value);
    return true;
  } catch {
    return false;
  }
}

/** 拆成 { platform, consumerId?, scope, id }；已保证 platform / scope / consumerId 为小写。 */
export function parseSessionId(value) {
  const normalized = normalizeSessionId(value);
  const parts = normalized.split(':');
  if (parts.length === 4) {
    const [platform, consumerId, scope, id] = parts;
    return { platform, consumerId, scope, id, sessionId: normalized };
  }
  const [platform, scope, id] = parts;
  return { platform, consumerId: null, scope, id, sessionId: normalized };
}
