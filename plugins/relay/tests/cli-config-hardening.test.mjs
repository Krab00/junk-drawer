#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ensureRelayDirs,
  parseMaxConcurrent,
  resolveConfig,
  resolvePaths,
} from '../skills/relay/bin/lib/config.mjs';
import { formatPsTable, parseCliArgs } from '../skills/relay/bin/relayctl';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_ROOT = path.resolve(__dirname, '..');
const RELAYCTL_BIN = path.join(RELAY_ROOT, 'skills', 'relay', 'bin', 'relayctl');

const tempDirs = [];
const servers = [];

function makeTmpDir(prefix = 'relay-cli-harden-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runRelayctl(args, env = {}, { stdin = undefined } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [RELAYCTL_BIN, ...args],
      {
        env: {
          PATH: process.env.PATH || '',
          ...env,
        },
        timeout: 10_000,
      },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      },
    );
    if (stdin !== undefined) {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}

async function startMockDaemon(socketPath, handlers = {}) {
  const calls = [];
  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        calls.push(req);
        if (req.method === 'ping') {
          conn.write(`${JSON.stringify({ id: req.id, result: { ok: true, pid: process.pid } })}\n`);
          continue;
        }
        const fn = handlers[req.method];
        if (fn) {
          const result = fn(req.params);
          conn.write(`${JSON.stringify({ id: req.id, result })}\n`);
        } else {
          conn.write(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  servers.push(server);
  return { server, calls };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('RLY-06 Slice B: config.mjs hardening', () => {
  it('parseMaxConcurrent strictly rejects empty string, NaN, non-integers, < 1, and > 64', () => {
    assert.equal(parseMaxConcurrent(undefined, 8), 8);
    assert.equal(parseMaxConcurrent(null, 8), 8);
    assert.equal(parseMaxConcurrent(1), 1);
    assert.equal(parseMaxConcurrent('64'), 64);

    for (const bad of ['', '   ', 0, '0', -1, '-5', 65, '99', 1.5, '3.5', Number.NaN, 'abc', {}]) {
      assert.throws(() => parseMaxConcurrent(bad), /Invalid max_concurrent/, `expected error for ${JSON.stringify(bad)}`);
    }
  });

  it('empty options.api_key does not shadow env or config.json api_key', () => {
    const tmp = makeTmpDir();
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({ api_key: 'from-config-secret' }),
      { mode: 0o600 },
    );

    assert.equal(resolveConfig({ api_key: '' }, { HOME: tmp }).api_key, 'from-config-secret');
    assert.equal(resolveConfig({ api_key: '   ' }, { HOME: tmp }).api_key, 'from-config-secret');
    assert.equal(
      resolveConfig({ api_key: '' }, { HOME: tmp, RELAY_API_KEY: 'from-env-secret' }).api_key,
      'from-env-secret',
    );
    assert.equal(
      resolveConfig({ api_key: 'from-flag-secret' }, { HOME: tmp, RELAY_API_KEY: 'from-env-secret' }).api_key,
      'from-flag-secret',
    );
  });

  it('ensureRelayDirs rejects symlinks via lstatSync before chmodSync', () => {
    const tmp = makeTmpDir();
    const realTarget = path.join(tmp, 'real-target');
    fs.mkdirSync(realTarget, { mode: 0o755 });
    fs.chmodSync(realTarget, 0o755);

    const symRelayHome = path.join(tmp, 'symlink-relay-home');
    fs.symlinkSync(realTarget, symRelayHome);

    const paths = resolvePaths({ relay_home: symRelayHome }, { HOME: tmp });
    assert.throws(
      () => ensureRelayDirs(paths, { includeRelayHome: true, includeState: true }),
      /Refusing to use symlink/,
    );
    // Symlink target mode must NOT have been mutated to 0700.
    assert.equal(fs.statSync(realTarget).mode & 0o777, 0o755);

    // Also test stateDir being a symlink inside a real relayHome.
    const realHome2 = path.join(tmp, 'real-home-2');
    fs.mkdirSync(realHome2, { mode: 0o700 });
    const symState = path.join(realHome2, 'state');
    fs.symlinkSync(realTarget, symState);
    const paths2 = resolvePaths({ relay_home: realHome2 }, { HOME: tmp });
    assert.throws(
      () => ensureRelayDirs(paths2, { includeState: true }),
      /Refusing to use symlink/,
    );
    assert.equal(fs.statSync(realTarget).mode & 0o777, 0o755);
  });
});

describe('RLY-06 Slice B: relayctl CLI hardening', () => {
  it('parseCliArgs handles send messages starting with "-" and merges repeated --any flags', () => {
    const p1 = parseCliArgs(['send', 'job-1', '- fix lint']);
    assert.equal(p1.command, 'send');
    assert.deepEqual(p1.positionals, ['job-1', '- fix lint']);

    const p2 = parseCliArgs(['send', 'job-1', '--strict', '-v']);
    assert.deepEqual(p2.positionals, ['job-1', '--strict', '-v']);

    const p3 = parseCliArgs(['send', 'job-1', '--', '--message', 'literal']);
    assert.deepEqual(p3.positionals, ['job-1', '--message', 'literal']);

    const p4 = parseCliArgs(['send', '--job', 'job-1', '--message', '--strict']);
    assert.equal(p4.flags.job, 'job-1');
    assert.equal(p4.flags.message, '--strict');

    const p5 = parseCliArgs(['send', '--job', 'job-1', '- fix lint']);
    assert.equal(p5.flags.job, 'job-1');
    assert.deepEqual(p5.positionals, ['- fix lint']);

    const w1 = parseCliArgs(['wait', '--any', 'j1', '--any', 'j2', 'j3']);
    assert.deepEqual(w1.flags.any, ['j1', 'j2', 'j3']);

    const w2 = parseCliArgs(['wait', '--any=j1,j2', '--any=j3']);
    assert.deepEqual(w2.flags.any, ['j1', 'j2', 'j3']);
  });

  it('rejects --max-concurrent "", 0, 99 and invalid --sandbox at CLI level', async () => {
    const tmp = makeTmpDir();
    const baseEnv = { HOME: tmp };

    for (const val of ['', '0', '99', 'abc']) {
      const res = await runRelayctl(['start', '--prompt', 'hi', '--max-concurrent', val], baseEnv);
      assert.notEqual(res.code, 0, `expected failure for --max-concurrent ${JSON.stringify(val)}`);
      assert.match(res.stderr, /Invalid max_concurrent/);
    }

    const sock = path.join(tmp, 'mock.sock');
    await startMockDaemon(sock);
    const badSb = await runRelayctl(['start', '--socket', sock, '--prompt', 'hi', '--sandbox', 'unrestricted'], baseEnv);
    assert.notEqual(badSb.code, 0);
    assert.match(badSb.stderr, /Invalid sandbox/);
  });

  it('forwards config.json overrides on start to live relayd, handles send leading "-", and merges repeated --any', async () => {
    const tmp = makeTmpDir();
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const sock = path.join(stateDir, 'relayd.sock');
    const env = { HOME: tmp };

    const { calls } = await startMockDaemon(sock, {
      start: (params) => ({ job_id: 'job_live_1', thread_id: 'thr_1', status: 'running', echo_model: params.model }),
      send: (params) => ({ job_id: params.job_id, status: 'running', action: 'turn_steer' }),
      wait: (params) => ({ timed_out: false, job_ids: params.job_ids }),
    });

    // Write config.json via relayctl config set (simulating live update after relayd is already up).
    assert.equal((await runRelayctl(['config', 'set', 'base_url', 'https://cfg-live.example.invalid/v1'], env)).code, 0);
    assert.equal((await runRelayctl(['config', 'set', 'model', 'live-model-v1'], env)).code, 0);
    assert.equal((await runRelayctl(['config', 'set', 'wire_mode', 'responses'], env)).code, 0);
    assert.equal((await runRelayctl(['config', 'set', 'max_concurrent', '12'], env)).code, 0);
    assert.equal((await runRelayctl(['config', 'set', 'api_key', 'live-cfg-key-123'], env)).code, 0);

    // Run `relayctl start` without any flags or env vars -> must forward all config.json values to live relayd!
    const start1 = await runRelayctl(['start', '--prompt', 'Use updated config'], env);
    assert.equal(start1.code, 0, start1.stderr);
    const startRpc1 = calls.find((c) => c.method === 'start');
    assert.ok(startRpc1);
    assert.equal(startRpc1.params.base_url, 'https://cfg-live.example.invalid/v1');
    assert.equal(startRpc1.params.api_key, 'live-cfg-key-123');
    assert.equal(startRpc1.params.model, 'live-model-v1');
    assert.equal(startRpc1.params.wire_mode, 'responses');
    assert.equal(startRpc1.params.max_concurrent, 12);

    // Update model again in config.json without restarting daemon -> next start sees new model immediately.
    assert.equal((await runRelayctl(['config', 'set', 'model', 'live-model-v2'], env)).code, 0);
    const start2 = await runRelayctl(['start', '--prompt', 'Second job'], env);
    assert.equal(start2.code, 0, start2.stderr);
    const startRpcs = calls.filter((c) => c.method === 'start');
    assert.equal(startRpcs[1].params.model, 'live-model-v2');

    // Test `relayctl send` with leading "-" both positionally and via --job/--message.
    const sendPos = await runRelayctl(['send', 'job_live_1', '- fix lint'], env);
    assert.equal(sendPos.code, 0, sendPos.stderr);
    const sendFlag = await runRelayctl(['send', '--job', 'job_live_1', '--message', '--strict'], env);
    assert.equal(sendFlag.code, 0, sendFlag.stderr);
    const sendRpcs = calls.filter((c) => c.method === 'send');
    assert.equal(sendRpcs[0].params.job_id, 'job_live_1');
    assert.equal(sendRpcs[0].params.message, '- fix lint');
    assert.equal(sendRpcs[1].params.job_id, 'job_live_1');
    assert.equal(sendRpcs[1].params.message, '--strict');

    // Test repeated `--any` merges and deduplicates.
    const waitRes = await runRelayctl(['wait', '--any', 'j1', '--any', 'j2', '--any', 'j1', '--timeout', '1s'], env);
    assert.equal(waitRes.code, 0, waitRes.stderr);
    const waitRpc = calls.find((c) => c.method === 'wait');
    assert.deepEqual(waitRpc.params.job_ids, ['j1', 'j2']);
  });

  it('recovers stale relayd.spawn.lock, serializes concurrent auto-spawns to one relayd, and prints updated --help docs', async () => {
    const tmp = makeTmpDir();
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const spawnLock = path.join(stateDir, 'relayd.spawn.lock');
    // Dead PID lock file must be recovered cleanly when relayctl runs ensureDaemon.
    fs.writeFileSync(spawnLock, JSON.stringify({ pid: 999999, started_at: Date.now() - 60_000, token: 'stale' }), { mode: 0o600 });

    const env = { HOME: tmp, RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin' };
    try {
      // Fire 4 concurrent `relayctl status` calls against a cold state dir -> all converge on 1 daemon cleanly.
      const results = await Promise.all([
        runRelayctl(['status'], env),
        runRelayctl(['status'], env),
        runRelayctl(['status'], env),
        runRelayctl(['status'], env),
      ]);
      for (const r of results) {
        assert.equal(r.code, 0, `concurrent status failed: ${r.stderr}`);
        const parsed = JSON.parse(r.stdout);
        assert.ok(Array.isArray(parsed.jobs));
      }
      // Spawn lock must be cleaned up after daemon startup.
      assert.equal(fs.existsSync(spawnLock), false);
    } finally {
      await runRelayctl(['shutdown'], env);
    }

    // Running `help` documents --instructions, --sandbox, --job/--message, and doctor [--json].
    const helpRes = await runRelayctl(['--help'], { HOME: tmp });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /ps \[--all \| --active \| --done\] \[--limit <N>\] \[--no-spawn\] \[--json\]/);
    assert.match(helpRes.stdout, /--instructions/);
    assert.match(helpRes.stdout, /--sandbox/);
    assert.match(helpRes.stdout, /send --job <job_id> --message <message>/);
    assert.match(helpRes.stdout, /doctor \[--probe\] \[--no-spawn\] \[--json\]/);
  });

  it('keeps SKILL.md and README.md accurate and free of ../ references', () => {
    const skillMd = fs.readFileSync(path.join(RELAY_ROOT, 'skills', 'relay', 'SKILL.md'), 'utf8');
    const readmeMd = fs.readFileSync(path.join(RELAY_ROOT, 'README.md'), 'utf8');

    assert.equal(skillMd.includes('../'), false, 'SKILL.md must not contain ../ references');
    assert.match(skillMd, /^argument-hint:.*context.*mcp.*shutdown/m);
    assert.match(skillMd, /WorkerStart.*sandbox/);
    assert.match(skillMd, /\.\/bin\/relayctl send --job <job_id> --message/);
    assert.match(readmeMd, /api_key` is never a `WorkerStart` argument/);
    assert.match(skillMd, /\.\/bin\/relayctl ps /);
    assert.match(readmeMd, /\.\/bin\/relayctl ps /);
    assert.match(readmeMd, /\.\/bin\/relayctl send --job <job_id> --message/);
  });
});

describe('relayctl ps', () => {
  it('prints clean empty output and NEVER spawns relayd when socket is missing or dead', async () => {
    const tmp = makeTmpDir('relay-ps-nospawn-');
    const env = { HOME: tmp, RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin' };
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');

    const resHuman = await runRelayctl(['ps'], env);
    assert.equal(resHuman.code, 0, resHuman.stderr);
    assert.equal(resHuman.stdout.trim(), 'No active relay workers.');
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.pid')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.spawn.lock')), false);

    const resJson = await runRelayctl(['ps', '--json'], env);
    assert.equal(resJson.code, 0, resJson.stderr);
    assert.deepEqual(JSON.parse(resJson.stdout), { ok: true, running: false, jobs: [] });
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    // Explicit --no-spawn is also accepted cleanly.
    const resNoSpawn = await runRelayctl(['ps', '--no-spawn', '--active'], env);
    assert.equal(resNoSpawn.code, 0, resNoSpawn.stderr);
    assert.equal(resNoSpawn.stdout.trim(), 'No active relay workers.');

    // Stale/unconnectable socket file must also return clean empty output without spawning.
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'relayd.sock'), '');
    const resStale = await runRelayctl(['ps', '--json'], env);
    assert.equal(resStale.code, 0, resStale.stderr);
    assert.deepEqual(JSON.parse(resStale.stdout), { ok: true, running: false, jobs: [] });
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.pid')), false);
  });

  it('formats active, ask_boss, queued, done, failed, and cancelled jobs cleanly, supports filters/--limit/--json, strips ANSI/control chars, and redacts secrets', async () => {
    const tmp = makeTmpDir('relay-ps-live-');
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const sock = path.join(stateDir, 'relayd.sock');
    const secret = 'relay-super-secret-token-9876';
    const now = Date.now();
    const env = { HOME: tmp, RELAY_API_KEY: secret };

    const mockJobs = [
      {
        job_id: 'job_run_1',
        status: 'running',
        model: 'qwen/qwen3-coder-next',
        label: 'Audit auth module',
        active_step_label: `bash: rg ${secret}\x1b[31m\x07 src/`,
        started_at: now - 12_500,
        updated_at: now - 100,
        usage: { total_tokens: 24_000, input_tokens: 20_000, output_tokens: 4_000, cached_tokens: 0 },
      },
      {
        job_id: 'job_ask_2',
        status: 'waiting_for_boss',
        model: 'deepseek-v4',
        label: 'Refactor bridge',
        pending_question: `Keep legacy endpoint with ${secret}\x1b]0;evil\x07?`,
        started_at: now - 125_000,
        updated_at: now - 200,
        usage: { total_tokens: 3_500, input_tokens: 3_000, output_tokens: 500, cached_tokens: 0 },
      },
      {
        job_id: 'job_queue_3',
        status: 'queued',
        model: null,
        label: 'Queued lint pass',
        created_at: now - 5_000,
        updated_at: now - 300,
        usage: null,
      },
      {
        job_id: 'job_done_4',
        status: 'done',
        model: 'gpt-5.6-sol',
        label: `Completed review for ${secret}`,
        started_at: now - 90_000,
        completed_at: now - 30_000,
        updated_at: now - 400,
        usage: { total_tokens: 1_200_000 },
      },
      {
        job_id: 'job_fail_5',
        status: 'failed',
        model: 'deepseek-v4',
        label: 'Broken deploy',
        error: `HTTP 401 with ${secret}`,
        started_at: now - 40_000,
        completed_at: now - 35_000,
        updated_at: now - 500,
      },
      {
        job_id: 'job_stop_6',
        status: 'cancelled',
        model: 'qwen3-coder-next',
        label: 'Cancelled benchmark',
        started_at: now - 20_000,
        completed_at: now - 10_000,
        updated_at: now - 600,
      },
    ];

    await startMockDaemon(sock, {
      status: () => ({ jobs: mockJobs }),
    });

    // Default (--all): shows all 6 jobs with aligned columns, redacted secrets, and no ANSI/control chars.
    const resAll = await runRelayctl(['ps'], env);
    assert.equal(resAll.code, 0, resAll.stderr);
    assert.match(resAll.stdout, /^ID\s+STATE\s+MODEL\s+STEP\/ACTIVITY\s+AGE\s+TOKENS/m);
    assert.match(resAll.stdout, /job_run_1\s+● run\s+qwen3-coder-next\s+bash: rg <redacted> src\/\s+\d+s\s+24k/);
    assert.match(resAll.stdout, /job_ask_2\s+❓ ask\s+deepseek-v4\s+ask_boss: Keep legacy endpoint with <redacted>\?\s+2m\s+3\.5k/);
    assert.match(resAll.stdout, /job_queue_3\s+⏳ queue\s+—\s+Queued lint pass\s+\d+s\s+—/);
    assert.match(resAll.stdout, /job_done_4\s+✓ done\s+gpt-5\.6-sol\s+Completed review for <redacted>\s+1m\s+1\.2M/);
    assert.match(resAll.stdout, /job_fail_5\s+✗ fail\s+deepseek-v4\s+HTTP 401 with <redacted>\s+5s\s+—/);
    assert.match(resAll.stdout, /job_stop_6\s+■ stop\s+qwen3-coder-next\s+Cancelled benchmark\s+10s\s+—/);
    assert.equal(resAll.stdout.includes(secret), false, 'must never leak secret in human output');
    assert.equal(/\x1b|[\u0000-\u0008\u000b-\u001f\u007f]/.test(resAll.stdout), false, 'must strip ANSI and control chars');

    // --active filter shows only running/waiting_for_boss/queued.
    const resActive = await runRelayctl(['ps', '--active'], env);
    assert.equal(resActive.code, 0, resActive.stderr);
    assert.match(resActive.stdout, /job_run_1/);
    assert.match(resActive.stdout, /job_ask_2/);
    assert.match(resActive.stdout, /job_queue_3/);
    assert.doesNotMatch(resActive.stdout, /job_done_4/);
    assert.doesNotMatch(resActive.stdout, /job_fail_5/);
    assert.doesNotMatch(resActive.stdout, /job_stop_6/);

    // --done filter shows only done/failed/cancelled.
    const resDone = await runRelayctl(['ps', '--done'], env);
    assert.equal(resDone.code, 0, resDone.stderr);
    assert.doesNotMatch(resDone.stdout, /job_run_1/);
    assert.match(resDone.stdout, /job_done_4/);
    assert.match(resDone.stdout, /job_fail_5/);
    assert.match(resDone.stdout, /job_stop_6/);

    // --limit + --json filters and redacts JSON fields too.
    const resJson = await runRelayctl(['ps', '--active', '--limit', '2', '--json'], env);
    assert.equal(resJson.code, 0, resJson.stderr);
    assert.equal(resJson.stdout.includes(secret), false, 'must never leak secret in --json output');
    const parsed = JSON.parse(resJson.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.running, true);
    assert.equal(parsed.filter, 'active');
    assert.equal(parsed.total, 6);
    assert.equal(parsed.jobs.length, 2);
    assert.deepEqual(parsed.jobs.map((j) => j.job_id), ['job_run_1', 'job_ask_2']);
    assert.equal(parsed.jobs[0].active_step_label.includes('<redacted>'), true);
    assert.equal(parsed.jobs[1].pending_question.includes('<redacted>'), true);

    // Invalid flag combinations fail cleanly.
    const badCombo = await runRelayctl(['ps', '--active', '--done'], env);
    assert.notEqual(badCombo.code, 0);
    assert.match(badCombo.stderr, /mutually exclusive/);

    const badLimit = await runRelayctl(['ps', '--limit', '0'], env);
    assert.notEqual(badLimit.code, 0);
    assert.match(badLimit.stderr, /Invalid --limit/);

    // Direct unit check on formatPsTable helper.
    const direct = formatPsTable(mockJobs.slice(0, 2), { secrets: new Set([secret]), now });
    assert.equal(direct.includes(secret), false);
    assert.match(direct, /● run/);
    assert.match(direct, /❓ ask/);
  });
});

describe('fail-closed unconfigured base_url behavior', () => {
  it('handles passive commands cleanly and fails closed on start and doctor --probe when base_url is unset', async () => {
    const tmp = makeTmpDir('relay-fail-closed-');
    const env = { HOME: tmp, RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin' };
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');

    // Passive commands work cleanly with empty base_url (no throw)
    const showRes = await runRelayctl(['config', 'show', '--json'], env);
    assert.equal(showRes.code, 0, showRes.stderr);
    const showData = JSON.parse(showRes.stdout);
    assert.equal(showData.effective.base_url, '');
    assert.equal(showData.effective.base_url_configured, false);
    assert.equal(showData.effective.sources.base_url, 'unset');

    const getRes = await runRelayctl(['config', 'get', 'base_url', '--json'], env);
    assert.equal(getRes.code, 0, getRes.stderr);
    const getData = JSON.parse(getRes.stdout);
    assert.equal(getData.value, '');
    assert.equal(getData.configured, false);
    assert.equal(getData.source, 'unset');

    // init without --base-url or RELAY_BASE_URL leaves base_url unset and prints next-step hint
    const initPlain = await runRelayctl(['init', '--no-prompt'], env);
    assert.equal(initPlain.code, 0, initPlain.stderr);
    assert.match(initPlain.stdout, /base_url:\s+\(unset\)/);
    assert.match(initPlain.stdout, /relayctl config set base_url/);
    const storedCfg = JSON.parse(fs.readFileSync(path.join(tmp, '.junk-drawer', 'relay', 'config.json'), 'utf8'));
    assert.equal(storedCfg.base_url, undefined);

    // start fails closed without spawning relayd
    const startFail = await runRelayctl(['start', '--prompt', 'hello'], env);
    assert.notEqual(startFail.code, 0);
    assert.match(startFail.stderr, /base_url is not configured/);
    assert.match(startFail.stderr, /RELAY_BASE_URL/);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    // doctor --no-spawn --probe fails closed with structured JSON (no fetch crash)
    const docProbe = await runRelayctl(['doctor', '--no-spawn', '--probe', '--json'], env);
    assert.notEqual(docProbe.code, 0);
    const docJson = JSON.parse(docProbe.stdout);
    assert.equal(docJson.ok, false);
    assert.equal(docJson.base_url_configured, false);
    assert.equal(docJson.config.base_url, '');
    assert.equal(docJson.config.base_url_configured, false);
    assert.ok(Array.isArray(docJson.issues) && docJson.issues.some((m) => /base_url is not configured/.test(m)));
    assert.equal(docJson.probe.ok, false);
    assert.match(docJson.probe.error, /base_url is not configured/);

    // init picks up RELAY_BASE_URL when set
    const initEnv = await runRelayctl(['init', '--no-prompt', '--json'], {
      ...env,
      RELAY_BASE_URL: 'http://127.0.0.1:4000/v1/',
    });
    assert.equal(initEnv.code, 0, initEnv.stderr);
    const initEnvJson = JSON.parse(initEnv.stdout);
    assert.equal(initEnvJson.config.base_url, 'http://127.0.0.1:4000/v1');
    assert.equal(initEnvJson.effective.base_url_configured, true);
  });
});

describe('relayctl models and agy-hook', () => {
  it('supports models list, add (--api-key-stdin, --api-key-file, --default), default, rm, and redacts secrets everywhere', async () => {
    const tmp = makeTmpDir('relay-models-cli-');
    const env = { HOME: tmp, RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin' };
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');
    const configFile = path.join(tmp, '.junk-drawer', 'relay', 'config.json');

    // Empty list never spawns daemon.
    const emptyList = await runRelayctl(['models', 'list', '--json'], env);
    assert.equal(emptyList.code, 0, emptyList.stderr);
    assert.deepEqual(JSON.parse(emptyList.stdout), {
      ok: true,
      config_file: configFile,
      default_model: null,
      models: [],
    });
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    // Preserve pre-existing config keys when adding models.
    assert.equal((await runRelayctl(['config', 'set', 'base_url', 'https://api.example.com/v1'], env)).code, 0);

    // Add fast model with --api-key-stdin and --default.
    const addFast = await runRelayctl(
      [
        'models',
        'add',
        'fast',
        '--model',
        'gpt-5.4-mini',
        '--description',
        'Fast and cheap for search and tests',
        '--api-key-stdin',
        '--default',
        '--json',
      ],
      env,
      { stdin: 'fast-stdin-secret-1234\n' },
    );
    assert.equal(addFast.code, 0, addFast.stderr);
    assert.equal(addFast.stdout.includes('fast-stdin-secret-1234'), false, 'models add must not leak api_key');
    const addFastJson = JSON.parse(addFast.stdout);
    assert.equal(addFastJson.ok, true);
    assert.equal(addFastJson.action, 'added');
    assert.equal(addFastJson.is_default, true);
    assert.equal(addFastJson.model.model, 'gpt-5.4-mini');
    assert.equal(addFastJson.model.api_key_configured, true);
    assert.equal('api_key' in addFastJson.model, false);

    // Add local model with --api-key-file, --base-url, --wire-mode.
    const keyFilePath = path.join(tmp, 'local.key');
    fs.writeFileSync(keyFilePath, 'local-file-secret-5678\n', { mode: 0o600 });
    const addLocal = await runRelayctl(
      [
        'models',
        'add',
        'local',
        '--model',
        'qwen3-coder',
        '--description',
        'Local model for refactoring',
        '--base-url',
        'http://127.0.0.1:8000/v1/',
        '--api-key-file',
        keyFilePath,
        '--wire-mode',
        'responses',
        '--json',
      ],
      env,
    );
    assert.equal(addLocal.code, 0, addLocal.stderr);
    assert.equal(addLocal.stdout.includes('local-file-secret-5678'), false);
    const addLocalJson = JSON.parse(addLocal.stdout);
    assert.equal(addLocalJson.model.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(addLocalJson.model.wire_mode, 'responses');
    assert.equal(addLocalJson.model.api_key_file, keyFilePath);
    assert.equal(addLocalJson.model.api_key_configured, true);

    // Mutual exclusion on key flags.
    const badKeyCombo = await runRelayctl(
      ['models', 'add', 'bad', '--description', 'Bad', '--api-key', 'tok-1', '--api-key-file', keyFilePath],
      env,
    );
    assert.notEqual(badKeyCombo.code, 0);
    assert.match(badKeyCombo.stderr, /mutually exclusive/);

    // Verify `relayctl models` (bare) and `relayctl models list --json` and `config show --json` redact nested api_key.
    const humanList = await runRelayctl(['models'], env);
    assert.equal(humanList.code, 0, humanList.stderr);
    assert.match(humanList.stdout, /fast \(default\)/);
    assert.match(humanList.stdout, /local/);
    assert.equal(humanList.stdout.includes('fast-stdin-secret-1234'), false);
    assert.equal(humanList.stdout.includes('local-file-secret-5678'), false);

    const cfgShow = await runRelayctl(['config', 'show', '--json'], env);
    assert.equal(cfgShow.code, 0, cfgShow.stderr);
    assert.equal(cfgShow.stdout.includes('fast-stdin-secret-1234'), false);
    const cfgShowJson = JSON.parse(cfgShow.stdout);
    assert.equal(cfgShowJson.file.base_url, 'https://api.example.com/v1');
    assert.equal(cfgShowJson.file.models.fast.api_key, '<redacted>');
    assert.equal(cfgShowJson.effective.model, 'gpt-5.4-mini');
    assert.equal(cfgShowJson.effective.model_profile, 'fast');
    assert.equal(cfgShowJson.effective.models_count, 2);

    // `models default` switches default and rejects unknown model names.
    const badDefault = await runRelayctl(['models', 'default', 'nope'], env);
    assert.notEqual(badDefault.code, 0);
    assert.match(badDefault.stderr, /not configured/);

    const setDefault = await runRelayctl(['models', 'default', 'local', '--json'], env);
    assert.equal(setDefault.code, 0, setDefault.stderr);
    assert.equal(JSON.parse(setDefault.stdout).default_model, 'local');

    // `relayctl start` resolves profile alias and forwards resolved base_url/api_key/model/wire_mode to mock daemon.
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const sock = path.join(stateDir, 'relayd.sock');
    const { calls } = await startMockDaemon(sock, {
      start: () => ({ job_id: 'job_m1', thread_id: 'thr_m1', status: 'running' }),
    });
    const startRes = await runRelayctl(['start', '--prompt', 'Use local default'], env);
    assert.equal(startRes.code, 0, startRes.stderr);
    const startCall = calls.find((c) => c.method === 'start');
    assert.equal(startCall.params.model, 'qwen3-coder');
    assert.equal(startCall.params.model_resolved, true);
    assert.equal(startCall.params.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(startCall.params.api_key, 'local-file-secret-5678');
    assert.equal(startCall.params.wire_mode, 'responses');

    // `models rm` clears default when removing default model, and deletes `models` key when last entry removed.
    const rmLocal = await runRelayctl(['models', 'rm', 'local', '--json'], env);
    assert.equal(rmLocal.code, 0, rmLocal.stderr);
    const rmLocalJson = JSON.parse(rmLocal.stdout);
    assert.equal(rmLocalJson.removed, 'local');
    assert.equal(rmLocalJson.default_cleared, true);

    const rmFast = await runRelayctl(['models', 'remove', 'fast', '--json'], env);
    assert.equal(rmFast.code, 0, rmFast.stderr);
    assert.equal(JSON.parse(rmFast.stdout).default_cleared, false);

    const finalStored = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(finalStored.models, undefined);
    assert.equal(finalStored.model, undefined);
    assert.equal(finalStored.base_url, 'https://api.example.com/v1');

    // Removing unknown model fails cleanly.
    const rmMissing = await runRelayctl(['models', 'rm', 'fast'], env);
    assert.notEqual(rmMissing.code, 0);
    assert.match(rmMissing.stderr, /not configured/);

    // --help documents models subcommands.
    const helpRes = await runRelayctl(['--help'], env);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /relayctl models \[list\] \[--json\]/);
    assert.match(helpRes.stdout, /relayctl models add <name>/);
    assert.match(helpRes.stdout, /relayctl models rm <name>/);
    assert.match(helpRes.stdout, /relayctl models default <name>/);
  });

  it('agy-hook SessionStart emits {} when empty/subagent/malformed and valid injectSteps JSON when populated without leaking secrets or spawning daemon', async () => {
    const tmp = makeTmpDir('relay-agy-hook-');
    const env = { HOME: tmp, RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin' };
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    const stateDir = path.join(relayHome, 'state');

    // 1. Empty config -> {}
    const resEmpty = await runRelayctl(['agy-hook', 'SessionStart'], env, { stdin: '{}' });
    assert.equal(resEmpty.code, 0, resEmpty.stderr);
    assert.equal(resEmpty.stdout, '{}\n');
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    // 2. Populated catalog -> valid injectSteps protojson without secrets, raw base_url, api_key_file, or uppercase KEY
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        model: 'fast',
        models: {
          fast: {
            model: 'gpt-5.4-mini',
            description: 'Fast and cheap for search and tests',
            api_key: 'hook-secret-should-not-leak',
          },
          local: {
            model: 'qwen3-coder',
            description: 'Local model for refactoring',
            base_url: 'http://127.0.0.1:8000/v1',
            api_key_file: '/tmp/missing-local.key',
            wire_mode: 'responses',
          },
        },
      }),
      { mode: 0o600 },
    );

    const resPop = await runRelayctl(['agy-hook', 'SessionStart'], env, { stdin: '{}' });
    assert.equal(resPop.code, 0, resPop.stderr);
    assert.equal(resPop.stdout.trim().split('\n').length, 1, 'must emit single-line JSON');
    const parsed = JSON.parse(resPop.stdout);
    assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1);
    const msg = parsed.injectSteps[0]?.systemMessage?.systemMessage;
    assert.equal(typeof msg, 'string');
    assert.match(msg, /^\[relay\]\nConfigured relay models/);
    assert.match(msg, /- fast \(default\) \[gpt-5\.4-mini\]: Fast and cheap for search and tests/);
    assert.match(msg, /- local \[qwen3-coder\] \(responses, custom endpoint\): Local model for refactoring/);
    assert.match(msg, /--model <name>/);
    assert.equal(msg.includes('hook-secret-should-not-leak'), false);
    assert.equal(msg.includes('/tmp/missing-local.key'), false);
    assert.equal(msg.includes('127.0.0.1:8000'), false);
    assert.equal(msg.includes('KEY'), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    // 3. Subagent signals -> {}
    const resSub1 = await runRelayctl(['agy-hook', 'SessionStart'], env, {
      stdin: JSON.stringify({ isSubagent: true }),
    });
    assert.equal(resSub1.code, 0);
    assert.equal(resSub1.stdout, '{}\n');

    const resSub2 = await runRelayctl(['agy-hook', 'SessionStart'], env, {
      stdin: JSON.stringify({ parentConversationId: 'conv-parent-1' }),
    });
    assert.equal(resSub2.code, 0);
    assert.equal(resSub2.stdout, '{}\n');

    const resSub3 = await runRelayctl(['agy-hook', 'SessionStart'], { ...env, AGY_SUBAGENT: '1' }, { stdin: '{}' });
    assert.equal(resSub3.code, 0);
    assert.equal(resSub3.stdout, '{}\n');

    // 4. Malformed config.json -> fail-open {}, exit 0
    fs.writeFileSync(path.join(relayHome, 'config.json'), '{not valid json', { mode: 0o600 });
    const resMalformed = await runRelayctl(['agy-hook', 'SessionStart'], env, { stdin: '{}' });
    assert.equal(resMalformed.code, 0);
    assert.equal(resMalformed.stdout, '{}\n');

    // 5. Invalid models schema (non-object) -> fail-open {}, exit 0
    fs.writeFileSync(path.join(relayHome, 'config.json'), JSON.stringify({ models: ['bad'] }), { mode: 0o600 });
    const resBadModels = await runRelayctl(['agy-hook', 'SessionStart'], env, { stdin: '{}' });
    assert.equal(resBadModels.code, 0);
    assert.equal(resBadModels.stdout, '{}\n');

    // 6. Defense-in-depth: secret accidentally placed in description (including from api_key_file) is redacted
    const keyFile = path.join(relayHome, 'extra.key');
    fs.writeFileSync(keyFile, 'file-secret-in-desc-888\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        models: {
          fast: {
            description: 'Uses inline-secret-in-desc-777 and file-secret-in-desc-888',
            api_key: 'inline-secret-in-desc-777',
          },
          extra: {
            description: 'Extra profile',
            api_key_file: './extra.key',
          },
        },
      }),
      { mode: 0o600 },
    );
    const resRedactedHook = await runRelayctl(['agy-hook', 'SessionStart'], env, { stdin: '{}' });
    assert.equal(resRedactedHook.code, 0);
    assert.equal(resRedactedHook.stdout.includes('inline-secret-in-desc-777'), false);
    assert.equal(resRedactedHook.stdout.includes('file-secret-in-desc-888'), false);
    const redactedMsg = JSON.parse(resRedactedHook.stdout).injectSteps[0].systemMessage.systemMessage;
    assert.match(redactedMsg, /Uses <redacted> and <redacted>/);

    // 7. Reject prototype-property keys and normalize hand-edited whitespace keys in models add / rm
    const protoAdd = await runRelayctl(['models', 'add', '__proto__', '--description', 'Bad proto'], env);
    assert.notEqual(protoAdd.code, 0);
    assert.match(protoAdd.stderr, /reserved property name/);

    const ctorAdd = await runRelayctl(['models', 'add', 'constructor', '--description', 'Bad ctor'], env);
    assert.notEqual(ctorAdd.code, 0);
    assert.match(ctorAdd.stderr, /reserved property name/);

    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        models: {
          ' fast ': { description: 'Hand-edited padded key' },
        },
      }),
      { mode: 0o600 },
    );
    const addClean = await runRelayctl(['models', 'add', 'fast', '--description', 'Normalized fast', '--json'], env);
    assert.equal(addClean.code, 0, addClean.stderr);
    const storedAfterAdd = JSON.parse(fs.readFileSync(path.join(relayHome, 'config.json'), 'utf8'));
    assert.deepEqual(Object.keys(storedAfterAdd.models), ['fast']);
    assert.equal(storedAfterAdd.models.fast.description, 'Normalized fast');

    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        models: {
          ' fast ': { description: 'Hand-edited padded key' },
        },
      }),
      { mode: 0o600 },
    );
    const rmPadded = await runRelayctl(['models', 'rm', 'fast', '--json'], env);
    assert.equal(rmPadded.code, 0, rmPadded.stderr);
    const storedAfterRm = JSON.parse(fs.readFileSync(path.join(relayHome, 'config.json'), 'utf8'));
    assert.equal(storedAfterRm.models, undefined);
  });

  it('0.3.1 CLI hardening: read-only+sandbox conflict, model_resolved wire_mode, models add merge, safe key files, error redaction, and agy-hook LS subagent + RELAY_MODEL', async () => {
    const tmp = makeTmpDir('relay-031-cli-');
    const env = { HOME: tmp, RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin' };
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    const stateDir = path.join(relayHome, 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const sock = path.join(stateDir, 'relayd.sock');

    // 1. --read-only combined with non-read-only --sandbox fails closed in CLI.
    const { calls } = await startMockDaemon(sock, {
      start: () => ({ job_id: 'job_031', thread_id: 'thr_031', status: 'running' }),
    });
    assert.equal((await runRelayctl(['config', 'set', 'base_url', 'https://api.example.com/v1'], env)).code, 0);

    const conflictRes = await runRelayctl(
      ['start', '--prompt', 'Bad combo', '--read-only', '--sandbox', 'workspace-write'],
      env,
    );
    assert.notEqual(conflictRes.code, 0);
    assert.match(conflictRes.stderr, /--read-only cannot be combined with --sandbox workspace-write/);
    assert.equal(calls.filter((c) => c.method === 'start').length, 0);

    // 2. models add updates preserve omitted optional fields, while explicit key flags replace the opposite key field.
    const keyFile1 = path.join(tmp, 'model1.key');
    fs.writeFileSync(keyFile1, 'model1-file-secret-111\n', { mode: 0o600 });
    const addInitial = await runRelayctl(
      [
        'models',
        'add',
        'coder',
        '--model',
        'qwen3-coder',
        '--description',
        'Initial coder desc',
        '--base-url',
        'http://127.0.0.1:8000/v1',
        '--wire-mode',
        'responses',
        '--api-key-file',
        keyFile1,
        '--json',
      ],
      env,
    );
    assert.equal(addInitial.code, 0, addInitial.stderr);

    // Update ONLY description -> must preserve model, base_url, wire_mode, api_key_file!
    const updateDesc = await runRelayctl(
      ['models', 'add', 'coder', '--description', 'Updated coder desc', '--json'],
      env,
    );
    assert.equal(updateDesc.code, 0, updateDesc.stderr);
    const updateDescJson = JSON.parse(updateDesc.stdout);
    assert.equal(updateDescJson.action, 'updated');
    assert.equal(updateDescJson.model.description, 'Updated coder desc');
    assert.equal(updateDescJson.model.model, 'qwen3-coder');
    assert.equal(updateDescJson.model.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(updateDescJson.model.wire_mode, 'responses');
    assert.equal(updateDescJson.model.api_key_file, keyFile1);

    // Update with --api-key-stdin -> clears api_key_file while preserving base_url, wire_mode, model!
    const updateInlineKey = await runRelayctl(
      ['models', 'add', 'coder', '--description', 'Inline key coder', '--api-key-stdin', '--json'],
      env,
      { stdin: 'inline-coder-secret-222\n' },
    );
    assert.equal(updateInlineKey.code, 0, updateInlineKey.stderr);
    const updateInlineJson = JSON.parse(updateInlineKey.stdout);
    assert.equal(updateInlineJson.model.api_key_file, null);
    assert.equal(updateInlineJson.model.api_key_configured, true);
    assert.equal(updateInlineJson.model.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(updateInlineJson.model.wire_mode, 'responses');
    const storedAfterInline = JSON.parse(fs.readFileSync(path.join(relayHome, 'config.json'), 'utf8'));
    assert.equal(storedAfterInline.models.coder.api_key_file, undefined);
    assert.equal(storedAfterInline.models.coder.api_key, 'inline-coder-secret-222');

    // Update with --api-key-file -> clears api_key!
    const updateFileKey = await runRelayctl(
      ['models', 'add', 'coder', '--description', 'File key coder', '--api-key-file', keyFile1, '--json'],
      env,
    );
    assert.equal(updateFileKey.code, 0, updateFileKey.stderr);
    const storedAfterFileKey = JSON.parse(fs.readFileSync(path.join(relayHome, 'config.json'), 'utf8'));
    assert.equal(storedAfterFileKey.models.coder.api_key, undefined);
    assert.equal(storedAfterFileKey.models.coder.api_key_file, keyFile1);

    // 3. relayctl start with model_resolved=true ALWAYS forwards wire_mode (even default chat_bridge).
    assert.equal(
      (
        await runRelayctl(
          ['models', 'add', 'localplain', '--model', 'plain-m', '--description', 'Plain local', '--base-url', 'http://127.0.0.1:8100/v1'],
          env,
        )
      ).code,
      0,
    );
    const startPlain = await runRelayctl(['start', '--model', 'localplain', '--prompt', 'Check wire_mode'], env);
    assert.equal(startPlain.code, 0, startPlain.stderr);
    const plainStartCall = calls.filter((c) => c.method === 'start').at(-1);
    assert.equal(plainStartCall.params.model_resolved, true);
    assert.equal(plainStartCall.params.wire_mode, 'chat_bridge');
    assert.equal(plainStartCall.params.api_key, undefined);

    // 4. Symlink and oversized --api-key-file rejected in init and models add.
    const symKey = path.join(tmp, 'sym.key');
    fs.symlinkSync(keyFile1, symKey);
    const initSym = await runRelayctl(['init', '--no-prompt', '--api-key-file', symKey], env);
    assert.notEqual(initSym.code, 0);
    assert.match(initSym.stderr, /Refusing to read symlink/);

    const bigKey = path.join(tmp, 'big.key');
    fs.writeFileSync(bigKey, 'k'.repeat(9000), { mode: 0o600 });
    const addBig = await runRelayctl(['models', 'add', 'big', '--description', 'Big', '--api-key-file', bigKey], env);
    assert.notEqual(addBig.code, 0);
    assert.match(addBig.stderr, /exceeds maximum size/);

    // 5. Top-level relayctl error redaction never leaks RELAY_API_KEY in stderr.
    const leakSecret = 'relayctl-top-secret-leak-9999';
    const errRes = await runRelayctl(['unknown-cmd-' + leakSecret], { ...env, RELAY_API_KEY: leakSecret });
    assert.notEqual(errRes.code, 0);
    assert.equal(errRes.stderr.includes(leakSecret), false);
    assert.match(errRes.stderr, /<redacted>/);

    // 6. agy-hook SessionStart: ANTIGRAVITY_LS_ADDRESS GetConversation subagent check + RELAY_MODEL default.
    let seenCsrf = '';
    const lsServer = http.createServer((req, res) => {
      seenCsrf = String(req.headers['x-antigravity-csrf-token'] || '');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        if (body.conversationId === 'conv-sub-123') {
          res.end(JSON.stringify({ conversation: { metadata: { parentConversationId: 'conv-parent-001' } } }));
        } else {
          res.end(JSON.stringify({ conversation: { metadata: {} } }));
        }
      });
    });
    await new Promise((resolve) => lsServer.listen(0, '127.0.0.1', resolve));
    servers.push(lsServer);
    const lsPort = lsServer.address().port;

    // Subagent conversation detected via LS -> emits {}
    const resLsSub = await runRelayctl(
      ['agy-hook', 'SessionStart'],
      {
        ...env,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CONVERSATION_ID: 'conv-sub-123',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-tok-test',
      },
      { stdin: '{}' },
    );
    assert.equal(resLsSub.code, 0);
    assert.equal(resLsSub.stdout, '{}\n');
    assert.equal(seenCsrf, 'csrf-tok-test');

    // Main conversation (no parentConversationId) -> injects catalog AND honors RELAY_MODEL as default!
    const resLsMain = await runRelayctl(
      ['agy-hook', 'SessionStart'],
      {
        ...env,
        ANTIGRAVITY_LS_ADDRESS: `http://127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CONVERSATION_ID: 'conv-main-999',
        RELAY_MODEL: 'localplain',
      },
      { stdin: '{}' },
    );
    assert.equal(resLsMain.code, 0);
    const mainHookJson = JSON.parse(resLsMain.stdout);
    const mainMsg = mainHookJson.injectSteps[0].systemMessage.systemMessage;
    assert.match(mainMsg, /default: localplain/);
    assert.match(mainMsg, /- localplain \(default\) \[plain-m\]/);

    // Unreachable LS address -> fails open and still injects catalog cleanly.
    const resLsDown = await runRelayctl(
      ['agy-hook', 'SessionStart'],
      {
        ...env,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-main-999',
      },
      { stdin: '{}' },
    );
    assert.equal(resLsDown.code, 0);
    assert.ok(Array.isArray(JSON.parse(resLsDown.stdout).injectSteps));
  });
});

describe('relayctl start file flags (--prompt-file and --instructions-file)', () => {
  it('reads UTF-8 prompt and developer_instructions from files and documents flags in help', async () => {
    const tmp = makeTmpDir('relay-start-files-');
    const stateDir = path.join(tmp, '.junk-drawer', 'relay', 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const sock = path.join(stateDir, 'relayd.sock');
    const env = { HOME: tmp, RELAY_BASE_URL: 'http://127.0.0.1:8000/v1' };

    const { calls } = await startMockDaemon(sock, {
      start: () => ({ job_id: 'job_file_1', thread_id: 'thr_file_1', status: 'running' }),
    });

    const promptContent = 'Line 1: Zażółć gęślą jaźń\nLine 2: `cmd` && $(echo hi) | "quoted"\n';
    const instrContent = '# Role: Implementer\n- Obey strict scope\n- Handle UTF-8: ąćęłńóśźż\n';
    const promptFile = path.join(tmp, 'brief.md');
    const instrFile = path.join(tmp, 'role.md');
    fs.writeFileSync(promptFile, promptContent, 'utf8');
    fs.writeFileSync(instrFile, instrContent, 'utf8');

    const resBoth = await runRelayctl(
      ['start', '--cwd', tmp, '--prompt-file', promptFile, '--instructions-file', instrFile],
      env,
    );
    assert.equal(resBoth.code, 0, resBoth.stderr);
    const startRpc1 = calls.filter((c) => c.method === 'start').at(-1);
    assert.equal(startRpc1.params.prompt, promptContent);
    assert.equal(startRpc1.params.developer_instructions, instrContent);

    const resPromptInlineInstrFile = await runRelayctl(
      ['start', '--cwd', tmp, '--prompt', 'Inline prompt', `--instructions-file=${instrFile}`],
      env,
    );
    assert.equal(resPromptInlineInstrFile.code, 0, resPromptInlineInstrFile.stderr);
    const startRpc2 = calls.filter((c) => c.method === 'start').at(-1);
    assert.equal(startRpc2.params.prompt, 'Inline prompt');
    assert.equal(startRpc2.params.developer_instructions, instrContent);

    const helpRes = await runRelayctl(['--help'], env);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /--prompt-file <path>/);
    assert.match(helpRes.stdout, /--instructions-file <path>/);
  });

  it('rejects mutually exclusive flags, missing files, empty prompt files, and non-regular files', async () => {
    const tmp = makeTmpDir('relay-start-files-err-');
    const env = { HOME: tmp, RELAY_BASE_URL: 'http://127.0.0.1:8000/v1' };
    const promptFile = path.join(tmp, 'brief.md');
    const instrFile = path.join(tmp, 'role.md');
    const emptyFile = path.join(tmp, 'empty.md');
    fs.writeFileSync(promptFile, 'Valid prompt\n', 'utf8');
    fs.writeFileSync(instrFile, 'Valid instructions\n', 'utf8');
    fs.writeFileSync(emptyFile, '   \n\t\n', 'utf8');

    const conflictPrompt = await runRelayctl(
      ['start', '--prompt', 'inline', '--prompt-file', promptFile],
      env,
    );
    assert.notEqual(conflictPrompt.code, 0);
    assert.match(conflictPrompt.stderr, /--prompt and --prompt-file are mutually exclusive/);

    const conflictInstr = await runRelayctl(
      ['start', '--prompt', 'inline', '--instructions', 'inline role', '--instructions-file', instrFile],
      env,
    );
    assert.notEqual(conflictInstr.code, 0);
    assert.match(conflictInstr.stderr, /--instructions and --instructions-file are mutually exclusive/);

    const missingPrompt = await runRelayctl(
      ['start', '--prompt-file', path.join(tmp, 'does-not-exist.md')],
      env,
    );
    assert.notEqual(missingPrompt.code, 0);
    assert.match(missingPrompt.stderr, /File not found for --prompt-file/);

    const missingInstr = await runRelayctl(
      ['start', '--prompt', 'inline', '--instructions-file', path.join(tmp, 'missing-role.md')],
      env,
    );
    assert.notEqual(missingInstr.code, 0);
    assert.match(missingInstr.stderr, /File not found for --instructions-file/);

    const emptyPromptRes = await runRelayctl(['start', '--prompt-file', emptyFile], env);
    assert.notEqual(emptyPromptRes.code, 0);
    assert.match(emptyPromptRes.stderr, /Prompt file is empty/);

    const dirPromptRes = await runRelayctl(['start', '--prompt-file', tmp], env);
    assert.notEqual(dirPromptRes.code, 0);
    assert.match(dirPromptRes.stderr, /non-regular file for --prompt-file/);

    const emptyPathRes = await runRelayctl(['start', '--prompt-file', ''], env);
    assert.notEqual(emptyPathRes.code, 0);
    assert.match(emptyPathRes.stderr, /Flag --prompt-file requires a non-empty file path/);
  });
});

describe('relayctl log', () => {
  it('appends wake log line to RELAY_STATE_DIR/relayd.log without spawning relayd and outputs {"ok":true}', async () => {
    const tmp = makeTmpDir('relay-log-basic-');
    const stateDir = path.join(tmp, 'custom-state');
    const env = {
      HOME: tmp,
      RELAY_STATE_DIR: stateDir,
      RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin',
    };

    const res = await runRelayctl(
      ['log', '--job', 'job_1', '--status', 'done', '--path', 'prompt_submit_fallback', '--outcome', 'ok'],
      env,
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, '{"ok":true}\n');
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.pid')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    const logPath = path.join(stateDir, 'relayd.log');
    assert.equal(fs.existsSync(logPath), true);
    const lines = fs.readFileSync(logPath, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      /^\[relayd\] \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z wake job=job_1 status=done path=prompt_submit_fallback outcome=ok$/,
    );

    const helpRes = await runRelayctl(['--help'], env);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /relayctl log --job <job_id> --status <status> --path <path> --outcome <outcome> \[--error <error>\]/);
  });

  it('flattens, redacts, and truncates fields/errors and rejects missing or disallowed flags', async () => {
    const tmp = makeTmpDir('relay-log-sanitize-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    const stateDir = path.join(tmp, 'state-dir');
    const envSecret = 'relay-log-env-secret-1234';
    const profileSecret = 'relay-log-prof-secret-5678';
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        models: {
          fast: {
            description: 'Fast model',
            api_key: profileSecret,
          },
        },
      }),
      { mode: 0o600 },
    );

    const env = {
      HOME: tmp,
      RELAY_STATE_DIR: stateDir,
      RELAY_API_KEY: envSecret,
      RELAY_CODEX_BIN: '/nonexistent-relay-codex-bin',
    };

    const longError = `line1\nline2\r\t\x01\x07\x7f\x1b[31mbad\x1b[0m ${envSecret} ${profileSecret} ${'x'.repeat(300)}`;
    const longJob = `job_${'a'.repeat(100)}`;
    const res = await runRelayctl(
      [
        'log',
        '--job',
        longJob,
        '--status',
        'failed\nignored',
        '--path',
        'hook\tfallback',
        '--outcome',
        'error',
        '--error',
        longError,
      ],
      env,
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, '{"ok":true}\n');
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.pid')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);

    const content = fs.readFileSync(path.join(stateDir, 'relayd.log'), 'utf8');
    const lines = content.trimEnd().split('\n');
    assert.equal(lines.length, 1, 'log entry must be flattened to a single line');
    const line = lines[0];
    assert.equal(line.includes(envSecret), false, 'must redact RELAY_API_KEY');
    assert.equal(line.includes(profileSecret), false, 'must redact model profile api_key');
    assert.equal(/[\r\t\x00-\x1f\x7f]/.test(line), false, 'must strip control chars');

    const m = /^\[relayd\] \S+ wake job=(\S+) status=(.+?) path=(.+?) outcome=(.+?) error=(.+)$/.exec(line);
    assert.ok(m, `unexpected log line format: ${line}`);
    assert.equal(m[1].length, 80);
    assert.equal(m[2], 'failed ignored');
    assert.equal(m[3], 'hook fallback');
    assert.equal(m[4], 'error');
    assert.ok(m[5].length <= 240, `error field should be capped at 240 chars, got ${m[5].length}`);
    assert.match(m[5], /^line1 line2 bad <redacted> <redacted> x+$/);

    // Missing required flags exit non-zero.
    for (const args of [
      ['log', '--status', 'done', '--path', 'p', '--outcome', 'ok'],
      ['log', '--job', 'j1', '--path', 'p', '--outcome', 'ok'],
      ['log', '--job', 'j1', '--status', 'done', '--outcome', 'ok'],
      ['log', '--job', 'j1', '--status', 'done', '--path', 'p'],
      ['log', '--job', '   \n\t ', '--status', 'done', '--path', 'p', '--outcome', 'ok'],
      ['log', '--job', 'j1', '--status', 'done', '--path', 'p', '--outcome', 'ok', '--prompt', 'nope'],
      ['log', '--job', 'j1', '--status', 'done', '--path', 'p', '--outcome', 'ok', '--output', 'nope'],
    ]) {
      const bad = await runRelayctl(args, env);
      assert.notEqual(bad.code, 0, `expected failure for ${JSON.stringify(args)}`);
    }
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.pid')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'relayd.sock')), false);
  });

  it('RLY-09 CLI: ceiling enforcement, models --max-concurrent / --clear-max-concurrent, model_profile forwarding, and non-spawning live reload', async () => {
    const tmp = makeTmpDir('relay-rly09-cli-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    const stateDir = path.join(relayHome, 'state');
    const sock = path.join(stateDir, 'relayd.sock');
    const env = { HOME: tmp };

    // 1. Daemon stopped: config set / unset / models add / rm succeed without spawning relayd.
    assert.equal((await runRelayctl(['config', 'set', 'base_url', 'https://api.example.invalid/v1'], env)).code, 0);
    const setMaxStopped = await runRelayctl(['config', 'set', 'max_concurrent', '2', '--json'], env);
    assert.equal(setMaxStopped.code, 0, setMaxStopped.stderr);
    assert.equal(JSON.parse(setMaxStopped.stdout).daemon_reloaded, false);
    assert.equal(fs.existsSync(sock), false);

    // 2. Ceiling enforcement on relayctl start (--max-concurrent and RELAY_MAX_CONCURRENT).
    const tooHighFlag = await runRelayctl(['start', '--prompt', 'hi', '--max-concurrent', '5'], env);
    assert.notEqual(tooHighFlag.code, 0);
    assert.match(tooHighFlag.stderr, /exceeds configured ceiling \(2\)/);
    assert.match(tooHighFlag.stderr, /relayctl config set max_concurrent 5/);

    const tooHighEnv = await runRelayctl(['start', '--prompt', 'hi'], { ...env, RELAY_MAX_CONCURRENT: '4' });
    assert.notEqual(tooHighEnv.code, 0);
    assert.match(tooHighEnv.stderr, /exceeds configured ceiling \(2\)/);
    assert.match(tooHighEnv.stderr, /relayctl config set max_concurrent 4/);

    // 3. models add --max-concurrent / mutual exclusion / preserve on update / --clear-max-concurrent / models list.
    const conflict = await runRelayctl(
      ['models', 'add', 'fast', '--description', 'Fast', '--max-concurrent', '2', '--clear-max-concurrent'],
      env,
    );
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.stderr, /mutually exclusive/);

    const badCap = await runRelayctl(
      ['models', 'add', 'fast', '--description', 'Fast', '--max-concurrent', '0'],
      env,
    );
    assert.notEqual(badCap.code, 0);
    assert.match(badCap.stderr, /max_concurrent for model "fast"/);

    const addFast = await runRelayctl(
      ['models', 'add', 'fast', '--model', 'raw-fast-v1', '--description', 'Fast model', '--max-concurrent', '3', '--json'],
      env,
    );
    assert.equal(addFast.code, 0, addFast.stderr);
    const addedJson = JSON.parse(addFast.stdout);
    assert.equal(addedJson.model.max_concurrent, 3);
    assert.equal(addedJson.daemon_reloaded, false);
    assert.equal(fs.existsSync(sock), false);

    // Omitting --max-concurrent on update preserves 3.
    const updFast = await runRelayctl(
      ['models', 'add', 'fast', '--description', 'Fast model updated', '--json'],
      env,
    );
    assert.equal(updFast.code, 0, updFast.stderr);
    assert.equal(JSON.parse(updFast.stdout).model.max_concurrent, 3);

    const listText = await runRelayctl(['models', 'list'], env);
    assert.equal(listText.code, 0, listText.stderr);
    assert.match(listText.stdout, /max_concurrent=3/);

    // 4. Start mock daemon -> start forwards model_profile; config set/unset & models add/rm send reload_config.
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const { calls } = await startMockDaemon(sock, {
      start: () => ({ job_id: 'job_p1', thread_id: 'thr_p1', status: 'running' }),
      reload_config: (params) => ({ ok: true, apply_global_max: Boolean(params?.apply_global_max) }),
    });

    const startAlias = await runRelayctl(['start', '--prompt', 'Use alias', '--model', 'fast', '--max-concurrent', '2'], env);
    assert.equal(startAlias.code, 0, startAlias.stderr);
    const startRpc = calls.find((c) => c.method === 'start');
    assert.equal(startRpc.params.model, 'raw-fast-v1');
    assert.equal(startRpc.params.model_resolved, true);
    assert.equal(startRpc.params.model_profile, 'fast');
    assert.equal(startRpc.params.max_concurrent, 2);

    const liveSet = await runRelayctl(['config', 'set', 'max_concurrent', '6', '--json'], env);
    assert.equal(liveSet.code, 0, liveSet.stderr);
    assert.equal(JSON.parse(liveSet.stdout).daemon_reloaded, true);

    const liveUnset = await runRelayctl(['config', 'unset', 'max_concurrent', '--json'], env);
    assert.equal(liveUnset.code, 0, liveUnset.stderr);
    assert.equal(JSON.parse(liveUnset.stdout).daemon_reloaded, true);

    const liveClear = await runRelayctl(
      ['models', 'add', 'fast', '--description', 'No cap', '--clear-max-concurrent', '--json'],
      env,
    );
    assert.equal(liveClear.code, 0, liveClear.stderr);
    assert.equal(JSON.parse(liveClear.stdout).model.max_concurrent, null);
    assert.equal(JSON.parse(liveClear.stdout).daemon_reloaded, true);

    const liveRm = await runRelayctl(['models', 'rm', 'fast', '--json'], env);
    assert.equal(liveRm.code, 0, liveRm.stderr);
    assert.equal(JSON.parse(liveRm.stdout).daemon_reloaded, true);

    const reloadCalls = calls.filter((c) => c.method === 'reload_config');
    assert.equal(reloadCalls.length, 4);
    assert.equal(reloadCalls[0].params.apply_global_max, true);
    assert.equal(reloadCalls[1].params.apply_global_max, true);
  });

  it('RLY-10 CLI: reasoning_effort config set/get/show/unset, models add/list/preserve/clear, validation, forwarding, and live reload', async () => {
    const tmp = makeTmpDir('relay-rly10-cli-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    const stateDir = path.join(relayHome, 'state');
    const sock = path.join(stateDir, 'relayd.sock');
    const env = { HOME: tmp };

    assert.equal((await runRelayctl(['config', 'set', 'base_url', 'https://api.example.invalid/v1'], env)).code, 0);

    // 1. Daemon stopped: config set/get/show/unset work without spawning relayd.
    const badCfg = await runRelayctl(['config', 'set', 'reasoning_effort', 'bogus'], env);
    assert.notEqual(badCfg.code, 0);
    assert.match(badCfg.stderr, /none, minimal, low, medium, high, xhigh/);

    const setStopped = await runRelayctl(['config', 'set', 'reasoning_effort', '  MEDIUM  ', '--json'], env);
    assert.equal(setStopped.code, 0, setStopped.stderr);
    const setJson = JSON.parse(setStopped.stdout);
    assert.equal(setJson.value, 'medium');
    assert.equal(setJson.daemon_reloaded, false);
    assert.equal(fs.existsSync(sock), false);

    const getVal = await runRelayctl(['config', 'get', 'reasoning_effort'], env);
    assert.equal(getVal.code, 0, getVal.stderr);
    assert.equal(getVal.stdout.trim(), 'medium');

    const showVal = await runRelayctl(['config', 'show'], env);
    assert.equal(showVal.code, 0, showVal.stderr);
    assert.match(showVal.stdout, /reasoning_effort:\s+medium \(config_file\)/);

    const helpRes = await runRelayctl(['--help'], env);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /--reasoning-effort <none\|minimal\|low\|medium\|high\|xhigh>/);
    assert.match(helpRes.stdout, /--clear-reasoning-effort/);

    // 2. models add --reasoning-effort / mutual exclusion / invalid / preserve / --clear-reasoning-effort / list.
    const conflict = await runRelayctl(
      ['models', 'add', 'deep', '--description', 'Deep', '--reasoning-effort', 'high', '--clear-reasoning-effort'],
      env,
    );
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.stderr, /mutually exclusive/);

    const badModelEffort = await runRelayctl(
      ['models', 'add', 'deep', '--description', 'Deep', '--reasoning-effort', 'turbo'],
      env,
    );
    assert.notEqual(badModelEffort.code, 0);
    assert.match(badModelEffort.stderr, /none, minimal, low, medium, high, xhigh/);

    const addDeep = await runRelayctl(
      ['models', 'add', 'deep', '--model', 'raw-deep', '--description', 'Deep model', '--reasoning-effort', 'HIGH', '--json'],
      env,
    );
    assert.equal(addDeep.code, 0, addDeep.stderr);
    assert.equal(JSON.parse(addDeep.stdout).model.reasoning_effort, 'high');

    // Omitting --reasoning-effort preserves 'high'.
    const updDeep = await runRelayctl(
      ['models', 'add', 'deep', '--description', 'Deep updated', '--json'],
      env,
    );
    assert.equal(updDeep.code, 0, updDeep.stderr);
    assert.equal(JSON.parse(updDeep.stdout).model.reasoning_effort, 'high');

    const listText = await runRelayctl(['models', 'list'], env);
    assert.equal(listText.code, 0, listText.stderr);
    assert.match(listText.stdout, /reasoning_effort=high/);

    // Invalid start flag rejected cleanly before spawning relayd.
    const badStart = await runRelayctl(['start', '--prompt', 'hi', '--reasoning-effort', 'ultra'], env);
    assert.notEqual(badStart.code, 0);
    assert.match(badStart.stderr, /none, minimal, low, medium, high, xhigh/);
    assert.equal(fs.existsSync(sock), false);

    // 3. Mock daemon verifies forwarded params and live reload_config on set/unset/clear.
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const { calls } = await startMockDaemon(sock, {
      start: () => ({ job_id: 'job_r10', thread_id: 'thr_r10', status: 'running' }),
      reload_config: (params) => ({ ok: true, apply_global_max: Boolean(params?.apply_global_max) }),
    });

    // Global config default -> 'medium'
    await runRelayctl(['start', '--prompt', 'global'], env);
    // Env overrides global -> 'low'
    await runRelayctl(['start', '--prompt', 'env'], { ...env, RELAY_REASONING_EFFORT: 'low' });
    // Model profile overrides env -> 'high'
    await runRelayctl(['start', '--prompt', 'profile', '--model', 'deep'], { ...env, RELAY_REASONING_EFFORT: 'low' });
    // Per-call CLI flag overrides profile -> 'xhigh'
    await runRelayctl(['start', '--prompt', 'flag', '--model', 'deep', '--reasoning-effort', 'XHIGH'], {
      ...env,
      RELAY_REASONING_EFFORT: 'low',
    });

    const startCalls = calls.filter((c) => c.method === 'start');
    assert.equal(startCalls[0].params.reasoning_effort, 'medium');
    assert.equal(startCalls[1].params.reasoning_effort, 'low');
    assert.equal(startCalls[2].params.reasoning_effort, 'high');
    assert.equal(startCalls[3].params.reasoning_effort, 'xhigh');

    const liveSet = await runRelayctl(['config', 'set', 'reasoning_effort', 'minimal', '--json'], env);
    assert.equal(liveSet.code, 0, liveSet.stderr);
    assert.equal(JSON.parse(liveSet.stdout).daemon_reloaded, true);

    const liveUnset = await runRelayctl(['config', 'unset', 'reasoning_effort', '--json'], env);
    assert.equal(liveUnset.code, 0, liveUnset.stderr);
    assert.equal(JSON.parse(liveUnset.stdout).daemon_reloaded, true);

    // Unset everywhere -> omit reasoning_effort in start RPC.
    await runRelayctl(['start', '--prompt', 'unset'], env);
    assert.equal('reasoning_effort' in calls.filter((c) => c.method === 'start')[4].params, false);

    const liveClear = await runRelayctl(
      ['models', 'add', 'deep', '--description', 'Cleared', '--clear-reasoning-effort', '--json'],
      env,
    );
    assert.equal(liveClear.code, 0, liveClear.stderr);
    assert.equal(JSON.parse(liveClear.stdout).model.reasoning_effort, null);
    assert.equal(JSON.parse(liveClear.stdout).daemon_reloaded, true);

    const reloadCalls = calls.filter((c) => c.method === 'reload_config');
    assert.equal(reloadCalls.length, 3);
    assert.equal(reloadCalls[0].params.apply_global_max, false);
    assert.equal(reloadCalls[1].params.apply_global_max, false);
  });
});
