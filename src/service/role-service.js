// 角色卡服务：列出 / 读取 / 切换当前角色 / 小节报告 / 产出可直接拼接的【人格】段。
//
// 2026-12-04 rolecard-mcp 并入 memory：从 rolecard-mcp/src/service/role-service.js 平移，
// import 改仓内相对路径。平台无关：不认识 QQ，也不认识任何仿真模式的内部协议；
// "模式"只是一个取用标记（一代 / 二代）。没有当前角色时不报错、不编造，返回空段——
// 由调用方决定是否提示。
import fs from 'node:fs';
import path from 'node:path';
import {
  GEN1_ROLE_LINE_RE,
  ROLE_INJECT_MODES,
  roleCharStats,
  roleSectionReport,
  selectRoleText,
} from './role-card.js';

export const DEFAULT_ROLE_CONFIG = {
  maxChars: 4000,
  defaultMode: 'v2',
};

/** 正整数字符数上限：非法值（NaN/负数/字符串）回退默认，绝不「不截断」。 */
function clampLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function createRoleService({ store, config = {}, enroll = null } = {}) {
  if (!store) throw new Error('createRoleService 需要 store');
  const cfg = { ...DEFAULT_ROLE_CONFIG, ...config };
  cfg.maxChars = clampLimit(cfg.maxChars, DEFAULT_ROLE_CONFIG.maxChars);
  const normMode = (value) => (value === 'v1' ? 'v1' : 'v2');

  return {
    config: cfg,
    modes: [...ROLE_INJECT_MODES],
    legacyLinePattern: GEN1_ROLE_LINE_RE,

    list() {
      return store.listRoles();
    },

    current() {
      return store.current();
    },

    /** 取角色详情：默认取当前角色。 */
    get({ name } = {}) {
      const roleName = name ?? store.current();
      if (!roleName) return null;
      const content = store.readRole(roleName);
      if (!content) return null;
      // imgFolder（2026-12-03 身份特征体系）：角色文件夹的 img/ 图集绝对路径——
      // 切卡时由角色卡模块内部直调 identity enroll（2026-12-04 并入 memory 后
      // 不再经 gateway 代发；imgFolder 也是身份特征体系的素材源）。
      // 目录不存在则不带字段（文字基准降级由 identity 侧处理）。
      const imgDir = path.join(store.rolesDir, roleName, 'img');
      return {
        name: roleName,
        content,
        chars: content.length,
        stats: roleCharStats(content),
        ...(fs.existsSync(imgDir) ? { imgFolder: imgDir } : {}),
      };
    },

    setCurrent({ name } = {}) {
      const roleName = String(name ?? '').trim();
      if (!roleName) throw new Error('角色名不能为空');
      if (!store.listRoles().includes(roleName)) {
        throw new Error(`角色不存在：${roleName}（可用角色：${store.listRoles().join('、') || '（空）'}）`);
      }
      return { current: store.setCurrent(roleName) };
    },

    /** 管理面透传（控制台「角色卡」视图）：新建或整卡覆写。 */
    writeRole({ name, content } = {}) {
      const roleName = String(name ?? '').trim();
      if (!roleName) throw new Error('角色名不能为空');
      store.writeRole(roleName, String(content ?? ''));
      return { name: roleName, chars: String(content ?? '').length };
    },

    clearCurrent() {
      return { current: store.clearCurrent() };
    },

    /** 提炼身份（2026-12-04 编排下沉）：按 img/ 图集初始化/重建身份特征文件。 */
    async enrollIdentity({ name } = {}) {
      const roleName = String(name ?? '') || store.current();
      if (!roleName) throw new Error('当前没有激活的角色，也未指定角色名');
      const card = this.get({ name: roleName });
      if (!card) throw new Error(`角色不存在：${roleName}`);
      if (!enroll) throw new Error('身份特征层未装配（检查 server.mjs 的 roleService.enroll 注入）');
      return enroll(card);
    },

    /** 小节级报告：控制台用它解释"为什么这一段没被注入"。 */
    sections({ name, mode = cfg.defaultMode } = {}) {
      const roleName = name ?? store.current();
      if (!roleName) return [];
      const content = store.readRole(roleName);
      if (!content) return [];
      return roleSectionReport(content, normMode(mode));
    },

    /** 产出可直接拼接的【人格】段。 */
    render({ mode = cfg.defaultMode, maxChars, name } = {}) {
      const roleName = name ?? store.current();
      if (!roleName) return { blocks: [], truncated: false };
      const raw = store.readRole(roleName);
      if (!raw) return { blocks: [], truncated: false };
      // 先按模式筛掉不适用的小节，再截断：否则另一模式的内容会白占本次的注入预算。
      const selected = selectRoleText(raw, normMode(mode));
      if (!selected) return { blocks: [], truncated: false };
      // 旧实现 Math.max(1, Number(...)) 对 NaN 得到 NaN，`length > NaN` 恒 false
      // → 永不截断，整张角色卡（可能上万字）直接进每条提示词。非法值回退默认。
      const limit = clampLimit(maxChars ?? cfg.maxChars, cfg.maxChars);
      let text = `【人格】\n${selected}`;
      let truncated = false;
      if (text.length > limit) {
        text = `${text.slice(0, Math.max(0, limit - 12))}\n…（已截断）`;
        truncated = true;
      }
      return { blocks: [{ name: '人格', text, chars: text.length }], truncated };
    },

    stats() {
      return store.stats();
    },
  };
}
