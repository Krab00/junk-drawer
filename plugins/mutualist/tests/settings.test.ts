import { expect, test } from 'claude-code/testing'
import { DEFAULT_MAX_CONCURRENT, DEFAULT_RETENTION_DAYS } from '../core/contract'
import { settingsFromOptions } from '../core/settings'

test('MUT-06 (D21): settingsFromOptions applies defaults, string/trimming, number/boolean parsing, and empty rules', () => {
  expect(settingsFromOptions({})).toEqual({
    baseUrl: '',
    apiKey: '',
    model: '',
    endpointsFile: '',
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
  })

  // base_url, model, endpoints_file keep untrimmed strings; api_key trims
  expect(settingsFromOptions({
    base_url: ' https://a.example.invalid/v1 ',
    api_key: '  key-123  ',
    model: ' m1 ',
    endpoints_file: ' /cfg/ep.json ',
  })).toEqual({
    baseUrl: ' https://a.example.invalid/v1 ',
    apiKey: 'key-123',
    model: ' m1 ',
    endpointsFile: ' /cfg/ep.json ',
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
  })

  // '' / falsy values become '' for baseUrl/apiKey/model/endpointsFile; runner only when non-empty
  expect(settingsFromOptions({
    base_url: '',
    api_key: '',
    model: '',
    endpoints_file: '',
    runner: '',
  })).toEqual({
    baseUrl: '',
    apiKey: '',
    model: '',
    endpointsFile: '',
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
  })
  expect(settingsFromOptions({ runner: 'opencode' }).runner).toBe('opencode')

  // context_tokens and compact_at_pct: number, numeric string, 0 / '' rules, invalid pass-through
  expect(settingsFromOptions({ context_tokens: 65536, compact_at_pct: 90 })).toMatchObject({
    contextTokens: 65536,
    compactAtPct: 90,
  })
  expect(settingsFromOptions({ context_tokens: '8192', compact_at_pct: '75' })).toMatchObject({
    contextTokens: 8192,
    compactAtPct: 75,
  })
  expect(settingsFromOptions({ context_tokens: -1 }).contextTokens).toBe(-1)
  expect(settingsFromOptions({ context_tokens: 0 }).contextTokens).toBeUndefined()
  expect(settingsFromOptions({ context_tokens: '0' }).contextTokens).toBeUndefined()
  expect(settingsFromOptions({ context_tokens: '' }).contextTokens).toBeUndefined()
  expect(settingsFromOptions({ compact_at_pct: '' }).compactAtPct).toBeUndefined()
  expect(settingsFromOptions({ context_tokens: 'bogus', compact_at_pct: 'bad' })).toMatchObject({
    contextTokens: 'bogus',
    compactAtPct: 'bad',
  })

  // retention_days: >= 0 number or numeric string, else DEFAULT_RETENTION_DAYS
  expect(settingsFromOptions({ retention_days: 0 }).retentionDays).toBe(0)
  expect(settingsFromOptions({ retention_days: '14' }).retentionDays).toBe(14)
  expect(settingsFromOptions({ retention_days: -1 }).retentionDays).toBe(DEFAULT_RETENTION_DAYS)
  expect(settingsFromOptions({ retention_days: 'bad' }).retentionDays).toBe(DEFAULT_RETENTION_DAYS)
  expect(settingsFromOptions({ retention_days: '' }).retentionDays).toBe(DEFAULT_RETENTION_DAYS)

  // four boolean keys: boolean, 'true'/'false', invalid pass-through, absent unset
  expect(settingsFromOptions({
    send_chat_template_kwargs: 'false',
    allow_unsandboxed_runners: 'true',
    strip_think_tags: false,
    prefilled_think_tag: true,
  })).toMatchObject({
    sendChatTemplateKwargs: false,
    allowUnsandboxedRunners: true,
    stripThinkTags: false,
    prefilledThinkTag: true,
  })
  expect(settingsFromOptions({ send_chat_template_kwargs: 'yes' }).sendChatTemplateKwargs).toBe('yes')

  // reasoning_off_mode: '' unset, non-empty kept
  expect(settingsFromOptions({ reasoning_off_mode: '' }).reasoningOffMode).toBeUndefined()
  expect(settingsFromOptions({ reasoning_off_mode: 'bogus' }).reasoningOffMode).toBe('bogus')
  expect(settingsFromOptions({ reasoning_off_mode: 'omit' }).reasoningOffMode).toBe('omit')

  // snapshot_ignore: blank string unset, non-empty string or array kept
  expect(settingsFromOptions({ snapshot_ignore: '' }).snapshotIgnore).toBeUndefined()
  expect(settingsFromOptions({ snapshot_ignore: '   ' }).snapshotIgnore).toBeUndefined()
  expect(settingsFromOptions({ snapshot_ignore: 'dist,*.log' }).snapshotIgnore).toBe('dist,*.log')
  expect(settingsFromOptions({ snapshot_ignore: ['dist', 'tmp'] }).snapshotIgnore).toEqual(['dist', 'tmp'])

  // max_concurrent: integer 1..64, default 8, clamps > 64, floors fractions, falls back on invalid/non-positive
  expect(settingsFromOptions({}).maxConcurrent).toBe(8)
  expect(settingsFromOptions({ max_concurrent: 4 }).maxConcurrent).toBe(4)
  expect(settingsFromOptions({ max_concurrent: '4' }).maxConcurrent).toBe(4)
  expect(settingsFromOptions({ max_concurrent: 12 }).maxConcurrent).toBe(12)
  expect(settingsFromOptions({ max_concurrent: '12' }).maxConcurrent).toBe(12)
  expect(settingsFromOptions({ max_concurrent: 1 }).maxConcurrent).toBe(1)
  expect(settingsFromOptions({ max_concurrent: 64 }).maxConcurrent).toBe(64)
  expect(settingsFromOptions({ max_concurrent: 4.9 }).maxConcurrent).toBe(4)
  expect(settingsFromOptions({ max_concurrent: '12.7' }).maxConcurrent).toBe(12)
  expect(settingsFromOptions({ max_concurrent: 65 }).maxConcurrent).toBe(64)
  expect(settingsFromOptions({ max_concurrent: 100 }).maxConcurrent).toBe(64)
  expect(settingsFromOptions({ max_concurrent: '999' }).maxConcurrent).toBe(64)
  for (const invalid of [0, '0', -1, -5, 0.5, '', '   ', 'bad', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, true]) {
    expect(settingsFromOptions({ max_concurrent: invalid }).maxConcurrent).toBe(DEFAULT_MAX_CONCURRENT)
  }
})
