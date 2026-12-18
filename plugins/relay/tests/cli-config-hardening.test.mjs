#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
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
import { parseCliArgs } from '../skills/relay/bin/relayctl';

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

function runRelayctl(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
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
      resolveConfig({ api_key: '' }, { HOME: tmp, ASV_API_KEY: 'from-env-secret' }).api_key,
      'from-env-secret',
    );
    assert.equal(
      resolveConfig({ api_key: 'from-flag-secret' }, { HOME: tmp, ASV_API_KEY: 'from-env-secret' }).api_key,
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
    assert.match(readmeMd, /\.\/bin\/relayctl send --job <job_id> --message/);
  });
});
