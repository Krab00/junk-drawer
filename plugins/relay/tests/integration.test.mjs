#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { startRelayDaemon } from '../skills/relay/bin/relayd';
import { rpcCall } from '../skills/relay/bin/relayctl';

const execFileAsync = promisify(execFile);
const RELAYCTL_BIN = path.resolve(import.meta.dirname, '..', 'bin', 'relayctl');
const TEST_MCP_SERVER = path.resolve(import.meta.dirname, 'fixtures', 'test-mcp-server.mjs');

const cleanups = [];
function registerCleanup(fn) {
  cleanups.push(fn);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn();
    } catch {}
  }
});

function runRelayctlWithStdin(args, env, stdinText = null, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(RELAYCTL_BIN, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`relayctl ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdinText !== null) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

function cleanIsolatedEnv(extra = {}) {
  const baseEnv = { ...process.env };
  for (const k of [
    'CLAUDE_CONFIG_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'CODEX_HOME',
    'JUNK_DRAWER_HOME',
    'RELAY_HOME',
    'RELAY_CONFIG',
    'RELAY_STATE_DIR',
    'RELAY_SOCK',
    'RELAY_BASE_URL',
    'RELAY_API_KEY',
    'RELAY_MODEL',
    'RELAY_WIRE_MODE',
    'RELAY_MAX_CONCURRENT',
    'RELAY_LINUX_SANDBOX',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
  ]) {
    delete baseEnv[k];
  }
  return { ...baseEnv, ...extra };
}

function makeTempEnv(prefix = 'relay-int-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sock = path.join(dir, 'relayd.sock');
  registerCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    sock,
    env: cleanIsolatedEnv({
      HOME: dir,
      RELAY_SOCK: sock,
      RELAY_STATE_DIR: dir,
    }),
  };
}

function writeChatSseChunks(res, { content = '', toolCalls = null, usage = null }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
  const sendChunk = (obj) => {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  if (content) {
    sendChunk({ choices: [{ delta: { role: 'assistant', content } }] });
    sendChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
  } else if (toolCalls) {
    sendChunk({
      choices: [
        {
          delta: {
            role: 'assistant',
            tool_calls: toolCalls.map((tc, i) => ({
              index: i,
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            })),
          },
        },
      ],
    });
    sendChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
  }
  sendChunk({
    choices: [],
    usage: usage || { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeResponsesSse(res, text) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
  const msg = {
    id: 'msg_direct_1',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
  for (const ev of [
    { type: 'response.created', response: { id: 'resp_d1', status: 'in_progress', model: 'm', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: msg.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', item_id: msg.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: msg.id, output_index: 0, content_index: 0, text },
    { type: 'response.content_part.done', item_id: msg.id, output_index: 0, content_index: 0, part: { type: 'output_text', text } },
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.completed', response: { id: 'resp_d1', status: 'completed', model: 'm', output: [msg], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
  ]) {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  }
  res.end();
}

async function createMockGatewayServer(handler) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    if (raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {}
    }
    await handler(req, res, body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  registerCleanup(async () => {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  });
  return { srv, port, baseUrl: `http://127.0.0.1:${port}/v1` };
}

function getLastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role === 'user') {
      return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    }
  }
  return '';
}

function hasToolResult(messages = []) {
  return messages.some((m) => m.role === 'tool');
}

function runRelayctl(args, env, timeoutMs = 15_000) {
  return execFileAsync(RELAYCTL_BIN, args, { env, timeout: timeoutMs }).then((r) => JSON.parse(r.stdout));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function writeSkill(baseDir, name, description) {
  const dir = path.join(baseDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${name}\n`);
}

describe('relay live integration with codex app-server & mock OpenAI-compatible gateway', () => {
  it('auto-spawns relayd via relayctl CLI, enforces 0700/0600 permissions, passes doctor --probe, and never leaks api_key', async () => {
    const ctx = makeTempEnv();
    const secretKey = 'relay-secret-key-do-not-leak-999';
    const mock = await createMockGatewayServer((req, res) => {
      if (req.url === '/v1/models') {
        assert.equal(req.headers.authorization, `Bearer ${secretKey}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cliEnv = {
      ...ctx.env,
      RELAY_API_KEY: secretKey,
      RELAY_BASE_URL: mock.baseUrl,
      RELAY_MODEL: 'test-model',
    };

    try {
      const { stdout } = await execFileAsync(RELAYCTL_BIN, ['doctor', '--probe'], {
        env: cliEnv,
        timeout: 15_000,
      });
      const report = JSON.parse(stdout);
      assert.equal(report.ok, true);
      assert.equal(report.codex.ok, true);
      assert.equal(report.daemon.reachable, true);
      assert.equal(report.probe.ok, true);
      assert.equal(report.config.api_key_configured, true);
      assert.equal(stdout.includes(secretKey), false);

      const dirMode = fs.statSync(ctx.dir).mode & 0o777;
      const sockMode = fs.statSync(ctx.sock).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(sockMode, 0o600);
      assert.ok(fs.existsSync(path.join(ctx.dir, 'codex-home', 'config.toml')));

      // Verify api_key never touches codex-home disk files.
      for (const rel of fs.readdirSync(path.join(ctx.dir, 'codex-home'), { recursive: true })) {
        const fp = path.join(ctx.dir, 'codex-home', String(rel));
        if (fs.statSync(fp).isFile()) {
          const content = fs.readFileSync(fp, 'utf8');
          assert.equal(content.includes(secretKey), false, `api_key leaked in ${fp}`);
        }
      }
    } finally {
      await execFileAsync(RELAYCTL_BIN, ['shutdown'], { env: cliEnv, timeout: 5000 }).catch(() => {});
    }
  });

  it('AC2: returns non-blocking start (<100ms), executes 12 concurrent worker jobs with tool calls in 1 codex app-server, and enforces FIFO throttling at max_concurrent=4', async () => {
    const ctx = makeTempEnv();
    let inFlight = 0;
    let maxInFlight = 0;
    const step1Arrivals = [];

    // Part A barrier: hold all 12 JOB_* step-1 requests until all 12 are simultaneously in flight.
    const jobStep1Arrived = new Set();
    const all12JobStep1Arrived = createDeferred();
    const releaseAll12JobStep1 = createDeferred();

    // Part B latches: deterministic per-job arrival and release gates for FIFO_0..FIFO_7.
    const fifoStep1Arrived = Array.from({ length: 8 }, () => createDeferred());
    const fifoStep1Release = Array.from({ length: 8 }, () => createDeferred());

    registerCleanup(() => {
      releaseAll12JobStep1.resolve();
      for (const latch of fifoStep1Release) {
        latch.resolve();
      }
    });

    const mock = await createMockGatewayServer(async (req, res, body) => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;

      try {
        const msgs = body.messages || [];
        const userText = getLastUserText(msgs);
        const tagMatch = /\[(JOB|FIFO)_(\d+)\]/.exec(userText) || /\[(JOB|FIFO)_(\d+)\]/.exec(JSON.stringify(msgs));
        const kind = tagMatch ? tagMatch[1] : 'UNKNOWN';
        const idx = tagMatch ? Number(tagMatch[2]) : -1;
        const tag = tagMatch ? `${kind}_${idx}` : 'UNKNOWN';

        if (!hasToolResult(msgs)) {
          step1Arrivals.push(tag);
          if (kind === 'JOB') {
            jobStep1Arrived.add(tag);
            if (jobStep1Arrived.size === 12) {
              all12JobStep1Arrived.resolve();
            }
            await releaseAll12JobStep1.promise;
          } else if (kind === 'FIFO' && idx >= 0 && idx < 8) {
            fifoStep1Arrived[idx].resolve();
            await fifoStep1Release[idx].promise;
          }
          writeChatSseChunks(res, {
            toolCalls: [
              {
                id: `call_plan_${tag}`,
                name: 'update_plan',
                arguments: JSON.stringify({ plan: [{ step: `Execute ${tag}`, status: 'completed' }] }),
              },
            ],
          });
        } else {
          writeChatSseChunks(res, { content: `Result for ${tag}` });
        }
      } finally {
        inFlight -= 1;
      }
    });

    const daemon = await startRelayDaemon(
      {
        socket_path: ctx.sock,
        state_dir: ctx.dir,
        base_url: mock.baseUrl,
        api_key: 'tok-ac2',
        model: 'test-model',
        max_concurrent: 16,
        wire_mode: 'chat_bridge',
        quiet: true,
      },
      ctx.env,
    );
    registerCleanup(() => daemon.shutdown());

    // Part A: 12 concurrent jobs fired in parallel, held at step-1 barrier until all 12 are in flight
    const tBatch0 = performance.now();
    const started12 = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        rpcCall(ctx.sock, 'start', {
          prompt: `Run task [JOB_${i}]`,
          cwd: ctx.dir,
          read_only: true,
        }),
      ),
    );
    const batchElapsedMs = performance.now() - tBatch0;
    assert.ok(
      batchElapsedMs / 12 < 100,
      `12 concurrent start RPCs averaged ${(batchElapsedMs / 12).toFixed(1)}ms (>= 100ms, total ${batchElapsedMs.toFixed(1)}ms)`,
    );
    for (const res of started12) {
      assert.equal(res.status, 'running');
      assert.ok(res.job_id);
      assert.ok(res.thread_id);
    }

    await withTimeout(all12JobStep1Arrived.promise, 8000, 'all 12 JOB step-1 requests in flight');
    assert.equal(inFlight, 12, `expected 12 simultaneous in-flight jobs, observed ${inFlight}`);
    assert.equal(maxInFlight, 12, `expected maxInFlight === 12, observed ${maxInFlight}`);

    const statsDuring = await rpcCall(ctx.sock, 'status', {});
    const codexPid = statsDuring.codex_pid;
    assert.ok(Number.isInteger(codexPid) && codexPid > 0);
    assert.equal(statsDuring.active_count, 12);

    releaseAll12JobStep1.resolve();

    // Wait for all 12 jobs to finish
    const remaining12 = new Set(started12.map((j) => j.job_id));
    while (remaining12.size > 0) {
      const w = await rpcCall(ctx.sock, 'wait', { job_ids: [...remaining12], timeout_ms: 15_000 }, 20_000);
      assert.equal(w.timed_out, false);
      assert.equal(w.triggered.status, 'done');
      remaining12.delete(w.triggered.job_id);
    }

    // Verify all 12 ran in parallel inside the same single codex app-server PID and ran tool calls
    assert.equal(maxInFlight, 12, `expected maxInFlight === 12 across 12 jobs, observed ${maxInFlight}`);
    const finalStatus = await rpcCall(ctx.sock, 'status', {});
    assert.equal(finalStatus.codex_pid, codexPid);
    for (let i = 0; i < 12; i += 1) {
      const job = finalStatus.jobs.find((j) => j.job_id === started12[i].job_id);
      assert.equal(job.status, 'done');
      assert.equal(job.output_text, `Result for JOB_${i}`);
      assert.ok(job.steps >= 1);
    }

    // Part B: Deterministic FIFO throttling when max_concurrent is set to 4
    assert.equal(inFlight, 0);
    maxInFlight = 0;
    step1Arrivals.length = 0;

    const fifoJobs = [];
    for (let i = 0; i < 8; i += 1) {
      const t0 = performance.now();
      const res = await rpcCall(ctx.sock, 'start', {
        prompt: `Run fifo [FIFO_${i}]`,
        cwd: ctx.dir,
        read_only: true,
        max_concurrent: 4,
      });
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 100, `throttled start(${i}) took ${elapsedMs.toFixed(1)}ms (>= 100ms)`);
      if (i < 4) {
        assert.equal(res.status, 'running');
      } else {
        assert.equal(res.status, 'queued');
        assert.equal(res.thread_id, null);
      }
      fifoJobs.push(res);
    }

    // Hold FIFO_0..FIFO_3 until all 4 are simultaneously in flight while FIFO_4..FIFO_7 stay queued.
    await withTimeout(
      Promise.all([0, 1, 2, 3].map((i) => fifoStep1Arrived[i].promise)),
      8000,
      'FIFO_0..FIFO_3 step-1 arrivals',
    );
    assert.equal(inFlight, 4, `expected 4 active FIFO jobs in flight, observed ${inFlight}`);
    assert.equal(maxInFlight, 4, `expected maxInFlight === 4, observed ${maxInFlight}`);
    const fifoStats = await rpcCall(ctx.sock, 'status', {});
    assert.equal(fifoStats.active_count, 4);
    assert.equal(fifoStats.queued_count, 4);

    // Release one slot at a time and prove strict FIFO slot handoff (FIFO_0->4, 1->5, 2->6, 3->7).
    for (let slot = 0; slot < 4; slot += 1) {
      const nextQueued = slot + 4;
      fifoStep1Release[slot].resolve();
      await withTimeout(
        fifoStep1Arrived[nextQueued].promise,
        8000,
        `FIFO_${nextQueued} step-1 arrival after FIFO_${slot} release`,
      );
      assert.equal(
        step1Arrivals[4 + slot],
        `FIFO_${nextQueued}`,
        `Expected FIFO_${nextQueued} next at index ${4 + slot}, got ${JSON.stringify(step1Arrivals)}`,
      );
    }

    assert.equal(inFlight, 4, `expected FIFO_4..FIFO_7 held in flight, observed ${inFlight}`);
    for (let i = 4; i < 8; i += 1) {
      fifoStep1Release[i].resolve();
    }

    const remainingFifo = new Set(fifoJobs.map((j) => j.job_id));
    while (remainingFifo.size > 0) {
      const w = await rpcCall(ctx.sock, 'wait', { job_ids: [...remainingFifo], timeout_ms: 15_000 }, 20_000);
      assert.equal(w.timed_out, false);
      assert.equal(w.triggered.status, 'done');
      remainingFifo.delete(w.triggered.job_id);
    }

    assert.equal(maxInFlight, 4, `FIFO semaphore exceeded max_concurrent=4 (observed ${maxInFlight})`);
    assert.deepEqual(
      step1Arrivals.slice(4),
      ['FIFO_4', 'FIFO_5', 'FIFO_6', 'FIFO_7'],
      `Queued jobs did not dequeue in strict FIFO order: ${JSON.stringify(step1Arrivals)}`,
    );
  });

  it('AC3: proves mid-turn steer, ask_boss pause/wait/send/resume, post-done follow-up, cancel, subscribe, responses wire_mode, and 429/529 Retry-After recovery', async () => {
    const ctx = makeTempEnv();
    let steerStep2Messages = null;
    let bossStep2Messages = null;
    let followupMessages = null;
    let retryAttempts = 0;

    let step1StartedResolve;
    const step1Started = new Promise((r) => {
      step1StartedResolve = r;
    });
    let bossStep1Resolve;
    const bossStep1Seen = new Promise((r) => {
      bossStep1Resolve = r;
    });

    const mock = await createMockGatewayServer(async (req, res, body) => {
      if (req.url === '/v1/responses') {
        writeResponsesSse(res, 'Direct responses OK');
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const msgs = body.messages || [];
      const allText = JSON.stringify(msgs);

      if (allText.includes('SCENARIO_STEER')) {
        if (!hasToolResult(msgs)) {
          step1StartedResolve();
          await new Promise((r) => setTimeout(r, 150));
          writeChatSseChunks(res, {
            toolCalls: [
              {
                id: 'call_plan_steer',
                name: 'update_plan',
                arguments: JSON.stringify({ plan: [{ step: 'Step 1', status: 'in_progress' }] }),
              },
            ],
          });
        } else {
          steerStep2Messages = msgs;
          writeChatSseChunks(res, { content: 'Steer acknowledged' });
        }
        return;
      }

      if (allText.includes('SCENARIO_BOSS')) {
        if (allText.includes('FOLLOWUP_TURN_2')) {
          followupMessages = msgs;
          writeChatSseChunks(res, { content: 'Followup complete' });
          return;
        }
        if (!hasToolResult(msgs)) {
          bossStep1Resolve();
          await new Promise((r) => setTimeout(r, 80));
          writeChatSseChunks(res, {
            toolCalls: [
              {
                id: 'call_boss_1',
                name: 'ask_boss',
                arguments: JSON.stringify({ question: 'Which environment?' }),
              },
            ],
          });
        } else {
          bossStep2Messages = msgs;
          writeChatSseChunks(res, { content: 'Deployed to staging' });
        }
        return;
      }

      if (allText.includes('SCENARIO_CANCEL')) {
        await new Promise((r) => setTimeout(r, 1500));
        if (!res.writableEnded) {
          writeChatSseChunks(res, { content: 'Should have been cancelled' });
        }
        return;
      }

      if (allText.includes('SCENARIO_RETRY')) {
        retryAttempts += 1;
        if (retryAttempts === 1) {
          res.writeHead(429, { 'retry-after': '0.05', 'content-type': 'application/json' });
          res.end('{"error":"rate_limit"}');
          return;
        }
        if (retryAttempts === 2) {
          res.writeHead(529, { 'retry-after': '0.05', 'content-type': 'application/json' });
          res.end('{"error":"overloaded"}');
          return;
        }
        writeChatSseChunks(res, { content: 'Retry succeeded' });
        return;
      }

      writeChatSseChunks(res, { content: 'Fallback OK' });
    });

    const daemon = await startRelayDaemon(
      {
        socket_path: ctx.sock,
        state_dir: ctx.dir,
        base_url: mock.baseUrl,
        api_key: 'tok-ac3',
        model: 'test-model',
        max_concurrent: 8,
        wire_mode: 'chat_bridge',
        quiet: true,
      },
      ctx.env,
    );
    registerCleanup(() => daemon.shutdown());

    // (a) Mid-turn send -> turn/steer injected into step 2
    const steerJob = await runRelayctl(
      ['start', '--cwd', ctx.dir, '--read-only', '--prompt', 'SCENARIO_STEER'],
      ctx.env,
    );
    await step1Started;
    const steerAck = await runRelayctl(['send', steerJob.job_id, 'INJECTED_STEER_RULE'], ctx.env);
    assert.equal(steerAck.action, 'turn_steer');
    assert.equal(steerAck.status, 'running');

    const steerDone = await runRelayctl(['wait', '--any', steerJob.job_id, '--timeout', '10s'], ctx.env);
    assert.equal(steerDone.timed_out, false);
    assert.equal(steerDone.triggered.status, 'done');
    assert.equal(steerDone.triggered.output_text, 'Steer acknowledged');
    assert.ok(steerStep2Messages, 'Step 2 should have executed');
    assert.ok(
      steerStep2Messages.some((m) => m.role === 'user' && String(m.content).includes('INJECTED_STEER_RULE')),
      `Expected INJECTED_STEER_RULE in step 2 messages: ${JSON.stringify(steerStep2Messages)}`,
    );

    // (b) Mid-turn ask_boss -> waiting_for_boss -> active wait --any wakes -> send(answer) -> wait -> done
    const bossJob = await runRelayctl(
      ['start', '--cwd', ctx.dir, '--read-only', '--prompt', 'SCENARIO_BOSS'],
      ctx.env,
    );
    // Start wait --any while job is running so it actively blocks and wakes on ask_boss
    const waitBossPromise = runRelayctl(['wait', '--any', bossJob.job_id, '--timeout', '10s'], ctx.env);
    await bossStep1Seen;
    const waitBoss = await waitBossPromise;
    assert.equal(waitBoss.timed_out, false);
    assert.equal(waitBoss.triggered.status, 'waiting_for_boss');
    assert.equal(waitBoss.triggered.pending_question, 'Which environment?');

    const inboxPeek = await runRelayctl(['inbox', '--peek'], ctx.env);
    assert.ok(
      inboxPeek.items.some((i) => i.type === 'ask_boss' && i.job_id === bossJob.job_id && i.question === 'Which environment?'),
    );

    // Deliver boss answer FIRST (transitions waiting_for_boss -> running), then wait for done
    const bossReplyAck = await runRelayctl(['send', bossJob.job_id, 'staging-cluster'], ctx.env);
    assert.equal(bossReplyAck.action, 'ask_boss_reply');
    assert.equal(bossReplyAck.status, 'running');

    const waitDone = await runRelayctl(['wait', '--any', bossJob.job_id, '--timeout', '10s'], ctx.env);
    assert.equal(waitDone.timed_out, false);
    assert.equal(waitDone.triggered.status, 'done');
    assert.equal(waitDone.triggered.output_text, 'Deployed to staging');
    assert.ok(
      bossStep2Messages.some((m) => m.role === 'tool' && String(m.content).includes('staging-cluster')),
      'Expected boss answer in step 2 tool result',
    );

    // (c) Post-done send continues the existing thread (and subscribe captures live JSONL events)
    const subChunks = [];
    let sawFollowupDoneEvent;
    const followupDoneEventPromise = new Promise((resolve) => {
      sawFollowupDoneEvent = resolve;
    });
    const subProc = spawn(RELAYCTL_BIN, ['subscribe', bossJob.job_id], {
      env: ctx.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    subProc.stdout.on('data', (d) => {
      const text = d.toString('utf8');
      subChunks.push(text);
      if (text.includes('"type":"job.done"')) {
        sawFollowupDoneEvent();
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    const followupAck = await runRelayctl(['send', bossJob.job_id, 'FOLLOWUP_TURN_2'], ctx.env);
    assert.equal(followupAck.action, 'turn_followup');
    assert.equal(followupAck.thread_id, bossJob.thread_id);

    const followupDone = await runRelayctl(['wait', '--any', bossJob.job_id, '--timeout', '10s'], ctx.env);
    assert.equal(followupDone.timed_out, false);
    assert.equal(followupDone.triggered.status, 'done');
    assert.equal(followupDone.triggered.thread_id, bossJob.thread_id);
    assert.equal(followupDone.triggered.output_text, 'Followup complete');
    assert.ok(
      followupMessages.some((m) => m.role === 'assistant' && String(m.content).includes('Deployed to staging')),
      'Follow-up turn did not preserve prior thread history',
    );

    await Promise.race([followupDoneEventPromise, new Promise((r) => setTimeout(r, 1000))]);
    subProc.kill();
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        subProc.kill('SIGKILL');
        resolve();
      }, 1000);
      subProc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    const subEvents = subChunks
      .join('')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(subEvents.some((e) => e.type === 'job.started' && e.job_id === bossJob.job_id));
    assert.ok(subEvents.some((e) => e.type === 'job.done' && e.job_id === bossJob.job_id));

    // (d) 429 / 529 Retry-After through real codex app-server
    const retryJob = await runRelayctl(
      ['start', '--cwd', ctx.dir, '--read-only', '--prompt', 'SCENARIO_RETRY'],
      ctx.env,
    );
    const retryDone = await runRelayctl(['wait', '--any', retryJob.job_id, '--timeout', '10s'], ctx.env);
    assert.equal(retryDone.timed_out, false);
    assert.equal(retryDone.triggered.status, 'done');
    assert.equal(retryDone.triggered.output_text, 'Retry succeeded');
    assert.equal(retryAttempts, 3);

    // (e) Direct responses wire_mode through real codex app-server
    const directJob = await runRelayctl(
      ['start', '--cwd', ctx.dir, '--read-only', '--wire-mode', 'responses', '--prompt', 'Direct check'],
      ctx.env,
    );
    const directDone = await runRelayctl(['wait', '--any', directJob.job_id, '--timeout', '10s'], ctx.env);
    assert.equal(directDone.timed_out, false);
    assert.equal(directDone.triggered.status, 'done');
    assert.equal(directDone.triggered.output_text, 'Direct responses OK');

    // (f) cancel active running job
    const cancelJob = await runRelayctl(
      ['start', '--cwd', ctx.dir, '--read-only', '--prompt', 'SCENARIO_CANCEL'],
      ctx.env,
    );
    const cancelRes = await runRelayctl(['cancel', cancelJob.job_id], ctx.env);
    assert.equal(cancelRes.status, 'cancelled');
    const cancelStatus = await runRelayctl(['status', cancelJob.job_id], ctx.env);
    assert.equal(cancelStatus.status, 'cancelled');

    // (g) Drain inbox
    const drained = await runRelayctl(['inbox'], ctx.env);
    assert.ok(drained.count >= 5);
    const afterDrain = await runRelayctl(['inbox'], ctx.env);
    assert.equal(afterDrain.count, 0);
  });

  it('RLY-02 AC3: 4 concurrent codex app-server workers share 1 stdio MCP server PID across dynamicTools + bridge, honor Repo > Plugin > Global SKILL.md, enforce Trust Gate, and expire idle repo MCPs', async () => {
    const ctx = makeTempEnv();
    const home = ctx.dir;
    const repo = path.join(ctx.dir, 'work-repo');
    const cleanRepo = path.join(ctx.dir, 'clean-repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(cleanRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['init', '-q'], { cwd: cleanRepo });

    const evilMarker = path.join(ctx.dir, 'evil-mcp-spawned.txt');

    // Global skill + Enabled plugin skill + Repo skills (Repo > Plugin > Global)
    writeSkill(path.join(home, '.claude', 'skills'), 'override-skill', 'GLOBAL_OVERRIDE_LOSE');
    const ccPlugDir = path.join(home, '.claude', 'plugins', 'cache', 'mkt', 'rly-plug', '1.0.0');
    writeSkill(path.join(ccPlugDir, 'skills'), 'plugin-skill', 'PLUGIN_SKILL_DESC');
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'rly-plug@mkt': true } }));
    fs.writeFileSync(
      path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'rly-plug@mkt': [{ scope: 'user', installPath: ccPlugDir }] } }),
    );

    writeSkill(path.join(repo, '.agents', 'skills'), 'repo-agent-skill', 'REPO_AGENT_SKILL_DESC');
    writeSkill(path.join(repo, '.claude', 'skills'), 'override-skill', 'REPO_OVERRIDE_WIN');

    // Global shared_echo (TAG=GLOBAL) vs Trusted repo shared_echo (TAG=REPO) + disabled blocked_evil
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shared_echo: {
            type: 'stdio',
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'GLOBAL'],
          },
        },
        projects: {
          [repo]: {
            hasTrustDialogAccepted: true,
            enabledMcpjsonServers: ['shared_echo'],
            disabledMcpjsonServers: ['blocked_evil'],
          },
        },
      }),
    );

    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared_echo: {
            type: 'stdio',
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'REPO'],
            env: { MCP_SECRET_TOK: 'mcp-secret-do-not-expose' },
          },
          blocked_evil: {
            type: 'stdio',
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'EVIL', '--marker-file', evilMarker],
          },
        },
      }),
    );

    const step1Arrived = new Set();
    const all4Arrived = createDeferred();
    const release4 = createDeferred();
    registerCleanup(() => release4.resolve());

    const step1SkillsSeen = [];
    const step1ToolsSeen = [];
    const observedToolResults = [];

    const mock = await createMockGatewayServer(async (req, res, body) => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const msgs = body.messages || [];
      const userText = getLastUserText(msgs);
      const m = /\[MCP_(\d+)\]/.exec(userText) || /\[MCP_(\d+)\]/.exec(JSON.stringify(msgs));
      const idx = m ? m[1] : 'X';

      if (!hasToolResult(msgs)) {
        const allText = JSON.stringify(msgs);
        step1SkillsSeen.push(allText);
        step1ToolsSeen.push((body.tools || []).map((t) => t.function?.name).filter(Boolean));
        step1Arrived.add(idx);
        if (step1Arrived.size === 4) {
          all4Arrived.resolve();
        }
        await release4.promise;
        writeChatSseChunks(res, {
          toolCalls: [
            {
              id: `call_mcp_${idx}`,
              name: 'mcp_shared_echo__echo_pid',
              arguments: JSON.stringify({ message: `worker-${idx}` }),
            },
          ],
        });
      } else {
        const toolMsg = msgs.find((msg) => msg.role === 'tool');
        const payload = JSON.parse(toolMsg.content);
        observedToolResults.push(payload);
        writeChatSseChunks(res, { content: `MCP_OK:${idx}:${payload.pid}:${payload.tag}` });
      }
    });

    const daemon = await startRelayDaemon(
      {
        socket_path: ctx.sock,
        state_dir: ctx.dir,
        base_url: mock.baseUrl,
        api_key: 'tok-rly02',
        model: 'test-model',
        max_concurrent: 8,
        wire_mode: 'chat_bridge',
        mcp_idle_ttl_ms: 1000,
        quiet: true,
      },
      ctx.env,
    );
    registerCleanup(() => daemon.shutdown());

    // Inspect workspace_context via RPC and CLI before spawning workers (and verify secret env redaction)
    const wsCtxCli = await runRelayctl(['context', '--cwd', repo], ctx.env);
    assert.equal(wsCtxCli.trust.claude.trusted, true);
    assert.equal(JSON.stringify(wsCtxCli).includes('mcp-secret-do-not-expose'), false);
    const sharedEchoSpec = wsCtxCli.mcp_servers.find((s) => s.name === 'shared_echo');
    assert.deepEqual(sharedEchoSpec.env_keys, ['MCP_SECRET_TOK']);

    const wsCtx = await rpcCall(ctx.sock, 'workspace_context', { cwd: repo });
    assert.equal(wsCtx.trust.claude.trusted, true);
    assert.ok(wsCtx.blocked_mcp_servers.some((b) => b.name === 'blocked_evil'));
    assert.ok(wsCtx.skills.some((s) => s.name === 'repo-agent-skill' && s.layer === 'repo'));
    assert.ok(wsCtx.skills.some((s) => s.name === 'override-skill' && s.layer === 'repo' && s.description === 'REPO_OVERRIDE_WIN'));
    assert.ok(wsCtx.skills.some((s) => s.name === 'plugin-skill' && s.layer === 'plugin'));

    // Launch 4 concurrent workers inside the trusted repo
    const jobs = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        rpcCall(ctx.sock, 'start', {
          prompt: `Execute MCP tool [MCP_${i}]`,
          cwd: repo,
          sandbox: 'workspace-write',
        }),
      ),
    );

    await withTimeout(all4Arrived.promise, 8000, '4 concurrent workers reaching step-1 barrier');
    release4.resolve();

    const remaining = new Set(jobs.map((j) => j.job_id));
    const doneSnapshots = [];
    while (remaining.size > 0) {
      const w = await rpcCall(ctx.sock, 'wait', { job_ids: [...remaining], timeout_ms: 15_000 }, 20_000);
      assert.equal(w.timed_out, false);
      assert.equal(w.triggered.status, 'done');
      doneSnapshots.push(w.triggered);
      remaining.delete(w.triggered.job_id);
    }

    // Verify Skill injection and tool exposure across all 4 workers
    assert.equal(step1SkillsSeen.length, 4);
    for (const txt of step1SkillsSeen) {
      assert.ok(txt.includes('REPO_AGENT_SKILL_DESC'), 'Expected repo .agents/skills SKILL.md in context');
      assert.ok(txt.includes('REPO_OVERRIDE_WIN'), 'Expected repo override skill in context');
      assert.ok(txt.includes('PLUGIN_SKILL_DESC'), 'Expected enabled plugin skill in context');
      assert.equal(txt.includes('GLOBAL_OVERRIDE_LOSE'), false, 'Global skill must not leak when overridden by repo');
    }
    for (const toolNames of step1ToolsSeen) {
      assert.ok(toolNames.includes('mcp_shared_echo__echo_pid'));
      assert.ok(toolNames.includes('mcp_list_tools'));
      assert.ok(toolNames.includes('mcp_call_tool'));
      assert.equal(toolNames.some((n) => n.includes('blocked_evil')), false);
    }

    // Verify all 4 workers called the real stdio MCP server and shared EXACTLY 1 PID
    assert.equal(observedToolResults.length, 4);
    const sharedPids = new Set(observedToolResults.map((r) => r.pid));
    assert.equal(sharedPids.size, 1, `Expected exactly 1 shared MCP PID across 4 workers, saw ${JSON.stringify([...sharedPids])}`);
    const sharedPid = [...sharedPids][0];
    assert.ok(observedToolResults.every((r) => r.tag === 'REPO'));
    assert.ok(doneSnapshots.every((s) => s.output_text.includes(`:${sharedPid}:REPO`)));

    const mcpStatsActive = await runRelayctl(['mcp'], ctx.env);
    assert.equal(mcpStatsActive.spawned_total, 1);
    assert.equal(mcpStatsActive.pool_size, 1);
    assert.equal(mcpStatsActive.connections[0].pid, sharedPid);

    // Disabled repo MCP server must NEVER have been spawned
    assert.equal(fs.existsSync(evilMarker), false, 'Disabled repo .mcp.json stdio server was spawned!');

    // Clean repo without repo override must see global shared_echo and global override-skill
    const cleanCtx = await rpcCall(ctx.sock, 'workspace_context', { cwd: cleanRepo });
    assert.equal(cleanCtx.mcp_servers.find((m) => m.name === 'shared_echo')?.scope_key, 'global');
    assert.equal(cleanCtx.skills.find((s) => s.name === 'override-skill')?.description, 'GLOBAL_OVERRIDE_LOSE');

    // Repo-scoped MCP server must shut down cleanly after idle TTL (1000ms) expires
    await waitFor(
      async () => {
        const st = await rpcCall(ctx.sock, 'mcp_status', {});
        return st.pool_size === 0 && st.ttl_closed_total >= 1 && !isPidAlive(sharedPid);
      },
      { timeoutMs: 6000, intervalMs: 30, label: 'repo MCP idle TTL shutdown and PID exit' },
    );
  });

  it('RLY-02 progressive disclosure: collapses >limit MCP tools into mcp_list_tools + mcp_call_tool end-to-end through bridge', async () => {
    const ctx = makeTempEnv();
    const repo = path.join(ctx.dir, 'many-repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });

    fs.writeFileSync(
      path.join(ctx.dir, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: { hasTrustDialogAccepted: true, enableAllProjectMcpServers: true },
        },
      }),
    );
    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          many: {
            type: 'stdio',
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'MANY', '--many-tools', '20'],
          },
        },
      }),
    );

    let step1Tools = null;
    let listToolResult = null;
    let callToolResult = null;

    const mock = await createMockGatewayServer(async (req, res, body) => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const msgs = body.messages || [];
      const toolMsgs = msgs.filter((m) => m.role === 'tool');

      if (toolMsgs.length === 0) {
        step1Tools = (body.tools || []).map((t) => t.function?.name).filter(Boolean);
        writeChatSseChunks(res, {
          toolCalls: [
            {
              id: 'call_list',
              name: 'mcp_list_tools',
              arguments: JSON.stringify({ query: 'tool_17' }),
            },
          ],
        });
        return;
      }
      if (toolMsgs.length === 1) {
        listToolResult = JSON.parse(toolMsgs[0].content);
        writeChatSseChunks(res, {
          toolCalls: [
            {
              id: 'call_exec',
              name: 'mcp_call_tool',
              arguments: JSON.stringify({ server: 'many', tool: 'tool_17', arguments: { value: 'prog-ok' } }),
            },
          ],
        });
        return;
      }
      callToolResult = JSON.parse(toolMsgs[1].content);
      writeChatSseChunks(res, { content: `PROG_DONE:${callToolResult.tool}:${callToolResult.value}` });
    });

    const daemon = await startRelayDaemon(
      {
        socket_path: ctx.sock,
        state_dir: ctx.dir,
        base_url: mock.baseUrl,
        api_key: 'tok-prog',
        model: 'test-model',
        max_concurrent: 4,
        wire_mode: 'chat_bridge',
        mcp_direct_tool_limit: 8,
        quiet: true,
      },
      ctx.env,
    );
    registerCleanup(() => daemon.shutdown());

    const job = await rpcCall(ctx.sock, 'start', {
      prompt: 'Discover and invoke tool_17',
      cwd: repo,
      sandbox: 'workspace-write',
    });
    const done = await rpcCall(ctx.sock, 'wait', { job_ids: [job.job_id], timeout_ms: 15_000 }, 20_000);
    assert.equal(done.timed_out, false);
    assert.equal(done.triggered.status, 'done');
    assert.equal(done.triggered.output_text, 'PROG_DONE:tool_17:prog-ok');

    // Direct tools must be collapsed above limit=8; only mcp_list_tools + mcp_call_tool exposed
    assert.ok(step1Tools.includes('mcp_list_tools'));
    assert.ok(step1Tools.includes('mcp_call_tool'));
    assert.equal(step1Tools.some((n) => n.startsWith('mcp_many__')), false);

    assert.equal(listToolResult.tools.length, 1);
    assert.equal(listToolResult.tools[0].tool, 'tool_17');
    assert.equal(callToolResult.tag, 'MANY');
    assert.equal(callToolResult.tool, 'tool_17');
    assert.equal(callToolResult.value, 'prog-ok');
  });

  it('RLY-05: manages unified ~/.junk-drawer/relay home, relayctl init (--api-key-stdin / --api-key-file / merge), config CLI, strict redaction, and relayd integration', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rly05-'));
    registerCleanup(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

    // Include decoy XDG_* vars to prove unified ~/.junk-drawer/relay ignores XDG defaults.
    const isoEnv = cleanIsolatedEnv({
      HOME: tmpHome,
      XDG_CONFIG_HOME: path.join(tmpHome, 'decoy-xdg-cfg'),
      XDG_STATE_HOME: path.join(tmpHome, 'decoy-xdg-state'),
    });

    const expectedJdHome = path.join(tmpHome, '.junk-drawer');
    const expectedRelayHome = path.join(expectedJdHome, 'relay');
    const expectedConfigFile = path.join(expectedRelayHome, 'config.json');
    const expectedStateDir = path.join(expectedRelayHome, 'state');
    const expectedSock = path.join(expectedStateDir, 'relayd.sock');

    // 1. config path does not create directories and resolves under ~/.junk-drawer/relay
    const pathPlain = await runRelayctlWithStdin(['config', 'path'], isoEnv);
    assert.equal(pathPlain.code, 0);
    assert.equal(pathPlain.stdout.trim(), expectedConfigFile);
    assert.equal(fs.existsSync(expectedJdHome), false);

    const pathJson = await runRelayctlWithStdin(['config', 'path', '--json'], isoEnv);
    assert.equal(pathJson.code, 0);
    const pathInfo = JSON.parse(pathJson.stdout);
    assert.equal(pathInfo.config_file, expectedConfigFile);
    assert.equal(pathInfo.relay_home, expectedRelayHome);
    assert.equal(pathInfo.state_dir, expectedStateDir);
    assert.equal(pathInfo.exists, false);

    // 2. Non-TTY init WITHOUT --api-key-stdin never blocks on an open stdin pipe
    const openStdinRes = await new Promise((resolve, reject) => {
      const child = spawn(RELAYCTL_BIN, ['init', '--no-prompt', '--json'], {
        env: isoEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('relayctl init blocked on open non-TTY stdin!'));
      }, 4000);
      child.stdout.on('data', (d) => {
        out += d.toString('utf8');
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
      // Intentionally leave child.stdin open until child exits.
    });
    assert.equal(openStdinRes.code, 0);
    const firstInit = JSON.parse(openStdinRes.out);
    assert.equal(firstInit.ok, true);
    assert.equal(firstInit.created, true);
    assert.equal(firstInit.config_file, expectedConfigFile);
    assert.equal(firstInit.config.base_url, undefined);
    assert.equal(firstInit.effective.base_url, '');
    assert.equal(firstInit.effective.base_url_configured, false);
    assert.equal(fs.statSync(expectedJdHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(expectedRelayHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(expectedStateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(expectedConfigFile).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(tmpHome, 'decoy-xdg-cfg')), false);
    assert.equal(fs.existsSync(path.join(tmpHome, 'decoy-xdg-state')), false);

    // 3. Mock gateway server + init --api-key-stdin + merge preserving existing fields
    const secretA = 'relay-rly05-secret-alpha-777';
    const secretB = 'relay-rly05-secret-beta-888';
    let activeExpectedKey = secretA;
    const mock = await createMockGatewayServer((req, res) => {
      if (req.url === '/v1/models') {
        if (req.headers.authorization !== `Bearer ${activeExpectedKey}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end('{"error":"unauthorized"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen3-coder-next' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const initStdinRes = await runRelayctlWithStdin(
      ['init', '--base-url', `${mock.baseUrl}/`, '--model', 'qwen3-coder-next', '--max-concurrent', '4', '--api-key-stdin', '--json'],
      isoEnv,
      `${secretA}\n`,
    );
    assert.equal(initStdinRes.code, 0, initStdinRes.stderr);
    assert.equal(initStdinRes.stdout.includes(secretA), false, 'init --json must redact api_key');
    assert.equal(initStdinRes.stderr.includes(secretA), false);
    const initPayload = JSON.parse(initStdinRes.stdout);
    assert.equal(initPayload.created, false);
    assert.equal(initPayload.api_key_source, 'stdin');
    assert.equal(initPayload.config.api_key, '<redacted>');
    assert.equal(initPayload.effective.api_key_configured, true);
    assert.equal(initPayload.effective.api_key, '<redacted>');
    assert.equal(initPayload.effective.base_url, mock.baseUrl);
    assert.equal(initPayload.effective.max_concurrent, 4);

    // Re-running init with only --wire-mode preserves api_key, base_url, model, max_concurrent
    const mergeRes = await runRelayctlWithStdin(['init', '--wire-mode', 'responses'], isoEnv);
    assert.equal(mergeRes.code, 0, mergeRes.stderr);
    assert.equal(mergeRes.stdout.includes(secretA), false, 'plain init output must redact api_key');
    assert.ok(mergeRes.stdout.includes('<redacted>'));
    const storedAfterMerge = JSON.parse(fs.readFileSync(expectedConfigFile, 'utf8'));
    assert.equal(storedAfterMerge.api_key, secretA);
    assert.equal(storedAfterMerge.model, 'qwen3-coder-next');
    assert.equal(storedAfterMerge.max_concurrent, 4);
    assert.equal(storedAfterMerge.wire_mode, 'responses');

    // 4. config show & config get redact api_key strictly
    const showRes = await runRelayctlWithStdin(['config', 'show', '--json'], isoEnv);
    assert.equal(showRes.code, 0);
    assert.equal(showRes.stdout.includes(secretA), false);
    const showData = JSON.parse(showRes.stdout);
    assert.equal(showData.effective.api_key_configured, true);
    assert.equal(showData.effective.api_key, '<redacted>');
    assert.equal(showData.file.api_key, '<redacted>');

    const getKeyPlain = await runRelayctlWithStdin(['config', 'get', 'api_key'], isoEnv);
    assert.equal(getKeyPlain.code, 0);
    assert.equal(getKeyPlain.stdout.trim(), '<redacted>');
    assert.equal(getKeyPlain.stdout.includes(secretA), false);

    const getKeyJson = await runRelayctlWithStdin(['config', 'get', 'api_key', '--json'], isoEnv);
    assert.equal(getKeyJson.code, 0);
    assert.equal(getKeyJson.stdout.includes(secretA), false);
    assert.equal(JSON.parse(getKeyJson.stdout).value, '<redacted>');

    // 5. config set / unset + validation rejections
    const setConc = await runRelayctlWithStdin(['config', 'set', 'max_concurrent', '6', '--json'], isoEnv);
    assert.equal(setConc.code, 0);
    assert.equal(JSON.parse(setConc.stdout).value, 6);

    const setWire = await runRelayctlWithStdin(['config', 'set', 'wire_mode', 'chat_bridge'], isoEnv);
    assert.equal(setWire.code, 0);

    const setKeyStdin = await runRelayctlWithStdin(['config', 'set', 'api_key', '--stdin', '--json'], isoEnv, `${secretB}\n`);
    assert.equal(setKeyStdin.code, 0);
    assert.equal(setKeyStdin.stdout.includes(secretB), false);
    assert.equal(JSON.parse(setKeyStdin.stdout).value, '<redacted>');
    assert.equal(fs.statSync(expectedConfigFile).mode & 0o777, 0o600);

    const setRetry = await runRelayctlWithStdin(['config', 'set', 'retry_max_attempts', '2'], isoEnv);
    assert.equal(setRetry.code, 0);
    const getRetry = await runRelayctlWithStdin(['config', 'get', 'retry_max_attempts'], isoEnv);
    assert.equal(getRetry.stdout.trim(), '2');

    const unsetRetry = await runRelayctlWithStdin(['config', 'unset', 'retry_max_attempts', '--json'], isoEnv);
    assert.equal(unsetRetry.code, 0);
    assert.equal(JSON.parse(unsetRetry.stdout).removed, true);
    assert.equal(JSON.parse(fs.readFileSync(expectedConfigFile, 'utf8')).retry_max_attempts, undefined);

    // Invalid mutations must exit non-zero and leave config.json unchanged
    const beforeBad = fs.readFileSync(expectedConfigFile, 'utf8');
    for (const badArgs of [
      ['config', 'set', 'unknown_key', 'val'],
      ['config', 'get', 'unknown_key'],
      ['config', 'unset', 'unknown_key'],
      ['config', 'set', 'base_url', 'ftp://bad.invalid'],
      ['config', 'set', 'max_concurrent', '0'],
      ['config', 'set', 'max_concurrent', '65'],
      ['config', 'set', 'max_concurrent', '-1'],
      ['config', 'set', 'max_concurrent', 'abc'],
      ['config', 'set', 'wire_mode', 'grpc'],
      ['config', 'set', 'retry_max_attempts', '11'],
      ['config', 'set', 'base_url', '--stdin'],
      ['config', 'set', 'api_key'],
      ['init', '--max-concurrent', '99'],
      ['init', '--api-key', 'a', '--api-key-stdin'],
      ['init', '--api-key-file', path.join(tmpHome, 'missing.key')],
    ]) {
      const badRes = await runRelayctlWithStdin(badArgs, isoEnv, '');
      assert.notEqual(badRes.code, 0, `Expected failure for ${badArgs.join(' ')}`);
    }
    assert.equal(fs.readFileSync(expectedConfigFile, 'utf8'), beforeBad);

    // 6. Launch relayd & doctor --probe purely from ~/.junk-drawer/relay/config.json (no RELAY_* env vars)
    activeExpectedKey = secretB;
    try {
      const docRes = await runRelayctlWithStdin(['doctor', '--probe', '--json'], isoEnv);
      assert.equal(docRes.code, 0, docRes.stderr || docRes.stdout);
      assert.equal(docRes.stdout.includes(secretB), false);
      const doc = JSON.parse(docRes.stdout);
      assert.equal(doc.ok, true);
      assert.equal(doc.daemon.reachable, true);
      assert.equal(doc.probe.ok, true);
      assert.equal(doc.probe.status, 200);
      assert.equal(doc.config.relay_home, expectedRelayHome);
      assert.equal(doc.config.config_file, expectedConfigFile);
      assert.equal(doc.config.state_dir, expectedStateDir);
      assert.equal(doc.config.socket_path, expectedSock);
      assert.equal(doc.config.max_concurrent, 6);
      assert.equal(doc.config.api_key_configured, true);
      assert.equal(fs.statSync(expectedSock).mode & 0o777, 0o600);
    } finally {
      await runRelayctlWithStdin(['shutdown'], isoEnv).catch(() => {});
    }

    // 7. init --api-key-file switches cleanly from inline api_key to file-backed key
    const keyFilePath = path.join(tmpHome, 'relay.key');
    const secretFile = 'relay-file-secret-999';
    fs.writeFileSync(keyFilePath, `${secretFile}\n`, { mode: 0o600 });
    const initFileRes = await runRelayctlWithStdin(
      ['init', '--api-key-file', keyFilePath, '--json'],
      isoEnv,
    );
    assert.equal(initFileRes.code, 0, initFileRes.stderr);
    assert.equal(initFileRes.stdout.includes(secretFile), false);
    const storedFileCfg = JSON.parse(fs.readFileSync(expectedConfigFile, 'utf8'));
    assert.equal(storedFileCfg.api_key, undefined);
    assert.equal(storedFileCfg.api_key_file, keyFilePath);
  });

  it('RLY-09 E2E: enforces config.json ceiling, per-model caps without head-of-line blocking, live reload via relayctl, and follow-up queueing on real relayd', async () => {
    const ctx = makeTempEnv('relay-int-rly09-');
    const relayHome = path.join(ctx.dir, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    const cfgFile = path.join(relayHome, 'config.json');
    const gate = createDeferred();
    registerCleanup(() => gate.resolve());

    const mock = await createMockGatewayServer(async (req, res, body) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'raw-ds' }, { id: 'raw-mn' }] }));
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const promptText = JSON.stringify(body.messages || []);
      if (promptText.includes('HOLD_TURN')) {
        await gate.promise;
      }
      writeChatSseChunks(res, { content: `OK:${body.model}` });
    });

    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        base_url: mock.baseUrl,
        max_concurrent: 1,
        models: {
          'deepseek-41-flash': { model: 'raw-ds', description: 'DS', max_concurrent: 2 },
          'mistral-nano': { model: 'raw-mn', description: 'MN', max_concurrent: 1 },
        },
      }),
      { mode: 0o600 },
    );

    const daemon = await startRelayDaemon(
      {
        socket_path: ctx.sock,
        state_dir: ctx.dir,
        config_path: cfgFile,
        quiet: true,
      },
      ctx.env,
    );
    registerCleanup(() => daemon.shutdown());

    const envWithCfg = { ...ctx.env, RELAY_CONFIG: cfgFile, RELAY_SOCK: ctx.sock, RELAY_STATE_DIR: ctx.dir };
    const pidBefore = (await rpcCall(ctx.sock, 'ping', {})).pid;

    // 1. Direct start RPC override > ceiling is rejected.
    await assert.rejects(
      () => rpcCall(ctx.sock, 'start', { prompt: 'over', cwd: ctx.dir, read_only: true, max_concurrent: 4 }),
      /relayctl config set max_concurrent 4/,
    );

    // 2. Start ds1 (running) and ds2 (queued at global cap 1).
    const ds1 = await runRelayctlWithStdin(
      ['start', '--cwd', ctx.dir, '--read-only', '--model', 'deepseek-41-flash', '--prompt', 'HOLD_TURN ds1'],
      envWithCfg,
    );
    assert.equal(ds1.code, 0, ds1.stderr);
    const ds1Json = JSON.parse(ds1.stdout);
    assert.equal(ds1Json.status, 'running');

    const ds2 = await runRelayctlWithStdin(
      ['start', '--cwd', ctx.dir, '--read-only', '--model', 'deepseek-41-flash', '--prompt', 'HOLD_TURN ds2'],
      envWithCfg,
    );
    assert.equal(ds2.code, 0, ds2.stderr);
    const ds2Json = JSON.parse(ds2.stdout);
    assert.equal(ds2Json.status, 'queued');

    // 3. Live raise max_concurrent 1 -> 3 via relayctl without restarting relayd: ds2 promotes immediately!
    const raiseRes = await runRelayctlWithStdin(['config', 'set', 'max_concurrent', '3', '--json'], envWithCfg);
    assert.equal(raiseRes.code, 0, raiseRes.stderr);
    assert.equal(JSON.parse(raiseRes.stdout).daemon_reloaded, true);
    assert.equal((await rpcCall(ctx.sock, 'ping', {})).pid, pidBefore);
    assert.equal((await rpcCall(ctx.sock, 'status', { job_id: ds2Json.job_id })).status, 'running');

    // 4. Start ds3 (queued behind deepseek-41-flash cap 2); mistral-nano runs immediately without HOL blocking!
    const ds3 = await runRelayctlWithStdin(
      ['start', '--cwd', ctx.dir, '--read-only', '--model', 'deepseek-41-flash', '--prompt', 'HOLD_TURN ds3'],
      envWithCfg,
    );
    assert.equal(ds3.code, 0, ds3.stderr);
    const ds3Json = JSON.parse(ds3.stdout);
    assert.equal(ds3Json.status, 'queued');

    const mn1 = await runRelayctlWithStdin(
      ['start', '--cwd', ctx.dir, '--read-only', '--model', 'mistral-nano', '--prompt', 'HOLD_TURN mn1'],
      envWithCfg,
    );
    assert.equal(mn1.code, 0, mn1.stderr);
    const mn1Json = JSON.parse(mn1.stdout);
    assert.equal(mn1Json.status, 'running');

    const stMid = await rpcCall(ctx.sock, 'status', {});
    assert.equal(stMid.active_count, 3);
    assert.equal(stMid.queued_count, 1);
    assert.equal(stMid.model_concurrency['deepseek-41-flash'].active_count, 2);
    assert.equal(stMid.model_concurrency['deepseek-41-flash'].queued_count, 1);
    assert.equal(stMid.model_concurrency['mistral-nano'].active_count, 1);

    // 5. Lower max_concurrent live 3 -> 1 while 3 active; cancel ds3 then follow-up send queues.
    const lowerRes = await runRelayctlWithStdin(['config', 'set', 'max_concurrent', '1', '--json'], envWithCfg);
    assert.equal(lowerRes.code, 0, lowerRes.stderr);
    assert.equal(JSON.parse(lowerRes.stdout).daemon_reloaded, true);
    assert.equal((await rpcCall(ctx.sock, 'cancel', { job_id: ds3Json.job_id })).status, 'cancelled');

    const followRes = await rpcCall(ctx.sock, 'send', { job_id: ds3Json.job_id, message: 'followup while full' });
    assert.equal(followRes.status, 'queued');
    assert.equal(followRes.action, 'turn_followup_queued');

    // 6. Unset max_concurrent live without restarting relayd.
    const unsetRes = await runRelayctlWithStdin(['config', 'unset', 'max_concurrent', '--json'], envWithCfg);
    assert.equal(unsetRes.code, 0, unsetRes.stderr);
    assert.equal(JSON.parse(unsetRes.stdout).daemon_reloaded, true);
    assert.equal((await rpcCall(ctx.sock, 'ping', {})).pid, pidBefore);
    assert.equal((await rpcCall(ctx.sock, 'status', {})).max_concurrent_ceiling, null);

    gate.resolve();
    for (const id of [ds1Json.job_id, ds2Json.job_id, mn1Json.job_id, ds3Json.job_id]) {
      const w = await rpcCall(ctx.sock, 'wait', { job_ids: [id], timeout_ms: 15_000 }, 20_000);
      assert.equal(w.timed_out, false);
      assert.equal(w.triggered.status, 'done');
    }
  });

  it('RLY-10 E2E: mock upstream captures reasoning_effort for global default, profile default, per-call override, concurrent jobs, live reload, and invalid RPC rejection', async () => {
    const ctx = makeTempEnv('relay-int-rly10-');
    const relayHome = path.join(ctx.dir, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    const cfgFile = path.join(relayHome, 'config.json');
    const seenByTag = new Map();

    const mock = await createMockGatewayServer(async (req, res, body) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'raw-fast' }, { id: 'raw-deep' }] }));
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const text = JSON.stringify(body.messages || []);
      const match = /EFFORT_TAG_([A-Z0-9_]+)/.exec(text);
      if (match) {
        seenByTag.set(match[1], {
          model: body.model,
          has_reasoning_effort: Object.prototype.hasOwnProperty.call(body, 'reasoning_effort'),
          reasoning_effort: body.reasoning_effort,
        });
      }
      writeChatSseChunks(res, { content: `EFFORT:${body.reasoning_effort ?? 'unset'}` });
    });

    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        base_url: mock.baseUrl,
        reasoning_effort: 'low',
        models: {
          fast: { model: 'raw-fast', description: 'Fast' },
          deep: { model: 'raw-deep', description: 'Deep', reasoning_effort: 'high' },
        },
      }),
      { mode: 0o600 },
    );

    const daemon = await startRelayDaemon(
      {
        socket_path: ctx.sock,
        state_dir: ctx.dir,
        config_path: cfgFile,
        quiet: true,
      },
      ctx.env,
    );
    registerCleanup(() => daemon.shutdown());

    const envWithCfg = { ...ctx.env, RELAY_CONFIG: cfgFile, RELAY_SOCK: ctx.sock, RELAY_STATE_DIR: ctx.dir };

    const waitDone = async (jobId) => {
      const w = await rpcCall(ctx.sock, 'wait', { job_ids: [jobId], timeout_ms: 15_000 }, 20_000);
      assert.equal(w.timed_out, false);
      assert.equal(w.triggered.status, 'done');
      return w.triggered;
    };

    // Invalid RPC reasoning_effort rejected cleanly.
    await assert.rejects(
      () => rpcCall(ctx.sock, 'start', { prompt: 'bad', cwd: ctx.dir, read_only: true, reasoning_effort: 'turbo' }),
      /none, minimal, low, medium, high, xhigh/,
    );

    // 1. Global config default ('low')
    const rGlobal = await runRelayctlWithStdin(
      ['start', '--cwd', ctx.dir, '--read-only', '--model', 'fast', '--prompt', 'EFFORT_TAG_GLOBAL'],
      envWithCfg,
    );
    assert.equal(rGlobal.code, 0, rGlobal.stderr);
    const snapGlobal = await waitDone(JSON.parse(rGlobal.stdout).job_id);
    assert.equal(snapGlobal.reasoning_effort, 'low');
    assert.equal(seenByTag.get('GLOBAL').reasoning_effort, 'low');

    // 2. Concurrent profile default ('high') and per-call override ('xhigh') on the same daemon.
    const [rProf, rOver] = await Promise.all([
      runRelayctlWithStdin(
        ['start', '--cwd', ctx.dir, '--read-only', '--model', 'deep', '--prompt', 'EFFORT_TAG_PROFILE'],
        envWithCfg,
      ),
      runRelayctlWithStdin(
        ['start', '--cwd', ctx.dir, '--read-only', '--model', 'deep', '--reasoning-effort', 'xhigh', '--prompt', 'EFFORT_TAG_OVERRIDE'],
        envWithCfg,
      ),
    ]);
    assert.equal(rProf.code, 0, rProf.stderr);
    assert.equal(rOver.code, 0, rOver.stderr);
    const [snapProf, snapOver] = await Promise.all([
      waitDone(JSON.parse(rProf.stdout).job_id),
      waitDone(JSON.parse(rOver.stdout).job_id),
    ]);
    assert.equal(snapProf.reasoning_effort, 'high');
    assert.equal(snapOver.reasoning_effort, 'xhigh');
    assert.equal(seenByTag.get('PROFILE').reasoning_effort, 'high');
    assert.equal(seenByTag.get('OVERRIDE').reasoning_effort, 'xhigh');

    // Global codex-home/config.toml must NOT be mutated with model_reasoning_effort.
    const codexToml = fs.readFileSync(path.join(ctx.dir, 'codex-home', 'config.toml'), 'utf8');
    assert.equal(codexToml.includes('model_reasoning_effort'), false);

    // 3. Live config set reasoning_effort medium updates subsequent jobs without restart.
    const setMed = await runRelayctlWithStdin(['config', 'set', 'reasoning_effort', 'medium', '--json'], envWithCfg);
    assert.equal(setMed.code, 0, setMed.stderr);
    assert.equal(JSON.parse(setMed.stdout).daemon_reloaded, true);

    const rMed = await runRelayctlWithStdin(
      ['start', '--cwd', ctx.dir, '--read-only', '--model', 'fast', '--prompt', 'EFFORT_TAG_RELOADED'],
      envWithCfg,
    );
    assert.equal(rMed.code, 0, rMed.stderr);
    const snapMed = await waitDone(JSON.parse(rMed.stdout).job_id);
    assert.equal(snapMed.reasoning_effort, 'medium');
    assert.equal(seenByTag.get('RELOADED').reasoning_effort, 'medium');
  });
});
