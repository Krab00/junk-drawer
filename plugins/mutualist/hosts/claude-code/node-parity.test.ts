import { expect, test } from 'claude-code/testing'
import { CONFIG_HOME, ENDPOINTS_DOC, EXPECTED_VIEW, viewOf } from '../../tests/fixtures/node-parity'
import { runDoctorTool, start, world } from './test-world'

test('AC6 (Claude Code): shared endpoints.json written by Node CLI gives identical ordered view', { options: {} }, async ($, on) => {
  const w = world(on, { env: { XDG_CONFIG_HOME: CONFIG_HOME } })
  w.files.set(`${CONFIG_HOME}/mutualist/endpoints.json`, JSON.stringify(ENDPOINTS_DOC))
  w.files.set(`${CONFIG_HOME}/mutualist/keys/a.key`, 'parity-test-key\n')
  await start($)

  const res = await runDoctorTool($)
  const report = JSON.parse(res.result!) as Parameters<typeof viewOf>[0]
  expect(viewOf(report)).toEqual(EXPECTED_VIEW)
})
