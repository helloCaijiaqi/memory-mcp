#!/usr/bin/env node
/**
 * memory-import.mjs — 记忆数据安装命令（2026-12-05 迁移方案）
 *
 * 用法：
 *   node scripts\memory-import.mjs [包.zip] [--root <memory-mcp根目录>] [--force]
 *
 * 不带包路径时自动扫 <root>\state\memory-archive\ 取最新 memory-archive-*.zip
 * （多个包并存时报错列出，让你显式指定）。
 *
 * 流程：解包到临时目录 → SHA256 校验（有 .sha256 旁文件时）→ manifest 预读
 *   → 目标库非空且无 --force 拒绝（防误覆盖）→ 现有 db/media 改名备份到
 *   memory-archive\ → 放置 → 异路径时批量改写 media_asset.source_path
 *   → 验证（integrity_check + 逐表行数对照 manifest + media 文件数 + 抽查路径存在）
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import process from 'node:process';

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const force = args.includes('--force');
const rootIdx = args.indexOf('--root');
const TARGET_ROOT = rootIdx >= 0 ? path.resolve(args[rootIdx + 1]) : SCRIPT_ROOT;

const DATA_DIR = path.join(TARGET_ROOT, 'state', 'data');
const DB_PATH = path.join(DATA_DIR, 'memory.db');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const ARCHIVE_DIR = path.join(TARGET_ROOT, 'state', 'memory-archive');
const ZIP_RE = /^memory-archive-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.zip$/;

function fatal(msg) {
  console.error(`[import] ✖ ${msg}`);
  process.exit(1);
}
function step(msg) {
  console.log(`[import] ${msg}`);
}
function stamp() {
  return new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
}

/** 实体表行数快照（与 export 同口径） */
function tableCounts(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts_%' AND name NOT LIKE '%_fts'")
    .all()
    .map((t) => t.name);
  const counts = {};
  for (const name of tables) {
    counts[name] = db.prepare(`SELECT COUNT(*) c FROM "${name}"`).get().c;
  }
  return counts;
}

function mediaStats(dir = MEDIA_DIR) {
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        files += 1;
        bytes += fs.statSync(p).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function pickZip() {
  const positional = args.filter((a) => !a.startsWith('--') && a !== args[rootIdx + 1]);
  if (positional.length > 0) {
    const p = path.resolve(positional[0]);
    if (!fs.existsSync(p)) fatal(`指定的包不存在: ${p}`);
    return p;
  }
  if (!fs.existsSync(ARCHIVE_DIR)) fatal(`通道目录不存在: ${ARCHIVE_DIR}\n先把迁移包拷到这里（源机 state\\memory-archive\\ 下的 zip）`);
  const zips = fs.readdirSync(ARCHIVE_DIR).filter((n) => ZIP_RE.test(n)).sort();
  if (zips.length === 0) fatal(`${ARCHIVE_DIR} 下没有 memory-archive-*.zip`);
  if (zips.length > 1) {
    fatal(`通道目录有 ${zips.length} 个包，请显式指定：\n${zips.map((z) => `  node scripts\\memory-import.mjs ${z}`).join('\n')}`);
  }
  return path.join(ARCHIVE_DIR, zips[0]);
}

function main() {
  step(`root=${TARGET_ROOT}`);
  const zipPath = pickZip();
  step(`包: ${path.basename(zipPath)}`);

  // 1) SHA256 校验（旁文件存在时）
  const shaFile = `${zipPath}.sha256`;
  if (fs.existsSync(shaFile)) {
    const expected = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0];
    const actual = sha256File(zipPath);
    if (expected !== actual) fatal(`SHA256 不匹配：期望 ${expected}，实际 ${actual}（包在传输中损坏？）`);
    step(`SHA256 校验通过: ${actual.slice(0, 16)}…`);
  } else {
    step('⚠ 无 .sha256 旁文件，跳过校验和核验');
  }

  // 2) 解包到临时目录
  const tmpDir = path.join(ARCHIVE_DIR, `.tmp-import-${stamp()}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  step('解包 …');
  execFileSync('tar', ['-xf', zipPath, '-C', tmpDir], { stdio: 'pipe' });
  const pkgDb = path.join(tmpDir, 'memory.db');
  const pkgMedia = path.join(tmpDir, 'media');
  if (!fs.existsSync(pkgDb)) fatal('包内缺少 memory.db（不是合法迁移包？）');

  // 3) manifest 预读
  const manifestPath = path.join(tmpDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) fatal('包内缺少 manifest.json（不是合法迁移包？）');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.kind !== 'memory-archive') fatal(`manifest.kind=${manifest.kind}，不是记忆迁移包`);
  step(`导出于 ${manifest.exportedAt}，schema v${manifest.schemaVersion}，源根 ${manifest.sourceRoot}`);

  // 4) 目标库安全检查
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let existingCounts = null;
  if (fs.existsSync(DB_PATH)) {
    const existing = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      existingCounts = tableCounts(existing);
    } finally {
      existing.close();
    }
    const memCount = existingCounts.memory ?? 0;
    if (memCount > 0 && !force) {
      fatal(`目标库已有 ${memCount} 条记忆（非空库）。确认要替换请加 --force；\n现有数据会在覆盖前自动备份到 memory-archive\\`);
    }
    if (memCount > 0 && force) step(`⚠ --force：将替换现有 ${memCount} 条记忆（覆盖前自动备份）`);
    else step(`目标库为空（或不存在），直接安装`);
  } else {
    step('目标库不存在，全新安装');
  }

  // 5) 备份现有数据
  const ts = stamp();
  if (existingCounts && fs.existsSync(DB_PATH)) {
    const bak = path.join(ARCHIVE_DIR, `memory.db.pre-import-${ts}`);
    fs.renameSync(DB_PATH, bak);
    step(`已备份: ${path.basename(bak)}`);
  }
  const mediaBackup = path.join(ARCHIVE_DIR, `media.pre-import-${ts}`);
  if (fs.existsSync(MEDIA_DIR) && mediaStats().files > 0) {
    fs.renameSync(MEDIA_DIR, mediaBackup);
    step(`已备份: ${path.basename(mediaBackup)}\\`);
  }
  // 清掉半残留（空 media 目录直接删）
  if (fs.existsSync(MEDIA_DIR)) fs.rmSync(MEDIA_DIR, { recursive: true, force: true });

  // 6) 放置
  try {
    fs.renameSync(pkgDb, DB_PATH);
  } catch {
    fs.cpSync(pkgDb, DB_PATH);
  }
  try {
    fs.renameSync(pkgMedia, MEDIA_DIR);
  } catch {
    fs.cpSync(pkgMedia, MEDIA_DIR, { recursive: true });
  }
  step('放置完成: memory.db + media\\');

  // 7) 异路径改写
  let rewriteNote = '';
  if (path.resolve(manifest.sourceRoot).toLowerCase() !== path.resolve(TARGET_ROOT).toLowerCase()) {
    const db = new DatabaseSync(DB_PATH);
    try {
      const r = db
        .prepare("UPDATE media_asset SET source_path = REPLACE(source_path, ?, ?) WHERE source_path LIKE ? || '%'")
        .run(manifest.sourceRoot, TARGET_ROOT, manifest.sourceRoot);
      rewriteNote = `（源根 ${manifest.sourceRoot} → ${TARGET_ROOT}）`;
      step(`异路径改写: ${r.changes} 行 media_asset.source_path ${rewriteNote}`);
    } finally {
      db.close();
    }
  }

  // 8) 验证
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const failures = [];
  try {
    const integ = db.prepare('PRAGMA integrity_check').get();
    if (integ.integrity_check !== 'ok') failures.push(`integrity_check: ${JSON.stringify(integ)}`);
    else step('integrity_check: ok');

    const counts = tableCounts(db);
    for (const [table, expected] of Object.entries(manifest.tables)) {
      const actual = counts[table];
      if (actual !== expected) failures.push(`表 ${table}: 期望 ${expected}，实际 ${actual}`);
    }
    if (failures.length === 0) step(`行数比对: ${Object.keys(counts).length} 表全部一致`);

    // 媒体验证：v2 包（引用口径）按 manifest.files 清单逐文件存在 + 数量一致；
    // v1 旧包（无清单）降级为目录总量比对。
    if (manifest.v >= 2 && Array.isArray(manifest.media.files)) {
      const expected = manifest.media.files;
      const missingFiles = expected.filter((rel) => !fs.existsSync(path.join(DATA_DIR, rel)));
      if (missingFiles.length > 0) {
        failures.push(`媒体清单缺失 ${missingFiles.length}/${expected.length} 个（如 ${missingFiles.slice(0, 3).join(', ')}）`);
      } else {
        const ms = mediaStats();
        const extra = ms.files - expected.length;
        if (extra !== 0) step(`注：目标 media\\ 比清单多 ${extra} 个文件（现有目录残留，不影响功能）`);
        step(`媒体（引用口径）: ${expected.length} 文件全部存在 / ${(manifest.media.bytes / 1024 / 1024).toFixed(1)}MB`);
      }
    } else {
      const ms = mediaStats();
      if (ms.files !== manifest.media.files) failures.push(`媒体文件数: 期望 ${manifest.media.files}，实际 ${ms.files}`);
      else step(`媒体: ${ms.files} 文件 / ${(ms.bytes / 1024 / 1024).toFixed(1)}MB 一致`);
    }

    // 抽查 source_path 存在性（前 20 行 + 收藏表情全查）
    let checked = 0;
    let missing = 0;
    const rows = db.prepare("SELECT source_path, favorited FROM media_asset WHERE source_path IS NOT NULL ORDER BY favorited DESC LIMIT 200").all();
    for (const row of rows) {
      checked += 1;
      if (!fs.existsSync(row.source_path)) {
        missing += 1;
        if (missing <= 3) failures.push(`媒体缺失: ${row.source_path}`);
      }
      if (checked >= 20 && row.favorited === 0) break; // 收藏的都查完 + 普通抽 20
    }
    if (missing === 0) step(`路径抽查: ${checked} 条 source_path 全部存在`);
  } finally {
    db.close();
  }

  // 9) 清理临时目录
  fs.rmSync(tmpDir, { recursive: true, force: true });

  if (failures.length > 0) {
    fatal(`验证失败（数据已放置，未通过校验）:\n  - ${failures.join('\n  - ')}\n目标库状态：已替换；如有问题可从 memory-archive\\ 的 pre-import 备份回滚`);
  }

  console.log(`
[import] ✔ 记忆数据安装完成${rewriteNote}
  库: ${DB_PATH}
  媒体: ${MEDIA_DIR}\\（${manifest.v >= 2 ? manifest.media.count : manifest.media.files} 文件）
  回滚备份: state\\memory-archive\\（*.pre-import-${ts}）
  下一步：起服 node src\\server.mjs，用表情检索/历史召回实测`);
}

main();
