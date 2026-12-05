// 仅回环的 HTTP 接口：给平台桥接（qq-bridge 等）调用。
//
// 为什么除了 stdio 还要这个：DSH 是 MCP 客户端，走 stdio 天然合适；
// 但平台桥接是普通 Node 进程，为它再接一套 MCP client 要引入客户端 + 进程管理 + 重连，
// 成本高于收益。于是同一层 service 同时挂两种入口，业务实现不重复。
//
// 安全边界（与 qq-bridge 控制台 127.0.0.1:7187 同一级别）：
//   - 只监听 127.0.0.1
//   - 非回环来源直接 403（防止被端口转发暴露到局域网）
//   - 除 /api/health 外都要带本地令牌
import http from 'node:http';
import fs from 'node:fs';
// 别名 nodePath：server handler 里有局部 `const path = url.pathname`（既有命名，
// 改动面大），模块级 path 必须避开这个名字——否则 serveStatic 拿到的是字符串。
import nodePath from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';


// 健康检查要报版本号：直接读包自身的 package.json，避免再维护一份常量。
const PKG_VERSION = createRequire(import.meta.url)('../package.json').version ?? '0.0.0';
// 角色卡管理页静态资源（2026-12-04 rolecard-mcp 并入 memory）。
const PUBLIC_DIR = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../public');

const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
// 与 executor 表 admin_write 同口径：管理页写路径校验不丢。
const ROLE_NAME_RE = /^[\w\u4e00-\u9fa5-]{1,64}$/;
const MAX_ROLE_CHARS = 200_000;
const MIME_BY_EXT = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
]);

/**
 * 错误 → (状态码, 错误码)。
 *
 * 原则：状态码告诉调用方「能不能重试」，错误码告诉调用方「该修什么」。
 * 只读库重试也没用（503），参数错要改调用（400），其余一律 400 —— 保持与既有桥接的兼容，
 * 桥接只看 res.ok，加字段不会让老客户端误判。
 */
function classify(error) {
  switch (error?.name) {
    case 'StoreReadOnlyError':
      return { status: 503, code: 'store_read_only' };
    case 'StoreUnavailableError':
      return { status: 503, code: 'store_unavailable' };
    case 'RelationScopeError':
      return { status: 400, code: 'relation_scope_disabled' };
    case 'UnknownPlatformError':
      return { status: 400, code: 'unknown_platform' };
    case 'TypeError':
      return { status: 400, code: 'invalid_argument' };
    default:
      return { status: 400, code: 'bad_request' };
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大（上限 1MB）');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/** /v1 端点专用：返回原始 body 文本（HMAC 签名必须对原始字节算，不能对重序列化对象算）。 */
async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大（上限 1MB）');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 静态文件读出并写回（管理页资源）；文件不存在返回 false 由调用方 404。 */
function serveStatic(res, file) {
  try {
    const body = fs.readFileSync(file);
    res.writeHead(200, {
      'content-type': MIME_BY_EXT.get(nodePath.extname(file)) ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

export function createHttpApi({
  memory,
  slang,
  // 多媒体记忆层（2026-11-24）：mediaService + analyzer（未传 = 端点组缺席）。
  media,
  mediaAnalyzer,
  relation,
  raw,
  recall,
  profile,
  guard,
  info,
  identity,
  // 角色卡模块（2026-12-04 rolecard-mcp 并入 memory）：操作员面 + /admin 管理页。
  roleService,
  // 异步作业查询面（2026-12-05 job-runner）：GET /admin/api/jobs[/id]。
  jobs = null,
  token,
  // 网关 V2 接入面（createGatewayV1 产物）：/v1/tools/call（tool.call 唯一信封）。
  // 未传 = 端点不存在（404），桥接与 DSH 的既有路径不受影响。
  gateway,
  host = '127.0.0.1',
  port = 7181,
  // 分层注入（head/tail、原始层、关系、召回）的灰度开关。关闭时这些路由**不注册**：
  // 桥接拿到 404 就知道「这套还没上线」，会回落旧接口，而不是收到空结果以为「记忆是空的」。
  layersV2 = true,
  logger,
} = {}) {
  const log = logger ?? (() => {});
  const startedAt = Date.now();
  // Host 校验拒绝日志节流（rebinding 探测往往高频轮询，10s 一条保留取证线索）。
  let lastHostWarnAt = 0;
  // 未装配的服务在路由里显式报错：静默 404 会让人以为「这条路由不存在」，排查会跑错方向。
  const need = (name, service) => {
    if (!service) throw new Error(`${name} 服务未装配（检查 server.mjs 的装配）`);
    return service;
  };
  // 旧接口（G1 行为）：无论灰度开关如何都在 —— 桥接的熔断回落依赖它们。
  const routes = new Map([
    ['/api/memory/append', (args) => memory.append(args)],
    ['/api/memory/query', (args) => memory.query(args)],
    ['/api/memory/touch', (args) => memory.touch(args)],
    ['/api/memory/forget', (args) => memory.forget(args)],
    ['/api/memory/restore', (args) => memory.restore(args)],
    ['/api/memory/consolidate', (args) => memory.consolidate(args)],
    ['/api/slang/discover', (args) => slang.discover(args)],
    ['/api/slang/submit', (args) => slang.submit(args)],
    ['/api/slang/query', (args) => slang.query(args)],
    ['/api/slang/confirm', (args) => slang.confirm(args)],
    ['/api/slang/reject', (args) => slang.reject(args)],
    ['/api/slang/explain', (args) => slang.explain(args)],
    ['/api/slang/remove', (args) => slang.remove(args)],

    // 多媒体记忆层：登记/检索/回写/统计（media 缺席时整组不注册）。
    ...(media ? [
      ['/api/media/record', (args) => media.ensureAssets(args)],
      ['/api/media/sync-cognition', (args) => media.upsertCognition(args)],
      ['/api/media/get', (args) => media.get(args.id)],
      ['/api/media/search', (args) => media.search(args)],
      ['/api/media/update-desc', (args) => media.updateDesc(args.id, args)],
      ['/api/media/mark-used', (args) => media.markUsed(args.id)],
      ['/api/media/analyze', () => (mediaAnalyzer ? mediaAnalyzer.analyzeBatch() : { skipped: true })],
      ['/api/media/stats', () => (mediaAnalyzer ? mediaAnalyzer.stats() : { enabled: false })],
  // 表情库三级检索（2026-11-26）：{text} 或 {imageBase64, mime}——带图走 pHash 感知匹配
  // （贴纸尺寸图 base64 约 0.4MB，1MB body 上限内）；纯检索不消耗识图配额。
  ['/api/sticker/find', (args) => media.stickerFind(args)],
    ] : []),
    // 身份特征层（2026-12-03）：特征文件 CRUD/激活/比对/图集 enroll（identity 缺席时整组不注册）。
    // register 幂等合并；self 身份 protected 恒真、remove 拒删（E_PROTECTED）。
    ...(identity ? [
      ['/api/identity/register', (args) => identity.register(args)],
      ['/api/identity/activate', (args) => identity.activate(args)],
      ['/api/identity/current', (args) => identity.currentIdentity(args.platform)],
      ['/api/identity/list', (args) => identity.list(args.platform, args)],
      ['/api/identity/get', (args) => identity.get(args.platform, args.identityId)],
      ['/api/identity/match', (args) => identity.match(args)],
      ['/api/identity/remove', (args) => identity.remove(args.platform, args.identityId)],
      ['/api/identity/add-phashes', (args) => identity.addPhashes(args.platform, args.identityId, args.phashes)],
      ['/api/identity/enroll-folder', (args) => identity.enrollFromFolder(args)],
      ['/api/identity/stats', () => identity.stats()],
    ] : []),
    ['/api/blocks/render', (args) => {
      const memoryBlocks = memory.render({ sessionId: args.sessionId, maxChars: args.maxChars }).blocks;
      const slangBlocks = slang.render({ maxChars: args.slangMaxChars, includeCandidates: false }).blocks;
      return { blocks: [...memoryBlocks, ...slangBlocks] };
    }],
    ['/api/stats', () => ({ memory: memory.stats(), slang: slang.stats(), ...(info ?? {}) })],

    // 角色卡操作员面（2026-12-04 rolecard-mcp 并入 memory）。原 /api/blocks/render
    // 与 /api/stats 语义已被 memory 占用，人格渲染走 /api/role/render 新路径。
    // setCurrent/clearCurrent 是状态变更：POST-only（防 GET 预取/浏览器 link 触发写）。
    ...(roleService ? [
      ['/api/roles', () => ({ roles: roleService.list(), current: roleService.current() })],
      ['/api/role/get', (args) => roleService.get(args)],
      ['/api/role/current', { post: true, handler: (args) => roleService.setCurrent(args) }],
      ['/api/role/clear', { post: true, handler: () => roleService.clearCurrent() }],
      ['/api/role/sections', (args) => ({ sections: roleService.sections(args) })],
      ['/api/role/render', (args) => roleService.render(args)],
    ] : []),
  ]);

  // 分层注入（V2）的接口：`MEMORY_LAYERS_V2=0` 时整组不注册。
  const v2Routes = new Map([
    ['/api/memory/ingest', (args) => memory.ingest(args)],
    ['/api/memory/record', (args) => memory.record(args)],
    // 主动召回：默认只查本平台，跨平台要看 MEMORY_MCP_RECALL_CROSS_PLATFORM。
    ['/api/recall', (args) => need('recall', recall).recall(args)],
    // 分段注入：head 在断点之间字节稳定（可复用前缀缓存），tail 每轮新拼。
    ['/api/context/head', (args) => memory.renderHead(args)],
    ['/api/context/tail', (args) => memory.renderTail(args)],
    ['/api/context/compose', (args) => memory.compose(args)],
    ['/api/context/invalidate', (args) => memory.invalidateHead(args)],
    ['/api/relation/upsert', (args) => need('relation', relation).upsert(args)],
    ['/api/relation/get', (args) => need('relation', relation).get(args)],
    ['/api/relation/list', (args) => need('relation', relation).list(args)],
    ['/api/relation/history', (args) => need('relation', relation).history(args)],
    ['/api/relation/forget', (args) => need('relation', relation).forget(args)],
    // relation 自动运维的人工确认面 + 每日体检（守卫只读、accept 才落库）。
    ['/api/relation/pending', (args) => need('guard', guard).listPending(args)],
    ['/api/relation/accept', (args) => need('guard', guard).accept(args)],
    ['/api/relation/reject', (args) => need('guard', guard).reject(args)],
    ['/api/relation/audit', (args) => need('guard', guard).audit(args)],
    // 人物画像：merge（摘要口径，未提及保留）/ replace（运维整份覆盖）/ 版本链 / 回滚 / 被遗忘权。
    ['/api/profile/get', (args) => need('profile', profile).get(args.sessionId, args.subjectId)],
    ['/api/profile/list', (args) => need('profile', profile).list(args.sessionId)],
    ['/api/profile/history', (args) => need('profile', profile).history(args.sessionId, args.subjectId, args)],
    ['/api/profile/merge', (args) => need('profile', profile).merge(args)],
    ['/api/profile/replace', (args) => need('profile', profile).replace(args)],
    ['/api/profile/rollback', (args) => need('profile', profile).rollback(args)],
    ['/api/profile/forget', (args) => need('profile', profile).forget(args)],
    ['/api/raw/archive', (args) => need('raw', raw).archive(args)],
    ['/api/raw/purge', (args) => need('raw', raw).purge(args)],
    ['/api/raw/backlog', (args) => need('raw', raw).backlog(args)],
    ['/api/raw/archives', (args) => need('raw', raw).listArchives(args)],
  ]);
  if (layersV2) {
    for (const [path, handler] of v2Routes) routes.set(path, handler);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const remote = req.socket?.remoteAddress ?? '';
      if (!LOOPBACK.has(remote)) {
        json(res, 403, { error: '仅允许本机回环访问' });
        return;
      }
      // DNS rebinding 防护（2026-12-04 随角色卡管理页并入补齐，rolecard 同款）：
      // 回环检查挡不住浏览器侧 rebind——域名先解析到外部 IP 再 rebind 到 127.0.0.1，
      // remoteAddress 仍是回环但 Host 是攻击者域名，免认证的 /v1/bootstrap（吐 secret）
      // 与 /admin/api/*（读写角色卡）会被远程读取。回环请求必须校验 Host 是本机名。
      const reqHost = req.headers.host ?? '';
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(reqHost)) {
        if (Date.now() - lastHostWarnAt > 10_000) {
          lastHostWarnAt = Date.now();
          log(`[memory-mcp] Host 校验拒绝（疑似 DNS rebinding）：remote=${remote} host=${reqHost}`);
        }
        json(res, 403, { error: '仅允许本机回环访问' });
        return;
      }
      // CSRF 防护（2026-12-05 审计 P2-4）：写方法且请求来自浏览器时校验同源——
      // 浏览器跨站 fetch（no-prefetch 简单请求）必带 Origin/Sec-Fetch-Site，而
      // 网关 HMAC 调用/脚本 curl 不带这些头 → 放行，零破坏。挡住免 token 的
      // /admin/api POST/PUT（enroll-identity/reanalyze/角色卡）被恶意网页触发。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite != null && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          json(res, 403, { error: '跨站写请求被拒绝' });
          return;
        }
        const origin = req.headers.origin;
        if (origin != null && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)) {
          json(res, 403, { error: '跨站写请求被拒绝' });
          return;
        }
      }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      // /v1/bootstrap（2026-11-29）：免认证连接自描述（memory-preset DSH 插件用）——
      // 必须在验签/令牌分支之前（调用方拿 secret 前无法签名）；回环守卫已在上层。
      if (gateway && path === '/v1/bootstrap') {
        if (req.method !== 'GET') {
          json(res, 405, { error: `不支持的方法：${req.method}` });
          return;
        }
        const { status, body } = await gateway.bootstrap();
        json(res, status, body);
        return;
      }
      // 网关 V2 端点：验签要原始 body，所以先于通用 readBody 分支（不走 x-mcp-token 通道）。
      // /v1/tools（GET 只读清单，空 body 签名）与 /v1/tools/call（POST 调用信封）共用验签通道。
      if (gateway && (path === '/v1/tools/call' || path === '/v1/tools')) {
        if (req.method !== (path === '/v1/tools' ? 'GET' : 'POST')) {
          json(res, 405, { error: `不支持的方法：${req.method}` });
          return;
        }
        const rawBody = await readRawBody(req);
        const { status, body } = await gateway.handle({ path, headers: req.headers, rawBody });
        json(res, status, body);
        return;
      }
      if (path === '/api/health') {
        // 部署验收用的最小事实集：版本、pid、端口、成活时长、存储后端与降级状态。
        // 不含业务内容，所以免令牌；降级信息必须在这里可见，否则「悄悄用 JSON 兜底」没人发现。
        json(res, 200, {
          ok: true,
          service: 'memory-mcp',
          version: PKG_VERSION,
          pid: process.pid,
          port: server.address()?.port ?? port,
          uptimeMs: Date.now() - startedAt,
          store: info ?? {},
          // 灰度开关必须可见：否则「新接口 404」会被当成代码坏了去查。
          layersV2: Boolean(layersV2),
          stats: memory.stats(),
        });
        return;
      }
      // ── 角色卡管理面（2026-12-04 rolecard-mcp 并入 memory）──────────────────
      // 信任模型与 /v1/bootstrap 同级：全局回环 + Host 校验（上面）+ 单用户主机
      // 本地可信——角色卡文件本就落盘可改，token 不额外挡本机管理页。
      //   GET  /admin            → 单页 UI
      //   GET  /admin/admin.js   → UI 逻辑
      //   GET  /admin/admin.css  → UI 样式
      //   GET  /admin/api/roles      → { roles, current }
      //   GET  /admin/api/roles/:name → role.get
      //   PUT  /admin/api/roles/:name → writeRole（name 正则 + content ≤200k）
      if (path === '/admin' || path === '/admin/') {
        if (serveStatic(res, nodePath.join(PUBLIC_DIR, 'admin', 'index.html'))) return;
        json(res, 404, { error: '管理页未找到' });
        return;
      }
      if (path === '/admin/admin.js' && req.method === 'GET') {
        if (serveStatic(res, nodePath.join(PUBLIC_DIR, 'admin', 'admin.js'))) return;
        json(res, 404, { error: 'admin.js 未找到' });
        return;
      }
      if (path === '/admin/admin.css' && req.method === 'GET') {
        if (serveStatic(res, nodePath.join(PUBLIC_DIR, 'admin', 'admin.css'))) return;
        json(res, 404, { error: 'admin.css 未找到' });
        return;
      }
      // 提炼身份（2026-12-04 管理页入口）：编排下沉 role-service.enrollIdentity——
      // 这里只做 HTTP 面（方法校验/参数校验/错误映射），业务组装零复制。
      const enrollMatch = roleService ? /^\/admin\/api\/roles\/([^/]+)\/enroll-identity$/.exec(path) : null;
      if (enrollMatch) {
        if (req.method !== 'POST') {
          json(res, 405, { error: `不支持的方法：${req.method}（用 POST）` });
          return;
        }
        const roleName = decodeURIComponent(enrollMatch[1]);
        if (!ROLE_NAME_RE.test(roleName)) {
          json(res, 400, { error: '角色名非法' });
          return;
        }
        try {
          const result = await roleService.enrollIdentity({ name: roleName });
          json(res, 200, { ok: true, ...result });
        } catch (error) {
          json(res, 400, { error: `提炼失败：${error?.message ?? error}` });
        }
        return;
      }
      // 异步作业查询面（2026-12-05 job-runner）：save 等长任务的「提交→轮询确认」
      // 节点运维入口。GET /admin/api/jobs（最近终态+在跑清单形状）/GET /admin/api/jobs/:id。
      const jobsMatch = jobs ? /^\/admin\/api\/jobs(?:\/(job_[0-9a-f]+))?$/.exec(path) : null;
      if (jobsMatch) {
        if (req.method !== 'GET') {
          json(res, 405, { error: `不支持的方法：${req.method}（用 GET）` });
          return;
        }
        if (jobsMatch[1]) {
          const job = jobs.status(jobsMatch[1]);
          if (!job) json(res, 404, { ok: false, unknown: true, jobId: jobsMatch[1], note: '作业不存在/已裁剪/重启丢失' });
          else {
            // admin 面免 token（审计 P2-3）：name 含 sessionKey、payload 是 { sessionKey,
            // count, partial }——响应剥掉会话标识，只留计数形状。网关面 chat_job_status
            // 经 HMAC 鉴权不在此列，保持原样。
            const { name, payload, ...rest } = job;
            const jobType = String(name ?? '').split(':')[0] || 'job';
            const safePayload = payload == null ? undefined : { ...payload, sessionKey: undefined };
            json(res, 200, { ok: true, ...rest, name: jobType, payload: safePayload });
          }
          return;
        }
        json(res, 200, { ok: true, note: 'GET /admin/api/jobs/:id 查单个作业（jobId 由 chat_memory_save async 提交返回）；单作业查询面，列表面待作业量上来再定' });
        return;
      }
      // 误识别重析（2026-12-05）：对指定媒体强制重跑识图——可选 source=llm 走主模型
      // 高质量源（cloudflare 通道有幻觉：误识别画面元素 + 无 tags 产出），默认走常规
      // 降级链。analyzeOne 无 ready 门控（重析覆写 desc/tags + 重跑身份比对）。
      // 长操作 race 3s 先回执，分析继续跑完写库（与 gateway 超时降级同纪律）。
      const reanalyzeMatch = mediaAnalyzer && media ? /^\/admin\/api\/media\/(ma_[0-9a-f]{12})\/reanalyze$/.exec(path) : null;
      if (reanalyzeMatch) {
        if (req.method !== 'POST') {
          json(res, 405, { error: `不支持的方法：${req.method}（用 POST）` });
          return;
        }
        const mediaId = reanalyzeMatch[1];
        const body = await readBody(req);
        const source = body?.source ? String(body.source) : '';
        if (source && !['saucenao', 'cloudflare', 'huggingFace', 'llm'].includes(source)) {
          json(res, 400, { error: 'source 仅支持 saucenao / cloudflare / huggingFace / llm' });
          return;
        }
        const asset = media.get(mediaId);
        if (!asset) {
          json(res, 404, { error: `媒体不存在：${mediaId}` });
          return;
        }
        let settled = false;
        const timer = setTimeout(() => {
          settled = true;
          json(res, 202, { ok: true, mediaId, async: true, note: '重析已在后台进行，完成后写库（desc/tags/身份标注）' });
        }, 3000);
        try {
          const result = await mediaAnalyzer.analyzeOne(asset, source ? { visionSource: source } : {});
          clearTimeout(timer);
          if (!settled) json(res, 200, { ok: true, ...result });
        } catch (error) {
          clearTimeout(timer);
          if (!settled) json(res, 400, { error: `重析失败：${error?.message ?? error}` });
        }
        return;
      }
      const rolesMatch = roleService ? /^\/admin\/api\/roles(?:\/([^/]+))?$/.exec(path) : null;
      if (rolesMatch) {
        const roleName = rolesMatch[1] ? decodeURIComponent(rolesMatch[1]) : null;
        if (req.method === 'GET' && !roleName) {
          json(res, 200, { ok: true, roles: roleService.list(), current: roleService.current() });
          return;
        }
        if (roleName && !ROLE_NAME_RE.test(roleName)) {
          json(res, 400, { error: '角色名非法' });
          return;
        }
        if (req.method === 'GET' && roleName) {
          const detail = roleService.get({ name: roleName });
          if (!detail) json(res, 404, { error: `角色不存在：${roleName}` });
          else json(res, 200, { ok: true, ...detail });
          return;
        }
        if (req.method === 'PUT' && roleName) {
          const body = await readBody(req);
          const content = body?.content;
          if (typeof content !== 'string' || !content.trim() || content.length > MAX_ROLE_CHARS) {
            json(res, 400, { error: 'content 非空且 ≤200000 字符' });
            return;
          }
          json(res, 200, { ok: true, ...roleService.writeRole({ name: roleName, content }) });
          return;
        }
        json(res, 405, { error: `不支持的方法：${req.method}` });
        return;
      }
      if (token && req.headers['x-mcp-token'] !== token && req.headers.authorization !== `Bearer ${token}`) {
        json(res, 401, { error: '缺少或错误的本地令牌' });
        return;
      }
      const entry = routes.get(path);
      if (!entry) {
        json(res, 404, { error: `未知路由：${path}` });
        return;
      }
      if (req.method !== 'POST' && req.method !== 'GET') {
        json(res, 405, { error: `不支持的方法：${req.method}` });
        return;
      }
      // post-only 路由（2026-12-04 随角色卡操作员面引入）：状态变更（setCurrent/
      // clearCurrent）不允许 GET 触发——浏览器 link 预取/img 加载会意外触发写。
      const endpoint = typeof entry === 'function' ? { handler: entry } : entry;
      if (endpoint.post && req.method !== 'POST') {
        json(res, 405, { error: '该端点仅支持 POST（状态变更不可用 GET 触发）' });
        return;
      }
      const args = req.method === 'POST' ? await readBody(req) : Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams);
      json(res, 200, await endpoint.handler(args));
    } catch (error) {
      // 失败必须说清楚：桥接要靠这个错误决定降级还是报错给 AI，不能返回假成功。
      const { status, code } = classify(error);
      log(`[memory-mcp] HTTP 处理失败（${code}）：${error?.message ?? error}`);
      json(res, status, { error: String(error?.message ?? error), code });
    }
  });

  const api = {
    port,
    host,
    address: null,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        // 端口传 0 时由系统分配，真实端口只能从 address() 拿（测试要用）。
        server.listen(port, host, () => {
          api.address = server.address();
          resolve(api.address);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return api;
}
