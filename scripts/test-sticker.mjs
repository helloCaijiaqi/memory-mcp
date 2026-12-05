/**
 * 表情库集成回归（2026-11-26）：sqlite store v6 迁移 + pHash 近邻识别 +
 * mergeVariant 变体归并（计数归并/检索面排除）+ stickerFind 三级检索 +
 * favorited 列删除（口径：进入详情表即收藏）。
 * 真实 sqlite（临时目录）+ 真实 pHash（Windows 解码器）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { openStore } = await import('../src/store/store-api.js');
const { createMediaService } = await import('../src/service/media-service.js');
const { phashFromFile, hamming, PHASH_CONFIRM_DISTANCE } = await import('../src/service/image-phash.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-store-'));
const store = await openStore({ dir });
const media = createMediaService({ store, config: { mediaDir: path.join(dir, 'media') } });

// ---------- 0) v6 迁移：新列存在（node:sqlite 只读直开库文件验证） ----------
{
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const cols = raw.prepare(`SELECT name FROM pragma_table_info('media_asset')`).all().map((r) => r.name);
  for (const col of ['phash', 'merged_into', 'is_sticker']) assert.ok(cols.includes(col), `v6 列存在：${col}`);
  // favorited 存在（2026-12-03 修正过期断言）：v7 清退语义重设计把 favorited 恢复为
  // 豁免标识（setFavorite/chat_media_favorite 活跃使用），「表内即收藏」设想未落地。
  assert.ok(cols.includes('favorited'), 'favorited 列存在（v7 清退豁免标识）');
  const idx = raw.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all().map((r) => r.name);
  assert.ok(idx.includes('idx_media_fav'), 'idx_media_fav 索引存在');
  raw.close();
}

// ---------- 1) 造两张真实图片（master 蓝底红圆 / other 绿底斜线 + master 的 JPEG 变体） ----------
const ps = (script) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
ps(`
Add-Type -AssemblyName System.Drawing
$dir = '${dir.replace(/\\/g, '/')}'
$bmp = New-Object System.Drawing.Bitmap(200, 200)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::FromArgb(30, 144, 255))
$g.FillEllipse([System.Drawing.Brushes]::Red, 50, 50, 100, 100)
$g.Dispose()
$bmp.Save("$dir/master.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$o = New-Object System.Drawing.Bitmap(200, 200)
$g2 = [System.Drawing.Graphics]::FromImage($o)
$g2.Clear([System.Drawing.Color]::FromArgb(20, 160, 60))
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 8)
$g2.DrawLine($pen, 0, 200, 200, 0)
$g2.Dispose()
$o.Save("$dir/other.png", [System.Drawing.Imaging.ImageFormat]::Png)
$o.Dispose()
$img = [System.Drawing.Image]::FromFile("$dir/master.png")
$img.Save("$dir/variant.jpg", [System.Drawing.Imaging.ImageFormat]::Jpeg)
$q = New-Object System.Drawing.Bitmap(160, 160)
$g3 = [System.Drawing.Graphics]::FromImage($q)
$g3.Clear([System.Drawing.Color]::FromArgb(255, 165, 0))
$g3.FillRectangle([System.Drawing.Brushes]::Blue, 40, 40, 80, 80)
$g3.Dispose()
$q.Save("$dir/query.png", [System.Drawing.Imaging.ImageFormat]::Png)
$q.Dispose()
$img.Dispose()
`);

const phMaster = phashFromFile(path.join(dir, 'master.png'));
const phVariant = phashFromFile(path.join(dir, 'variant.jpg'));
assert.ok(hamming(phMaster.hash, phVariant.hash) <= PHASH_CONFIRM_DISTANCE, 'master 与变体判定同款');

// ---------- 2) 登记：master（ready + is_sticker）与变体（pending）与异图 ----------
const sessionId = 'qq:bot:group:67890';
const sid = (n) => `ma_${String(n).padStart(12, '0')}`;
store.media.put({ id: sid(1), sessionId, kind: 'image', sourcePath: path.join(dir, 'master.png'), hash: 'h1' });
store.media.put({ id: sid(2), sessionId, kind: 'image', sourcePath: path.join(dir, 'variant.jpg'), hash: 'h2' });
store.media.put({ id: sid(3), sessionId, kind: 'image', sourcePath: path.join(dir, 'other.png'), hash: 'h3' });
media.updateDesc(sid(1), { desc: '蓝底红色圆形表情', tags: ['via-cloudflare'], status: 'ready', phash: phMaster.hash, isSticker: true });
media.updateDesc(sid(3), { desc: '绿底黑色斜线图片', tags: [], status: 'ready', phash: phashFromFile(path.join(dir, 'other.png')).hash, isSticker: false });

// ---------- 3) findNearPhash：pending 变体命中 master ----------
const near = media.findNearPhash(phVariant.hash, PHASH_CONFIRM_DISTANCE);
assert.ok(near, '变体命中近邻');
assert.equal(near.asset.id, sid(1), '命中的是主资产');
assert.equal(near.asset.desc, '蓝底红色圆形表情', '主资产 desc 就绪');

// ---------- 4) mergeVariant：继承 + 计数归并 + 检索面排除 ----------
const merged = media.mergeVariant(sid(2), sid(1), phVariant.hash);
assert.ok(merged, '归并成功');
assert.equal(merged.variant.mergedInto, sid(1), '变体标归并主资产');
assert.equal(merged.variant.desc, '蓝底红色圆形表情', '变体继承主资产描述');
assert.equal(merged.variant.status, 'ready', '变体置 ready（media_describe 缓存直返）');
assert.equal(merged.master.useCount, 1, '主资产 sightings 计数 +1');

// 变体不在检索面（media_search 默认排除 merged），master 热度排序第一
const searchRows = media.search({ kind: 'image', limit: 10 });
assert.ok(!searchRows.rows.some((r) => r.id === sid(2)), '归并变体不出现在检索面');
assert.equal(searchRows.rows[0].id, sid(1), '主资产按热度排前');

// ---------- 5) stickerFind 三级检索 ----------
// 语义级
const sem = media.stickerFind({ text: '红色圆形' });
assert.ok(sem.length >= 1, '语义检索有结果');
assert.equal(sem[0].id, sid(1), '语义命中主资产');
assert.equal(sem[0].matchType, 'semantic', 'matchType=semantic');
// 常用度兜底
const pop = media.stickerFind({});
assert.equal(pop[0].matchType, 'popular', '无入参走 popular 兜底');
assert.ok(pop.every((r) => r.id !== sid(2)), 'popular 也不含归并变体');
// 带图感知匹配：用变体字节查询 → 命中主资产
const b64 = fs.readFileSync(path.join(dir, 'variant.jpg')).toString('base64');
const percept = media.stickerFind({ imageBase64: b64 });
assert.equal(percept[0].id, sid(1), '带图查询命中主资产');
assert.equal(percept[0].matchType, 'perceptual', 'matchType=perceptual');
// 未登记图带图查询：不命中 → 降级 popular（other.png 已登记会 perceptual 自命中，不作降级用例）
const queryB64 = fs.readFileSync(path.join(dir, 'query.png')).toString('base64');
const miss = media.stickerFind({ imageBase64: queryB64 });
assert.equal(miss[0].matchType, 'popular', '未登记图查询降级 popular 兜底');

// ---------- 5.5) limit 参数化（2026-12-05 表情目录能力）：默认 10 / 精确条数 / 封顶 500 ----------
{
  // 造 12 张 ready 表情，覆盖「默认 10」判断（库存 < 默认时全量返回也合法，需 >10 才能验证默认截断）
  for (let i = 10; i <= 21; i += 1) {
    const id = sid(i);
    store.media.put({ id, sessionId, kind: 'image', sourcePath: path.join(dir, 'other.png'), hash: `hb${i}` });
    media.updateDesc(id, { desc: `测试表情${i}`, tags: [], status: 'ready', isSticker: true });
  }
  const def = media.stickerFind({});
  assert.equal(def.length, 10, `默认返回 10 个（实际 ${def.length}）`);
  const three = media.stickerFind({ limit: 3 });
  assert.equal(three.length, 3, 'limit=3 精确 3 个');
  const capped = media.stickerFind({ limit: 9999 });
  // 基线口径与被测路径一致：stickerFind popular 走 stickerOnly（search 不透传该参数，
  // 计数须排除非表情图如 other.png）。stickerFind({limit:500}) 即全量参照。
  const allStickers = media.stickerFind({ limit: 500 });
  assert.equal(capped.length, allStickers.length, 'limit=9999 与 500 等价（封顶 500）');
  assert.ok(capped.length >= 12, `全量含新建 12 张（实际 ${capped.length}）`);
  assert.ok(!capped.some((r) => r.id === sid(3)), 'stickerOnly：非表情图不出现在 popular 面');
  const zero = media.stickerFind({ limit: 0 });
  assert.ok(zero.length >= 1, 'limit=0 降级默认（≥1 个）');
  // 热度序：markUsed 过的排前面
  media.markUsed(sid(15));
  const hot = media.stickerFind({ limit: 2 });
  assert.equal(hot[0].id, sid(15), 'markUsed 后热度序第一');
}

// ---------- 7.5) 表情判定规则（2026-12-05 收紧回归）：误判样本不判、真表情保留 ----------
{
  const { isStickerKeyword, CARTOON_STYLE_RE, SCREENSHOT_RE } = await import('../src/service/sticker-rules.js');
  // 误判样本（本轮 DSH 反馈的实锤）：裸「表情」facial 语义/截图/形象图 → 不判
  const negatives = [
    '这张图片展示了一个卡通风格的蓝发女孩，表情有些害羞',        // 角色形象图（旧规则误收）
    '蓝色长发大眼的Q版女仆立牌摆放在木桌上，面无表情略显无奈',    // 立牌
    '这张图片展示了一个卡通角色在火焰中喝茶，表情平静',            // facial 语义
    '这张图片展示了两个不同的加密货币挖矿项目的统计数据',          // 统计截图（尺寸路径误收）
  ];
  assert.equal(isStickerKeyword(negatives[0]), false, '裸「表情」facial 语义不再命中');
  assert.equal(isStickerKeyword(negatives[1]), false, '立牌（面无表情）不再命中');
  assert.equal(isStickerKeyword(negatives[2]), false, '「表情平静」不再命中');
  assert.equal(isStickerKeyword(negatives[3]), false, '统计截图不命中关键词');
  // 尺寸路径组合：小图 + 卡通风格 + 无截图特征 → 判；小图 + 截图特征 → 不判
  assert.ok(CARTOON_STYLE_RE.test(negatives[0]), '角色形象有卡通风格词（尺寸路径需叠加判断）');
  assert.ok(SCREENSHOT_RE.test(negatives[3]), '统计截图被 SCREENSHOT_RE 排除');
  // 真表情样本：强信号保留
  const positives = [
    '经典表情包：白色小人面无表情双手扶头，配字"真叫人头大"',
    '这是一张黑白熊猫头表情包（网络迷因图）',
    '这张图片是一个表情包，展示了一个哭泣的表情符号。',
    'Q版蓝发女仆少女躲在一旁俏皮偷看，配文字"偷偷看"，表情呆萌害羞',
    '这张图片展示了一个带有恶作剧表情的卡通角色，并附有"恶作剧"两个字。',
  ];
  for (const d of positives) assert.equal(isStickerKeyword(d), true, `真表情保留: ${d.slice(0, 20)}`);
}

// ---------- 8) favoriteStickers 存量回填（2026-12-05 收藏闭环）----------
{
  const backfilled = media.favoriteStickers();
  assert.ok(backfilled.includes(sid(1)), 'isSticker 未收藏资产被回填');
  assert.equal(media.get(sid(1)).favorited, true, '回填后 favorited=true');
  const again = media.favoriteStickers();
  assert.equal(again.length, 0, '幂等：已收藏不再回填');
}

try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows：sqlite 句柄未开放 close，留给系统清理 */ }
console.log('test-sticker: all passed');
