// 身份特征服务（identity）：跨会话「这是谁」的视觉身份层。
//
// 设计要点（2026-12-03 身份特征体系 M1）：
// 1) 特征文件 = JSON（非向量库）：每个身份一份，存 <mediaDir>/<platform>/role/<identityId>.json。
//    identityId 即文件名（去 .json）——自身份 self_<角色名>，他人身份 [唯一值_昵称_别名...]，
//    与画像层 profile.identityRef / 媒体层 media_asset.identityRef 用同一个 id 互链。
// 2) 比对双路：phash 近邻（同图/同源秒判，复用 image-phash 的 hamming 与表情库阈值语义）
//    + 特征标签/别名重叠评分（画风变体的弱信号）。完整的 vision 语义比对不在本层做——
//    工具面把 baseDesc/候选证据交给 AI 定论（与 media_note「机器给证据、AI 下结论」同构）。
// 3) 自身份（kind='self'）protected 强制 true：接入遗忘/媒体清退豁免体系（与 favorited
//    同路径），永不衰减、永不清退、remove 拒删（E_PROTECTED）。
// 4) 生命周期：rolecard 注册/切换时由 gateway 代发 /api/identity/register|activate；
//    语音角色匹配优先读 voiceRole（rolecard 退役后身份层成为人设的主数据源）。
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { hamming, PHASH_CONFIRM_DISTANCE, PHASH_CANDIDATE_DISTANCE } from './image-phash.js';

// 向量触发器（2026-12-04 认人漏斗第三层预留，暂未启用）：desc 与身份基准的
// embedding 余弦相似度 ≥ 阈值即进语义判别——修复「蓝发女孩」vs「蓝色头发」
// 词元不重合的掉线根因。服务商无 /embeddings 端点时 embed 返回 null，本路静默跳过。
const VECTOR_TRIGGER_SIM = 0.6;
/** 余弦相似度（维度不一致按公共前缀算，缺维度惩罚为 0——退化场景不出高分）。 */
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
const FILE_MODE = 0o600;

/** 身份 id 形状闸：字母数字下划线中文连字符，≤128（与平台唯一值_昵称_别名 组装约定匹配）。 */
const ID_RE = /^[\w\u4e00-\u9fa5-]{1,128}$/;

function atomicWrite(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: FILE_MODE });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 已不存在 */ }
    throw error;
  }
}

/** 文本切词：中文按 2-gram + 整词、英文数字按词——标签/别名重叠评分用。 */
function tokenize(text) {
  const out = new Set();
  const raw = String(text ?? '').toLowerCase();
  for (const word of raw.match(/[\w\u4e00-\u9fa5-]{1,32}/g) ?? []) {
    if (/[\u4e00-\u9fa5]/.test(word)) {
      out.add(word);
      for (let i = 0; i < word.length - 1; i += 1) out.add(word.slice(i, i + 2));
    } else if (word.length >= 2) {
      out.add(word);
    }
  }
  return out;
}

export function createIdentityService({ mediaDir, rolesDir = null, vision = null, judge = null, embed = null, logger = () => {} } = {}) {
  if (!mediaDir) throw new Error('createIdentityService 需要 mediaDir（= state/data/media）');
  // 目录约定（2026-12-04 存储归一 + 平台合并）：
  //  - self_ 身份 → rolesDir/<角色名>/identity/identity.json（与 img/、audio/ 同层——
  //    角色卡文件夹是角色资产唯一家）。**多平台共用单文件**（用户口径 2026-12-04）：
  //    特征档案全局一份，任一平台写穿即全平台生效；per-platform 的只剩激活指针。
  //    rolesDir 缺省回退 mediaDir 同级 roles/（测试注入临时根）。
  //  - 非 self 身份（群友画像）→ <mediaDir>/<platform>/role/<identityId>.json（原布局，
  //    2026-12-03 口径：特征文件与该平台媒体资产同住，按平台隔离）。
  //  - .current.json 激活指针留 <mediaDir>/<platform>/role/（运行时态，存 identityId
  //    字符串，与特征文件位置解耦——「哪个平台激活了谁」仍是平台维度）。
  const baseDir = path.resolve(mediaDir);
  const rolesRoot = path.resolve(rolesDir ?? path.join(baseDir, '..', '..', 'roles'));
  // vision = async ({ imageBase64, mime }) => ({ desc, tags })——角色图集批量抽特征用
  // （装配层注入 mediaLlm.vision，本层不耦合具体模型通道）。null 时 enroll 只抽 phash。

  /** <platform, Map<identityId, data>>：启动懒加载 + 写穿；文件量级百级，O(n) 扫描毫秒级。 */
  const cache = new Map();
  const loaded = new Set();

  function platformDir(platform) {
    const safe = String(platform ?? '').replace(/[^\w-]/g, '');
    if (!safe) throw new Error('platform 非法');
    return path.join(baseDir, safe, 'role');
  }

  /** self_ 身份按角色卡归档：<rolesDir>/<角色名>/identity/identity.json（ID_RE 保证角色名段安全）。 */
  function selfRoleFile(roleName) {
    return path.join(rolesRoot, roleName, 'identity', 'identity.json');
  }

  function loadPlatform(platform) {
    if (loaded.has(platform)) return cache.get(platform);
    loaded.add(platform);
    const map = new Map();
    cache.set(platform, map);
    // 双目录扫描：state role 夹（群友身份，全量 .json）+ roles/*/identity/（self 身份，固定 identity.json）
    const scanDir = (dir, pickName) => {
      try {
        for (const file of fs.readdirSync(dir)) {
          const target = pickName(file);
          if (!target) continue;
          try {
            const data = JSON.parse(fs.readFileSync(path.join(dir, target), 'utf8'));
            if (data?.identityId && ID_RE.test(data.identityId)) map.set(data.identityId, data);
          } catch (error) {
            logger(`[identity] 特征文件损坏跳过：${target}（${error?.message ?? error}）`);
          }
        }
      } catch { /* 目录不存在 = 该处暂无身份 */ }
    };
    scanDir(platformDir(platform), (file) => (file.endsWith('.json') && !file.startsWith('.') ? file : null));
    try {
      for (const name of fs.readdirSync(rolesRoot, { withFileTypes: true })) {
        if (!name.isDirectory()) continue;
        scanDir(path.join(rolesRoot, name.name, 'identity'), (file) => (file === 'identity.json' ? file : null));
      }
    } catch { /* roles 根不存在 = 尚无角色身份 */ }
    return map;
  }

  function filePath(platform, identityId) {
    if (identityId.startsWith('self_')) {
      return selfRoleFile(identityId.slice(5));
    }
    return path.join(platformDir(platform), `${identityId}.json`);
  }

  function persist(platform, data) {
    // 落盘剔除 platform 残留（2026-12-04 平台合并后该字段失去语义——self 单文件
    // 多平台共用，非 self 归属由文件路径表达；写穿顺带清洗历史文件里的残留）。
    const { platform: _drop, ...clean } = data;
    atomicWrite(filePath(platform, clean.identityId), `${JSON.stringify(clean, null, 2)}\n`);
    loadPlatform(platform).set(clean.identityId, data);
    // self 身份单文件多平台共用：写穿同步到所有已加载平台的缓存（同一 data 引用，
    // 后续任一平台读到的都是最新对象）；未加载的平台下次 loadPlatform 自文件读取。
    if (data.identityId.startsWith('self_')) {
      for (const map of cache.values()) map.set(data.identityId, data);
    }
  }

  function normalizeIdentity({ platform, kind = 'other', identityId, alias = [], baseDesc = '', featureTags = [], voiceRole = '', imgs = [], phashes = [], protected: prot, vector = null } = {}) {
    if (!platform) throw new Error('register 需要 platform');
    const id = String(identityId ?? '').trim();
    if (!id || !ID_RE.test(id)) throw new Error(`identityId 非法（须匹配 ${ID_RE.source}）：${identityId}`);
    const isSelf = kind === 'self';
    if (!isSelf && kind !== 'other') throw new Error(`kind 只允许 self|other：${kind}`);
    if (isSelf && !id.startsWith('self_')) throw new Error(`自身份 identityId 必须以 self_ 开头：${id}`);
    const imgList = (Array.isArray(imgs) ? imgs : []).slice(0, 64).map((img) => ({
      phash: typeof img?.phash === 'string' && /^[0-9a-f]{16}$/i.test(img.phash) ? img.phash.toLowerCase() : null,
      desc: String(img?.desc ?? '').slice(0, 500),
      source: String(img?.source ?? '').slice(0, 400),
    }));
    const phashSet = [...new Set([
      ...phashes.map((h) => String(h).toLowerCase()).filter((h) => /^[0-9a-f]{16}$/.test(h)),
      ...imgList.map((img) => img.phash).filter(Boolean),
    ])].slice(0, 64);
    return {
      v: 1,
      identityId: id,
      kind,
      protected: isSelf ? true : Boolean(prot),
      alias: [...new Set(alias.map((a) => String(a).trim()).filter(Boolean))].slice(0, 20),
      baseDesc: String(baseDesc ?? '').slice(0, 2000),
      featureTags: [...new Set(featureTags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 30),
      phashes: phashSet,
      voiceRole: String(voiceRole ?? '').slice(0, 64),
      imgs: imgList,
      // embedding 基准向量（可选）：finite 数字数组才收；无向量 → undefined（落盘剔除）
      vector: Array.isArray(vector) && vector.length > 0 && vector.every((n) => Number.isFinite(n)) ? vector : undefined,
      createdAt: undefined, // 由 merge 填
      updatedAt: Date.now(),
    };
  }

  function merge(existing, next, { featureTagsReplace = false, imgsReplace = false } = {}) {
    // 幂等注册 = 字段级合并：phashes/imgs 并集；alias/featureTags 并集；文本字段非空覆盖。
    // featureTagsReplace / imgsReplace（enroll 场景）：图集重新抽取即特征刷新——整组
    // 替换而非并集。imgs 尤其重要：并集按 phash 去重保留首条，历史 enroll 的 source
    // （如退役的 rolecard-mcp 时代绝对路径）会跨切卡永生，AI 经 chat_self_look 看到
    // 的是死路径。
    return {
      ...existing,
      ...next,
      createdAt: existing.createdAt ?? next.updatedAt,
      protected: existing.protected || next.protected, // protected 只升不降
      alias: [...new Set([...(existing.alias ?? []), ...next.alias])].slice(0, 20),
      featureTags: featureTagsReplace
        ? next.featureTags
        : [...new Set([...(existing.featureTags ?? []), ...next.featureTags])].slice(0, 30),
      phashes: [...new Set([...(existing.phashes ?? []), ...next.phashes])].slice(0, 64),
      imgs: imgsReplace
        ? next.imgs
        : [...(existing.imgs ?? []), ...next.imgs.filter((n) => !existing.imgs?.some((e) => e.phash && e.phash === n.phash))].slice(-64),
      baseDesc: next.baseDesc || existing.baseDesc,
      voiceRole: next.voiceRole || existing.voiceRole,
      // 向量语义：特征刷新（featureTagsReplace）时旧基准向量一律作废（特征变了
      // 旧向量必然失配）；有新向量覆盖，无新向量且非刷新场景保留旧值。
      vector: next.vector ?? (featureTagsReplace ? undefined : existing.vector),
      updatedAt: Date.now(),
    };
  }

  return {
    /** 注册（幂等合并）。self 身份 protected 强制 true。featureTagsReplace/imgsReplace=true 时对应字段整组替换（enroll 特征刷新用）。 */
    register(args = {}) {
      const platform = String(args.platform ?? '').replace(/[^\w-]/g, '');
      const data = normalizeIdentity({ ...args, platform });
      const map = loadPlatform(platform);
      const existing = map.get(data.identityId);
      const merged = existing
        ? merge(existing, data, { featureTagsReplace: args.featureTagsReplace === true, imgsReplace: args.imgsReplace === true })
        : { ...data, createdAt: data.updatedAt };
      persist(platform, merged);
      logger(`[identity] ${existing ? '更新' : '注册'}身份 ${data.identityId}（phash x${merged.phashes.length}，protected=${merged.protected}）`);
      return { ok: true, identityId: merged.identityId, created: !existing, protected: merged.protected, phashes: merged.phashes.length };
    },

    /** 激活当前自身份（per platform）。只允许 kind=self。 */
    activate({ platform, identityId } = {}) {
      const data = loadPlatform(platform).get(String(identityId ?? ''));
      if (!data) throw new Error(`身份不存在：${identityId}`);
      if (data.kind !== 'self') throw new Error(`只能激活自身份（kind=self）：${identityId}`);
      const cur = path.join(platformDir(platform), '.current.json');
      atomicWrite(cur, `${JSON.stringify({ identityId: data.identityId, updatedAt: Date.now() })}\n`);
      logger(`[identity] 激活自身份 ${data.identityId}`);
      return { ok: true, identityId: data.identityId };
    },

    currentIdentity(platform) {
      try {
        const cur = JSON.parse(fs.readFileSync(path.join(platformDir(platform), '.current.json'), 'utf8'));
        const data = loadPlatform(platform).get(cur?.identityId ?? '');
        return data ? { identityId: data.identityId, baseDesc: data.baseDesc, alias: data.alias, featureTags: data.featureTags, voiceRole: data.voiceRole, imgs: data.imgs } : null;
      } catch {
        return null;
      }
    },

    get(platform, identityId) {
      return loadPlatform(platform).get(String(identityId ?? '')) ?? null;
    },

    list(platform, { kind, limit } = {}) {
      const all = [...loadPlatform(platform).values()];
      const filtered = kind ? all.filter((d) => d.kind === kind) : all;
      filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const rows = typeof limit === 'number' ? filtered.slice(0, limit) : filtered;
      return rows.map((d) => ({ identityId: d.identityId, kind: d.kind, protected: d.protected, alias: d.alias, voiceRole: d.voiceRole, phashes: d.phashes?.length ?? 0, baseDesc: d.baseDesc.slice(0, 120) }));
    },

    /** 删除身份；protected（自身份恒 protected）拒删——永不被遗忘删除的硬闸。 */
    remove(platform, identityId) {
      const data = loadPlatform(platform).get(String(identityId ?? ''));
      if (!data) return false;
      if (data.protected) throw Object.assign(new Error(`身份 ${identityId} 受保护（kind=${data.kind}），拒绝删除`), { code: 'E_PROTECTED' });
      try { fs.rmSync(filePath(platform, data.identityId)); } catch { return false; }
      loadPlatform(platform).delete(data.identityId);
      logger(`[identity] 删除身份 ${identityId}`);
      return true;
    },

    /** 特征补录（识图回流/人工追加 phash）。 */
    addPhashes(platform, identityId, phashes = []) {
      const data = loadPlatform(platform).get(String(identityId ?? ''));
      if (!data) throw new Error(`身份不存在：${identityId}`);
      const valid = (Array.isArray(phashes) ? phashes : []).map((h) => String(h).toLowerCase()).filter((h) => /^[0-9a-f]{16}$/.test(h));
      data.phashes = [...new Set([...(data.phashes ?? []), ...valid])].slice(0, 64);
      data.updatedAt = Date.now();
      persist(platform, data);
      return { ok: true, phashes: data.phashes.length };
    },

    /**
     * 角色文件夹 enroll（身份特征体系 M2 核心）：扫 rolecard 角色文件夹的 img/ 图集，
     * 每张抽 phash（必得）+ vision 描述（vision 注入时），聚合落特征文件并合并注册。
     * 自身份（identityId 以 self_ 开头）注册后自动激活。
     * 失败容忍：单张识图失败跳过不阻塞（phash 仍在）；全部失败也落文件（纯文字基准）。
     */
    async enrollFromFolder({ platform, identityId, alias = [], baseDesc = '', featureTags = [], voiceRole = '', folder, maxImages = 12, refineTags = null } = {}) {
      const dir = String(folder ?? '').trim();
      if (!dir || !fs.existsSync(dir)) throw new Error(`img 文件夹不存在：${folder}`);
      const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
      const files = fs.readdirSync(dir)
        .filter((f) => IMG_EXT.has(path.extname(f).toLowerCase()) && !f.startsWith('.'))
        .slice(0, maxImages);
      if (!files.length) throw new Error(`img 文件夹没有图片：${folder}`);
      const { phashFromFile } = await import('./image-phash.js');
      const MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
      const imgs = [];
      for (const file of files) {
        const full = path.join(dir, file);
        // phash（必得，本地图计算）与 vision（网络/模型，可能挂）解耦：vision 失败
        // 不丢 phash——特征文件的最小保底就是 phash 集合。
        let hash = null;
        try {
          const ph = phashFromFile(full);
          hash = ph?.hash ?? null;
        } catch (error) {
          logger(`[identity] enroll phash 失败跳过 ${file}：${error?.message ?? error}`);
          continue;
        }
        let desc = '';
        let tags = [];
        if (vision) {
          try {
            const ext = path.extname(file).slice(1).toLowerCase();
            const imageBase64 = fs.readFileSync(full).toString('base64');
            const out = await vision({ imageBase64, mime: MIME_BY_EXT[ext] ?? 'image/png' });
            desc = String(out?.desc ?? '').trim();
            tags = Array.isArray(out?.tags) ? out.tags : [];
          } catch (error) {
            logger(`[identity] enroll vision 失败（保留 phash）${file}：${error?.message ?? error}`);
          }
        }
        imgs.push({ phash: hash, desc, tags, source: full });
        logger(`[identity] enroll 抽取 ${identityId}/${file}（phash=${hash ?? 'none'}, desc=${desc ? 'yes' : 'no'}）`);
      }
      const okImgs = imgs.filter((img) => img.phash || img.desc);
      if (!okImgs.length) throw new Error('图集全部抽取失败（phash 与 vision 均无产出）');
      // 图片描述 → featureTags（2026-12-04 用户口径「imgs 中的图片描述拆分成 featureTags」）：
      // 交给 refineTags（装配层注入主文本模型）**语义提炼**——从同批描述中提取稳定外观
      // 特征（发色/服饰/头饰/体型）。此前两轮的 2-gram 机械切分全败于句式模板噪音
      // （「这张图片展示了…」跨图共性），LLM 提炼无此问题；失败容忍回退 imgs[].tags。
      let refined = [];
      if (refineTags) {
        try {
          const descs = okImgs.filter((i) => i.desc).map((i) => i.desc);
          if (descs.length) refined = await refineTags({ descs, identityId });
        } catch (error) {
          logger(`[identity] enroll 提炼 featureTags 失败（回退通道标签）：${error?.message ?? error}`);
        }
      }
      // featureTags 聚合：卡面标注（最高优先）+ LLM 提炼 + imgs[].tags 中文短标签。
      // 上限 20；整组替换由 register 的 featureTagsReplace 完成。
      const mergedTags = [
        ...new Set([
          ...featureTags.map((t) => String(t).trim()).filter(Boolean),
          ...refined.map((t) => String(t).trim()).filter((t) => t && t.length <= 16),
          ...okImgs.flatMap((img) => (img.tags ?? []).map((t) => String(t).trim()).filter((t) => t && t.length <= 12 && /^[\w\u4e00-\u9fa5-]+$/.test(t) && /[\u4e00-\u9fa5]/.test(t) && !/^via-/.test(t))),
        ]),
      ].slice(0, 20);
      // 基准向量化（预留路，2026-12-04）：baseDesc+featureTags+alias 组合文本 → embedding，
      // 存 identity.json vector 字段供 match 余弦触发。embed 未注入/失败 → 无向量落库
      // （merge 对 featureTagsReplace 场景作废旧向量，特征与向量永不错配）。
      let baseVector = null;
      if (embed) {
        try {
          const identityText = [baseDesc, mergedTags.join('；'), alias.join('；')].filter(Boolean).join('；');
          if (identityText) {
            const vecs = await embed({ inputs: [identityText] });
            baseVector = Array.isArray(vecs?.[0]) ? vecs[0] : null;
          }
        } catch (error) {
          logger(`[identity] enroll 向量化失败（无向量落库）：${error?.message ?? error}`);
        }
      }
      const reg = this.register({
        platform,
        kind: identityId.startsWith('self_') ? 'self' : 'other',
        identityId,
        alias,
        baseDesc,
        featureTags: mergedTags,
        // 图集重新抽取 = 特征刷新：featureTags 整组替换（防历史噪音标签跨切卡永生）
        // 图集重新抽取 = 特征刷新：featureTags/imgs 整组替换（防历史噪音标签与
        // 失效 source 跨切卡永生）
        featureTagsReplace: true,
        imgsReplace: true,
        voiceRole,
        vector: baseVector,
        imgs: okImgs,
      });
      if (reg.identityId.startsWith('self_')) {
        try { this.activate({ platform, identityId: reg.identityId }); } catch { /* 已激活等 */ }
      }
      return { ok: true, identityId: reg.identityId, images: okImgs.length, withDesc: okImgs.filter((i) => i.desc).length };
    },

    /**
     * 身份比对（双路）：
     * - phash 近邻：hamming ≤ CONFIRM(6) → confirmed（同图/同源）；≤ CANDIDATE(12) → candidate
     * - 标签重叠：目标 desc/tags 与身份的 featureTags+alias 词元重叠计分（弱信号，candidate 线）
     * 返回按置信排序的候选 + best（工具面把证据交给 AI 做最终语义定论）。
     */
    match({ platform, phash, desc = '', tags = [], limit = 5, loose = false, vector = null, all = false } = {}) {
      // loose（2026-12-04 语义判别路）：宽松触发器模式——phash ≤30 / 词元重叠 ≥2 也入
      // matches（verdict='trigger'，仅供 LLM 语义判别消费，不给 AI 标注）。默认严格
      // 模式行为不变（confirmed ≤6 / candidate ≤12 / overlap ≥3）。
      const overlapMin = loose ? 2 : 3;
      const phashMax = loose ? 30 : PHASH_CANDIDATE_DISTANCE;
      const map = loadPlatform(platform);
      const targetHash = typeof phash === 'string' && /^[0-9a-f]{16}$/i.test(phash) ? phash.toLowerCase() : null;
      const targetTokens = new Set([...tokenize(desc), ...tags.map((t) => tokenize(t)).flatMap((s) => [...s])]);
      const targetVector = Array.isArray(vector) && vector.length > 0 && vector.every((n) => Number.isFinite(n)) ? vector : null;
      const matches = [];
      for (const data of map.values()) {
        let verdict = null;
        let distance = null;
        if (targetHash) {
          for (const h of data.phashes ?? []) {
            const d = hamming(targetHash, h);
            if (distance === null || d < distance) distance = d;
          }
          if (distance !== null && distance <= PHASH_CONFIRM_DISTANCE) verdict = 'confirmed';
          else if (distance !== null && distance <= phashMax) verdict = distance <= PHASH_CANDIDATE_DISTANCE ? 'candidate' : 'trigger';
        }
        const identityTokens = new Set([
          ...tokenize(data.baseDesc),
          ...(data.featureTags ?? []).flatMap((t) => [...tokenize(t)]),
          ...(data.alias ?? []).flatMap((a) => [...tokenize(a)]),
        ]);
        let overlap = 0;
        for (const t of targetTokens) if (identityTokens.has(t)) overlap += 1;
        if (!verdict && overlap >= overlapMin) verdict = overlap >= 3 ? 'candidate' : 'trigger';
        // 向量触发路（预留）：desc 向量 vs 基准向量余弦 ≥ 阈值即进语义判别——
        // 词元不重合（「蓝发女孩」vs「蓝色头发」）时仍能召回。维度失配/无向量静默跳过。
        const vectorSim = targetVector && Array.isArray(data.vector) && data.vector.length === targetVector.length
          ? cosine(targetVector, data.vector)
          : null;
        if (!verdict && vectorSim !== null && vectorSim >= VECTOR_TRIGGER_SIM) verdict = 'trigger';
        // all（人物信号兜底）：调用方判定 desc 描写人物/角色时，全部身份都作为
        // 候选进语义判别——召回交给判定层（judge 会否决不像的），不漏判优先。
        if (!verdict && all) verdict = 'trigger';
        if (!verdict) continue;
        matches.push({
          identityId: data.identityId,
          kind: data.kind,
          isSelf: data.kind === 'self',
          verdict,
          distance,
          overlap,
          vectorSim,
          baseDesc: data.baseDesc.slice(0, 400),
          alias: data.alias,
          featureTags: data.featureTags,
        });
      }
      matches.sort((a, b) => {
        const rank = { confirmed: 0, candidate: 1, trigger: 2 };
        if (rank[a.verdict] !== rank[b.verdict]) return rank[a.verdict] - rank[b.verdict];
        if (a.distance !== b.distance) return (a.distance ?? 99) - (b.distance ?? 99);
        return b.overlap - a.overlap || (b.vectorSim ?? 0) - (a.vectorSim ?? 0);
      });
      return { ok: true, matches: matches.slice(0, Math.max(1, limit)), best: matches[0] ?? null };
    },

    /**
     * 语义判别（2026-12-04）：触发器命中的宽松候选交给 LLM 做真正的语义比对
     * （desc vs 基准 baseDesc+featureTags+alias）——词元计数只能当触发器（真图
     * 措辞稍变即掉线、泛词反而撞线误报），判定权在语义模型。judge 回调由装配层
     * 注入（server.mjs）；未装配/失败由调用方容忍回退词元标注。
     */
    async judgeIdentity({ desc = '', tags = [], candidates = [] } = {}) {
      if (!judge) throw new Error('语义判别未装配（检查 server.mjs 的 identity judge 注入）');
      if (!desc || !candidates.length) return { matched: false, confidence: 0, reason: 'no-trigger' };
      return judge({
        desc: String(desc).slice(0, 600),
        tags: tags.map((t) => String(t)).slice(0, 10),
        candidates: candidates.map((c) => ({
          identityId: c.identityId,
          kind: c.kind,
          alias: c.alias ?? [],
          baseDesc: c.baseDesc ?? '',
          featureTags: c.featureTags ?? [],
        })),
      });
    },
    stats() {
      const platforms = {};
      for (const p of loaded) platforms[p] = { identities: cache.get(p).size, self: [...cache.get(p).values()].filter((d) => d.kind === 'self').length };
      return { baseDir, platforms };
    },

    /** 重新扫描磁盘（跨进程改动/人工编辑特征文件后）。 */
    reload() {
      cache.clear();
      loaded.clear();
      return { ok: true };
    },
  };
}
