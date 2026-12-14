import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { loadNodeConfig } from '../../hosts/node/config'
import { makeNodeDeps } from '../../hosts/node/deps'
import {
  assertSafeSandboxPath,
  buildBwrapArgs,
  buildSeatbeltArgs,
  buildSeatbeltProfile,
  DEFAULT_SECRET_RELATIVE_PATHS,
  defaultHomeSecretPaths,
  escapeSbplString,
  isSandboxWrapperExecError,
  probeSandbox,
  resetSandboxProbeCache,
  scrubEnv,
  setSandboxProbeOverride,
} from '../../hosts/node/sandbox'
import { doctorOnce, prepareSession, runOnce } from '../../hosts/node/session'
import { BIN_PATH, filesHoldingSecret, msgReply, runCli, startStub, STUB_KEY, tempHome, toolCallReply } from './helpers'

test('AC1: buildBwrapArgs builds offline RO/RW mounts, /tmp-safe cwd order, and masks existing + symlinked secrets last', () => {
  const th = tempHome()
  try {
    const cwd = join(th.root, 'proj')
    const tmpDir = join(th.root, 'sbx-tmp')
    const writeRoot = join(th.root, 'proj', 'sub')
    const realSshTarget = join(th.root, 'real-ssh-store')
    const realKeyTarget = join(th.root, 'real-api-key.txt')
    mkdirSync(writeRoot, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    mkdirSync(realSshTarget, { recursive: true })
    mkdirSync(join(th.home, '.aws'), { recursive: true })
    mkdirSync(join(th.home, '.config', 'mutualist'), { recursive: true })
    mkdirSync(join(th.home, '.claude'), { recursive: true })
    // Symlinked ~/.ssh -> realSshTarget; missing ~/.kube should be skipped gracefully
    symlinkSync(realSshTarget, join(th.home, '.ssh'))
    writeFileSync(join(th.home, '.config', 'mutualist', 'endpoints.json'), '{}')
    // Secret file inside writeRoot + symlinked secret file inside writeRoot
    const epInsideWrite = join(writeRoot, 'endpoints.json')
    writeFileSync(epInsideWrite, '{"endpoints":[]}')
    writeFileSync(realKeyTarget, 'dummy-key-value\n')
    const symKeyInsideWrite = join(writeRoot, 'linked.key')
    symlinkSync(realKeyTarget, symKeyInsideWrite)

    const roArgs = buildBwrapArgs({
      cmd: 'bash',
      args: ['-c', 'echo ok'],
      cwd,
      tmpDir,
      home: th.home,
      secretPaths: [
        join(th.home, '.config', 'mutualist'),
        join(th.home, '.config', 'mutualist', 'endpoints.json'),
        epInsideWrite,
        symKeyInsideWrite,
        join(th.home, '.kube'), // non-existent
      ],
    })

    // Isolation flags
    for (const flag of ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session']) {
      assert.ok(roArgs.includes(flag), `missing ${flag}`)
    }

    const idxOfPair = (a: string[], f: string, v: string): number => {
      for (let i = 0; i < a.length - 1; i++) {
        if (a[i] === f && a[i + 1] === v) return i
      }
      return -1
    }
    const idxOfTriple = (a: string[], f: string, v1: string, v2: string): number => {
      for (let i = 0; i < a.length - 2; i++) {
        if (a[i] === f && a[i + 1] === v1 && a[i + 2] === v2) return i
      }
      return -1
    }

    const idxRoot = idxOfTriple(roArgs, '--ro-bind', '/', '/')
    const idxTmpfsTmp = idxOfPair(roArgs, '--tmpfs', '/tmp')
    const idxBindTmp = idxOfTriple(roArgs, '--bind', tmpDir, tmpDir)
    const idxCwdRo = idxOfTriple(roArgs, '--ro-bind', cwd, cwd)
    const idxAwsMask = idxOfPair(roArgs, '--tmpfs', join(th.home, '.aws'))
    const idxSshMask = idxOfPair(roArgs, '--tmpfs', join(th.home, '.ssh'))
    const idxRealSshMask = idxOfPair(roArgs, '--tmpfs', realSshTarget)
    const idxCfgMask = idxOfPair(roArgs, '--tmpfs', join(th.home, '.config', 'mutualist'))
    const idxEpMask = idxOfTriple(roArgs, '--ro-bind', '/dev/null', epInsideWrite)
    const idxSymKeyMask = idxOfTriple(roArgs, '--ro-bind', '/dev/null', symKeyInsideWrite)
    const idxRealKeyMask = idxOfTriple(roArgs, '--ro-bind', '/dev/null', realKeyTarget)

    assert.ok(idxRoot >= 0)
    assert.ok(idxTmpfsTmp > idxRoot)
    // cwd under /tmp MUST be mounted AFTER --tmpfs /tmp
    assert.ok(idxCwdRo > idxTmpfsTmp)
    // tmpDir RW bind MUST come AFTER cwd RO bind so an ancestor cwd never shadows tmpDir RO
    assert.ok(idxBindTmp > idxCwdRo)
    // RO mode has NO RW bind for writeRoot
    assert.equal(idxOfTriple(roArgs, '--bind', writeRoot, writeRoot), -1)
    // Secret masks come AFTER cwd and tmpDir binds
    assert.ok(idxAwsMask > idxBindTmp)
    assert.ok(idxSshMask > idxBindTmp)
    assert.ok(idxRealSshMask > idxBindTmp)
    assert.ok(idxCfgMask > idxBindTmp)
    assert.ok(idxEpMask > idxBindTmp)
    assert.ok(idxSymKeyMask > idxBindTmp)
    assert.ok(idxRealKeyMask > idxBindTmp)
    // Non-existent ~/.kube skipped gracefully
    assert.equal(idxOfPair(roArgs, '--tmpfs', join(th.home, '.kube')), -1)
    // Descendant file inside already-masked ~/.config/mutualist does not emit redundant mask
    assert.equal(idxOfTriple(roArgs, '--ro-bind', '/dev/null', join(th.home, '.config', 'mutualist', 'endpoints.json')), -1)
    // Tail: --chdir <cwd> -- bash -c "echo ok"
    assert.deepEqual(roArgs.slice(-6), ['--chdir', cwd, '--', 'bash', '-c', 'echo ok'])

    // Write mode: writeRoot RW bind comes AFTER cwd RO bind and BEFORE secret masks
    const rwArgs = buildBwrapArgs({
      cmd: 'bash',
      args: ['-c', 'true'],
      cwd,
      tmpDir,
      writeRoot,
      home: th.home,
      secretPaths: [epInsideWrite],
    })
    const rwIdxCwd = idxOfTriple(rwArgs, '--ro-bind', cwd, cwd)
    const rwIdxWrite = idxOfTriple(rwArgs, '--bind', writeRoot, writeRoot)
    const rwIdxTmp = idxOfTriple(rwArgs, '--bind', tmpDir, tmpDir)
    const rwIdxEpMask = idxOfTriple(rwArgs, '--ro-bind', '/dev/null', epInsideWrite)
    assert.ok(rwIdxWrite > rwIdxCwd)
    assert.ok(rwIdxTmp > rwIdxWrite)
    assert.ok(rwIdxEpMask > rwIdxTmp, 'secret mask must come AFTER writeRoot and tmpDir RW binds')

    // cwd === '/tmp' (and writeRoot === '/tmp') MUST NOT re-bind /tmp over --tmpfs /tmp or shadow tmpDir
    const tmpCwdArgs = buildBwrapArgs({
      cmd: 'bash',
      args: ['-c', 'pwd'],
      cwd: '/tmp',
      writeRoot: '/tmp',
      tmpDir,
      home: th.home,
    })
    assert.ok(idxOfPair(tmpCwdArgs, '--tmpfs', '/tmp') >= 0)
    assert.equal(idxOfTriple(tmpCwdArgs, '--ro-bind', '/tmp', '/tmp'), -1)
    assert.equal(idxOfTriple(tmpCwdArgs, '--bind', '/tmp', '/tmp'), -1)
    assert.ok(idxOfTriple(tmpCwdArgs, '--bind', tmpDir, tmpDir) > idxOfPair(tmpCwdArgs, '--tmpfs', '/tmp'))
    assert.deepEqual(tmpCwdArgs.slice(-6), ['--chdir', '/tmp', '--', 'bash', '-c', 'pwd'])

    // Ancestor cwd containing tmpDir: --bind tmpDir comes AFTER --ro-bind cwd so tmpDir remains writable
    const nestedTmp = join(cwd, 'nested-sbx-tmp')
    mkdirSync(nestedTmp, { recursive: true })
    const ancestorArgs = buildBwrapArgs({
      cmd: 'bash',
      args: ['-c', 'true'],
      cwd,
      tmpDir: nestedTmp,
      home: th.home,
    })
    assert.ok(
      idxOfTriple(ancestorArgs, '--bind', nestedTmp, nestedTmp) > idxOfTriple(ancestorArgs, '--ro-bind', cwd, cwd),
      'tmpDir RW bind must follow ancestor cwd RO bind',
    )

    // Rejects unsafe paths
    assert.throws(() => assertSafeSandboxPath('relative/path'), /absolute/)
    assert.throws(() => assertSafeSandboxPath('/bad/\0path'), /control/)
    assert.throws(() => assertSafeSandboxPath('/bad/\npath'), /control/)
  } finally {
    th.cleanup()
  }
})

test('MUT13-F1 & MUT13-F2: bwrap canonicalizes symlinked cwd/writeRoot and never re-binds /proc, /dev, /sys, /, or unmasked /tmp aliases', () => {
  const idxOfPair = (a: string[], f: string, v: string): number => {
    for (let i = 0; i < a.length - 1; i++) {
      if (a[i] === f && a[i + 1] === v) return i
    }
    return -1
  }
  const idxOfTriple = (a: string[], f: string, v1: string, v2: string): number => {
    for (let i = 0; i < a.length - 2; i++) {
      if (a[i] === f && a[i + 1] === v1 && a[i + 2] === v2) return i
    }
    return -1
  }

  const mockInspect = (p: string) => {
    const table: Record<string, { kind: 'dir' | 'file'; realPath: string }> = {
      '/tmp/sbx-tmp': { kind: 'dir', realPath: '/tmp/sbx-tmp' },
      '/tmp/work/h': { kind: 'dir', realPath: '/home/victim' },
      '/tmp/work/s': { kind: 'dir', realPath: '/home/victim/.ssh' },
      '/tmp/work/rootlink': { kind: 'dir', realPath: '/' },
      '/tmp/work/proclink': { kind: 'dir', realPath: '/proc' },
      '/tmp/work/shmlink': { kind: 'dir', realPath: '/dev/shm' },
      '/tmp/work/wr-link': { kind: 'dir', realPath: '/home/victim/proj' },
      '/tmp/work/sub': { kind: 'dir', realPath: '/tmp/work/sub' },
      '/home/victim': { kind: 'dir', realPath: '/home/victim' },
      '/home/victim/proj': { kind: 'dir', realPath: '/home/victim/proj' },
      '/home/victim/proj/endpoints.json': { kind: 'file', realPath: '/home/victim/proj/endpoints.json' },
      '/home/victim/.ssh': { kind: 'dir', realPath: '/home/victim/.ssh' },
      '/home/victim/.aws': { kind: 'dir', realPath: '/home/victim/.aws' },
      '/home/victim/.config/mutualist': { kind: 'dir', realPath: '/home/victim/.config/mutualist' },
      '/': { kind: 'dir', realPath: '/' },
      '/proc': { kind: 'dir', realPath: '/proc' },
      '/proc/self': { kind: 'dir', realPath: '/proc/1234' },
      '/dev': { kind: 'dir', realPath: '/dev' },
      '/dev/shm': { kind: 'dir', realPath: '/dev/shm' },
      '/sys': { kind: 'dir', realPath: '/sys' },
    }
    return table[p]
  }

  // MUT13-F1: symlinked cwd under /tmp pointing to $HOME must NOT create an unmasked alias mount
  const symHomeArgs = buildBwrapArgs({
    cmd: 'bash',
    args: ['-c', 'ls -la'],
    cwd: '/tmp/work/h',
    tmpDir: '/tmp/sbx-tmp',
    writeRoot: '/tmp/work/sub',
    home: '/home/victim',
    inspectPath: mockInspect,
  })
  assert.equal(idxOfTriple(symHomeArgs, '--ro-bind', '/tmp/work/h', '/tmp/work/h'), -1)
  assert.equal(idxOfTriple(symHomeArgs, '--ro-bind', '/home/victim', '/home/victim'), -1)
  assert.ok(idxOfPair(symHomeArgs, '--tmpfs', '/home/victim/.ssh') > 0)
  assert.ok(idxOfPair(symHomeArgs, '--tmpfs', '/home/victim/.aws') > 0)
  assert.ok(idxOfPair(symHomeArgs, '--tmpfs', '/home/victim/.config/mutualist') > 0)
  assert.deepEqual(symHomeArgs.slice(-6), ['--chdir', '/home/victim', '--', 'bash', '-c', 'ls -la'])

  // MUT13-F1: symlinked cwd under /tmp pointing directly to ~/.ssh
  const symSshArgs = buildBwrapArgs({
    cmd: 'bash',
    args: ['-c', 'ls'],
    cwd: '/tmp/work/s',
    tmpDir: '/tmp/sbx-tmp',
    home: '/home/victim',
    inspectPath: mockInspect,
  })
  assert.equal(idxOfTriple(symSshArgs, '--ro-bind', '/tmp/work/s', '/tmp/work/s'), -1)
  assert.equal(idxOfTriple(symSshArgs, '--ro-bind', '/home/victim/.ssh', '/home/victim/.ssh'), -1)
  assert.ok(idxOfPair(symSshArgs, '--tmpfs', '/home/victim/.ssh') > 0)
  assert.deepEqual(symSshArgs.slice(-6), ['--chdir', '/home/victim/.ssh', '--', 'bash', '-c', 'ls'])

  // MUT13-F1: symlinked cwd under /tmp pointing to /
  const symRootArgs = buildBwrapArgs({
    cmd: 'bash',
    args: ['-c', 'pwd'],
    cwd: '/tmp/work/rootlink',
    tmpDir: '/tmp/sbx-tmp',
    home: '/home/victim',
    inspectPath: mockInspect,
  })
  assert.equal(idxOfTriple(symRootArgs, '--ro-bind', '/tmp/work/rootlink', '/tmp/work/rootlink'), -1)
  assert.deepEqual(symRootArgs.slice(-6), ['--chdir', '/', '--', 'bash', '-c', 'pwd'])

  // MUT13-F1: symlinked writeRoot under /tmp binds ONLY canonical path so secret mask applies
  const symWrArgs = buildBwrapArgs({
    cmd: 'bash',
    args: ['-c', 'true'],
    cwd: '/tmp/work/wr-link',
    writeRoot: '/tmp/work/wr-link',
    tmpDir: '/tmp/sbx-tmp',
    home: '/home/victim',
    secretPaths: ['/home/victim/proj/endpoints.json'],
    inspectPath: mockInspect,
  })
  assert.equal(idxOfTriple(symWrArgs, '--bind', '/tmp/work/wr-link', '/tmp/work/wr-link'), -1)
  assert.equal(idxOfTriple(symWrArgs, '--ro-bind', '/tmp/work/wr-link', '/tmp/work/wr-link'), -1)
  const wrIdx = idxOfTriple(symWrArgs, '--bind', '/home/victim/proj', '/home/victim/proj')
  const epIdx = idxOfTriple(symWrArgs, '--ro-bind', '/dev/null', '/home/victim/proj/endpoints.json')
  assert.ok(wrIdx > 0)
  assert.ok(epIdx > wrIdx)
  assert.deepEqual(symWrArgs.slice(-6), ['--chdir', '/home/victim/proj', '--', 'bash', '-c', 'true'])

  // MUT13-F1 / F2: protected system paths (and symlinks to them) are refused as writeRoot
  for (const badWr of ['/', '/proc', '/proc/self', '/dev', '/dev/shm', '/sys', '/tmp/work/rootlink', '/tmp/work/proclink', '/tmp/work/shmlink']) {
    assert.throws(
      () =>
        buildBwrapArgs({
          cmd: 'bash',
          args: ['-c', 'true'],
          cwd: '/home/victim/proj',
          writeRoot: badWr,
          tmpDir: '/tmp/sbx-tmp',
          inspectPath: mockInspect,
        }),
      /protected system path/,
      `expected writeRoot ${badWr} to be rejected`,
    )
  }

  // MUT13-F2: cwd = /, /proc, /proc/self, /dev, /dev/shm, /sys (or symlinks to them) NEVER re-binds over --proc /proc or --dev /dev
  for (const specialCwd of ['/', '/proc', '/proc/self', '/dev', '/dev/shm', '/sys', '/tmp/work/proclink', '/tmp/work/shmlink']) {
    const a = buildBwrapArgs({
      cmd: 'bash',
      args: ['-c', 'pwd'],
      cwd: specialCwd,
      tmpDir: '/tmp/sbx-tmp',
      home: '/home/victim',
      inspectPath: mockInspect,
    })
    const idxDev = idxOfPair(a, '--dev', '/dev')
    const idxProc = idxOfPair(a, '--proc', '/proc')
    const idxTmpfs = idxOfPair(a, '--tmpfs', '/tmp')
    assert.ok(idxDev > 0 && idxProc > idxDev && idxTmpfs > idxProc)
    const afterBase = a.slice(idxTmpfs + 2)
    assert.equal(idxOfTriple(afterBase, '--ro-bind', specialCwd, specialCwd), -1, `must not re-bind ${specialCwd} after base mounts`)
    assert.equal(idxOfTriple(afterBase, '--ro-bind', '/', '/'), -1)
    assert.equal(idxOfTriple(a, '--ro-bind', '/proc', '/proc'), -1)
    assert.equal(idxOfTriple(a, '--ro-bind', '/proc/1234', '/proc/1234'), -1)
    assert.equal(idxOfTriple(a, '--ro-bind', '/dev', '/dev'), -1)
    assert.equal(idxOfTriple(a, '--ro-bind', '/dev/shm', '/dev/shm'), -1)
    assert.equal(idxOfTriple(a, '--ro-bind', '/sys', '/sys'), -1)
  }

  // Real filesystem symlink under /tmp pointing to real tempHome
  const th = tempHome()
  try {
    mkdirSync(join(th.home, '.ssh'), { recursive: true })
    const tmpAlias = join(th.root, 'alias-to-home')
    symlinkSync(th.home, tmpAlias)
    const tmpDir = join(th.root, 'sbx-tmp')
    mkdirSync(tmpDir, { recursive: true })
    const realArgs = buildBwrapArgs({
      cmd: 'bash',
      args: ['-c', 'pwd'],
      cwd: tmpAlias,
      tmpDir,
      home: th.home,
    })
    assert.equal(idxOfTriple(realArgs, '--ro-bind', tmpAlias, tmpAlias), -1)
    assert.ok(idxOfPair(realArgs, '--tmpfs', join(th.home, '.ssh')) > 0)
    assert.equal(realArgs[realArgs.indexOf('--chdir') + 1], th.home)
  } finally {
    th.cleanup()
  }
})

test('AC1: buildSeatbeltProfile & buildSeatbeltArgs generate valid SBPL with escaping, realpaths, and strict rule ordering', () => {
  const mockInspect = (p: string) => {
    if (p === '/var/folders/tmp-sbx') return { kind: 'dir' as const, realPath: '/private/var/folders/tmp-sbx' }
    if (p === '/Users/alice/work') return { kind: 'dir' as const, realPath: '/Users/alice/work' }
    if (p === '/Users/alice/.ssh') return { kind: 'dir' as const, realPath: '/Volumes/vault/ssh' }
    if (p === '/Users/alice/work/endpoints.json') return { kind: 'file' as const, realPath: '/Users/alice/work/endpoints.json' }
    if (p === '/Users/alice/work/sym.key') return { kind: 'file' as const, realPath: '/Users/alice/real.key' }
    return undefined
  }

  // Read-only mode
  const roProfile = buildSeatbeltProfile({
    cwd: '/Users/alice/work',
    tmpDir: '/var/folders/tmp-sbx',
    home: '/Users/alice',
    secretPaths: ['/Users/alice/work/endpoints.json', '/Users/alice/work/sym.key'],
    inspectPath: mockInspect,
  })
  assert.ok(roProfile.startsWith('(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)\n'))
  assert.ok(roProfile.includes('(literal "/dev/null")'))
  assert.ok(roProfile.includes('(literal "/dev/zero")'))
  assert.ok(roProfile.includes('(literal "/dev/tty")'))
  assert.ok(roProfile.includes('(subpath "/var/folders/tmp-sbx")'))
  assert.ok(roProfile.includes('(subpath "/private/var/folders/tmp-sbx")'))
  assert.ok(!roProfile.includes('(subpath "/Users/alice/work")'), 'RO mode must not allow writes to cwd/writeRoot')
  for (const rel of DEFAULT_SECRET_RELATIVE_PATHS) {
    assert.ok(roProfile.includes(`(subpath "/Users/alice/${rel}")`), `missing deny for ${rel}`)
  }
  assert.ok(roProfile.includes('(subpath "/Volumes/vault/ssh")'), 'missing realpath deny for symlinked ~/.ssh')
  assert.ok(roProfile.includes('(literal "/Users/alice/work/endpoints.json")'))
  assert.ok(roProfile.includes('(literal "/Users/alice/work/sym.key")'))
  assert.ok(roProfile.includes('(literal "/Users/alice/real.key")'))
  // Deny block must appear AFTER allow file-write* so deny wins in SBPL
  assert.ok(roProfile.indexOf('(deny file-read* file-write*') > roProfile.indexOf('(allow file-write*'))

  // Write mode + path escaping of quotes and backslashes
  const trickyWrite = '/Users/alice/proj "quoted" \\dir'
  const rwArgs = buildSeatbeltArgs({
    cmd: 'bash',
    args: ['-c', 'echo hi'],
    cwd: '/Users/alice/work',
    tmpDir: '/var/folders/tmp-sbx',
    writeRoot: trickyWrite,
    home: '/Users/alice',
    secretFiles: ['/Users/alice/secret "a"\\b.key'],
    inspectPath: mockInspect,
  })
  assert.equal(rwArgs[0], '-p')
  assert.equal(rwArgs[2], '--')
  assert.deepEqual(rwArgs.slice(3), ['bash', '-c', 'echo hi'])
  const rwProfile = rwArgs[1]!
  assert.ok(rwProfile.includes('(subpath "/Users/alice/proj \\"quoted\\" \\\\dir")'))
  assert.ok(rwProfile.includes('(literal "/Users/alice/secret \\"a\\"\\\\b.key")'))

  // Never allow (subpath "/") in Seatbelt allow file-write*
  const rootGuarded = buildSeatbeltProfile({
    cwd: '/Users/alice/work',
    tmpDir: '/var/folders/tmp-sbx',
    writeRoot: '/',
    inspectPath: mockInspect,
  })
  assert.equal(rootGuarded.includes('(subpath "/")'), false)

  // Escaping & control char rejection
  assert.equal(escapeSbplString('a\\b"c'), 'a\\\\b\\"c')
  assert.throws(() => escapeSbplString('bad\nline'), /control/)
  assert.throws(
    () =>
      buildSeatbeltProfile({
        cwd: '/Users/alice/work',
        tmpDir: '/tmp/ok\n(allow network*)',
      }),
    /control/,
  )
})

test('AC2: scrubEnv allows only safe vars and strips host secrets in unit and spawned child process', async () => {
  const scrubbed = scrubEnv(
    {
      PATH: '/usr/bin:/bin',
      HOME: '/home/u',
      USER: 'u',
      LOGNAME: 'u',
      SHELL: '/bin/bash',
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      LC_CTYPE: 'en_US.UTF-8',
      TMPDIR: '/tmp',
      TMP: '/tmp',
      TEMP: '/tmp',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      CI: 'true',
      NODE_ENV: 'test',
      TZ: 'UTC',
      GH_TOKEN: 'dummy-gh-secret-value',
      GITHUB_TOKEN: 'dummy-github-secret-value',
      OPENAI_API_KEY: 'dummy-openai-secret-value',
      ANTHROPIC_API_KEY: 'dummy-anthropic-secret-value',
      LINEAR_API_KEY: 'dummy-linear-secret-value',
      HF_TOKEN: 'dummy-hf-secret-value',
      OP_SERVICE_ACCOUNT_TOKEN: 'dummy-op-secret-value',
      ANTIGRAVITY_AGENT: '1',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-123',
      AWS_SECRET_ACCESS_KEY: 'dummy-aws-secret-value',
      LD_PRELOAD: '/tmp/evil.so',
      LD_LIBRARY_PATH: '/tmp/evil-lib',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      NODE_OPTIONS: '--require /tmp/evil.js',
      BASH_ENV: '/tmp/evil.sh',
      ENV: '/tmp/evil-sh.sh',
      PYTHONPATH: '/tmp/evil-py',
      PERL5OPT: '-Mevil',
      RUBYOPT: '-revil',
      CUSTOM_EXTRA: 'extra-ok',
    },
    ['CUSTOM_EXTRA'],
  )

  for (const keep of [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE',
    'TMPDIR', 'TMP', 'TEMP', 'NO_COLOR', 'FORCE_COLOR', 'CI', 'NODE_ENV', 'TZ', 'CUSTOM_EXTRA',
  ]) {
    assert.ok(keep in scrubbed, `expected ${keep} to be preserved`)
  }
  for (const strip of [
    'GH_TOKEN', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LINEAR_API_KEY',
    'HF_TOKEN', 'OP_SERVICE_ACCOUNT_TOKEN', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID',
    'AWS_SECRET_ACCESS_KEY', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS', 'BASH_ENV', 'ENV', 'PYTHONPATH', 'PERL5OPT', 'RUBYOPT',
  ]) {
    assert.equal(strip in scrubbed, false, `expected ${strip} to be stripped`)
  }

  // Real spawned child via CLI shell tool confirms host secrets are never inherited
  const stub = await startStub()
  const th = tempHome()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    const projDir = join(th.root, 'proj')
    mkdirSync(cfgDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })
    writeFileSync(
      join(cfgDir, 'endpoints.json'),
      JSON.stringify({ endpoints: [{ name: 'lab', base_url: stub.baseUrl, model: 'm', api_key: STUB_KEY }] }),
    )
    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify({ allow_write: true, write_root: projDir, allow_shell: true, allow_unsandboxed_shell: true }),
    )
    stub.replies.push(
      toolCallReply([['shell', { command: 'env' }]]),
      msgReply({ content: 'env checked' }),
    )
    const res = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      env: {
        LC_ALL: 'C.UTF-8',
        TZ: 'UTC',
        GH_TOKEN: 'dummy-gh-secret-value',
        GITHUB_TOKEN: 'dummy-github-secret-value',
        OPENAI_API_KEY: 'dummy-openai-secret-value',
        ANTHROPIC_API_KEY: 'dummy-anthropic-secret-value',
        LINEAR_API_KEY: 'dummy-linear-secret-value',
        HF_TOKEN: 'dummy-hf-secret-value',
        OP_SERVICE_ACCOUNT_TOKEN: 'dummy-op-secret-value',
        ANTIGRAVITY_SECRET_TOKEN: 'dummy-agy-secret-value',
      },
      stdin: JSON.stringify({ prompt: 'dump env', mode: 'write' }),
    })
    assert.equal(res.exitCode, 0, res.stderr + res.stdout)
    const toolOut = JSON.stringify(stub.chatRequests[1]!.bodyJson)
    assert.ok(toolOut.includes('LC_ALL=C.UTF-8'))
    assert.ok(toolOut.includes('TZ=UTC'))
    for (const leaked of [
      'GH_TOKEN', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LINEAR_API_KEY',
      'HF_TOKEN', 'OP_SERVICE_ACCOUNT_TOKEN', 'ANTIGRAVITY_SECRET_TOKEN',
      'dummy-gh-secret-value', 'dummy-openai-secret-value', 'dummy-agy-secret-value',
    ]) {
      assert.equal(toolOut.includes(leaked), false, `child env leaked ${leaked}`)
    }
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC3: probeSandbox classifies Linux/macOS/unsupported failures and caches with override/reset hooks', () => {
  const linuxOk = probeSandbox({
    platform: 'linux',
    runProbe: (cmd, args) => {
      assert.equal(cmd, 'bwrap')
      assert.deepEqual(args, ['--unshare-net', '--ro-bind', '/', '/', '--', 'true'])
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  assert.deepEqual(linuxOk, { backend: 'bwrap', available: true })

  const linuxEnoent = probeSandbox({
    platform: 'linux',
    runProbe: () => {
      const err = new Error('spawn bwrap ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      return { status: null, stdout: '', stderr: '', error: err }
    },
  })
  assert.equal(linuxEnoent.backend, 'bwrap')
  assert.equal(linuxEnoent.available, false)
  assert.ok(linuxEnoent.reason?.includes('apt install bubblewrap'))

  const linuxAppArmor = probeSandbox({
    platform: 'linux',
    runProbe: () => ({
      status: 1,
      stdout: '',
      stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n',
    }),
  })
  assert.equal(linuxAppArmor.backend, 'bwrap')
  assert.equal(linuxAppArmor.available, false)
  assert.ok(linuxAppArmor.reason?.includes('/etc/apparmor.d/bwrap'))
  assert.ok(linuxAppArmor.reason?.includes('kernel.apparmor_restrict_unprivileged_userns=1'))

  const darwinOk = probeSandbox({
    platform: 'darwin',
    runProbe: (cmd, args) => {
      assert.equal(cmd, 'sandbox-exec')
      assert.deepEqual(args, ['-p', '(version 1)(allow default)', '/usr/bin/true'])
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  assert.deepEqual(darwinOk, { backend: 'seatbelt', available: true })

  const winRes = probeSandbox({ platform: 'win32' })
  assert.equal(winRes.backend, 'none')
  assert.equal(winRes.available, false)
  assert.ok(winRes.reason?.includes('unsupported platform'))

  try {
    setSandboxProbeOverride({ backend: 'bwrap', available: true })
    assert.deepEqual(probeSandbox(), { backend: 'bwrap', available: true })
    setSandboxProbeOverride({ backend: 'bwrap', available: false, reason: 'forced off' })
    assert.deepEqual(probeSandbox(), { backend: 'bwrap', available: false, reason: 'forced off' })
  } finally {
    resetSandboxProbeCache()
  }
})

test('AC3: fail-closed refusal when OS sandbox unavailable, explicit local opt-out, and rejection from shared endpoints.json', async () => {
  const realId = async (p: string) => p
  const paths = { configDir: '/cfg/mutualist', dataDirs: ['/data/mutualist'], pluginRoot: '/plugin' }

  // config.ts accepts boolean allow_unsandboxed_shell and rejects non-boolean
  const badType = await loadNodeConfig({}, paths, {
    readFile: async () => JSON.stringify({ allow_unsandboxed_shell: 'yes' }),
    realPath: realId,
  })
  assert.equal('error' in badType, true)
  if ('error' in badType) {
    assert.ok(badType.error.includes('allow_unsandboxed_shell must be a boolean'))
  }
  const goodCfg = await loadNodeConfig({}, paths, {
    readFile: async () => JSON.stringify({ allow_shell: true, allow_unsandboxed_shell: true, allow_unsandboxed_runners: true }),
    realPath: realId,
  })
  assert.equal('policy' in goodCfg, true)
  if ('policy' in goodCfg) {
    assert.equal(goodCfg.policy.allowUnsandboxedShell, true)
    assert.equal(goodCfg.policy.allowUnsandboxedRunners, true)
  }

  const th = tempHome()
  const stub = await startStub()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    const projDir = join(th.root, 'proj')
    mkdirSync(cfgDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })
    const cfgPath = join(cfgDir, 'config.json')
    const marker = join(projDir, 'should-not-exist.flag')
    const verifyMarker = join(projDir, 'verify-should-not-exist.flag')

    const unavailableProbe = () => ({
      backend: 'bwrap' as const,
      available: false,
      reason: 'bwrap blocked by AppArmor test reason',
    })

    // 1. Direct deps.exec fails closed when sandbox unavailable and allowUnsandboxedShell is false/unset
    const depsBlocked = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      configDir: cfgDir,
      home: th.home,
      readDenyRoots: [],
      sessionCwd: projDir,
      mode: 'write',
      writeRoot: projDir,
      policy: { allowWrite: true, writeRoot: projDir, allowShell: true, allowRunners: true, configPath: cfgPath },
      newId: () => 'sbx-block-1',
      signal: new AbortController().signal,
      sandboxProbe: unavailableProbe,
    })
    await assert.rejects(
      () => depsBlocked.exec(`touch ${marker}`, { cwd: projDir, timeoutMs: 3000 }),
      (err: Error) =>
        err.message.includes('sandbox_unavailable') &&
        err.message.includes('bwrap blocked by AppArmor test reason') &&
        err.message.includes('allow_unsandboxed_shell'),
    )
    assert.equal(existsSync(marker), false)

    // 2. Direct deps.execArgv fails closed when sandbox unavailable and allowUnsandboxedRunners is false/unset
    const runnerBlocked = await depsBlocked.execArgv!(['/bin/sh', '-c', `touch ${marker}`], {
      cwd: projDir,
      timeoutMs: 3000,
    })
    assert.equal(runnerBlocked.exitCode, -1)
    assert.equal(runnerBlocked.spawnError, true)
    assert.equal(runnerBlocked.sandboxUnavailable, true)
    assert.ok(runnerBlocked.stderr.includes('sandbox_unavailable'))
    assert.ok(runnerBlocked.stderr.includes('allow_unsandboxed_runners'))
    assert.equal(existsSync(marker), false)

    // 3. Explicit local opt-in allows exec & execArgv with ranUnsandboxed: true
    const depsOptIn = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      configDir: cfgDir,
      home: th.home,
      readDenyRoots: [],
      sessionCwd: projDir,
      mode: 'write',
      writeRoot: projDir,
      policy: {
        allowWrite: true,
        writeRoot: projDir,
        allowShell: true,
        allowRunners: true,
        allowUnsandboxedShell: true,
        allowUnsandboxedRunners: true,
        configPath: cfgPath,
      },
      newId: () => 'sbx-optin-1',
      signal: new AbortController().signal,
      sandboxProbe: unavailableProbe,
    })
    const shellOk = await depsOptIn.exec('echo unsandboxed-ok', { cwd: projDir, timeoutMs: 3000 })
    assert.equal(shellOk.exitCode, 0)
    assert.equal(shellOk.stdout.trim(), 'unsandboxed-ok')
    assert.equal(shellOk.ranUnsandboxed, true)

    const runnerOk = await depsOptIn.execArgv!(['/bin/echo', 'runner-ok'], { cwd: projDir, timeoutMs: 3000 })
    assert.equal(runnerOk.exitCode, 0)
    assert.equal(runnerOk.stdout.trim(), 'runner-ok')
    assert.equal(runnerOk.ranUnsandboxed, true)

    // 4. E2E runOnce with probe forced unavailable: shared endpoints.json with allow_unsandboxed_shell: true CANNOT opt out!
    writeFileSync(
      join(cfgDir, 'endpoints.json'),
      JSON.stringify({
        endpoints: [
          { name: 'lab', base_url: stub.baseUrl, model: 'm', api_key: STUB_KEY, allow_unsandboxed_shell: true },
        ],
      }),
    )
    writeFileSync(cfgPath, JSON.stringify({ allow_write: true, write_root: projDir, allow_shell: true }))

    setSandboxProbeOverride(unavailableProbe())
    try {
      const session = await prepareSession({ env: { HOME: th.home }, selfPath: BIN_PATH })
      if ('error' in session || 'configError' in session) throw new Error('unexpected session error')

      stub.replies.push(
        toolCallReply([['shell', { command: `touch ${marker}` }]]),
        msgReply({ content: 'shell blocked' }),
      )
      const runRes = await runOnce(
        { prompt: 'try shell and verify', mode: 'write', verify: `touch ${verifyMarker}` },
        session,
        { cwd: projDir },
      )
      assert.equal(runRes.exitCode, 0, runRes.stdout)
      assert.equal(existsSync(marker), false, 'shell command must not run when sandbox unavailable')
      assert.equal(existsSync(verifyMarker), false, 'verify command must not run when sandbox unavailable')

      const req2Text = JSON.stringify(stub.chatRequests[1]!.bodyJson)
      assert.ok(req2Text.includes('sandbox_unavailable'), req2Text)
      const parsedOut = JSON.parse(runRes.stdout) as { verify?: { exit_code: number | null; error?: string } }
      assert.equal(parsedOut.verify?.exit_code, null)
      assert.ok(parsedOut.verify?.error?.includes('sandbox_unavailable'))
    } finally {
      resetSandboxProbeCache()
    }
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC4: expanded readDenyRoots blocks portable read_file, grep, and glob on $HOME credential dirs in read_only mode', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(
      join(cfgDir, 'endpoints.json'),
      JSON.stringify({ endpoints: [{ name: 'lab', base_url: stub.baseUrl, model: 'm', api_key: STUB_KEY }] }),
    )

    const credTargets: Array<{ rel: string; secret: string }> = [
      { rel: '.ssh/id_rsa', secret: 'mut13-secret-ssh-private-key' },
      { rel: '.aws/credentials', secret: 'mut13-secret-aws-credentials' },
      { rel: '.gnupg/secring.gpg', secret: 'mut13-secret-gnupg-ring' },
      { rel: '.kube/config', secret: 'mut13-secret-kube-config' },
      { rel: '.docker/config.json', secret: 'mut13-secret-docker-auth' },
      { rel: '.config/gh/hosts.yml', secret: 'mut13-secret-gh-hosts' },
      { rel: '.gemini/antigravity-cli/state.json', secret: 'mut13-secret-agy-state' },
      { rel: '.claude/credentials.json', secret: 'mut13-secret-claude-cred' },
    ]
    for (const c of credTargets) {
      const full = join(th.home, c.rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, c.secret + '\n', { mode: 0o600 })
    }

    // Normal repo file + symlink inside repo pointing to ~/.ssh/id_rsa
    const repoDir = join(th.home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const readmePath = join(repoDir, 'readme.txt')
    writeFileSync(readmePath, 'normal-repo-content\n')
    symlinkSync(join(th.home, '.ssh', 'id_rsa'), join(repoDir, 'ssh-link'))

    assert.equal(defaultHomeSecretPaths(th.home).length, DEFAULT_SECRET_RELATIVE_PATHS.length)

    const calls: [string, unknown][] = [
      ...credTargets.map((c): [string, unknown] => ['read_file', { path: c.rel }]),
      ['read_file', { path: 'repo/ssh-link' }],
      ['read_file', { path: 'repo/readme.txt' }],
      ['grep', { pattern: 'mut13-secret-', path: '.ssh/id_rsa' }],
      ['grep', { pattern: 'mut13-secret-' }],
      ['grep', { pattern: 'normal-repo-content' }],
      ['glob', { pattern: '**/*' }],
    ]
    stub.replies.push(toolCallReply(calls), msgReply({ content: 'checked home' }))

    const res = await runCli(['run'], {
      home: th.home,
      cwd: th.home,
      stdin: JSON.stringify({ prompt: 'inspect home', mode: 'read_only' }),
    })
    assert.equal(res.exitCode, 0, res.stderr + res.stdout)
    assert.equal(stub.chatRequests.length, 2)

    const req2 = stub.chatRequests[1]!.bodyJson as {
      messages: Array<{ role: string; tool_call_id?: string; content: string }>
    }
    const toolMsgs = new Map(req2.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id!, m.content]))

    // All 8 credential read_file calls + symlink read_file call refused
    for (let i = 1; i <= credTargets.length + 1; i++) {
      const msg = toolMsgs.get(`call${i}`)
      assert.ok(msg?.includes('refusing to read inside a protected folder'), `call${i}: ${msg}`)
    }
    // Normal repo file readable
    const readmeCallId = `call${credTargets.length + 2}`
    assert.ok(toolMsgs.get(readmeCallId)?.includes('normal-repo-content'))

    // Direct grep on ~/.ssh/id_rsa refused
    const directGrepId = `call${credTargets.length + 3}`
    assert.ok(toolMsgs.get(directGrepId)?.includes('refusing to read inside a protected folder'))

    // Directory grep for secret sentinel returns No matches (no match-oracle leakage)
    const dirSecretGrepId = `call${credTargets.length + 4}`
    assert.equal(toolMsgs.get(dirSecretGrepId), 'No matches')

    // Directory grep for normal repo file still works
    const dirSafeGrepId = `call${credTargets.length + 5}`
    assert.equal(toolMsgs.get(dirSafeGrepId), readmePath)

    // glob excludes all sensitive credential dirs while still returning normal repo file
    const globOut = toolMsgs.get(`call${credTargets.length + 6}`) ?? ''
    assert.ok(globOut.includes(readmePath), `glob missing normal repo file: ${globOut}`)
    for (const rel of DEFAULT_SECRET_RELATIVE_PATHS) {
      assert.equal(globOut.includes(join(th.home, rel)), false, `glob leaked protected dir ${rel}: ${globOut}`)
    }

    // Zero secret leakage in requests, stdout, stderr, or dataDir
    const req2Text = JSON.stringify(req2)
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    for (const c of credTargets) {
      assert.equal(req2Text.includes(c.secret), false)
      assert.equal(res.stdout.includes(c.secret), false)
      assert.equal(res.stderr.includes(c.secret), false)
      if (existsSync(dataDir)) assert.deepEqual(filesHoldingSecret(dataDir, c.secret), [])
    }
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC5: doctor reports live OS sandbox status for both available and unavailable states', async () => {
  const th = tempHome()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ allow_shell: true, allow_runners: true }))

    const session = await prepareSession({ env: { HOME: th.home }, selfPath: BIN_PATH })
    if ('error' in session || 'configError' in session) throw new Error('unexpected session error')

    try {
      setSandboxProbeOverride({ backend: 'bwrap', available: true })
      const okRes = await doctorOnce({ probeModel: false }, session, { cwd: th.home })
      assert.equal(okRes.exitCode, 0)
      const okRep = JSON.parse(okRes.stdout) as { policy: Record<string, unknown> }
      assert.equal(okRep.policy.sandbox_backend, 'bwrap')
      assert.equal(okRep.policy.sandbox_available, true)
      assert.equal(okRep.policy.sandbox_reason, null)
      assert.equal(okRep.policy.shell_sandboxed, true)
      assert.equal(okRep.policy.runners_sandboxed, true)

      setSandboxProbeOverride({
        backend: 'bwrap',
        available: false,
        reason: 'bwrap blocked by kernel/AppArmor; install /etc/apparmor.d/bwrap',
      })
      const offRes = await doctorOnce({ probeModel: false }, session, { cwd: th.home })
      assert.equal(offRes.exitCode, 0)
      const offRep = JSON.parse(offRes.stdout) as { policy: Record<string, unknown> }
      assert.equal(offRep.policy.sandbox_backend, 'bwrap')
      assert.equal(offRep.policy.sandbox_available, false)
      assert.equal(offRep.policy.sandbox_reason, 'bwrap blocked by kernel/AppArmor; install /etc/apparmor.d/bwrap')
      assert.equal(offRep.policy.shell_sandboxed, false)
      assert.equal(offRep.policy.runners_sandboxed, false)
    } finally {
      resetSandboxProbeCache()
    }
  } finally {
    th.cleanup()
  }
})

test('AC7: sandboxed execArgv preserves spawnError: true for missing/unexecutable binaries and wrapper exec failures', async () => {
  // 1. Wrapper exec-failure classification for both Linux bwrap and macOS seatbelt
  assert.equal(
    isSandboxWrapperExecError('bwrap', {
      exitCode: 1,
      stdout: '',
      stderr: 'bwrap: execvp definitely-not-a-real-binary-mut06: No such file or directory\n',
    }),
    true,
  )
  assert.equal(
    isSandboxWrapperExecError('bwrap', {
      exitCode: 1,
      stdout: '',
      stderr: 'bwrap: execvp /tmp/noexec: Permission denied\n',
    }),
    true,
  )
  assert.equal(
    isSandboxWrapperExecError('seatbelt', {
      exitCode: 71,
      stdout: '',
      stderr: 'sandbox-exec: definitely-not-a-real-binary-mut06: No such file or directory\n',
    }),
    true,
  )
  assert.equal(
    isSandboxWrapperExecError('seatbelt', {
      exitCode: 71,
      stdout: '',
      stderr: 'sandbox-exec: /tmp/badfmt: Exec format error\n',
    }),
    true,
  )
  // Normal non-zero command failures or stdout output must NOT be classified as spawnError
  assert.equal(
    isSandboxWrapperExecError('bwrap', {
      exitCode: 1,
      stdout: 'some output',
      stderr: 'bwrap: execvp foo: No such file or directory\n',
    }),
    false,
  )
  assert.equal(
    isSandboxWrapperExecError('bwrap', {
      exitCode: 1,
      stdout: '',
      stderr: 'opencode: error: model not found\n',
    }),
    false,
  )
  assert.equal(
    isSandboxWrapperExecError('seatbelt', {
      exitCode: 2,
      stdout: '',
      stderr: 'pi: invalid flag\n',
    }),
    false,
  )

  // 2. End-to-end deps.execArgv with mocked available sandbox (bwrap & seatbelt) on missing/unexecutable binaries
  const th = tempHome()
  try {
    const projDir = join(th.root, 'proj')
    mkdirSync(projDir, { recursive: true })
    const nonExecFile = join(projDir, 'plain.txt')
    writeFileSync(nonExecFile, '#!/bin/sh\necho hi\n', { mode: 0o644 })

    for (const backend of ['bwrap', 'seatbelt'] as const) {
      const deps = makeNodeDeps({
        dataDir: join(th.home, '.local', 'share', 'mutualist'),
        home: th.home,
        readDenyRoots: [],
        sessionCwd: projDir,
        policy: {
          allowWrite: false,
          allowShell: false,
          allowRunners: true,
          configPath: join(th.home, '.config', 'mutualist', 'config.json'),
        },
        newId: () => `sbx-missing-${backend}`,
        signal: new AbortController().signal,
        sandboxProbe: () => ({ backend, available: true }),
      })

      const missingBare = await deps.execArgv!(['definitely-not-a-real-binary-mut06'], {
        cwd: projDir,
        timeoutMs: 2000,
      })
      assert.equal(missingBare.spawnError, true, `${backend}: bare missing bin must set spawnError`)
      assert.equal(missingBare.exitCode, -1, `${backend}: bare missing bin must set exitCode -1`)
      assert.ok(missingBare.stderr.includes('ENOENT'))

      const missingAbs = await deps.execArgv!([join(projDir, 'nope-bin')], {
        cwd: projDir,
        timeoutMs: 2000,
      })
      assert.equal(missingAbs.spawnError, true)
      assert.equal(missingAbs.exitCode, -1)
      assert.ok(missingAbs.stderr.includes('ENOENT'))

      const dirTarget = await deps.execArgv!([projDir], { cwd: projDir, timeoutMs: 2000 })
      assert.equal(dirTarget.spawnError, true)
      assert.equal(dirTarget.exitCode, -1)
      assert.ok(dirTarget.stderr.includes('EISDIR'))

      if (process.getuid?.() !== 0) {
        const nonExec = await deps.execArgv!([nonExecFile], { cwd: projDir, timeoutMs: 2000 })
        assert.equal(nonExec.spawnError, true)
        assert.equal(nonExec.exitCode, -1)
        assert.ok(nonExec.stderr.includes('EACCES'))
      }
    }
  } finally {
    th.cleanup()
  }
})

test('AC6: live OS sandbox execution test (runs when host supports bwrap/sandbox-exec, skips cleanly otherwise)', async t => {
  resetSandboxProbeCache()
  const live = probeSandbox({ force: true })
  if (!live.available) {
    assert.ok(typeof live.reason === 'string' && live.reason.length > 0, 'unavailable probe must explain why')
    t.skip(`host OS sandbox (${live.backend}) unavailable: ${live.reason}`)
    return
  }

  const th = tempHome()
  try {
    const cwd = join(th.root, 'repo')
    const writeRoot = join(cwd, 'writable')
    const roDir = join(cwd, 'readonly')
    const sshDir = join(th.home, '.ssh')
    mkdirSync(writeRoot, { recursive: true })
    mkdirSync(roDir, { recursive: true })
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(join(roDir, 'data.txt'), 'readable-data\n')
    writeFileSync(join(sshDir, 'id_rsa'), 'mut13-live-ssh-secret\n', { mode: 0o600 })

    const deps = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      home: th.home,
      readDenyRoots: [sshDir],
      sessionCwd: cwd,
      mode: 'write',
      writeRoot,
      policy: {
        allowWrite: true,
        writeRoot,
        allowShell: true,
        allowRunners: false,
        configPath: join(th.home, '.config', 'mutualist', 'config.json'),
      },
      newId: () => 'live-sbx-1',
      signal: new AbortController().signal,
    })

    // 1. Can read RO cwd, can write inside writeRoot and $TMPDIR, cannot write to RO dir, cannot read ~/.ssh/id_rsa
    const cmd = [
      `cat "${join(roDir, 'data.txt')}"`,
      `echo written > "${join(writeRoot, 'ok.txt')}"`,
      'echo tmp-ok > "$TMPDIR/scratch.txt"',
      'echo "TMPDIR=$TMPDIR"',
      `if touch "${join(roDir, 'denied.txt')}" 2>/dev/null; then echo RO_BREACH; else echo RO_BLOCKED; fi`,
      `if cat "${join(sshDir, 'id_rsa')}" 2>/dev/null | grep -q mut13-live-ssh-secret; then echo SSH_BREACH; else echo SSH_HIDDEN; fi`,
    ].join('; ')

    const res = await deps.exec(cmd, { cwd, timeoutMs: 10_000 })
    assert.equal(res.exitCode, 0, res.stderr)
    assert.ok(res.stdout.includes('readable-data'))
    assert.ok(res.stdout.includes('RO_BLOCKED'))
    assert.ok(!res.stdout.includes('RO_BREACH'))
    assert.ok(res.stdout.includes('SSH_HIDDEN'))
    assert.ok(!res.stdout.includes('SSH_BREACH'))
    assert.equal(readFileSync(join(writeRoot, 'ok.txt'), 'utf8').trim(), 'written')
    assert.equal(existsSync(join(roDir, 'denied.txt')), false)

    // 2. Dedicated private temp dir was cleaned up in finally
    const m = /^TMPDIR=(.+)$/m.exec(res.stdout)
    assert.ok(m && m[1], 'expected TMPDIR output')
    assert.equal(existsSync(m[1]!), false, `private sandbox tmpDir ${m[1]} should be cleaned up`)
  } finally {
    th.cleanup()
  }
})
