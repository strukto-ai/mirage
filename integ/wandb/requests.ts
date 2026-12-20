import { getDirectiveValues, GraphQLIncludeDirective, Kind, parse, visit } from 'graphql'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { WandbConfig } from '../../typescript/packages/core/src/core/wandb/config.ts'
import { MountMode } from '../../typescript/packages/core/src/types.ts'
import { parseConfigWithSchema } from '../../typescript/packages/core/src/vfs/secrets.ts'
import { WandbVFS } from '../../typescript/packages/core/src/vfs/wandb/wandb.ts'
import { Workspace } from '../../typescript/packages/core/src/workspace/workspace/workspace.ts'
import type { RequestRecord, startWandb } from '../../world/typescript/src/sims/wandb/sim.ts'
import { API_KEY } from '../../world/typescript/src/sims/wandb/store.ts'

interface Step {
  command: string
  operations: string[]
  content_fields: string[]
  invalidate?: boolean
  filename?: string
  history_windows?: [number, number, number][]
  run_metadata?: boolean
}
interface Scenario {
  name: string
  steps: Step[]
}
export interface RequestResult {
  exit_code: number
  requests: RequestRecord[]
}
export const scenarios = JSON.parse(
  readFileSync(new URL('./requests.json', import.meta.url), 'utf8'),
) as Scenario[]

const runMetadataFields = [
  'id',
  'displayName',
  'state',
  'tags',
  'sweepName',
  'group',
  'jobType',
  'commit',
  'readOnly',
  'createdAt',
  'heartbeatAt',
  'description',
  'notes',
  'user',
  'username',
  'email',
  'systemMetrics',
  'historyLineCount',
  'fileCount',
]

export function checkRequests(results: RequestResult[], language: string): void {
  const steps = scenarios.flatMap((scenario) => scenario.steps)
  assert.equal(results.length, steps.length)
  for (const [i, step] of steps.entries()) {
    const result = results[i]!
    const label = `${language}: ${step.command}`
    assert.equal(result.exit_code, 0, label)
    const fields = new Set<string>()
    const windows: unknown[][] = []
    const operations = result.requests.map((request) => {
      const document = parse(request.query)
      visit(document, {
        Field: (node) => {
          const include = getDirectiveValues(GraphQLIncludeDirective, node, request.variables)
          if (include?.if !== false) fields.add(node.name.value)
        },
      })
      const operation = document.definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION)
      if (operation?.name?.value === 'RunFile')
        assert.deepEqual(request.variables.names, [step.filename], label)
      if (operation?.name?.value === 'HistoryStart' || operation?.name?.value === 'HistoryPage') {
        const { minStep, maxStep, pageSize } = request.variables
        windows.push([minStep, maxStep, pageSize])
      }
      return operation?.name?.value
    })
    assert.deepEqual(operations, step.operations, label)
    assert.deepEqual(windows, step.history_windows ?? [], label)
    const content = [
      'config',
      'summaryMetrics',
      'historyKeys',
      'history',
      'directUrl',
      'url',
      ...runMetadataFields,
    ]
      .filter((field) => fields.has(field))
      .sort()
    const expected = [...step.content_fields, ...(step.run_metadata ? runMetadataFields : [])]
    assert.deepEqual(content, expected.sort(), label)
  }
}

export async function requestChecks(server: Awaited<ReturnType<typeof startWandb>>): Promise<void> {
  const results: RequestResult[] = []
  for (const scenario of scenarios) {
    const vfs = new WandbVFS(
      parseConfigWithSchema(WandbConfig, {
        entities: ['lab'],
        api_key: API_KEY,
        base_url: server.base,
      }),
    )
    const ws = new Workspace(
      { '/wandb': vfs },
      {
        mode: MountMode.READ,
      },
    )
    try {
      for (const step of scenario.steps) {
        if (step.invalidate) await ws.registry.mountForPrefix('/wandb/').indexStore.invalidate()
        const start = server.requests.length
        const result = await ws.shell(step.command)
        results.push({ exit_code: result.exitCode, requests: server.requests.slice(start) })
      }
    } finally {
      await ws.close()
    }
  }
  checkRequests(results, 'TypeScript')
}
