import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseJson } from '../src/repo';
import {
  CHAIN_A,
  CHAIN_B,
  NO_A,
  NO_B,
  deltaName,
  fullName,
  gz,
  harness,
  priceXml,
  publishChain,
  storesXml as storesXmlFor,
} from './fakes';

const statusesByStore = (h: ReturnType<typeof harness>, runId: number) =>
  Object.fromEntries(h.repo.tasksForRun(runId).map((t) => [`${t.chain_id}/${t.store_code}`, t.status]));

test('full run: every branch of every chain is written, one transaction per branch', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002', '003']);
  publishChain(h, CHAIN_B, NO_B, ['010', '011']);

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  const run = h.repo.getRun(runId)!;
  assert.equal(run.status, 'succeeded');
  assert.equal(h.target.fullWrites.length, 5);
  assert.deepEqual(h.repo.taskCounts({ runId }).succeeded, 5);
  // Each branch went through the full step sequence.
  const task = h.repo.tasksForRun(runId)[0];
  assert.deepEqual(
    h.repo.stepsForTask(task.id).map((s) => `${s.name}:${s.status}`),
    ['head-check:succeeded', 'download:succeeded', 'decompress:succeeded', 'parse:succeeded', 'validate:succeeded', 'write-db:succeeded', 'finalize:succeeded'],
  );
  // Chain-level steps, and the names recomputed once per chain at the end.
  const chainA = h.repo.chainJobsForRun(runId).find((j) => j.chain_id === 'chain_a')!;
  assert.deepEqual(
    h.repo.chainSteps(chainA.id).map((s) => s.name),
    ['login', 'stores-file', 'list-files', 'recompute-names'],
  );
  assert.equal(h.target.recomputed.length, 2);
  assert.equal(h.repo.touchedProducts(chainA.id).length, 0, 'cleared after the recompute');
  assert.equal(h.target.orphanCleanups, 1, 'products no store sells are deleted once, after the run');
  // Raw files kept for replay.
  assert.equal(h.repo.rawFilesForTask(task.id).length, 1);
  assert.deepEqual(h.finished, [runId]);
});

test('a corrupt branch file fails only that branch; the run ends partial', async () => {
  const h = harness();
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002', '003']);
  publishChain(h, CHAIN_B, NO_B, ['010']);
  h.portal.addFile(CHAIN_A.username, files['002'], Buffer.from('<html>error page</html>'));

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  assert.equal(h.repo.getRun(runId)!.status, 'partial');
  assert.deepEqual(statusesByStore(h, runId), {
    'chain_a/001': 'succeeded',
    'chain_a/002': 'failed',
    'chain_a/003': 'succeeded',
    'chain_b/010': 'succeeded',
  });
  const failed = h.repo.tasksForRun(runId).find((t) => t.status === 'failed')!;
  assert.equal(failed.error_stage, 'decompress');
  assert.equal(failed.error_kind, 'permanent');
  assert.equal(failed.attempts, 1, 'a permanent error is not retried');
  const jobs = Object.fromEntries(h.repo.chainJobsForRun(runId).map((j) => [j.chain_id, j.status]));
  assert.deepEqual(jobs, { chain_a: 'partial', chain_b: 'succeeded' });
});

test('a transient download error is retried with backoff and succeeds', async () => {
  const h = harness();
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  h.portal.fault(files['001'], { kind: 'transient', times: 2 });

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  const task = h.repo.tasksForRun(runId).find((t) => t.store_code === '001')!;
  assert.equal(task.status, 'succeeded');
  assert.equal(task.attempts, 3);
  const downloads = h.repo.stepsForTask(task.id).filter((s) => s.name === 'download');
  assert.deepEqual(downloads.map((s) => s.status), ['failed', 'failed', 'succeeded']);
});

test('a transient error that never clears fails the branch after max attempts', async () => {
  const h = harness();
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  h.portal.fault(files['001'], { kind: 'http', status: 503, times: 99 });

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  const task = h.repo.tasksForRun(runId).find((t) => t.store_code === '001')!;
  assert.equal(task.status, 'failed');
  assert.equal(task.attempts, h.config.maxAttempts);
  assert.equal(task.error_kind, 'transient');
  assert.equal(h.repo.getRun(runId)!.status, 'partial');
});

test('a failing login fails only that chain', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001']);
  publishChain(h, CHAIN_B, NO_B, ['010']);
  h.portal.loginFailures.set(CHAIN_A.username, 99);

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  const jobs = Object.fromEntries(h.repo.chainJobsForRun(runId).map((j) => [j.chain_id, j]));
  assert.equal(jobs.chain_a.status, 'failed');
  assert.equal(jobs.chain_a.error_stage, 'login');
  assert.equal(jobs.chain_b.status, 'succeeded');
  assert.equal(h.repo.getRun(runId)!.status, 'partial');
});

test('every chain failing makes the run failed', async () => {
  const h = harness();
  h.portal.loginFailures.set(CHAIN_A.username, 99);
  h.portal.loginFailures.set(CHAIN_B.username, 99);
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'failed');
});

test('an unchanged branch (same HEAD signature) is skipped without a download', async () => {
  const h = harness();
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  // 002 republishes under the same name with a new signature.
  h.portal.meta.set(files['002'], { size: '1', modified: 'later' });
  const downloadsBefore = h.portal.calls.download;
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  // 001: same signature, skipped before downloading. 002: new signature, so
  // it's downloaded, but its items are the same, so the write is skipped too.
  assert.deepEqual(statusesByStore(h, runId), { 'chain_a/001': 'skipped', 'chain_a/002': 'skipped' });
  const reasons = Object.fromEntries(h.repo.tasksForRun(runId).map((t) => [t.store_code, t.skip_reason]));
  assert.match(reasons['001'] ?? '', /same HEAD signature/);
  assert.match(reasons['002'] ?? '', /unchanged content/);
  // One branch file + the Stores file.
  assert.equal(h.portal.calls.download - downloadsBefore, 2);
  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
});

test('an expired session mid-run logs in again and retries the step', async () => {
  const h = harness();
  const files = publishChain(h, CHAIN_A, NO_A, ['001']);
  h.portal.fault(files['001'], { kind: 'session', times: 1 });

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  const task = h.repo.tasksForRun(runId)[0];
  assert.equal(task.status, 'succeeded');
  assert.equal(task.attempts, 1, 'a re-login does not cost an attempt');
  assert.equal(h.portal.calls.login, 2);
  const job = h.repo.chainJobsForRun(runId)[0];
  assert.equal(h.repo.chainSteps(job.id).filter((s) => s.name === 'login').length, 2);
});

test('a hung step times out, frees its slot, and the branch fails', async () => {
  const h = harness({ config: { maxAttempts: 1 } });
  h.config.timeoutsMs.download = 50;
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  h.portal.fault(files['001'], { kind: 'hang', times: 99 });

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  const t = Object.fromEntries(h.repo.tasksForRun(runId).map((x) => [x.store_code, x]));
  assert.equal(t['001'].status, 'failed');
  assert.match(t['001'].error!, /timed out/);
  assert.equal(t['001'].error_stage, 'download');
  assert.equal(t['002'].status, 'succeeded');
});

test('the circuit breaker stops a chain whose branches keep failing, other chains continue', async () => {
  const h = harness({ config: { maxAttempts: 1, branchConcurrency: 1 } });
  const stores = ['001', '002', '003', '004', '005', '006', '007', '008'];
  const files = publishChain(h, CHAIN_A, NO_A, stores);
  for (const s of stores) h.portal.fault(files[s], { kind: 'http', status: 404, times: 99 });
  publishChain(h, CHAIN_B, NO_B, ['010']);

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  const jobs = Object.fromEntries(h.repo.chainJobsForRun(runId).map((j) => [j.chain_id, j]));
  assert.equal(jobs.chain_a.status, 'failed');
  assert.match(jobs.chain_a.error!, /circuit breaker/);
  const counts = h.repo.taskCounts({ chainJobId: jobs.chain_a.id });
  assert.equal(counts.failed, h.config.breaker.minSamples);
  assert.equal(counts.cancelled, stores.length - h.config.breaker.minSamples);
  assert.equal(jobs.chain_b.status, 'succeeded');
  assert.equal(h.repo.getRun(runId)!.status, 'partial');
});

test('validation keeps a suspicious file out of the target DB', async () => {
  const h = harness({ config: { maxAttempts: 1 } });
  const files = publishChain(h, CHAIN_A, NO_A, ['001'], 1000);
  h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  assert.equal(h.target.fullWrites.length, 1);

  // Republished with a fifth of the items: a > 50% drop.
  h.portal.addFile(CHAIN_A.username, files['001'], gz(priceXml('001', 200)), { size: '9', modified: 'new' });
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  const task = h.repo.tasksForRun(runId)[0];
  assert.equal(task.status, 'failed');
  assert.equal(task.error_stage, 'validate');
  assert.match(task.error!, /item count fell 80%/);
  assert.equal(h.target.fullWrites.length, 1, 'nothing written');
  assert.equal(h.target.stores.get('chain_a')!.get('001')!.prices.size, 1000, 'good data kept');
});

test('a write failure (deadlock) is retried', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001']);
  h.target.writeFailures.set('chain_a/001', {
    times: 1,
    error: () => Object.assign(new Error('deadlock detected'), { code: '40P01' }),
  });
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  const task = h.repo.tasksForRun(runId)[0];
  assert.equal(task.status, 'succeeded');
  assert.equal(task.attempts, 2);
  // The retry reused the file saved by the first attempt.
  assert.equal(h.portal.calls.download, 2, 'Stores + one branch download, not two');
});

test('after a crash, the run resumes: running tasks are requeued and nothing is redone', async () => {
  const h = harness({ config: { branchConcurrency: 1 } });
  publishChain(h, CHAIN_A, NO_A, ['001', '002', '003']);

  // Simulate a crash: the run is created and its chain planned, one branch
  // is finished and one was mid-flight when the process died.
  const runId = h.repo.createRun({ type: 'full', trigger: 'schedule', status: 'running', now: Date.now() });
  const jobId = h.repo.createChainJob(runId, 'chain_a', 'branches');
  h.repo.updateChainJob(jobId, { status: 'running' });
  const mk = (store: string) =>
    h.repo.createTask({ runId, chainJobId: jobId, chainId: 'chain_a', storeCode: store, files: [fullName(NO_A, store)], now: Date.now() });
  const done = mk('001');
  mk('002');
  mk('003');
  h.repo.claimTask(jobId, Date.now()); // 001
  h.repo.updateTask(done, { status: 'succeeded', finished_at: Date.now() }, Date.now());
  const midFlight = h.repo.claimTask(jobId, Date.now())!; // 002, left 'running'
  assert.equal(midFlight.store_code, '002');

  const engine = h.newEngine();
  assert.equal(engine.resumeInterrupted(), runId);
  await engine.idle();

  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  assert.deepEqual(statusesByStore(h, runId), { 'chain_a/001': 'succeeded', 'chain_a/002': 'succeeded', 'chain_a/003': 'succeeded' });
  assert.deepEqual(h.target.fullWrites.map((w) => w.storeCode).sort(), ['002', '003'], '001 not redone');
  assert.equal(h.repo.getTask(midFlight.id)!.recovered, 1);
});

test('only one run at a time', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001']);
  h.engine.startRun({ type: 'full', trigger: 'manual' });
  assert.throws(() => h.engine.startRun({ type: 'deltas', trigger: 'manual' }), /still in progress/);
  await h.engine.idle();
});

test('cancel stops a run; unfinished branches are cancelled', async () => {
  const h = harness({ config: { branchConcurrency: 1 } });
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002', '003']);
  h.portal.fault(files['001'], { kind: 'hang', times: 1 });
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await new Promise((r) => setTimeout(r, 50));
  h.engine.cancel(runId);
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'cancelled');
  const counts = h.repo.taskCounts({ runId });
  assert.equal(counts.cancelled, 3);
});

test('retry of a single branch, and retry of what failed in a run', async () => {
  const h = harness({ config: { maxAttempts: 1 } });
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  publishChain(h, CHAIN_B, NO_B, ['010']);
  h.portal.fault(files['002'], { kind: 'http', status: 404, times: 1 });
  const first = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.equal(h.repo.getRun(first)!.status, 'partial');

  const retry = h.engine.retryFailed(first);
  await h.engine.idle();
  const run = h.repo.getRun(retry)!;
  assert.equal(run.trigger, 'retry');
  assert.equal(run.parent_run_id, first);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(statusesByStore(h, retry), { 'chain_a/002': 'succeeded' });

  // Retrying one branch reprocesses it even though it's unchanged.
  const task = h.repo.tasksForRun(first).find((t) => t.store_code === '001')!;
  const single = h.engine.retryTask(task.id);
  await h.engine.idle();
  assert.deepEqual(statusesByStore(h, single), { 'chain_a/001': 'succeeded' });
  assert.throws(() => h.engine.retryFailed(single), /nothing that failed/);
});

test('replay from file reprocesses the saved bytes without the portal; dry run writes nothing', async () => {
  const h = harness({ config: { maxAttempts: 1 } });
  publishChain(h, CHAIN_A, NO_A, ['001']);
  const first = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  const task = h.repo.tasksForRun(first)[0];
  const writes = h.target.fullWrites.length;
  const calls = { ...h.portal.calls };

  const replay = h.engine.replayTask(task.id, true);
  await h.engine.idle();
  const run = h.repo.getRun(replay)!;
  assert.equal(run.trigger, 'replay');
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(h.portal.calls, calls, 'no portal traffic');
  assert.equal(h.target.fullWrites.length, writes, 'dry run wrote nothing');
  const replayTask = h.repo.tasksForRun(replay)[0];
  assert.equal(replayTask.replay_of, task.id);
  const steps = h.repo.stepsForTask(replayTask.id).map((s) => `${s.name}:${s.status}`);
  assert.deepEqual(steps, ['head-check:skipped', 'download:succeeded', 'decompress:succeeded', 'parse:succeeded', 'validate:succeeded', 'write-db:skipped', 'finalize:skipped']);

  h.engine.replayTask(task.id, false);
  await h.engine.idle();
  assert.equal(h.target.fullWrites.length, writes + 1);
});

test('deltas: each branch applies only its new Price files, oldest first, and a second run skips', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002']); // PriceFull at 2026-11-13 03:00
  h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  const older = deltaName(NO_A, '001', '20261113-020000'); // before the full file: already included
  const d1 = deltaName(NO_A, '001', '20261113-090000');
  const d2 = deltaName(NO_A, '001', '20261113-100000');
  h.portal.addFile(CHAIN_A.username, older, gz(priceXml('001', 3, () => 1)));
  h.portal.addFile(CHAIN_A.username, d2, gz(priceXml('001', 2, () => 99)));
  h.portal.addFile(CHAIN_A.username, d1, gz(priceXml('001', 2, () => 50)));

  const runId = h.engine.startRun({ type: 'deltas', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  assert.deepEqual(statusesByStore(h, runId), { 'chain_a/001': 'succeeded' });
  assert.deepEqual(h.target.changeWrites.map((w) => w.file), [d1, d2]);
  assert.equal(h.target.deltaWrites.length, 0, 'both written by difference');
  const prices = h.target.stores.get('chain_a')!.get('001')!.prices;
  assert.equal(prices.get('7290000000000'), 99, 'newest delta wins');
  assert.equal(prices.size, 150, 'a delta never deletes rows');

  const second = h.engine.startRun({ type: 'deltas', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  assert.deepEqual(statusesByStore(h, second), { 'chain_a/001': 'skipped' });
  assert.equal(h.repo.tasksForRun(second)[0].skip_reason, 'no new delta file');
  assert.equal(h.target.changeWrites.length, 2);
});

test('deltas: a delta already applied before a crash is not applied twice', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001']);
  h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  const d1 = deltaName(NO_A, '001', '20261113-090000');
  h.portal.addFile(CHAIN_A.username, d1, gz(priceXml('001', 2, () => 50)));

  // The cursor already moved past d1 (committed), but the task is replanned.
  const runId = h.repo.createRun({ type: 'deltas', trigger: 'schedule', status: 'running', now: Date.now() });
  const jobId = h.repo.createChainJob(runId, 'chain_a', 'branches');
  h.repo.createTask({ runId, chainJobId: jobId, chainId: 'chain_a', storeCode: '001', files: [d1], now: Date.now() });
  await h.target.writeBranchDelta({ chainId: 'chain_a', storeCode: '001', file: d1, items: [] });
  const writes = h.target.deltaWrites.length;

  const engine = h.newEngine();
  engine.resumeInterrupted();
  await engine.idle();
  const task = h.repo.tasksForRun(runId)[0];
  assert.equal(task.status, 'succeeded');
  assert.equal(parseJson<any>(task.metrics, {}).alreadyApplied, 1);
  assert.equal(h.target.deltaWrites.length, writes);
});

test('stores run refreshes the branch list of every chain', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  publishChain(h, CHAIN_B, NO_B, ['010']);
  const runId = h.engine.startRun({ type: 'stores', trigger: 'schedule' });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  assert.equal(h.repo.tasksForRun(runId).length, 0);
  assert.deepEqual([...h.target.stores.get('chain_a')!.keys()].sort(), ['001', '002']);
  assert.equal(h.target.stores.get('chain_a')!.get('001')!.name, 'סניף 001');
});

test('logs are linked to the run, chain, branch and step', async () => {
  const h = harness({ config: { maxAttempts: 1 } });
  const files = publishChain(h, CHAIN_A, NO_A, ['001']);
  h.portal.addFile(CHAIN_A.username, files['001'], Buffer.from('garbage'));
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  const task = h.repo.tasksForRun(runId)[0];
  const logs = h.repo.queryLogs({ taskId: task.id, level: 'warn' });
  assert.ok(logs.some((l) => l.step_name === 'decompress' && l.chain_id === 'chain_a' && l.run_id === runId));
  assert.ok(h.repo.queryLogs({ runId, q: 'branch failed' }).length >= 1);
});

test('a full run deletes branches that are in neither the Stores file nor the PriceFull listing', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002', '003', '004', '005', '006']);
  publishChain(h, CHAIN_B, NO_B, ['010']);
  // A branch that was written before, then closed.
  await h.target.writeBranchFull({ chainId: 'chain_a', storeCode: '099', file: 'x', size: '1', modified: 'm', items: [] });

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  const call = h.target.closedStores.find((c) => c.chainId === 'chain_a')!;
  assert.deepEqual(call.keep, ['001', '002', '003', '004', '005', '006']);
  assert.ok(!h.target.stores.get('chain_a')!.has('099'), 'the closed branch is gone');
  assert.ok(h.target.stores.get('chain_a')!.has('001'));
});

test('branch writes go through a single writer across chains', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002', '003', '004']);
  publishChain(h, CHAIN_B, NO_B, ['010', '011', '012', '013']);
  h.target.writeDelayMs = 20;

  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  assert.equal(h.target.fullWrites.length, 8);
  assert.equal(h.target.maxActiveWrites, 1, 'never two writes at once');
});

test('with SYNC_DB_WRITERS above 1, writes may overlap', async () => {
  const h = harness({ config: { dbWriters: 4 } });
  publishChain(h, CHAIN_A, NO_A, ['001', '002', '003', '004']);
  publishChain(h, CHAIN_B, NO_B, ['010', '011', '012', '013']);
  h.target.writeDelayMs = 30;

  await h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.ok(h.target.maxActiveWrites > 1);
});

test('a branch republished with the same content records the new file without rewriting prices', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  publishChain(h, CHAIN_B, NO_B, ['010']);
  await h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.equal(h.target.fullWrites.length, 3);
  assert.ok(h.target.fullWrites.every((w) => typeof w.contentHash === 'string' && w.contentHash.length === 64));

  // Next day: every file is republished under a new name. 001 is identical,
  // 002 has a changed price.
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '001', '20261114-030000'), gz(priceXml('001', 150)));
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '002', '20261114-030000'), gz(priceXml('002', 150, (i) => (i === 7 ? 99 : 5 + (i % 50)))));
  h.portal.addFile(CHAIN_B.username, fullName(NO_B, '010', '20261114-030000'), gz(priceXml('010', 150)));
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  const tasks = h.repo.tasksForRun(runId);
  const status = Object.fromEntries(tasks.map((t) => [`${t.chain_id}/${t.store_code}`, `${t.status}:${t.skip_reason ?? ''}`]));
  assert.match(status['chain_a/001'], /^skipped:unchanged content/);
  assert.equal(status['chain_a/002'], 'succeeded:', 'a real change is written');
  assert.match(status['chain_b/010'], /^skipped:unchanged content/);
  assert.equal(h.target.fullWrites.length, 3, 'nothing was written in full again');
  const byStore = Object.fromEntries(h.target.changeWrites.map((w) => [w.storeCode, w]));
  assert.equal(byStore['001'].prices.length, 0);
  assert.equal(byStore['002'].prices.length, 1, 'only the changed item is sent');
  assert.equal(byStore['002'].prices[0].price, 99);
  assert.equal(byStore['002'].products.length, 0, 'no product is new or changed');
  const t002 = tasks.find((t) => t.store_code === '002')!;
  assert.equal(parseJson<any>(t002.metrics, {}).priceChanges, 1);
  const a001 = h.target.stores.get('chain_a')!.get('001')!;
  assert.equal(a001.lastPriceFile, fullName(NO_A, '001', '20261114-030000'), 'the new file is recorded');
  assert.equal(a001.lastDeltaTs, '20261114030000', 'and the delta cursor moves up to it');
});

test('a full file is diffed against the last write: new, changed and removed items', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001'], 150);
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  // 150 → 160 items, minus item 3, one price changed.
  const xml = priceXml('001', 160, (i) => (i === 10 ? 42 : 5 + (i % 50))).replace(/<Item><ItemCode>7290000000003<\/ItemCode>.*?<\/Item>/, '');
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '001', '20261114-030000'), gz(xml));
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();

  const [w] = h.target.changeWrites;
  assert.equal(w.kind, 'full');
  assert.equal(w.products.length, 10, 'the ten new barcodes');
  assert.equal(w.prices.length, 11, 'ten new rows and one changed price');
  assert.deepEqual(w.deleteProductIds, [h.target.products.get('7290000000003')]);
  const store = h.target.stores.get('chain_a')!.get('001')!;
  assert.equal(store.prices.size, 159);
  assert.equal(store.prices.get('7290000000010'), 42);
  // The copy now matches the catalog: its hash is the stored one.
  assert.equal(h.engine.mirror.load('chain_a', '001')!.hash, store.lastPriceHash);
  assert.equal(h.engine.mirror.load('chain_a', '001')!.rows.size, 159);
});

test('a branch changed behind the service is written in full, which rebuilds the copy', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001']);
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  // e.g. the Vercel sync wrote it, or the catalog was reset.
  h.target.stores.get('chain_a')!.get('001')!.lastPriceHash = null;

  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '001', '20261114-030000'), gz(priceXml('001', 150, () => 7)));
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  assert.equal(h.target.changeWrites.length, 0, 'the attempt by difference was refused');
  assert.equal(h.target.fullWrites.length, 2);
  const store = h.target.stores.get('chain_a')!.get('001')!;
  assert.equal(h.engine.mirror.load('chain_a', '001')!.hash, store.lastPriceHash);

  // The next file is written by difference again.
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '001', '20261115-030000'), gz(priceXml('001', 150, (i) => (i ? 7 : 8))));
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  assert.equal(h.target.changeWrites.length, 1);
  assert.equal(h.target.changeWrites[0].prices.length, 1);
});

test('a forced run writes in full even with a usable copy', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001']);
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'], force: true } });
  await h.engine.idle();
  assert.equal(h.target.fullWrites.length, 2);
  assert.equal(h.target.changeWrites.length, 0);
});

test('deltas are written by difference on top of the copy, or the slow way without one', async () => {
  const h = harness();
  publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  await h.engine.startRun({ type: 'full', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  // 002 has no copy (say the service's data was reset).
  h.engine.mirror.drop('chain_a', '002');

  // Items 0-4 listed again: 0 and 1 with new prices, 2-4 unchanged.
  const prices = (i: number) => (i < 2 ? 70 + i : 5 + (i % 50));
  h.portal.addFile(CHAIN_A.username, deltaName(NO_A, '001', '20261113-090000'), gz(priceXml('001', 5, prices)));
  h.portal.addFile(CHAIN_A.username, deltaName(NO_A, '002', '20261113-090000'), gz(priceXml('002', 5, prices)));
  const runId = h.engine.startRun({ type: 'deltas', trigger: 'manual', params: { chains: ['chain_a'] } });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');

  const [w] = h.target.changeWrites;
  assert.equal(w.storeCode, '001');
  assert.equal(w.kind, 'delta');
  assert.equal(w.prices.length, 2, 'only the two changed prices');
  const s001 = h.target.stores.get('chain_a')!.get('001')!;
  assert.equal(s001.prices.get('7290000000001'), 71);
  assert.equal(s001.lastDeltaTs, '20261113090000');
  assert.equal(h.engine.mirror.load('chain_a', '001')!.hash, s001.lastPriceHash);

  assert.deepEqual(h.target.deltaWrites.map((d) => d.storeCode), ['002']);
  assert.equal(h.target.stores.get('chain_a')!.get('002')!.lastPriceHash, null, 'state unknown until the next full file');
});

test('a chain with no PriceFull listed yet is not a failure while its last snapshot is recent', async () => {
  const h = harness({ chains: [CHAIN_A] });
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = new Date(Date.now() - 13 * 3_600_000); // yesterday afternoon
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}00`;
  h.portal.addFile(CHAIN_A.username, 'Stores7290000000011-20261113-020000.gz', gz(storesXmlFor(['001'])));
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '001', ts), gz(priceXml('001', 150)));
  await h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();

  // Overnight the portal clears the chain's PriceFull files.
  h.portal.files.get(CHAIN_A.username)!.delete(fullName(NO_A, '001', ts));
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'succeeded');
  assert.equal(h.repo.chainJobsForRun(runId)[0].status, 'succeeded');
  assert.equal(h.repo.tasksForRun(runId).length, 0);
  assert.equal(h.target.closedStores.length, 1, 'only the first run checked closed branches; with no listing, none are');
});

test('a chain with no PriceFull listed and no recent snapshot fails', async () => {
  const h = harness({ chains: [CHAIN_A] });
  publishChain(h, CHAIN_A, NO_A, ['001']); // files from 2026-11-13: weeks old
  await h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  h.portal.files.get(CHAIN_A.username)!.delete(fullName(NO_A, '001'));
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'failed');
  assert.match(h.repo.chainJobsForRun(runId)[0].error ?? '', /newest full snapshot is from 2026-11-1/);
});

test('a branch that is really small is accepted from its second file', async () => {
  const h = harness({ chains: [CHAIN_A] });
  publishChain(h, CHAIN_A, NO_A, ['001', '523']);
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '523'), gz(priceXml('523', 67)));
  let runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  let t = h.repo.tasksForRun(runId).find((x) => x.store_code === '523')!;
  assert.equal(t.status, 'failed');
  assert.match(t.error ?? '', /only 67 items/);

  // The same file again proves nothing: still failed.
  runId = h.engine.startRun({ type: 'full', trigger: 'manual', params: { force: true } });
  await h.engine.idle();
  assert.equal(h.repo.tasksForRun(runId).find((x) => x.store_code === '523')!.status, 'failed');

  // Next day's file, about the same size: accepted.
  h.portal.addFile(CHAIN_A.username, fullName(NO_A, '523', '20261114-004000'), gz(priceXml('523', 66)));
  runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  t = h.repo.tasksForRun(runId).find((x) => x.store_code === '523')!;
  assert.equal(t.status, 'succeeded');
  const validate = h.repo.stepsForTask(t.id).find((s) => s.name === 'validate')!;
  assert.equal(parseJson<any>(validate.metrics, {}).smallBranch, true);
});

test('a failure report that did not get through is retried, then not again', async () => {
  const { makeNotifier } = await import('../src/notify');
  const { Logger } = await import('../src/logger');
  const h = harness({ chains: [CHAIN_A] });
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  h.portal.addFile(CHAIN_A.username, files['002'], Buffer.from('<html>error page</html>'));
  const runId = h.engine.startRun({ type: 'full', trigger: 'manual' });
  await h.engine.idle();
  assert.equal(h.repo.getRun(runId)!.status, 'partial');

  let online = false;
  const posted: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (!online) throw new TypeError('fetch failed');
    const u = String(url);
    if ((init?.method ?? 'GET') === 'GET') return new Response('[]', { status: 200 });
    posted.push(u);
    return new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/x/y/issues/7', title: 't', body: '' }), { status: 201 });
  }) as typeof fetch;
  const log = new Logger(h.repo, {}, { stdoutLevel: 'silent' });
  const notifier = makeNotifier(h.repo, h.config, log, { token: 't', repo: 'x/y', fetchImpl });

  // Offline when the run finished: not reported.
  await notifier(h.repo.getRun(runId)!);
  assert.equal(h.repo.getRun(runId)!.notified, 0);

  // Back online: the retry reports it, once.
  online = true;
  assert.equal(await notifier.retryUnreported(24), 1);
  assert.equal(h.repo.getRun(runId)!.notified, 1);
  assert.ok(posted.some((u) => u.endsWith('/repos/x/y/issues')), 'an issue was opened');
  assert.equal(await notifier.retryUnreported(24), 0, 'nothing left to retry');

  // Too old to retry.
  h.repo.updateRun(runId, { notified: 0 });
  assert.equal(await notifier.retryUnreported(24, Date.now() + 25 * 3_600_000), 0);
  // Reporting not configured: never retried.
  assert.equal(await makeNotifier(h.repo, h.config, log, null).retryUnreported(24), 0);
});

test('two runs with the same failure, reported back to back, share one issue', async () => {
  const { makeNotifier } = await import('../src/notify');
  const { Logger } = await import('../src/logger');
  const h = harness({ chains: [CHAIN_A] });
  const files = publishChain(h, CHAIN_A, NO_A, ['001', '002']);
  h.portal.addFile(CHAIN_A.username, files['002'], Buffer.from('<html>error page</html>'));
  const runs: number[] = [];
  for (let i = 0; i < 2; i++) {
    runs.push(h.engine.startRun({ type: 'full', trigger: 'manual', params: { force: true } }));
    await h.engine.idle();
  }
  const created: string[] = [];
  const commented: string[] = [];
  let n = 40;
  // GitHub's listing lags: a just-created issue isn't listed yet.
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if ((init?.method ?? 'GET') === 'GET') return new Response('[]', { status: 200 });
    if (u.endsWith('/labels')) return new Response('{}', { status: 201 });
    if (u.endsWith('/comments')) {
      commented.push(u);
      return new Response('{}', { status: 201 });
    }
    const body = JSON.parse(String(init?.body));
    created.push(u);
    return new Response(JSON.stringify({ number: ++n, html_url: `https://github.com/x/y/issues/${n}`, body: body.body }), { status: 201 });
  }) as typeof fetch;
  const log = new Logger(h.repo, {}, { stdoutLevel: 'silent' });
  const notifier = makeNotifier(h.repo, h.config, log, { token: 't', repo: 'x/y', fetchImpl });
  for (const id of runs) await notifier(h.repo.getRun(id)!);
  assert.equal(created.length, 1, 'one issue for the problem');
  assert.equal(commented.length, 1, 'the second run comments on it');
  assert.ok(commented[0].endsWith('/issues/41/comments'));
});
