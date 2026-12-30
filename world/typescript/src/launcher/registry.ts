// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  announceFor,
  checkArgv,
  emit,
  emptyRoot,
  parseFixture,
  parseFixtureRoot,
  parsePort,
  serve,
  start,
  stopWithStdin,
} from '../engine/index.ts'
import type { Announce, Sim, JsonValue } from '../engine/index.ts'
import { SimworldError } from '../engine/errors.ts'
import { SRC } from '../paths.ts'
import { dataReadme } from '../readme.ts'

export interface Instance {
  name: string
  announces: Announce[]
  close: () => Promise<void>
}

interface EntryOpts {
  port: number
  fixture: string | undefined
  fixtureRoot: string | undefined
  token: string | undefined
  extras: Record<string, JsonValue>
}

// What the registry knows of one service: how the launcher starts it beside
// others, how a command line starts it alone and the README.md its schema
// makes (a service off the engine has none).
export interface Service {
  readme?: () => string
  launch: (opts: EntryOpts) => Promise<Instance>
  serve: (argv: string[]) => Promise<void>
}

export function portOf(extras: Record<string, JsonValue>, key: string): number {
  const v = extras[key]
  if (v === undefined) return 0
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 65535) {
    throw new SimworldError(`${key} must be a port number, got ${JSON.stringify(v)}`)
  }
  return v
}

// The service a sim on the engine makes. A launcher entry names an arm's port
// `<name>Port`, and one it does not name takes an ephemeral port.
function serviceOf(sim: Sim): Service {
  return {
    readme: () => dataReadme(sim),
    launch: async (o) => {
      const arms: Record<string, number> = {}
      for (const name of Object.keys(sim.arms?.ports ?? {})) {
        arms[name] = portOf(o.extras, `${name}Port`)
      }
      const started = await start(sim, {
        port: o.port,
        fixture: o.fixture,
        fixtureRoot: o.fixtureRoot,
        arms,
      })
      const [http, ...rest] = started.announces
      const first = http ?? announceFor(sim.config.service, started.port)
      return {
        name: sim.config.service,
        announces: [o.token === undefined ? first : { token: o.token, url: first.url }, ...rest],
        close: started.close,
      }
    },
    serve: async (argv) => {
      await serve(sim, argv)
    },
  }
}

const WANDB_PORT = 5093
const WANDB_TOKEN = 'WANDB_BASE_URL'

// One line per service, each loading its sim only when asked for: a command
// line that serves one sim imports that sim and no other.
// Every folder under sims/ has a line here, which the launcher selftest
// checks against the directory listing: a service added and forgotten here
// could not be started at all, and nothing else would say so. notion is
// hostable with the caveat that the vendored upstream MCP server beside it is
// a separate process nothing here manages.
const REGISTRY: Record<string, () => Promise<Service>> = {
  airtable: async () => serviceOf((await import('../sims/airtable/sim.ts')).airtableSim),
  box: async () => serviceOf((await import('../sims/box/sim.ts')).boxSim),
  confluence: async () => serviceOf((await import('../sims/confluence/sim.ts')).confluenceSim),
  databricks: async () => serviceOf((await import('../sims/databricks/sim.ts')).databricksSim),
  dify: async () => serviceOf((await import('../sims/dify/sim.ts')).difySim),
  discord: async () => serviceOf((await import('../sims/discord/sim.ts')).discordSim),
  drive9: async () => serviceOf((await import('../sims/drive9/sim.ts')).drive9Sim),
  dropbox: async () => serviceOf((await import('../sims/dropbox/sim.ts')).dropboxSim),
  gcs: async () => serviceOf((await import('../sims/gcs/sim.ts')).gcsSim),
  github: async () => serviceOf((await import('../sims/github/sim.ts')).githubSim),
  gws: async () => serviceOf((await import('../sims/gws/sim.ts')).gwsSim),
  hf: async () => serviceOf((await import('../sims/hf/sim.ts')).hfSim),
  'hf-hub': async () => serviceOf((await import('../sims/hf_hub/sim.ts')).hfHubSim),
  http: async () => serviceOf((await import('../sims/http/sim.ts')).httpSim),
  hubspot: async () => serviceOf((await import('../sims/hubspot/sim.ts')).hubspotSim),
  jira: async () => serviceOf((await import('../sims/jira/sim.ts')).jiraSim),
  linear: async () => serviceOf((await import('../sims/linear/sim.ts')).linearSim),
  mail: async () => serviceOf((await import('../sims/mail/sim.ts')).mailSim),
  mem0: async () => serviceOf((await import('../sims/mem0/sim.ts')).mem0Sim),
  nextcloud: async () => serviceOf((await import('../sims/nextcloud/sim.ts')).nextcloudSim),
  notion: async () => serviceOf((await import('../sims/notion/sim.ts')).notionSim),
  onedrive: async () => serviceOf((await import('../sims/onedrive/sim.ts')).onedriveSim),
  onenote: async () => serviceOf((await import('../sims/onenote/sim.ts')).onenoteSim),
  outlook: async () => serviceOf((await import('../sims/outlook/sim.ts')).outlookSim),
  quickbooks: async () => serviceOf((await import('../sims/quickbooks/sim.ts')).quickbooksSim),
  s3: async () => serviceOf((await import('../sims/s3/sim.ts')).s3Sim),
  salesforce: async () => serviceOf((await import('../sims/salesforce/sim.ts')).salesforceSim),
  slack: async () => serviceOf((await import('../sims/slack/sim.ts')).slackSim),
  stripe: async () => serviceOf((await import('../sims/stripe/sim.ts')).stripeSim),
  tavily: async () => serviceOf((await import('../sims/tavily/sim.ts')).tavilySim),
  teams: async () => serviceOf((await import('../sims/teams/sim.ts')).teamsSim),
  trello: async () => serviceOf((await import('../sims/trello/sim.ts')).trelloSim),
  wandb: async () => {
    const { startWandb } = await import('../sims/wandb/sim.ts')
    const launch = async (o: EntryOpts): Promise<Instance> => {
      const empty = o.fixtureRoot === undefined ? emptyRoot('wandb') : undefined
      const started = await startWandb(empty ?? o.fixtureRoot ?? '', o.port, o.fixture)
      return {
        name: 'wandb',
        announces: [{ token: o.token ?? WANDB_TOKEN, url: started.base }],
        close: async () => {
          await started.close()
          if (empty !== undefined) rmSync(empty, { recursive: true, force: true })
        },
      }
    }
    return {
      launch,
      serve: async (argv) => {
        checkArgv(argv)
        const started = await launch({
          port: parsePort(argv, WANDB_PORT),
          fixture: parseFixture(argv),
          fixtureRoot: parseFixtureRoot(argv),
          token: undefined,
          extras: {},
        })
        for (const a of started.announces) emit(a)
        let ending = false
        const bye = (): void => {
          if (ending) return
          ending = true
          void started.close().then(() => {
            process.exit(0)
          })
        }
        process.on('SIGINT', bye)
        process.on('SIGTERM', bye)
        stopWithStdin(bye)
      },
    }
  },
}

// Every service the registry knows, so a config can be checked without
// starting anything.
export function knownSims(): string[] {
  return Object.keys(REGISTRY).sort()
}

export async function loadService(name: string): Promise<Service> {
  const load = REGISTRY[name]
  if (load === undefined) {
    throw new SimworldError(`no sim named ${name}. Known: ${knownSims().join(', ')}`)
  }
  return load()
}

// Each service's README.md that is not what its schema makes it now, with the
// text it should hold.
export async function staleReadmes(): Promise<{ path: string; text: string }[]> {
  const stale: { path: string; text: string }[] = []
  for (const name of knownSims()) {
    const text = (await loadService(name)).readme?.()
    if (text === undefined) continue
    const path = join(SRC, 'sims', name.replaceAll('-', '_'), 'README.md')
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) stale.push({ path, text })
  }
  return stale
}
