#!/usr/bin/env node
/**
 * sticker-audit-fix.mjs — 表情误判存量纠偏（2026-12-05）
 *
 * 背景：11-26 的 stickerLike 启发式（裸「表情」关键词 + 小图单条件）在 is_sticker
 * 三重生效（入库即收藏/存量回填/stickerOnly 检索面）后误判代价陡增——角色形象图/
 * 立牌/截图/照片混入表情库。判定规则已收紧（media-analyzer.js），本脚本按**同一
 * 新规则**对存量 is_sticker=1 重算（desc 现成，纯重算零识图成本）。
 *
 * 纠偏逻辑（保守，有真实使用信号的不动）：
 *   is_sticker=1 且新规则不命中：
 *     → is_sticker=0（摘出表情检索面）
 *     → 若 favorited=1 且 use_count=0：favorited=0（回填误收藏撤销，恢复清退资格；
 *        use_count>0 有真实发送行为背书，收藏保留）
 *
 * 用法：
 *   node scripts\sticker-audit-fix.mjs --dry    # 只读预览纠偏清单
 *   node scripts\sticker-audit-fix.mjs          # 执行（执行前自动备份 memory.db）
 *
 * 判定规则必须与 media-analyzer.js 保持同步：此处独立实现（脚本不 import 服务模块，
 * 避免拉起整套依赖），修改判定时两处一起改。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import process from 'node:process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'state', 'data');
const DB_PATH = path.join(DATA_DIR, 'memory.db');
const ARCHIVE_DIR = path.join(ROOT, 'state', 'memory-archive');
const dry = process.argv.includes('--dry');

// ── 判定规则：与 media-analyzer.js 共享 src/service/sticker-rules.js（单一事实源）；
//    仅关键词路径——存量无宽高元数据，尺寸路径无法重算，保持 is_sticker 不动即视为保留原判 ──
const { STRONG_STICKER_RE: STRONG, CARTOON_STYLE_RE: CARTOON, CAPTION_RE: CAPTION, IDENTITY_REF_RE: IDENTITY, SCREENSHOT_RE: SCREENSHOT } =
  await import('../src/service/sticker-rules.js');
// 旧规则的裸「表情」单字段命中（新规则下不再命中）→ 待审
const oldKeywordOnly = (desc) => /表情/.test(desc ?? '') && !STRONG.test(desc ?? '');

function classify(row) {
  const desc = row.desc ?? '';
  if (STRONG.test(desc)) return 'keep-strong';
  // 真实使用背书：DSH 发过的就是「被当表情用」的资产，摘出检索面会伤表情闭环（热表情消失）。
  if ((row.use_count ?? 0) > 0) return 'keep-used';
  // 形象基准/立牌（identityRef 体系的图）：明确不是表情。
  if (IDENTITY.test(desc)) return 'demote';
  // 带字 = 迷因表情包强特征（字幕/配字本身就是表情包的本质：「图+字表达情绪」），
  // 卡通风格叠加更稳；截图特征优先排除。
  if (CAPTION.test(desc) && !SCREENSHOT.test(desc)) return 'keep-caption';
  // 剩下的裸「表情」命中（角色形象/立牌/照片的 facial expression 语义）→ 纠偏。
  if (oldKeywordOnly(desc)) return 'demote';
  return 'keep-other';
}

function fatal(msg) {
  console.error(`[sticker-audit] ✖ ${msg}`);
  process.exit(1);
}
const step = (msg) => console.log(`[sticker-audit] ${msg}`);

if (!fs.existsSync(DB_PATH)) fatal(`库不存在: ${DB_PATH}`);
const db = new DatabaseSync(DB_PATH);
try {
  const rows = db
    .prepare("SELECT id, desc, use_count, favorited FROM media_asset WHERE is_sticker=1 AND status='ready'")
    .all();
  step(`存量 is_sticker=1（ready）: ${rows.length} 条`);

  const demote = rows.filter((r) => classify(r) === 'demote');
  const keepStrong = rows.filter((r) => classify(r) === 'keep-strong').length;
  const keepOther = rows.filter((r) => classify(r) === 'keep-other').length;
  step(`保留（强信号词命中）: ${keepStrong} / 保留（尺寸路径，不在重算范围）: ${keepOther} / 待纠偏: ${demote.length}`);

  if (demote.length === 0) {
    step('无需纠偏');
    process.exit(0);
  }
  console.log('\n--- 待纠偏清单（is_sticker=0 + 条件性取消收藏）---');
  for (const r of demote) {
    const unfav = r.favorited === 1 && (r.use_count ?? 0) === 0;
    console.log(`  ${r.id} use=${r.use_count} fav=${r.favorited}${unfav ? ' → 取消收藏' : ''} | ${(r.desc ?? '').slice(0, 56)}`);
  }
  const unfavCount = demote.filter((r) => r.favorited === 1 && (r.use_count ?? 0) === 0).length;
  console.log(`\n共 ${demote.length} 条摘 is_sticker，其中 ${unfavCount} 条撤销误收藏`);

  if (dry) {
    step('dry-run：以上为预览，未改动。确认后去掉 --dry 执行');
    process.exit(0);
  }

  // 执行前备份（可回滚）
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const bak = path.join(ARCHIVE_DIR, `memory.db.pre-sticker-audit-${ts}`);
  fs.copyFileSync(DB_PATH, bak);
  step(`已备份: ${path.basename(bak)}`);

  let demoted = 0;
  let unfav = 0;
  for (const r of demote) {
    db.prepare('UPDATE media_asset SET is_sticker=0, updated_at=updated_at WHERE id=?').run(r.id);
    demoted += 1;
    if (r.favorited === 1 && (r.use_count ?? 0) === 0) {
      db.prepare('UPDATE media_asset SET favorited=0, updated_at=updated_at WHERE id=?').run(r.id);
      unfav += 1;
    }
  }
  const after = db.prepare('SELECT COUNT(*) c FROM media_asset WHERE is_sticker=1').get().c;
  const favAfter = db.prepare('SELECT COUNT(*) c FROM media_asset WHERE favorited=1').get().c;
  step(`完成: 摘 is_sticker ${demoted} 条，撤销误收藏 ${unfav} 条`);
  step(`复核: is_sticker=1 剩 ${after} 条（原 ${rows.length}），favorited=1 剩 ${favAfter} 条`);
  step('生效条件：重启 memory 服务（表情检索面/收藏池为启动时装配）');
} finally {
  db.close();
}
