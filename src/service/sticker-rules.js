/**
 * 表情判定规则（2026-12-05 从 media-analyzer.js 抽出共享）：单一事实源，
 * media-analyzer（入库判定）与 scripts/sticker-audit-fix.mjs（存量纠偏）共用。
 *
 * 背景：11-26 的启发式（裸「表情」关键词 + 小图单条件）在 is_sticker 三重生效
 * （入库即收藏/存量回填/stickerOnly 检索面）后误判代价陡增——裸「表情」一词两义
 * （facial expression vs 表情包），识图描述带脸的形象必说「表情XX」，角色形象图/
 * 立牌被误收；小图路径让聊天截图/统计图/logo 混入。收紧为强信号才判。
 */

/** 强信号：表情包的本质特征（迷因/带字/贴纸/emoji），裸「表情」不再命中 */
export const STRONG_STICKER_RE = /表情包|表情符号|梗图|贴纸|贴图|表情贴|斗图|配字|迷因|meme|sticker|emoji/i;
/** 卡通风格词（小图路径的叠加确认） */
export const CARTOON_STYLE_RE = /卡通|动漫|插画|Q版|q版|简笔画|漫画|手绘|贴图|表情包/i;
/** 带字特征（配字/字幕是迷因表情包的本质：「图+字表达情绪」） */
export const CAPTION_RE = /配字|配文字|写着|文字内容|字幕|附有|两个字/i;
/** 截图/非表情特征（小图路径与带字路径的排除项） */
export const SCREENSHOT_RE = /截图|统计|界面|logo|标志|文件信息|表格|二维码|标题|菜单|网页/i;
/** 形象基准图（identityRef 体系）：明确不是表情包 */
export const IDENTITY_REF_RE = /身份确认|身份基准|立牌/i;

/**
 * 关键词路径判定：desc 是否命中表情包强信号。
 * 含带字路径：配字/字幕本身就是迷因表情包的本质特征（「图+字表达情绪」），
 * 但截图描述也会有字 → SCREENSHOT_RE 排除在前。
 * 尺寸路径（短边≤240 且 ≤400KB）需叠加 CARTOON_STYLE_RE 且无 SCREENSHOT_RE——
 * 由调用方组合（宽高/字节在调用处才有）。
 */
export function isStickerKeyword(desc) {
  const s = String(desc ?? '');
  return STRONG_STICKER_RE.test(s) || (CAPTION_RE.test(s) && !SCREENSHOT_RE.test(s));
}
