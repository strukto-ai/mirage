import { materialize } from '../../../io/types.ts'
import type { WandbAccessor } from '../../../accessor/wandb.ts'
import { type FileRead, FileType, type PathSpec } from '../../../types.ts'
import { eisdir, enoent, isAborting } from '../../../errors/fs.ts'
import { getLogger } from '../../../utils/log.ts'
import { jsonBytes, jsonlBytes } from '../../render/json.ts'
import { LEAVES, parts, runVars } from '../pathing.ts'
import { RUN, RUN_CONFIG, RUN_CONFIG_SUMMARY, RUN_SUMMARY } from '../queries.ts'
import type { Run, RunVariables } from '../types.ts'
import { runMetadata } from '../metadata.ts'
import { parentSpec, rowsOf } from '../../hierarchy/probe.ts'
import { leaf, readdir } from './readdir.ts'

const logger = getLogger('mirage.core.wandb.fs.read')

const METADATA = new Map([
  ['run.json', RUN],
  ['config.json', RUN_CONFIG],
  ['summary.json', RUN_SUMMARY],
])

async function isDirectory(
  accessor: WandbAccessor,
  path: PathSpec,
  name: string,
): Promise<boolean> {
  const listed = rowsOf(await readdir(accessor, parentSpec(path)))
  return listed.some((row) => row.name === name && row.type === FileType.DIRECTORY)
}
export async function* readStream(
  accessor: WandbAccessor,
  path: PathSpec,
): AsyncGenerator<Uint8Array> {
  const ps = parts(accessor, path)
  if (ps.length > 4 && ps[3] === 'files') {
    const file = await accessor.client.file(runVars(ps), ps.slice(4).join('/'))
    if (file) {
      yield* accessor.client.download(
        file.directUrl === undefined || file.directUrl === null || file.directUrl === ''
          ? file.url
          : file.directUrl,
      )
      return
    }
  }
  const name = ps[3]
  if (ps.length !== 4 || name === undefined || !LEAVES.includes(name)) {
    if (ps.length === 0 || (await isDirectory(accessor, path, ps.at(-1) ?? ''))) throw eisdir(path)
    throw enoent(path)
  }
  const variables = runVars(ps)
  if (name === 'history.jsonl') {
    for await (const row of accessor.client.history(variables)) yield jsonlBytes([row])
    return
  }
  const run = await accessor.client.run(variables, METADATA.get(name))
  yield render(name, run, variables)
}

/** Buffer at most one page of history. Larger requests stay streaming. */
export async function firstLines(
  accessor: WandbAccessor,
  path: PathSpec,
  n: number,
): Promise<Uint8Array | null> {
  const ps = parts(accessor, path)
  if (ps.length !== 4 || ps[3] !== 'history.jsonl' || n > accessor.config.pageSize) return null
  const rows = []
  for await (const row of accessor.client.history(runVars(ps), n)) rows.push(row)
  return jsonlBytes(rows)
}

function render(name: string, run: Run, variables: RunVariables): Uint8Array {
  if (name === 'run.json') return jsonBytes(runMetadata(run, variables))
  if (name === 'config.json') {
    const raw = run.config === '' ? '{}' : (run.config ?? '{}')
    const config =
      typeof raw === 'string' ? (JSON.parse(raw) as Record<string, { value: unknown }>) : raw
    return jsonBytes(Object.fromEntries(Object.entries(config).map(([k, v]) => [k, v.value])))
  }
  const raw = run.summaryMetrics === '' ? '{}' : (run.summaryMetrics ?? '{}')
  return jsonBytes(typeof raw === 'string' ? JSON.parse(raw) : raw)
}

/** Combine only distinct metadata files from one run in a single request. */
export function readMany(
  accessor: WandbAccessor,
  paths: readonly PathSpec[],
  inlineBytes?: number,
): AsyncIterable<FileRead> | null {
  const firstPath = paths[0]
  if (
    firstPath === undefined ||
    paths.length < 2 ||
    paths.length > METADATA.size ||
    (inlineBytes !== undefined && inlineBytes <= 0)
  )
    return null
  const first = parts(accessor, firstPath)
  if (first.length !== 4) return null
  const prefix = first.slice(0, 3).join('/') + '/'
  const files = new Map<string, PathSpec>()
  for (const path of paths) {
    if (!path.vfsPath.startsWith(prefix)) return null
    const name = path.vfsPath.slice(prefix.length)
    if (!METADATA.has(name) || files.has(name)) return null
    files.set(name, path)
  }
  return readGroup(accessor, runVars(first), files, inlineBytes)
}

async function* readGroup(
  accessor: WandbAccessor,
  variables: RunVariables,
  files: Map<string, PathSpec>,
  left?: number,
): AsyncGenerator<FileRead> {
  try {
    const run = files.has('run.json')
      ? await accessor.client.run(variables, RUN, {
          config: files.has('config.json'),
          summary: files.has('summary.json'),
        })
      : await accessor.client.run(variables, RUN_CONFIG_SUMMARY)
    for (const [name, path] of files) {
      if (left === 0) break
      const data = render(name, run, variables)
      if (left !== undefined) {
        if (data.byteLength > left) continue
        left -= data.byteLength
      }
      yield { path, data, stat: leaf(name) }
    }
  } catch (error) {
    if (isAborting(error)) throw error
    const kind = error instanceof Error ? error.constructor.name : typeof error
    logger.debug?.(`W&B batch left to individual reads: ${kind}`)
  }
}

export async function read(accessor: WandbAccessor, path: PathSpec): Promise<Uint8Array> {
  return materialize(readStream(accessor, path))
}
