import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { CONFIG_HOME, ENDPOINTS_DOC, EXPECTED_VIEW, viewOf } from '../fixtures/node-parity'
import { runCli, STUB_KEY, tempHome } from './helpers'

test('AC6 (Node): CLI source writes endpoints.json matching ENDPOINTS_DOC and doctor viewOf matches EXPECTED_VIEW', async () => {
  const th = tempHome()
  try {
    const xdgCfg = join(th.root, 'cfg')
    const env = { XDG_CONFIG_HOME: xdgCfg }

    for (const cmd of [
      ['source', 'add', 'a', '--base-url', 'http://localhost:1/v1', '--model', 'ma', '--priority', '2'],
      ['source', 'add', 'b', '--base-url', 'http://localhost:2/v1', '--model', 'mb', '--default'],
      ['source', 'add', 'c', '--base-url', 'http://localhost:3/v1', '--model', 'mc'],
    ]) {
      const r = await runCli(cmd, { home: th.home, env })
      assert.equal(r.exitCode, 0, r.stdout + r.stderr)
    }

    const keyRes = await runCli(['source', 'key', 'a'], { home: th.home, env, stdin: STUB_KEY })
    assert.equal(keyRes.exitCode, 0, keyRes.stderr)

    const rawText = readFileSync(join(xdgCfg, 'mutualist', 'endpoints.json'), 'utf8')
    const normalizedDoc = JSON.parse(rawText.split(xdgCfg).join(CONFIG_HOME)) as unknown
    assert.deepEqual(normalizedDoc, ENDPOINTS_DOC)

    const docRes = await runCli(['doctor'], { home: th.home, env })
    assert.equal(docRes.exitCode, 0, docRes.stderr)
    const normalizedReport = JSON.parse(docRes.stdout.split(xdgCfg).join(CONFIG_HOME)) as Record<string, unknown>
    assert.deepEqual(viewOf(normalizedReport), EXPECTED_VIEW)
  } finally {
    th.cleanup()
  }
})
