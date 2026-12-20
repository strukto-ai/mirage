import { expect, it, vi } from 'vitest'
import { WandbConfig } from '../../core/wandb/config.ts'
import { WandbAPIError } from '../../core/wandb/errors.ts'
import { RUN, RUN_CONFIG_SUMMARY } from '../../core/wandb/queries.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { ALL_COMMANDS } from '../../policy/builtin/output_cap.ts'
import { captureLogs } from '../../test-utils.ts'
import { ContentType, Limit, MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { parseConfigWithSchema } from '../secrets.ts'
import { WandbVFS } from './wandb.ts'

function path(key: string): PathSpec {
  return PathSpec.fromStrPath('/wandb/' + key, key)
}

it('batches only whole metadata files from one run', () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab', 'other'] }))
  const config = path('lab/project/run/config.json')
  const summary = path('lab/project/run/summary.json')
  expect(vfs.readMany([config], {})).toBeNull()
  expect(vfs.readMany([config, config], {})).toBeNull()
  expect(vfs.readMany([config, summary], { firstLines: 0 })).toBeNull()
  expect(vfs.readMany([config, summary], { firstLines: 1 })).toBeNull()
  expect(vfs.readMany([config, summary], { lastLines: 1 })).toBeNull()
  expect(vfs.readMany([config, summary], { inlineBytes: 0 })).toBeNull()
  for (const key of [
    'other/project/run/summary.json',
    'lab/another/run/summary.json',
    'lab/project/run-2/summary.json',
    'lab/project/run/files/summary.json',
    'lab/project/run/history.jsonl',
  ])
    expect(vfs.readMany([config, path(key)], {})).toBeNull()
})

it('holds only whole files that fit in the batch', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'] }))
  const request = vi.spyOn(vfs.accessor.client, 'request').mockResolvedValue({
    project: { run: { name: 'run', config: '{}', summaryMetrics: '{}' } },
  })
  const config = path('lab/project/run/config.json')
  const summary = path('lab/project/run/summary.json')
  const batch = await vfs.readMany([config, summary], { inlineBytes: 3 })
  expect(request).not.toHaveBeenCalled()
  if (batch === null) throw new Error('expected a metadata batch')
  const rows = []
  for await (const row of batch) rows.push(row)
  expect(rows.map((row) => [row.path, new TextDecoder().decode(row.data)])).toEqual([
    [config, '{}'],
  ])
  expect(rows[0]?.stat?.content).toBe(ContentType.JSON)
  expect(request).toHaveBeenCalledExactlyOnceWith(RUN_CONFIG_SUMMARY, {
    entity: 'lab',
    project: 'project',
    run: 'run',
  })
})

it('leaves room for smaller files when run.json exceeds the budget', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'] }))
  const request = vi.spyOn(vfs.accessor.client, 'request').mockResolvedValue({
    project: { run: { name: 'run', config: '{}', summaryMetrics: '{}' } },
  })
  const paths = ['run.json', 'summary.json', 'config.json'].map((name) =>
    path('lab/project/run/' + name),
  )
  const batch = await vfs.readMany(paths, { inlineBytes: 2 })
  if (batch === null) throw new Error('expected a metadata batch')
  const rows = []
  for await (const row of batch) rows.push([row.path, new TextDecoder().decode(row.data)])
  expect(rows).toEqual([[paths[1], '{}']])
  expect(request).toHaveBeenCalledExactlyOnceWith(RUN, {
    entity: 'lab',
    project: 'project',
    run: 'run',
    config: true,
    summary: true,
  })
})

it('preserves individual reads when the batch fails', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'] }))
  vi.spyOn(vfs.accessor.client, 'request')
    .mockRejectedValueOnce(new WandbAPIError('sensitive-response'))
    .mockResolvedValueOnce({ project: { run: { name: 'run' } } })
    .mockResolvedValueOnce({ project: { run: { name: 'run', config: '{}' } } })
    .mockResolvedValueOnce({ project: { run: { name: 'run', summaryMetrics: '{}' } } })
  const ws = new Workspace({ '/wandb': vfs })
  const logs = captureLogs()
  try {
    const result = await ws.shell(
      'cat /wandb/lab/project/run/config.json /wandb/lab/project/run/summary.json',
    )
    expect(result.exitCode).toBe(0)
    expect(new TextDecoder().decode(result.stdout)).toBe('{}{}')
    const name = 'mirage.core.wandb.fs.read'
    expect(logs.records.filter((record) => record.name === name)).toEqual([
      { name, level: 'debug', message: 'W&B batch left to individual reads: WandbAPIError' },
    ])
    expect(JSON.stringify(logs.records)).not.toContain('sensitive-response')
  } finally {
    logs.restore()
    await ws.close()
  }
})

it('isolates mount scopes and directory indexes', async () => {
  const mounts = [
    new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab', 'lab'] })),
    new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['other'] })),
  ]
  const requests = mounts.map((vfs) => vi.spyOn(vfs.accessor.client, 'request'))
  const workspaces = mounts.map((vfs) => new Workspace({ '/wandb': vfs }))
  try {
    for (const [i, ws] of workspaces.entries()) {
      const result = await ws.shell('ls /wandb')
      expect(result.exitCode).toBe(0)
      expect(new TextDecoder().decode(result.stdout).trim()).toBe(i === 0 ? 'lab' : 'other')
      expect((await ws.shell(`ls /wandb/${i === 0 ? 'other' : 'lab'}`)).exitCode).not.toBe(0)
    }
    for (const request of requests) expect(request).not.toHaveBeenCalled()
  } finally {
    for (const ws of workspaces) await ws.close()
  }
})

it('refuses W&B mutations and CLI dispatch even in a write workspace', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'] }))
  const request = vi.spyOn(vfs.accessor.client, 'request')
  const ws = new Workspace(
    { '/wandb': vfs },
    {
      mode: MountMode.WRITE,
    },
  )
  try {
    for (const command of [
      'echo bad > /wandb/lab/project/run/summary.json',
      'mkdir /wandb/lab/new-project',
      'type -t wandb',
    ])
      expect((await ws.shell(command)).exitCode).not.toBe(0)
    expect(request).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})

// Twin of test_find_pages_projects_no_further_than_its_walk_limit.
it('lets find page projects no further than its walk limit', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'], page_size: 1 }))
  const request = vi
    .spyOn(vfs.accessor.client, 'request')
    .mockImplementation((_query, variables) => {
      const n = Number(variables.cursor ?? 0)
      return Promise.resolve({
        models: {
          edges: [{ node: { name: `p${String(n)}` } }],
          pageInfo: { endCursor: String(n + 1), hasNextPage: true },
        },
      } as never)
    })
  const ws = new Workspace(
    { '/wandb': [vfs, MountMode.READ, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }] },
    {},
  )
  try {
    await ws.shell('find /wandb/lab -maxdepth 1')
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    await ws.close()
  }
})

it.each([
  [100, 0, 2],
  [100, 99999, 1],
  [1, 99999, 1],
])(
  'bounds a preview by the page size %i, last step %i and line count %i',
  async (size, last, n) => {
    const vfs = new WandbVFS(
      parseConfigWithSchema(WandbConfig, { entities: ['lab'], page_size: size, max_pages: 1 }),
    )
    const history = path('lab/project/run/history.jsonl')
    const run = {
      historyKeys: { lastStep: last },
      history: ['{"_step":0}', '{"_step":1}'],
    }
    const request = vi.spyOn(vfs.accessor.client, 'request').mockResolvedValue({ project: { run } })
    expect(await vfs.firstLines(path('lab/project/run/run.json'), 1)).toBeNull()
    expect(await vfs.firstLines(history, size + 1)).toBeNull()
    expect(await vfs.firstLines(history, n)).toEqual(new TextEncoder().encode('{"_step":0}\n'))
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('query HistoryStart'),
      expect.objectContaining({ minStep: 0, maxStep: 2, pageSize: 2 }),
    )
  },
)

it('closes the download when a file stream stops', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'] }))
  const closed: string[] = []
  vi.spyOn(vfs.accessor.client, 'file').mockResolvedValue({
    name: 'log.txt',
    sizeBytes: null,
    url: '/log',
  })
  vi.spyOn(vfs.accessor.client, 'download').mockImplementation(async function* (url) {
    try {
      yield await Promise.resolve(new TextEncoder().encode('first'))
      throw new Error('read past the requested chunk')
    } finally {
      closed.push(url)
    }
  })
  const stream = await vfs.read(path('lab/project/run/files/log.txt'))
  if (stream instanceof Uint8Array) throw new Error('expected a stream')
  for await (const chunk of stream) {
    expect(new TextDecoder().decode(chunk)).toBe('first')
    break
  }
  expect(closed).toEqual(['/log'])
})

it('stops and closes a preview when its rows outgrow memory', async () => {
  const vfs = new WandbVFS(parseConfigWithSchema(WandbConfig, { entities: ['lab'], page_size: 3 }))
  const file = path('lab/project/run/history.jsonl')
  const pulled: number[] = []
  let closed = 0
  vi.spyOn(vfs.accessor.client, 'history').mockImplementation(async function* (_variables, limit) {
    try {
      for (const step of [0, 3, 6].slice(0, limit)) {
        pulled.push(step)
        yield await Promise.resolve({ _step: step, name: 'é' })
      }
    } finally {
      closed++
    }
  })
  const expected = new TextEncoder().encode('{"_step":0,"name":"é"}\n{"_step":3,"name":"é"}\n')
  const budget = new MemoryBudget(expected.byteLength, () => 0)
  expect(await runWithMemory(budget, () => vfs.firstLines(file, 2))).toEqual(expected)
  expect(closed).toBe(1)
  pulled.length = 0
  const tight = new MemoryBudget(expected.byteLength, () => 1)
  await expect(runWithMemory(tight, () => vfs.firstLines(file, 3))).rejects.toThrow(MemoryExhausted)
  expect(pulled).toEqual([0, 3])
  expect(closed).toBe(2)
})
