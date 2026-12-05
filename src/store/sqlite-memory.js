// memory 集合的 SQL 实现。对外只暴露 store-api.js 约定的那几个动词。
import { normalizeMemoryRow } from './store-api.js';
import { normalizeSessionId } from '../session-id.js';
import { memoryFromRow } from './sqlite-schema.js';
import { ftsPhrase, ftsQueryable, likePattern } from './sqlite-text.js';

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

export function createMemoryCollection({ db, usable, writable, prepare }) {
  function refreshFts(row) {
    prepare('ftsMemDel', 'DELETE FROM memory_fts WHERE id = ?').run(row.id);
    prepare('ftsMemIns', 'INSERT INTO memory_fts(content, id) VALUES (?, ?)').run(row.content, row.id);
  }

  function dropFts(id) {
    prepare('ftsMemDel', 'DELETE FROM memory_fts WHERE id = ?').run(id);
  }

  function get(id) {
    if (!usable()) return null;
    const row = prepare('memGet', 'SELECT * FROM memory WHERE id = ?').get(String(id));
    return memoryFromRow(row);
  }

  function put(row) {
    writable();
    const r = normalizeMemoryRow(row);
    const existing = get(r.id);
    const createdAt = existing?.createdAt ?? r.createdAt;
    prepare(
      'memPut',
      `INSERT INTO memory (id, session_id, platform, tier, kind, subject_id, source_msg_ids, decay_exempt,
                           category, content, extra, importance, base_weight, hits, status,
                           created_at, updated_at, last_touch_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         session_id = excluded.session_id, platform = excluded.platform, tier = excluded.tier,
         kind = excluded.kind, subject_id = excluded.subject_id,
         source_msg_ids = excluded.source_msg_ids, decay_exempt = excluded.decay_exempt,
         category = excluded.category, content = excluded.content, extra = excluded.extra,
         importance = excluded.importance, base_weight = excluded.base_weight, hits = excluded.hits,
         status = excluded.status, updated_at = excluded.updated_at,
         last_touch_at = excluded.last_touch_at, expires_at = excluded.expires_at`,
    ).run(
      r.id,
      r.sessionId,
      r.platform,
      r.tier,
      r.kind,
      r.subjectId,
      JSON.stringify(r.sourceMsgIds ?? []),
      r.decayExempt ? 1 : 0,
      r.category,
      r.content,
      r.extra,
      r.importance,
      r.baseWeight,
      r.hits,
      r.status,
      createdAt,
      r.updatedAt,
      r.lastTouchAt,
      r.expiresAt,
    );
    refreshFts(r);
    return get(r.id);
  }

  function remove(id) {
    writable();
    const changes = prepare('memDel', 'DELETE FROM memory WHERE id = ?').run(String(id)).changes ?? 0;
    dropFts(String(id));
    return changes > 0;
  }

  /**
   * 查询。返回 { rows, strategy }：
   *   strategy='fts5' —— 走了 FTS5 全文检索（按相关度排序）
   *   strategy='like' —— 查询词太短（trigram 下限）或 FTS 异常，降级为 LIKE 子串匹配
   *   strategy='scan' —— 没有查询词，按最近触及排序
   */
  function query(opts = {}) {
    const limit = clampInt(opts.limit, 1, 200, 20);
    if (!usable()) return { rows: [], strategy: 'scan' };

    const where = [];
    const params = [];
    if (opts.sessionId) {
      where.push('m.session_id = ?');
      params.push(normalizeSessionId(opts.sessionId));
    }
    if (opts.platform) {
      where.push('m.platform = ?');
      params.push(String(opts.platform).toLowerCase());
    }
    if (opts.tier) {
      where.push('m.tier = ?');
      params.push(String(opts.tier));
    }
    if (opts.category) {
      where.push('m.category = ?');
      params.push(String(opts.category));
    }
    if (opts.kind) {
      where.push('m.kind = ?');
      params.push(String(opts.kind));
    }
    if (Array.isArray(opts.kindIn) && opts.kindIn.length) {
      where.push(`m.kind IN (${opts.kindIn.map(() => '?').join(', ')})`);
      params.push(...opts.kindIn.map((item) => String(item)));
    }
    if (opts.subjectId) {
      where.push('m.subject_id = ?');
      params.push(String(opts.subjectId));
    }
    if (opts.since != null) {
      where.push('m.created_at >= ?');
      params.push(clampInt(opts.since, 0, Number.MAX_SAFE_INTEGER, 0));
    }
    if (opts.until != null) {
      where.push('m.created_at <= ?');
      params.push(clampInt(opts.until, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
    }
    if (!opts.includeArchived) {
      where.push('m.status = ?');
      params.push(opts.status ?? 'active');
    }
    if (!opts.includeExpired) {
      where.push('(m.expires_at IS NULL OR m.expires_at > ?)');
      params.push(opts.now ?? Date.now());
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const text = String(opts.text ?? '').trim();
    // FTS 主路是否已尝试（策略透传语义：主路 0 行且 LIKE 未救回 → 如实报 fts5）。
    let ftsAttempted = false;

    if (text && ftsQueryable(text)) {
      ftsAttempted = true;
      try {
        const sql = `SELECT m.* FROM memory_fts JOIN memory AS m ON m.id = memory_fts.id
                     WHERE memory_fts.content MATCH ? ${where.length ? `AND ${where.join(' AND ')}` : ''}
                     ORDER BY bm25(memory_fts) LIMIT ?`;
        const rows = db.prepare(sql).all(ftsPhrase(text), ...params, limit);
        // FTS 短语 0 命中落 LIKE 兜底（2026-12-05）：trigram 短语匹配要求整串在内容里
        // 连续出现——整句/长查询（「我晚饭喜欢吃什么」）几乎不可能连续命中，0 行直接
        // 返回会静默丢失 LIKE 可命中的记录（「喜欢吃牛肉面」含子串「喜欢吃」）。
        if (rows.length > 0) return { rows: rows.map(memoryFromRow), strategy: 'fts5' };
      } catch {
        // FTS 语法问题或索引损坏：不能让查询直接失败，落到 LIKE 继续。
      }
    }

    if (text) {
      where.push("m.content LIKE ? ESCAPE '\\'");
      params.push(likePattern(text));
    }
    // 稳定序（order:'stable'）供 head 渲染用：排序键必须与「时间、命中、分数」无关，
    // 否则同一批记忆每轮顺序都不同，拼出来的 head 字节就不同，前缀缓存直接作废。
    // recent 也是确定性序（最新在前），只用于 tail 取「最近 N 条」，取完由渲染层反转成正序。
    const stable = opts.order === 'stable';
    const recent = opts.order === 'recent';
    const orderSql = stable
      ? 'ORDER BY m.kind ASC, m.subject_id ASC, m.created_at ASC, m.id ASC'
      : recent
        ? 'ORDER BY m.created_at DESC, m.id DESC'
        : 'ORDER BY m.last_touch_at DESC';
    const finalSql = `SELECT * FROM memory AS m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                      ${orderSql} LIMIT ?`;
    // 非确定性序时多取候选再按权重精排：衰减是惰性计算的，SQL 里先按最近性粗排、JS 里精排。
    const take = stable || recent ? limit : Math.max(limit * 4, 50);
    const rows = db.prepare(finalSql).all(...params, take).map(memoryFromRow);
    const sorted =
      !stable && !recent && typeof opts.scoreOf === 'function'
        ? rows.sort((a, b) => opts.scoreOf(b) - opts.scoreOf(a))
        : rows;
    // 策略透传（2026-12-05 兜底语义修正）：LIKE 真找到内容才报 like；FTS 主路已走
    // 且 LIKE 未救回时报 fts5（走了索引、无命中）——空表场景不能再把策略污染成 like
    //（recall 层 worstStrategy 取最保守，会连带 memory 命中 fts5 也被压成 like）。
    const strategy = !text ? 'scan' : ftsAttempted && sorted.length === 0 ? 'fts5' : 'like';
    return { rows: sorted.slice(0, limit), strategy };
  }

  /** 到期清理 + 容量淘汰。scoreOf 由上层（遗忘策略）注入，存储层不定义衰减语义。 */
  function prune(opts = {}) {
    if (!usable()) return { expired: 0, evicted: 0 };
    writable();
    const now = opts.now ?? Date.now();

    const expiredIds = db
      .prepare('SELECT id FROM memory WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .all(now)
      .map((row) => row.id);
    for (const id of expiredIds) {
      prepare('memDel', 'DELETE FROM memory WHERE id = ?').run(id);
      dropFts(id);
    }

    let evicted = 0;
    const maxEntries = Number(opts.maxEntries ?? 0);
    if (maxEntries > 0) {
      const scope = [];
      const params = [];
      if (opts.sessionId) {
        scope.push('session_id = ?');
        params.push(normalizeSessionId(opts.sessionId));
      }
      if (opts.tier) {
        scope.push('tier = ?');
        params.push(String(opts.tier));
      }
      const rows = db
        .prepare(
          `SELECT id, base_weight, hits, importance, last_touch_at FROM memory ${scope.length ? `WHERE ${scope.join(' AND ')}` : ''}`,
        )
        .all(...params);
      if (rows.length > maxEntries) {
        const scoreOf = typeof opts.scoreOf === 'function' ? opts.scoreOf : (row) => row.last_touch_at;
        const victims = [...rows].sort((a, b) => scoreOf(a) - scoreOf(b)).slice(0, rows.length - maxEntries);
        for (const row of victims) {
          prepare('memDel', 'DELETE FROM memory WHERE id = ?').run(row.id);
          dropFts(row.id);
          evicted += 1;
        }
      }
    }
    return { expired: expiredIds.length, evicted };
  }

  function count(opts = {}) {
    if (!usable()) return 0;
    const where = [];
    const params = [];
    if (opts.sessionId) {
      where.push('session_id = ?');
      params.push(normalizeSessionId(opts.sessionId));
    }
    if (opts.tier) {
      where.push('tier = ?');
      params.push(String(opts.tier));
    }
    if (opts.kind) {
      where.push('kind = ?');
      params.push(String(opts.kind));
    }
    // 与 query 同语义：过期行读侧不可见（延迟淘汰只推迟物理删除，不改变可见性）。
    if (!opts.includeExpired) {
      where.push('(expires_at IS NULL OR expires_at > ?)');
      params.push(opts.now ?? Date.now());
    }
    if (opts.platform) {
      where.push('platform = ?');
      params.push(String(opts.platform).toLowerCase());
    }
    if (opts.status) {
      where.push('status = ?');
      params.push(String(opts.status));
    }
    const sql = `SELECT COUNT(*) AS n FROM memory ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    return Number(db.prepare(sql).get(...params)?.n ?? 0);
  }

  return { get, put, remove, query, prune, count };
}
