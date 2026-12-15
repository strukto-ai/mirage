import { resolve } from 'node:path'
import { loadFixture as loadTables } from '../../engine/fixture.ts'

export const API_KEY = '0123456789abcdef0123456789abcdef01234567'

export interface FileData {
  text?: string
  base64?: string
  repeat?: number
  mimetype?: string
  updatedAt?: string
}
export interface RunData {
  name: string
  displayName: string
  state: string
  id?: string
  tags?: string[]
  sweepName?: string | null
  group?: string | null
  jobType?: string | null
  commit?: string | null
  readOnly?: boolean | null
  createdAt: string
  heartbeatAt?: string | null
  description?: string | null
  notes?: string | null
  user?: {
    id: string
    name: string
    username?: string | null
    email?: string | null
  } | null
  systemMetrics?: Record<string, unknown> | null
  historyKeys?: Record<string, unknown>
  config: Record<string, { value: unknown }>
  summaryMetrics: Record<string, unknown>
  history?: Record<string, unknown>[]
  historyCount?: number
  singleStepHistoryEmpty?: boolean
  files: Record<string, FileData>
}
export interface ProjectData {
  internalId: string
  createdAt: string
  readOnly: boolean
  description: string
  sweeps: Record<string, Record<string, unknown>>
}
export interface Fixture {
  entities: Record<string, Record<string, RunData[]>>
  viewer: Record<string, unknown>
  projects: Record<string, ProjectData>
}
type ProjectRow = ProjectData & { entity: string; name: string }
type RunRow = RunData & { entity: string; project: string }
// The world's three tables as the resolvers read them: `viewer.jsonl` (one
// row), `projects.jsonl` (a row a project, naming its entity) and `runs.jsonl`
// (a row a run, naming its entity and project).
export function loadFixture(name: string, root: string): Fixture {
  const tables = loadTables('wandb', name, resolve(root))
  const fixture: Fixture = {
    entities: {},
    viewer: (tables.viewer?.[0] ?? {}) as Record<string, unknown>,
    projects: {},
  }
  for (const row of (tables.projects ?? []) as unknown as ProjectRow[]) {
    const { entity, name: project, ...metadata } = row
    ;(fixture.entities[entity] ??= {})[project] = []
    fixture.projects[`${entity}/${project}`] = metadata
  }
  for (const row of (tables.runs ?? []) as unknown as RunRow[]) {
    const { entity, project, ...run } = row
    const runs = fixture.entities[entity]?.[project]
    if (runs === undefined) {
      throw new Error(
        `run ${run.name} names a project projects.jsonl has not: ${entity}/${project}`,
      )
    }
    runs.push(run)
  }
  return fixture
}
export function fileBytes(file: FileData): Buffer {
  return file.base64
    ? Buffer.from(file.base64, 'base64')
    : Buffer.from((file.text ?? '').repeat(file.repeat ?? 1))
}
export function historyRows(run: RunData): Record<string, unknown>[] {
  return (
    run.history ??
    Array.from({ length: run.historyCount ?? 0 }, (_, i) => ({
      _step: i,
      train_step: i * 100,
      score: i / 2048,
    }))
  )
}
