export const CONFIG_HOME = '/cfg'

export const ENDPOINTS_DOC = {
  endpoints: [
    {
      name: 'a',
      base_url: 'http://localhost:1/v1',
      model: 'ma',
      priority: 2,
      api_key_file: `${CONFIG_HOME}/mutualist/keys/a.key`,
    },
    {
      name: 'b',
      base_url: 'http://localhost:2/v1',
      model: 'mb',
      default: true,
    },
    {
      name: 'c',
      base_url: 'http://localhost:3/v1',
      model: 'mc',
    },
  ],
} as const

export interface ParityView {
  endpoints_file: {
    source: unknown
    path?: unknown
  }
  endpoints: Array<{
    name: unknown
    order: unknown
    is_default: unknown
    key_configured: unknown
    runner: unknown
    model: unknown
  }>
}

export function viewOf(report: {
  endpoints_file?: { source?: unknown; path?: unknown }
  endpoints?: Array<{
    name?: unknown
    order?: unknown
    is_default?: unknown
    key_configured?: unknown
    runner?: unknown
    model?: unknown
  }>
}): ParityView {
  const ef = report.endpoints_file ?? {}
  return {
    endpoints_file: {
      source: ef.source,
      ...(ef.path !== undefined ? { path: ef.path } : {}),
    },
    endpoints: (report.endpoints ?? []).map(ep => ({
      name: ep.name,
      order: ep.order,
      is_default: ep.is_default,
      key_configured: ep.key_configured,
      runner: ep.runner,
      model: ep.model,
    })),
  }
}

export const EXPECTED_VIEW: ParityView = {
  endpoints_file: {
    source: 'shared',
    path: `${CONFIG_HOME}/mutualist/endpoints.json`,
  },
  endpoints: [
    {
      name: 'b',
      order: 1,
      is_default: true,
      key_configured: false,
      runner: 'builtin',
      model: 'mb',
    },
    {
      name: 'a',
      order: 2,
      is_default: false,
      key_configured: true,
      runner: 'builtin',
      model: 'ma',
    },
    {
      name: 'c',
      order: 3,
      is_default: false,
      key_configured: false,
      runner: 'builtin',
      model: 'mc',
    },
  ],
}
