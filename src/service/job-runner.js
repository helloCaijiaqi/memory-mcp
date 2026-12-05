// job-runner：通用异步作业管理器（长任务「提交 → 轮询确认」逻辑节点）。
// 背景（2026-12-05）：chat_memory_save 内嵌 LLM 提炼（10~30s）撞网关 tool.call
// 8s 超时死循环（日志实证 255 次失败）——长任务统一走作业模式：提交立即返回
// jobId，后台串行执行，调用方经状态查询轮询终态取结果。save 是首个用户；
// 日志采集等后续长任务可复用（result 形状由提交方定义）。
// 纪律：run 闭包不可序列化——服务重启时 queued/running 作业标记为 failed
//（error 明示重启），调用方轮询到 failed 重提交自愈（save 的缓冲保留语义
// 保证消息不丢）；done/failed 记录持久化 + 容量裁剪，供迟到的轮询查询。
import crypto from 'node:crypto';
import fs from 'node:fs';

export function createJobRunner({
  /** 状态持久化文件（如 state/data/jobs.json）；null = 纯内存。 */
  stateFile = null,
  /** 终态（done/failed）记录保留上限，超出裁剪最旧（裁掉的 jobId 查询返回 null=unknown）。 */
  maxFinished = 100,
  logger = () => {},
} = {}) {
  const jobs = new Map();
  const queue = [];
  let running = false;
  let stopped = false;

  function loadPersisted() {
    if (!stateFile) return;
    try {
      const arr = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!Array.isArray(arr)) return;
      for (const job of arr) {
        if (!job?.id || typeof job.state !== 'string') continue;
        if (job.state === 'queued' || job.state === 'running') {
          // 执行上下文（run 闭包）已随上个进程消失：标记 failed 交由调用方重投。
          jobs.set(job.id, {
            ...job,
            state: 'failed',
            error: 'service restarted before completion（作业中断，请重新提交）',
            finishedAt: Date.now(),
          });
        } else {
          jobs.set(job.id, job);
        }
      }
    } catch { /* 首次无文件或坏文件：空表起步 */ }
  }
  loadPersisted();

  function persist() {
    if (!stateFile) return;
    try {
      // 裁剪：终态只保留最近 maxFinished 条（提交方轮询窗口内必可查到）。
      const finished = [...jobs.values()]
        .filter((job) => job.state === 'done' || job.state === 'failed')
        .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      for (const old of finished.slice(0, Math.max(0, finished.length - maxFinished))) jobs.delete(old.id);
      // run 闭包不落盘（不可序列化）。
      const rows = [...jobs.values()].map((job) => {
        const { run: _run, ...rest } = job;
        return rest;
      });
      fs.writeFileSync(stateFile, JSON.stringify(rows));
    } catch (error) {
      logger(`job-runner 持久化失败（不阻塞主路）：${error?.message ?? error}`);
    }
  }

  async function loop() {
    if (running || stopped) return;
    running = true;
    try {
      while (queue.length > 0 && !stopped) {
        const job = queue.shift();
        if (!job || job.state !== 'queued') continue;
        job.state = 'running';
        job.startedAt = Date.now();
        try {
          job.result = await job.run();
          job.state = 'done';
        } catch (error) {
          job.state = 'failed';
          job.error = String(error?.message ?? error);
        }
        job.finishedAt = Date.now();
        logger(`[job] ${job.name} ${job.id} → ${job.state}${job.state === 'failed' ? `：${job.error}` : ''}（${job.finishedAt - job.submittedAt}ms）`);
        persist();
      }
    } finally {
      running = false;
      // 异常退出后若还有积压，重新驱动（voice-synth worker 同款纪律）。
      if (!stopped && queue.length > 0) setTimeout(() => { void loop(); }, 1000);
    }
  }

  return {
    /**
     * 提交作业：run 是 async () => result，内部串行执行（一次跑一个）。
     * 立即返回 { id }（jobId），不等待执行。
     */
    submit(name, run, opts = {}) {
      if (typeof run !== 'function') throw new Error('job-runner.submit 需要 run（async 函数）');
      const id = opts.jobId ?? `job_${crypto.randomBytes(6).toString('hex')}`;
      const job = {
        id,
        name: String(name),
        state: 'queued',
        payload: opts.payload ?? null,
        result: null,
        error: null,
        submittedAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        run,
      };
      jobs.set(id, job);
      queue.push(job);
      persist();
      setTimeout(() => { void loop(); }, 0);
      return { id };
    },

    /**
     * 查询作业状态。返回 { id, name, state, payload, result?, error?, submittedAt, startedAt, finishedAt }
     * 或 null（作业不存在/已被裁剪/服务重启丢——调用方按「丢了要重提交」处理）。
     */
    status(jobId) {
      const job = jobs.get(String(jobId ?? ''));
      if (!job) return null;
      return {
        id: job.id,
        name: job.name,
        state: job.state,
        payload: job.payload,
        result: job.result,
        error: job.error,
        submittedAt: job.submittedAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      };
    },

    stop() { stopped = true; },
  };
}
