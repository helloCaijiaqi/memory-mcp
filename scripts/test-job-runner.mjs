// job-runner 专项：提交即返回、串行执行、终态轮询、失败语义、持久化恢复、容量裁剪。
// 全部离线（run 用假 async 函数）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createJobRunner } from '../src/service/job-runner.js';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-mcp-jobs-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, { timeoutMs = 3000, stepMs = 20 } = {}) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    const out = await fn();
    if (out) return out;
    await sleep(stepMs);
  }
  assert.fail('轮询超时：条件未达成');
}

test('job：提交立即返回 jobId，后台执行到 done 并带回 result', async () => {
  const runner = createJobRunner({ logger: () => {} });
  const { id } = runner.submit('demo', async () => ({ count: 42 }));
  assert.match(id, /^job_[0-9a-f]{12}$/);
  assert.equal(runner.status(id).state, 'queued');
  const job = await until(() => {
    const s = runner.status(id);
    return s.state === 'done' ? s : null;
  });
  assert.deepEqual(job.result, { count: 42 });
  assert.ok(job.startedAt >= job.submittedAt && job.finishedAt >= job.startedAt);
});

test('job：run 抛错 → failed + error；作业串行不并发', async () => {
  const runner = createJobRunner({ logger: () => {} });
  const order = [];
  const gate = new Promise((r) => setTimeout(r, 150));
  const a = runner.submit('slow', async () => { order.push('a-start'); await gate; order.push('a-end'); return 'A'; });
  const b = runner.submit('fast', async () => { order.push('b-start'); return 'B'; });
  // fast 不应在 slow 完成前开始（串行队列）。
  assert.equal(runner.status(a.id).state !== 'done' ? runner.status(b.id).state : 'done', 'queued');
  const fa = await until(() => runner.status(a.id).state === 'done' ? runner.status(a.id) : null);
  assert.equal(fa.result, 'A');
  const fb = await until(() => runner.status(b.id).state === 'done' ? runner.status(b.id) : null);
  assert.equal(fb.result, 'B');
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start']);

  const bad = runner.submit('boom', async () => { throw new Error('炸了'); });
  const s = await until(() => runner.status(bad.id).state === 'failed' ? runner.status(bad.id) : null);
  assert.equal(s.error, '炸了');
  assert.equal(s.result, null);
});

test('job：持久化——重启恢复（queued/running → failed）+ 终态记录可查 + 裁剪', async () => {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'persist-'));
  const stateFile = path.join(dir, 'jobs.json');
  // 实例 1：先提交快任务（done/failed 终态落盘），再提交慢任务（挂起在 running）——
  // 串行队列：hang 必须最后提交，否则会占住 loop 让后面的任务永远 queued。
  const runner1 = createJobRunner({ stateFile, maxFinished: 2, logger: () => {} });
  const ok1 = runner1.submit('ok', async () => 'v1');
  const bad1 = runner1.submit('bad', async () => { throw new Error('x'); });
  const hang = runner1.submit('hang', () => new Promise(() => {})); // 永不完成
  await until(() => runner1.status(ok1.id).state === 'done' ? true : null);
  await until(() => runner1.status(bad1.id).state === 'failed' ? true : null);
  await until(() => (runner1.status(hang.id).state === 'running') ? true : null);
  runner1.stop();
  // 实例 2（模拟重启）：同 stateFile——hang 变 failed（重启中断），终态记录保留
  const runner2 = createJobRunner({ stateFile, maxFinished: 2, logger: () => {} });
  const recovered = runner2.status(hang.id);
  assert.equal(recovered.state, 'failed', '重启后 queued/running 标记 failed');
  assert.match(recovered.error, /restarted/);
  assert.equal(runner2.status(ok1.id).result, 'v1', 'done 记录跨重启可查');
  assert.equal(runner2.status(bad1.id).state, 'failed');
  // 裁剪：maxFinished=2 → 再提交 3 个终态作业，最早的 done 记录被裁掉（unknown）
  for (let i = 0; i < 3; i++) runner2.submit(`c${i}`, async () => i);
  await until(() => {
    const s = runner2.status;
    return ['c0', 'c1', 'c2'].map((n) => '').length === 3
      && JSON.parse(fs.readFileSync(stateFile, 'utf8')).filter((j) => j.state === 'done' || j.state === 'failed').length <= 2 ? true : null;
  }, { timeoutMs: 3000 });
  // ok1 的 done 记录应已被裁剪出保留窗口（终态只留最近 2 条）
  const rows = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const fin = rows.filter((j) => j.state === 'done' || j.state === 'failed');
  assert.ok(fin.length <= 2, `终态裁剪到 ≤2，got ${fin.length}`);
  assert.ok(!fin.some((j) => j.id === ok1.id), '最早的 ok1 被裁掉');
});

test('job：unknown——不存在的 jobId 返回 null；提交缺 run 抛错', () => {
  const runner = createJobRunner({ logger: () => {} });
  assert.equal(runner.status('job_nope'), null);
  assert.equal(runner.status(''), null);
  assert.throws(() => runner.submit('no-run', 'not-a-function'), /run/);
});
