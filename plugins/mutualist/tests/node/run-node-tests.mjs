import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const loaderUrl = pathToFileURL(join(here, '..', '..', 'hosts', 'node', 'loader.mjs')).href

const files = readdirSync(here)
  .filter(f => f.endsWith('.node.ts'))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

if (files.length === 0) {
  console.error('node tests: no *.node.ts files found')
  process.exit(1)
}

let totalPassed = 0
let totalFailed = 0
let failedFiles = 0

for (const file of files) {
  const fullPath = join(here, file)
  const res = spawnSync(
    process.execPath,
    ['--import', loaderUrl, '--test', '--test-reporter=tap', fullPath],
    { encoding: 'utf8' },
  )
  const out = (res.stdout ?? '') + (res.stderr ?? '')
  const passMatch = /^# pass (\d+)$/m.exec(res.stdout ?? '')
  const failMatch = /^# fail (\d+)$/m.exec(res.stdout ?? '')
  const passed = passMatch ? Number(passMatch[1]) : 0
  const failed = failMatch ? Number(failMatch[1]) : 0

  if (res.status !== 0 || !passMatch || !failMatch || (passed === 0 && failed === 0) || failed > 0) {
    failedFiles++
    totalPassed += passed
    totalFailed += failed > 0 ? failed : 1
    console.log(`${file}: ${passed} passed, ${failed > 0 ? failed : 1} failed`)
    if (out.trim()) console.error(out.trim())
    continue
  }

  totalPassed += passed
  console.log(`${file}: ${passed} passed, 0 failed`)
}

console.log(`node tests: ${totalPassed} passed, ${totalFailed} failed in ${files.length} files`)
if (failedFiles > 0 || totalFailed > 0 || totalPassed === 0) {
  process.exit(1)
}
