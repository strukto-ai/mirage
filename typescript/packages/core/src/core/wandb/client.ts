import { basicAuthorization } from '../../auth/http.ts'
import { BackendClient } from '../api/base.ts'
import { apiRequest } from '../api/client.ts'
import { eacces, enoent } from '../../errors/fs.ts'
import { WandbAPIError } from './errors.ts'
import type { WandbConfig } from './config.ts'
import type { Run, RunFile, FileMetadata, RunVariables } from './types.ts'
import {
  PROJECTS,
  RUNS,
  RUN,
  FILE,
  FILES,
  HISTORY,
  HISTORY_KEYS,
  HISTORY_START,
} from './queries.ts'
import { stallTimeout } from '../api/timeout.ts'

function responseError(response: Response): Error {
  if ([401, 403].includes(response.status))
    return eacces('W&B authentication or authorization failed')
  return new WandbAPIError(`W&B HTTP ${String(response.status)}`, response.status)
}

function lastStep(run: Pick<Run, 'historyKeys'>): number {
  const last = run.historyKeys?.lastStep
  if (last === undefined) return -1
  if (!Number.isSafeInteger(last) || last < -1)
    throw new WandbAPIError('W&B invalid last history step')
  return last
}

export class WandbClient extends BackendClient {
  constructor(readonly config: WandbConfig) {
    super()
  }

  headers(): Record<string, string> {
    if (!this.config.apiKey) return {}
    return { Authorization: basicAuthorization('api', this.config.apiKey) }
  }
  async request<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const result = (await apiRequest('POST', this.config.baseUrl.replace(/\/$/, '') + '/graphql', {
      timeout: this.config.timeout,
      errorOf: responseError,
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      json: { query, variables },
    })) as { data?: T; errors?: unknown[] }
    if (result.errors?.length) throw new WandbAPIError('W&B GraphQL request failed')
    if (result.data === undefined || result.data === null)
      throw new WandbAPIError('W&B response has no data')
    return result.data
  }
  async pages<T>(
    query: string,
    variables: Record<string, unknown>,
    keys: string[],
    limit?: number,
  ): Promise<T[]> {
    let cursor: string | null = null
    const seen = new Set<string>()
    const rows: T[] = []
    if (limit !== undefined && limit <= 0) return rows
    for (let page = 0; page < this.config.maxPages; page++) {
      let data: unknown = await this.request(query, {
        ...variables,
        cursor,
        perPage:
          limit === undefined
            ? this.config.pageSize
            : Math.min(this.config.pageSize, limit - rows.length),
      })
      for (const key of keys) {
        data = (data as Record<string, unknown>)[key]
        if (data === null) throw enoent('W&B object not found')
      }
      const connection = data as {
        edges: { node: T }[]
        pageInfo: { endCursor: string | null; hasNextPage: boolean }
      }
      for (const edge of connection.edges) {
        rows.push(edge.node)
        if (limit !== undefined && rows.length >= limit) return rows
      }
      if (!connection.pageInfo.hasNextPage) return rows
      cursor = connection.pageInfo.endCursor
      if (!cursor || seen.has(cursor)) throw new WandbAPIError('W&B pagination did not advance')
      seen.add(cursor)
    }
    throw new WandbAPIError('W&B pagination limit exceeded')
  }
  projects(entity: string, limit?: number): Promise<{ name: string }[]> {
    return this.pages(PROJECTS, { entity }, ['models'], limit)
  }
  runs(entity: string, project: string, limit?: number): Promise<{ name: string }[]> {
    return this.pages(RUNS, { entity, project }, ['project', 'runs'], limit)
  }
  async run(
    variables: RunVariables,
    query = RUN,
    { config = false, summary = false }: { config?: boolean; summary?: boolean } = {},
  ): Promise<Run> {
    const data = await this.request<{ project: { run: Run | null } | null }>(query, {
      ...variables,
      ...(query === RUN ? { config, summary } : {}),
    })
    if (!data.project?.run) throw enoent('W&B run not found')
    return data.project.run
  }
  files(variables: RunVariables): Promise<FileMetadata[]> {
    return this.pages(FILES, { ...variables }, ['project', 'run', 'files'])
  }
  async file(variables: RunVariables, name: string): Promise<RunFile | null> {
    const data = await this.request<{
      project: { run: { files: { edges: { node: RunFile }[] } } | null } | null
    }>(FILE, { ...variables, names: [name] })
    if (!data.project?.run) throw enoent('W&B run not found')
    return data.project.run.files.edges[0]?.node ?? null
  }
  /** A short preview replaces the keys request. Gaps may need more pages within
   * the original step budget. Whole reads reject an oversize history up front. */
  async *history(variables: RunVariables, limit?: number): AsyncGenerator<Record<string, unknown>> {
    if (limit !== undefined && limit <= 0) return
    const size = this.config.pageSize
    let end = size * this.config.maxPages
    let last = -1
    if (limit === undefined) {
      last = lastStep(await this.run(variables, HISTORY_KEYS))
      if (last >= end) throw new WandbAPIError('W&B history pagination limit exceeded')
      end = last + 1
    }
    let start = 0
    while (start < end) {
      const preview = start === 0 ? limit : undefined
      const width = preview === undefined ? size : Math.min(size, preview)
      let stop = Math.min(start + Math.max(2, width), end)
      const queryStart = stop - start === 1 ? Math.max(0, start - 1) : start
      const queryStop = Math.max(stop, queryStart + 2)
      const data = await this.request<{
        project: { run: ({ history: string[] } & Pick<Run, 'historyKeys'>) | null } | null
      }>(preview !== undefined ? HISTORY_START : HISTORY, {
        ...variables,
        minStep: queryStart,
        maxStep: queryStop,
        pageSize: queryStop - queryStart,
      })
      if (!data.project?.run) throw enoent('W&B run not found')
      const run = data.project.run
      if (preview !== undefined) {
        last = lastStep(run)
        end = Math.min(end, last + 1)
        stop = Math.min(stop, end)
      }
      for (const raw of run.history) {
        const row = JSON.parse(raw) as Record<string, unknown>
        if (
          (queryStart === start && queryStop === stop) ||
          (typeof row._step === 'number' && start <= row._step && row._step < stop)
        ) {
          yield row
          if (limit !== undefined) {
            limit--
            if (limit === 0) return
          }
        }
      }
      start = stop
    }
    if (last >= end) throw new WandbAPIError('W&B history pagination limit exceeded')
  }
  async *download(url: string): AsyncGenerator<Uint8Array> {
    const target = new URL(url, this.config.baseUrl + '/')
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password)
      throw new WandbAPIError('W&B invalid download URL')
    const headers = target.origin === new URL(this.config.baseUrl).origin ? this.headers() : {}
    const response = await stallTimeout(this.config.timeout)(target, { headers })
    if (!response.ok) throw responseError(response)
    if (!response.body) throw new WandbAPIError('W&B download has no body')
    const reader = response.body.getReader()
    try {
      let next = await reader.read()
      while (!next.done) {
        yield next.value
        next = await reader.read()
      }
    } finally {
      await reader.cancel()
      reader.releaseLock()
    }
  }
}
