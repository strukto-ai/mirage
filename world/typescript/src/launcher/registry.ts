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
} from '../kit/index.ts'
import type { Announce, Fake, JsonValue, MinimalClient } from '../kit/index.ts'
import { KitError } from '../kit/errors.ts'
import { SRC } from '../paths.ts'
import { dataReadme } from '../readme.ts'

export interface Instance {
  name: string
  announces: Announce[]
  close: () => Promise<void>
}

export interface EntryOpts {
  port: number
  fixture: string | undefined
  fixtureRoot: string | undefined
  token: string | undefined
  extras: Record<string, JsonValue>
}

// What the registry knows of one service: how the launcher starts it beside
// others, how a command line starts it alone, the schema its template is
// built from and the README.md that schema makes (a service off the kit has
// neither).
export interface Service {
  schema?: string
  readme?: () => string
  launch: (opts: EntryOpts) => Promise<Instance>
  serve: (argv: string[]) => Promise<void>
}

export function portOf(extras: Record<string, JsonValue>, key: string): number {
  const v = extras[key]
  if (v === undefined) return 0
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 65535) {
    throw new KitError(`${key} must be a port number, got ${JSON.stringify(v)}`)
  }
  return v
}

// A kit fake. `Fake<C>` is generic in its Prisma client, and those types differ
// per service with no useful supertype, so a table holding them directly would
// need a cast at every read. Closing over the concrete fake here erases the
// parameter with no cast at all. A launcher entry names an arm's port
// `<name>Port`, and one it does not name takes an ephemeral port.
function kit<C extends MinimalClient>(fake: Fake<C>): Service {
  return {
    schema: fake.config.schema,
    readme: () => dataReadme(fake),
    launch: async (o) => {
      const arms: Record<string, number> = {}
      for (const name of Object.keys(fake.arms?.ports ?? {})) {
        arms[name] = portOf(o.extras, `${name}Port`)
      }
      const started = await start(fake, {
        port: o.port,
        fixture: o.fixture,
        fixtureRoot: o.fixtureRoot,
        arms,
      })
      const [http, ...rest] = started.announces
      const first = http ?? announceFor(fake.config.service, started.port)
      return {
        name: fake.config.service,
        announces: [o.token === undefined ? first : { token: o.token, url: first.url }, ...rest],
        close: started.close,
      }
    },
    serve: async (argv) => {
      await serve(fake, argv)
    },
  }
}

const WANDB_PORT = 5093
const WANDB_TOKEN = 'WANDB_BASE_URL'

// One line per service, each loading its fake only when asked for: a command
// line that serves one fake imports that fake's generated client and no other.
// Every folder under services/ has a line here, which the launcher selftest
// checks against the directory listing: a service added and forgotten here
// could not be started at all, and nothing else would say so. notion is
// hostable with the caveat that the vendored upstream MCP server beside it is
// a separate process nothing here manages.
const REGISTRY: Record<string, () => Promise<Service>> = {
  airtable: async () => kit((await import('../services/airtable/fake.ts')).airtableFake),
  box: async () => kit((await import('../services/box/fake.ts')).boxFake),
  databricks: async () => kit((await import('../services/databricks/fake.ts')).databricksFake),
  dify: async () => kit((await import('../services/dify/fake.ts')).difyFake),
  discord: async () => kit((await import('../services/discord/fake.ts')).discordFake),
  dropbox: async () => kit((await import('../services/dropbox/fake.ts')).dropboxFake),
  gcs: async () => kit((await import('../services/gcs/fake.ts')).gcsFake),
  github: async () => kit((await import('../services/github/fake.ts')).githubFake),
  gws: async () => kit((await import('../services/gws/fake.ts')).gwsFake),
  hf: async () => kit((await import('../services/hf/fake.ts')).hfFake),
  'hf-hub': async () => kit((await import('../services/hf_hub/fake.ts')).hfHubFake),
  http: async () => kit((await import('../services/http/fake.ts')).httpFake),
  hubspot: async () => kit((await import('../services/hubspot/fake.ts')).hubspotFake),
  linear: async () => kit((await import('../services/linear/fake.ts')).linearFake),
  mail: async () => kit((await import('../services/mail/fake.ts')).mailFake),
  mem0: async () => kit((await import('../services/mem0/fake.ts')).mem0Fake),
  notion: async () => kit((await import('../services/notion/fake.ts')).notionFake),
  onedrive: async () => kit((await import('../services/onedrive/fake.ts')).onedriveFake),
  onenote: async () => kit((await import('../services/onenote/fake.ts')).onenoteFake),
  outlook: async () => kit((await import('../services/outlook/fake.ts')).outlookFake),
  slack: async () => kit((await import('../services/slack/fake.ts')).slackFake),
  tavily: async () => kit((await import('../services/tavily/fake.ts')).tavilyFake),
  trello: async () => kit((await import('../services/trello/fake.ts')).trelloFake),
  wandb: async () => {
    const { startWandb } = await import('../services/wandb/fake.ts')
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
        const bye = (): void => {
          void started.close().then(() => {
            process.exit(0)
          })
        }
        process.on('SIGINT', bye)
        process.on('SIGTERM', bye)
      },
    }
  },
}

// Every service the registry knows, so a config can be checked without
// starting anything.
export function knownFakes(): string[] {
  return Object.keys(REGISTRY).sort()
}

export async function loadService(name: string): Promise<Service> {
  const load = REGISTRY[name]
  if (load === undefined) {
    throw new KitError(`no fake named ${name}. Known: ${knownFakes().join(', ')}`)
  }
  return load()
}

// Each service's README.md that is not what its schema makes it now, with the
// text it should hold.
export async function staleReadmes(): Promise<{ path: string; text: string }[]> {
  const stale: { path: string; text: string }[] = []
  for (const name of knownFakes()) {
    const text = (await loadService(name)).readme?.()
    if (text === undefined) continue
    const path = join(SRC, 'services', name.replaceAll('-', '_'), 'README.md')
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) stale.push({ path, text })
  }
  return stale
}
