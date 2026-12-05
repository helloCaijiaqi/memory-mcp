#!/usr/bin/env node
/**
 * memory-export.mjs — 记忆数据打包命令（2026-12-05 迁移方案）
 *
 * 用法：
 *   node scripts\memory-export.mjs [--stop-server] [--out <目录>]
 *
 * 流程：基线快照（各表行数 + media 文件统计 → manifest.json）
 *   → 服务检测（在跑且无 --stop-server 则拒绝，防热拷贝撕裂快照）
 *   → WAL checkpoint(TRUNCATE) + integrity_check（双保险保住未落盘写入）
 *   → memory.db + media\ + manifest.json 打成单 zip（Windows 自带 bsdtar）
 *   → 输出 SHA256 校验和旁文件（<zip>.sha256）
 *
 * 产物固定落在 <root>\state\memory-archive\（迁移通道目录，与 import 约定一致）。
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import process from 'node:process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'state', 'data');
const DB_PATH = path.join(DATA_DIR, 'memory.db');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const ARCHIVE_DIR = path.join(ROOT, 'state', 'memory-archive');
const SERVER_PORT = 7181;

const args = process.argv.slice(2);
const stopServer = args.includes('--stop-server');
const outIdx = args.indexOf('--out');
const OUT_DIR = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : ARCHIVE_DIR;

function fatal(msg) {
  console.error(`[export] ✖ ${msg}`);
  process.exit(1);
}
function step(msg) {
  console.log(`[export] ${msg}`);
}

/** TCP 探测服务是否监听 7181 */
function serverUp(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ port: SERVER_PORT, host: '127.0.0.1' });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}

/** 用 netstat 找监听 SERVER_PORT 的 pid（Windows） */
function serverPid() {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      // TCP    127.0.0.1:7181    0.0.0.0:0    LISTENING    12345
      const m = line.trim().match(/^TCP\s+\S+?:7181\s+\S+\s+LISTENING\s+(\d+)$/i);
      if (m) return Number(m[1]);
    }
  } catch { /* netstat 失败按无服务处理 */ }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, intervalMs = 500, what = '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return await predicate();
}

/** 实体表行数快照（排除 sqlite 内部表；FTS 虚表行数不校验——实体表一致即可） */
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

/** media 引用口径统计（2026-12-05 v2 瘦身）：只打包 media_asset.source_path 引用的
 *  文件——「详情列表中有解析含义的资产」才迁移；表外孤儿文件（清退残留/归并旧文件）
 *  库内零引用，迁过去也不会被任何功能使用。返回清单供 tar -T 打包与 import 验证。 */
function referencedMedia() {
  const d = new DatabaseSync(DB_PATH, { readOnly: true });
  let rows;
  try {
    rows = d.prepare('SELECT source_path FROM media_asset').all();
  } finally {
    d.close();
  }
  const seen = new Set();
  const files = [];
  let bytes = 0;
  let missing = 0;
  for (const r of rows) {
    if (!r.source_path) continue;
    const abs = path.resolve(r.source_path);
    const key = abs.toLowerCase();
    if (seen.has(key)) continue; // 归并变体可能指向同一主文件
    seen.add(key);
    if (!fs.existsSync(abs)) { missing += 1; continue; }
    const rel = path.relative(DATA_DIR, abs);
    if (rel.startsWith('..')) continue; // 表内引用但落在 data 之外（历史脏数据）：不打包不误报
    files.push(rel.replaceAll('\\', '/'));
    bytes += fs.statSync(abs).size;
  }
  files.sort();
  return { mode: 'referenced', count: files.length, bytes, missing, files };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function main() {
  step(`root=${ROOT}`);
  if (!fs.existsSync(DB_PATH)) fatal(`库不存在: ${DB_PATH}`);

  // 1) 服务检测
  const up = await serverUp();
  let restarted = false;
  if (up && !stopServer) {
    fatal(`memory 服务正在运行（端口 ${SERVER_PORT}）。热拷贝会撕裂快照：加 --stop-server 自动停服打包后重启，或先手动停服。`);
  }
  if (up && stopServer) {
    const pid = serverPid();
    if (!pid) fatal('检测到服务在跑但 netstat 找不到 pid，请手动停服');
    step(`停服 pid=${pid} …`);
    execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'pipe' });
    const gone = await waitFor(() => serverUp(800).then((v) => !v), 15_000, 500, '端口释放');
    if (!gone) fatal('停服后端口未释放，中止（避免打包到半写入状态）');
    step('服务已停');
    restarted = true;
  }

  try {
    // 2) checkpoint + integrity（服务已停，库静止）
    const db = new DatabaseSync(DB_PATH);
    try {
      const ck = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      step(`WAL checkpoint: busy=${ck.busy} log=${ck.log} checkpointed=${ck.checkpointed}`);
      const integ = db.prepare('PRAGMA integrity_check').get();
      if (integ.integrity_check !== 'ok') fatal(`integrity_check 失败: ${JSON.stringify(integ)}`);
      step(`integrity_check: ok（user_version=${db.prepare('PRAGMA user_version').get().user_version}）`);
    } finally {
      db.close();
    }

    // 3) 基线快照 → manifest.json（v2：媒体为引用口径，files 清单供 import 逐文件验证）
    const manifest = {
      v: 2,
      kind: 'memory-archive',
      schemaVersion: (() => {
        const d = new DatabaseSync(DB_PATH, { readOnly: true });
        try { return d.prepare('PRAGMA user_version').get().user_version; } finally { d.close(); }
      })(),
      exportedAt: new Date().toISOString(),
      sourceRoot: ROOT,
      serverPort: SERVER_PORT,
      tables: (() => {
        const d = new DatabaseSync(DB_PATH, { readOnly: true });
        try { return tableCounts(d); } finally { d.close(); }
      })(),
      media: referencedMedia(),
    };
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const manifestPath = path.join(OUT_DIR, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    const tableSummary = Object.entries(manifest.tables).map(([k, v]) => `${k}=${v}`).join(' ');
    step(`基线: ${tableSummary}`);
    step(`媒体（引用口径）: ${manifest.media.count} 文件 / ${(manifest.media.bytes / 1024 / 1024).toFixed(1)}MB`
      + (manifest.media.missing ? `，表内引用缺失 ${manifest.media.missing} 个（懒清退待处理，不入包）` : ''));

    // 4) 打包（媒体走 staging 复制：bsdtar 的 -T 与第二段 -C 交错时行为错乱
    //    （实测最小复现 FAIL、无 -T 对照 OK），故引用文件先按 media/ 相对结构
    //    复制到临时 staging，再正常三段 -C 打包——孤儿文件留在源机不带走）
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const zipPath = path.join(OUT_DIR, `memory-archive-${stamp}.zip`);
    const staging = path.join(OUT_DIR, `.media-staging-${stamp}`);
    step(`打包 → ${path.basename(zipPath)}（${(manifest.media.bytes / 1024 / 1024).toFixed(0)}MB 级，约 1-2 分钟）…`);
    try {
      fs.mkdirSync(staging, { recursive: true });
      for (const rel of manifest.media.files) {
        const dst = path.join(staging, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(DATA_DIR, rel), dst);
      }
      execFileSync('tar', ['-a', '-c', '-f', zipPath, '-C', staging, 'media', '-C', DATA_DIR, 'memory.db', '-C', OUT_DIR, 'manifest.json'], { stdio: 'pipe' });
    } finally {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 清理失败不影响产物 */ }
    }
    const zipSize = fs.statSync(zipPath).size;
    if (zipSize < 1024 * 1024) fatal(`产物异常（${zipSize}B 过小），中止`);
    const sha = sha256File(zipPath);
    fs.writeFileSync(`${zipPath}.sha256`, `${sha}  ${path.basename(zipPath)}\n`, 'utf8');
    step(`完成: ${zipPath}`);
    step(`大小: ${(zipSize / 1024 / 1024).toFixed(1)}MB  SHA256: ${sha}`);
    console.log(`\n下一步：把整个 zip（与 .sha256 一起）拷到目标机 <memory-mcp>\\state\\memory-archive\\ 后运行\n  node scripts\\memory-import.mjs`);
  } finally {
    // 5) 重启服务（只要是我们停的）
    if (restarted) {
      step('重启 memory 服务 …');
      const child = spawn(process.execPath, ['src\\server.mjs'], {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      const back = await waitFor(() => serverUp(), 20_000, 600, '端口恢复');
      step(back ? `服务已恢复（端口 ${SERVER_PORT}）` : `⚠ 服务未在 20s 内恢复监听，请手动启动 node src\\server.mjs`);
    }
  }
}

main().catch((e) => fatal(e?.stack ?? String(e)));
