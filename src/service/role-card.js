// 人格卡（roles/<名称>/index.md）的解析与「按仿真模式取用」。
//
// 2026-12-04 rolecard-mcp 并入 memory：从 rolecard-mcp/src/role-card.js 原样平移。
// 纯函数（不依赖网络、不读文件系统、不认识任何平台）。
//
// 为什么要分模式：
//   一代仿真用空格分条、用 [SILENT] 表示沉默；
//   二代仿真必须用工具发言（数组分条），没有 [SILENT]。
//   同一张人格卡被两种模式共用时，一代专属指令会与二代工具协议冲突。
// 显式标记：在标题里写模式，只取当前模式适用的小节。
//   ## 表情包体系 〔二代〕      → 只在二代注入
//   ## 分条方式 〔一代〕        → 只在一代注入
//   ## 你是谁                   → 两种模式都注入
// 标记会在注入前从标题里去掉，模型看到的始终是干净的小节标题。
export const ROLE_INJECT_MODES = ['v1', 'v2'];

// 模式标记：`〔二代〕` / `[v2]` / `（reserved2）` 等写法都认。
const MODE_TAGS = [
  { mode: 'v2', re: /[\[〔（(]\s*(?:二代|2\s*代|v2|reserved2)\s*[\]〕）)]/gi },
  { mode: 'v1', re: /[\[〔（(]\s*(?:一代|1\s*代|v1|reserved)\s*[\]〕）)]/gi },
];

function detectMode(heading) {
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    if (tag.re.test(heading)) return tag.mode;
  }
  return 'all';
}

function stripModeTags(heading) {
  let out = String(heading);
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    out = out.replace(tag.re, '');
  }
  return out.replace(/[ \t]+$/, '').replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * 按标题把人格卡拆成小节。
 * @returns {{mode: 'all'|'v1'|'v2', heading: string|null, lines: string[]}[]}
 */
export function parseRoleSections(text) {
  const sections = [];
  let current = null;
  // 先把 CRLF / CR 统一成 LF 再切行。Windows 记事本（以及默认 autocrlf=true 的 git 检出）
  // 保存的卡片是 CRLF：只按 '\n' 切，每行行尾会留下 '\r'，而下面标题正则的 `.*` 里
  // `.` 不匹配 `\r`、`$` 也不认 `\r` 之前的行尾 —— 整个标题都匹配不上，
  // 于是每行都被当成正文，整张卡退化成「单个 all 小节」：
  //   ① 〔一代〕/〔二代〕筛选彻底失效，两代专属内容互相串场（一代卡会注入 [SILENT] 之类的指令）；
  //   ② 注入文本里带着 \r，模型看到的是脏文本。
  // 统一换行后，CRLF 与 LF 卡片的解析结果逐字节一致。
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) {
      if (!current) {
        current = { mode: 'all', heading: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }
    const title = stripModeTags(heading[2]);
    current = { mode: detectMode(heading[2]), heading: title, lines: [`${heading[1]} ${title}`] };
    sections.push(current);
  }
  return sections;
}

/**
 * 取出某次仿真真正要注入的人格文本（已去掉模式标记）。
 * @param {'v1'|'v2'} mode
 */
export function selectRoleText(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text)
    .filter((section) => section.mode === 'all' || section.mode === want)
    .map((section) => section.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 报告每个小节在当前模式下是否会被注入，供控制台预览。
 * @param {'v1'|'v2'} mode
 */
export function roleSectionReport(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text).map((section) => ({
    heading: section.heading ?? '(开头部分)',
    mode: section.mode,
    injected: section.mode === 'all' || section.mode === want,
    chars: section.lines.join('\n').trim().length,
  }));
}

/** 统计各模式的字符数，用于控制台提示「去掉另一模式的专属小节后还剩多少」。 */
export function roleCharStats(text) {
  // 与解析口径对齐：CRLF 卡片按 LF 计数，避免 total 里多算每行的 '\r'
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const sections = parseRoleSections(source);
  const sum = (list) => list.reduce((total, section) => total + section.lines.join('\n').trim().length, 0);
  return {
    total: source.length,
    common: sum(sections.filter((section) => section.mode === 'all')),
    v1Only: sum(sections.filter((section) => section.mode === 'v1')),
    v2Only: sum(sections.filter((section) => section.mode === 'v2')),
    v1: selectRoleText(source, 'v1').length,
    v2: selectRoleText(source, 'v2').length,
  };
}

// 一代仿真遗留指令的特征。注意：**它不参与过滤**（历史上曾用于二代兜底过滤，
// 现在只作为 `legacyLinePattern` 暴露给控制台做「这段可能是一代写法」的提示）。
// 正确做法仍是给所在小节加 〔一代〕 标记，让取用规则决定是否注入。
export const GEN1_ROLE_LINE_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i;

// ── 身份特征 enroll 的卡面抽取（2026-12-04，切卡与管理页「提炼身份」共用）──────

/** 二代卡小节抽取：`##〔二代〕标题` 到下一个 `##` 之间的正文。 */
export function grabRoleSection(text, heading) {
  const m = new RegExp(`##\\s*〔二代〕${heading}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`).exec(String(text ?? ''));
  return m ? m[1].trim() : '';
}

/** 身份比对基准描述：你是谁 + 你的样子（都缺则整卡截断兜底）。 */
export function roleBaseDesc(text) {
  return [grabRoleSection(text, '你是谁'), grabRoleSection(text, '你的样子')]
    .filter(Boolean).join('\n\n') || String(text ?? '').slice(0, 1800);
}

/** 形象标签段（人工标注的形象特征词清单）→ 数组；顿号/逗号/分号/空白分隔。 */
export function roleFeatureTags(text) {
  return grabRoleSection(text, '形象标签')
    .split(/[、,，;；\s]+/)
    .map((t) => t.replace(/^[-*\d.、\s]+/, '').trim())
    .filter((t) => t && t.length <= 16);
}
