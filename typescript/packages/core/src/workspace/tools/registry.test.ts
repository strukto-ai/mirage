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
import { CLIHandler } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { describe, expect, it } from 'vitest'

import * as z from 'zod'

import { Accessor, NOOPAccessor } from '../../accessor/base.ts'
import { CLI } from '../../commands/cli/types.ts'
import { IOResult } from '../../io/types.ts'
import { DISCORD } from '../../commands/cli/builtin/discord/index.ts'
import { GIT } from '../../commands/cli/builtin/git/index.ts'
import { GWS, googleApiAccessor } from '../../commands/cli/builtin/gws/index.ts'
import type { GoogleApiAccessor } from '../../accessor/google_api.ts'
import { ManualClock } from '../../utils/clock.ts'
import { LINEAR } from '../../commands/cli/builtin/linear/index.ts'
import { AIRTABLE } from '../../commands/cli/builtin/airtable/index.ts'
import { NTN } from '../../commands/cli/builtin/ntn/index.ts'
import { OFFICE } from '../../commands/cli/builtin/office/index.ts'
import { SLACK } from '../../commands/cli/builtin/slack/index.ts'
import { TRELLO } from '../../commands/cli/builtin/trello/index.ts'
import { SPEC, servedOpenapi } from '../../../tests/fixtures/openapi_server.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { ToolRegistry } from './registry.ts'

// Mirrors python/tests/workspace/tools/test_registry.py.

interface TokenConfig {
  token: string
}

function tokenConfig(input: Record<string, unknown>): TokenConfig {
  const keys = Object.keys(input).filter((k) => k !== 'token')
  if (keys.length > 0) throw new Error(`unknown config keys: ${keys.sort().join(', ')}`)
  if (typeof input.token !== 'string') throw new Error('token is required')
  return { token: input.token }
}

function noop(): [null, IOResult] {
  return [null, new IOResult()]
}

/** Records its close, and fails it for the token `bad`. */
class ClosingAccessor extends Accessor {
  closed = false
  closes = 0
  constructor(readonly config: TokenConfig) {
    super()
  }
  override close(): Promise<void> {
    this.closed = true
    this.closes++
    if (this.config.token === 'bad') return Promise.reject(new Error('logout failed'))
    return Promise.resolve()
  }
}

function tree(
  configModel: CLI['configModel'] = null,
  accessor: CLI['accessor'] = (config) => new NOOPAccessor(config),
): CLI {
  return new CLI({
    configModel,
    accessor,
    spec: new CommandSpec({ name: 'prog', subcommands: [new CommandSpec({ name: 'run' })] }),
    handlers: { run: new CLIHandler({ fn: noop }) },
  })
}

describe('ToolRegistry', () => {
  it('installs, gets, and snapshots', () => {
    const reg = new ToolRegistry()
    const install = reg.install('prog', tree())
    expect(install.codeMode).toBe(true)
    expect(install.mcp).toBe(false)
    expect(reg.get('prog')).toBe(install)
    expect(reg.get('other')).toBeNull()
    expect([...reg.items().keys()]).toEqual(['prog'])
  })

  it.each([false, true])(
    'keeps native inputs and policy without a CLI, upload=%s',
    async (withUpload) => {
      const operations = ['listItems', 'createItem']
      if (withUpload) operations.push('upload')
      const document = structuredClone(SPEC)
      const body = document.paths['/items'].post.requestBody
      const schema = body.content['application/json'].schema
      Object.assign(schema.properties, { help: { type: 'string', nullable: true } })
      const fake = await servedOpenapi(document)
      const ws = new Workspace({ '/data': [new RAMVFS(), MountMode.WRITE] })
      try {
        await ws.addTools({
          items: {
            source: { openapi: fake.specUrl },
            config: { base_url: fake.url, operations },
            interfaces: { cli: false, mcp: true },
          },
        })
        expect(ws.clis().has('items')).toBe(false)
        const matches = await ws.tools.search('items', { mcp: true })
        expect(Object.fromEntries(matches.map((row) => [row.mcp, row.readOnlyHint]))).toEqual({
          mcp__items__list_items: true,
          mcp__items__create_item: false,
          ...(withUpload ? { mcp__items__upload: false } : {}),
        })
        const reader = await ws.session('reader', {
          profile: SessionProfile({ commands: { items: { 'create-item': 'deny' } } }),
        })
        expect(reader.tools.mcp.has('mcp__items__list_items')).toBe(true)
        expect(reader.tools.mcp.has('mcp__items__create_item')).toBe(false)
        const create = ws.tools.mcp.get('mcp__items__create_item')
        if (create === undefined) throw new Error('missing create_item')
        for (const args of [{ name: 'pear' }, { name: 'pear', help: null }]) {
          expect((await create.execute(args)).isError).not.toBe(true)
        }
        expect(fake.requests.map((r) => JSON.parse(r.body) as unknown)).toEqual([
          { name: 'pear' },
          { name: 'pear', help: null },
        ])
        if (withUpload) {
          await ws.shell('cat > /data/note.bin', { stdin: new TextEncoder().encode('a\0b\n') })
          const upload = ws.tools.mcp.get('mcp__items__upload')
          if (upload === undefined) throw new Error('missing upload')
          expect((await upload.execute({ file: '/data/note.bin' })).isError).not.toBe(true)
          const sent = fake.requests.at(-1)
          expect(sent?.path).toBe('/uploads')
          expect(sent?.body).toContain('filename="note.bin"')
          expect(sent?.body).toContain('\r\n\r\na\0b\n\r\n--')
          expect((await ws.shell('items upload --file /data/note.bin')).exitCode).toBe(127)
          expect(fake.requests).toHaveLength(3)
        }
      } finally {
        await ws.close()
        await fake.close()
      }
    },
  )

  it('keeps credentials out of errors when rejecting an MCP config', () => {
    const reg = new ToolRegistry()
    const source = { title: 'Orders', tools: [] }
    expect(() => reg.installSource('orders', source, null)).toThrow("MCP server 'orders'")
    const config = {
      url: 'https://example.com/mcp',
      auth: { type: 'bearer', token: 'private-value\n' },
    }
    expect(() => reg.installSource('orders', source, config)).toThrow(
      /^MCP server 'orders': auth\.token: custom$/,
    )
    expect(reg.registrations().size).toBe(0)
  })

  it('requires a visible interface for a CLI or MCP server', () => {
    const reg = new ToolRegistry()
    expect(() =>
      reg.install('prog', tree(), null, { codeMode: false, mcp: false, shell: false }),
    ).toThrow('enable at least one')
    expect(() =>
      reg.installSource('orders', { title: 'Orders', tools: [] }, null, {
        codeMode: false,
        mcp: false,
      }),
    ).toThrow('enable at least one')
    expect(reg.registrations().size).toBe(0)
  })

  it('requires boolean visibility flags before installation', () => {
    const reg = new ToolRegistry()
    expect(() => reg.install('prog', tree(), null, { mcp: 'false' as never })).toThrow(
      'mcp must be a boolean',
    )
    expect(() => reg.install('prog', tree(), null, { codeMode: 1 as never })).toThrow(
      'codeMode must be a boolean',
    )
    expect(reg.items().size).toBe(0)
  })

  it('two installs of one spec hold their own configs', () => {
    const reg = new ToolRegistry()
    const spec = tree(tokenConfig)
    const eng = reg.install('prog', spec, { token: 'eng' })
    const sup = reg.install('prog-sup', spec, { token: 'sup' })
    expect((eng.config as TokenConfig).token).toBe('eng')
    expect((sup.config as TokenConfig).token).toBe('sup')
  })

  it('requires a single-word name', () => {
    const reg = new ToolRegistry()
    expect(() => reg.install('two words', tree())).toThrow(/single word/)
    expect(() => reg.install('', tree())).toThrow(/single word/)
  })

  it.each(['', '.', '..', 'a/b', 'two words'])(
    'checks source key "%s" independently of the command',
    (key) => {
      const reg = new ToolRegistry()
      expect(() => reg.install('wiki', tree(), null, { sourceName: key })).toThrow(
        'invalid tool source name',
      )
      expect(() => reg.installSource(key, { title: 'Wiki', tools: [] }, null)).toThrow(
        'invalid tool source name',
      )
      expect(reg.registrations().size).toBe(0)
    },
  )

  it('allows a shell builtin as a source key with a distinct alias', () => {
    const reg = new ToolRegistry()
    const install = reg.install('wiki', tree(), null, { sourceName: 'cd' })
    expect(reg.bySource('cd')).toBe(install)
  })

  it('refuses a duplicate name', () => {
    const reg = new ToolRegistry()
    reg.install('prog', tree())
    expect(() => reg.install('prog', tree())).toThrow(/already installed/)
  })

  it('refuses shell builtin collisions', () => {
    const reg = new ToolRegistry()
    expect(() => reg.install('cd', tree())).toThrow(/shell builtin/)
    expect(() => reg.install('kill', tree())).toThrow(/shell builtin/)
  })

  it('refuses a shell keyword', () => {
    // The parser consumes a reserved word, so the install would never be
    // reachable from a line.
    const reg = new ToolRegistry()
    expect(() => reg.install('if', tree())).toThrow(/shell keyword/)
    expect(() => reg.install('select', tree())).toThrow(/shell keyword/)
  })

  it('refuses general command collisions', () => {
    const reg = new ToolRegistry()
    expect(() => reg.install('grep', tree())).toThrow(/general command/)
    expect(() => reg.install('ln', tree())).toThrow(/general command/)
  })

  it('validates config through the model, fail loud', () => {
    const reg = new ToolRegistry()
    expect(() => reg.install('prog', tree(tokenConfig), {})).toThrow(/token is required/)
    expect(() => reg.install('prog', tree(tokenConfig), { token: 'x', extra: 1 })).toThrow(
      /unknown config keys: extra/,
    )
  })

  it('refuses config without a model', () => {
    const reg = new ToolRegistry()
    expect(() => reg.install('prog', tree(), { token: 'x' })).toThrow(/declares no configModel/)
  })

  it('installs with null config when neither is given', () => {
    const reg = new ToolRegistry()
    expect(reg.install('prog', tree()).config).toBeNull()
  })

  it('uninstall removes and unknown throws', async () => {
    const reg = new ToolRegistry()
    reg.install('prog', tree())
    await reg.uninstall('prog')
    expect(reg.get('prog')).toBeNull()
    await expect(reg.uninstall('prog')).rejects.toThrow(/not installed/)
  })

  it('close closes every accessor past a failed one', async () => {
    const reg = new ToolRegistry()
    const spec = tree(tokenConfig, (config) => new ClosingAccessor(config as TokenConfig))
    const failing = reg.install('one', spec, { token: 'bad' })
    const other = reg.install('two', spec, { token: 'ok' })
    await expect(reg.close()).rejects.toThrow('logout failed')
    expect((failing.accessor as ClosingAccessor).closed).toBe(true)
    expect((other.accessor as ClosingAccessor).closed).toBe(true)
    expect(reg.names().size).toBe(0)
  })

  it('close lets a running line finish before its accessor goes', async () => {
    const reg = new ToolRegistry()
    const install = reg.install(
      'prog',
      tree(tokenConfig, (config) => new ClosingAccessor(config as TokenConfig)),
      { token: 'ok' },
    )
    const accessor = install.accessor as ClosingAccessor
    const release = install.activity.acquire()
    const closing = reg.close()
    await Promise.resolve()
    expect(accessor.closed).toBe(false)
    release()
    await closing
    expect(accessor.closed).toBe(true)
  })

  it('close does not wait out a line that never ends', async () => {
    const reg = new ToolRegistry()
    const install = reg.install(
      'prog',
      tree(tokenConfig, (config) => new ClosingAccessor(config as TokenConfig)),
      { token: 'ok' },
    )
    install.activity.acquire()
    await reg.close()
    expect((install.accessor as ClosingAccessor).closed).toBe(true)
  })

  it('a second close waits for the clients the first is closing', async () => {
    const reg = new ToolRegistry()
    const install = reg.install(
      'prog',
      tree(tokenConfig, (config) => new ClosingAccessor(config as TokenConfig)),
      { token: 'ok' },
    )
    const accessor = install.accessor as ClosingAccessor
    const release = install.activity.acquire()
    const first = reg.close()
    const second = reg.close().then(() => accessor.closed)
    await new Promise((resolve) => setTimeout(resolve, 0))
    release()
    expect(await second).toBe(true)
    await first
  })

  it.each(['ok', 'bad'])('close gives a pending removal its shutdown grace (%s)', async (token) => {
    const reg = new ToolRegistry()
    const install = reg.install(
      'prog',
      tree(tokenConfig, (config) => new ClosingAccessor(config as TokenConfig)),
      { token },
    )
    const release = install.activity.acquire()
    const removing = reg.uninstall('prog')
    const closing = reg.close()
    const settled = Promise.allSettled([closing, removing])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const results = await Promise.race([
        settled,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('shutdown is stuck'))
          }, 1000)
        }),
      ])
      expect(results.map((result) => result.status)).toEqual(
        token === 'bad' ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled'],
      )
      expect((install.accessor as ClosingAccessor).closes).toBe(1)
    } finally {
      clearTimeout(timer)
      release()
      await settled
    }
  })
})

describe('ToolRegistry zod config schemas', () => {
  // Twin of the python arm taking an instance of its model as it is: a
  // config the schema already parsed carries the schema's own keys.
  it('installs a config the schema already parsed', () => {
    const reg = new ToolRegistry()
    const model = z.object({ imapHost: z.string(), imapPort: z.number().default(993) })
    const parsed = model.parse({ imapHost: 'mail.example.com' })
    expect(reg.install('prog', tree(model), parsed).config).toEqual({
      imapHost: 'mail.example.com',
      imapPort: 993,
    })
  })

  it.each([
    ['token', 'string'],
    [['token'], 'array'],
  ])('refuses a config that is not an object (%o)', (config, kind) => {
    const reg = new ToolRegistry()
    expect(() =>
      reg.install(
        'prog',
        tree(z.object({ token: z.string() })),
        config as unknown as Record<string, unknown>,
      ),
    ).toThrow(`CLI 'prog': config must be an object, got ${kind}`)
  })

  it('rejects unknown keys on a plain object schema', () => {
    const reg = new ToolRegistry()
    expect(() =>
      reg.install('prog', tree(z.object({ token: z.string() })), { token: 'x', typo: 'y' }),
    ).toThrow(/unknown config keys: typo/)
  })

  // The same snake_case YAML config block must serve the Python and TS
  // sides alike (the VFS registries already promise this); the
  // pydantic arm is snake_case-native, so the zod arm normalizes.
  it('accepts python-style snake_case keys for camelCase fields', () => {
    const reg = new ToolRegistry()
    const model = z.object({ imapHost: z.string(), imapPort: z.number().default(993) })
    const install = reg.install('prog', tree(model), {
      imap_host: 'mail.example.com',
      imap_port: 143,
    })
    expect(install.config).toEqual({ imapHost: 'mail.example.com', imapPort: 143 })
  })

  it('reports an unknown key in the spelling the caller used', () => {
    const reg = new ToolRegistry()
    const model = z.object({ imapHost: z.string() })
    expect(() => reg.install('prog', tree(model), { imap_host: 'x', imap_hostt: 'y' })).toThrow(
      /unknown config keys: imap_hostt/,
    )
  })

  it('rejects both spellings of one field', () => {
    const reg = new ToolRegistry()
    const model = z.object({ imapHost: z.string() })
    expect(() => reg.install('prog', tree(model), { imap_host: 'x', imapHost: 'y' })).toThrow(
      /duplicates field 'imapHost'/,
    )
  })

  it('does not read prototype members as declared fields', () => {
    const reg = new ToolRegistry()
    const model = z.object({ token: z.string() })
    expect(() => reg.install('prog', tree(model), { token: 'x', constructor: 'y' })).toThrow(
      /unknown config keys: constructor/,
    )
  })

  it('keeps undeclared keys verbatim under a loose schema', () => {
    const reg = new ToolRegistry()
    const install = reg.install('prog', tree(z.looseObject({ imapHost: z.string() })), {
      imap_host: 'x',
      extra_key: 'y',
    })
    expect(install.config).toEqual({ imapHost: 'x', extra_key: 'y' })
  })

  it('honors a loose schema that allows extra keys', () => {
    const reg = new ToolRegistry()
    const install = reg.install('prog', tree(z.looseObject({ token: z.string() })), {
      token: 'x',
      extra: 'y',
    })
    expect(install.config).toEqual({ token: 'x', extra: 'y' })
  })

  it('lets a strict schema enforce its own unknown-key error', () => {
    const reg = new ToolRegistry()
    expect(() =>
      reg.install('prog', tree(z.strictObject({ token: z.string() })), { token: 'x', typo: 'y' }),
    ).toThrow(/^CLI 'prog': typo: unrecognized_keys$/)
  })

  it('refuses a normalizer that returns a non-object', () => {
    const reg = new ToolRegistry()
    expect(() =>
      reg.install(
        'prog',
        tree(() => 'primitive'),
        {},
      ),
    ).toThrow(/must return an object or null/)
  })
})

// The per-CLI cases above use hand-written schemas, which cannot notice a
// real builtin declaring a field no snake_case spelling reaches (an
// acronym like `baseURL` camelizes from `base_url` as `baseUrl`). This
// walks the shipped specs instead, so a CLI added later is covered
// without editing the mechanism's tests.
const BUILTIN_CLIS: readonly (readonly [string, CLI])[] = [
  ['gws', GWS],
  ['slack', SLACK],
  ['discord', DISCORD],
  ['ntn', NTN],
  ['office', OFFICE],
  ['linear', LINEAR],
  ['airtable', AIRTABLE],
  ['trello', TRELLO],
  ['git', GIT],
]

const SAMPLES: readonly unknown[] = ['x', 1, true, ['x']]

// Capital runs collapse to one word (baseURL -> base_url), because that
// is the spelling a Python config writer uses; per-capital splitting
// (base_u_r_l) would round-trip onto the acronym field and hide it.
function snakeOf(field: string): string {
  return field.replace(/[A-Z]+/g, (run) => `_${run.toLowerCase()}`)
}

function sampleFor(schema: z.ZodType): unknown {
  for (const value of SAMPLES) {
    if (schema.safeParse(value).success) return value
  }
  throw new Error('no sample value satisfies this field')
}

describe('builtin CLI configs install from the python spelling', () => {
  for (const [name, spec] of BUILTIN_CLIS) {
    const model = spec.configModel
    if (!(model instanceof z.ZodObject)) continue
    it(`${name} accepts every declared field as snake_case`, () => {
      const fields = Object.keys(model.shape).filter((f) => f !== 'refreshFn')
      const config: Record<string, unknown> = {}
      for (const field of fields) {
        config[snakeOf(field)] = sampleFor(model.shape[field] as z.ZodType)
      }
      const install = new ToolRegistry().install(name, spec, config)
      expect(Object.keys(install.config as Record<string, unknown>).sort()).toEqual(fields.sort())
    })
  }
})

describe('account CLIs take no mount time scope', () => {
  for (const [name, spec] of [
    ['slack', SLACK],
    ['discord', DISCORD],
  ] as const) {
    it(`${name} refuses start_time and end_time`, () => {
      expect(() =>
        new ToolRegistry().install(name, spec, {
          token: 'x',
          start_time: '2026-06-01T00:00:00Z',
          end_time: '2026-06-02T00:00:00Z',
        }),
      ).toThrow(`CLI '${name}': unknown config keys: end_time, start_time`)
    })
  }
})

describe('ToolRegistry clock release', () => {
  it('lets every install go', () => {
    const registry = new ToolRegistry(() => [], new ManualClock())
    const install = registry.install('gws', GWS, { client_id: 'c', refresh_token: 'r' })
    registry.bindClocks()
    const accessor = install.accessor as GoogleApiAccessor
    expect(() => {
      accessor.bindClock(new ManualClock(), 'later')
    }).toThrow(/another clock/)
    registry.releaseClocks()
    const later = new ManualClock()
    accessor.bindClock(later, 'later')
    expect(accessor.tokenManager.clock).toBe(later)
  })

  it('holds a shared client per install', async () => {
    const shared = googleApiAccessor({ client_id: 'c', refresh_token: 'r' })
    const spec = new CLI({
      spec: GWS.spec,
      handlers: GWS.handlers,
      configModel: GWS.configModel,
      accessor: () => shared,
    })
    const registry = new ToolRegistry(() => [], new ManualClock())
    registry.install('a', spec, { client_id: 'c', refresh_token: 'r' })
    registry.install('b', spec, { client_id: 'c', refresh_token: 'r' })
    registry.bindClocks()
    await registry.uninstall('a')
    expect(() => {
      shared.bindClock(new ManualClock(), 'later')
    }).toThrow(/another clock/)
    await registry.close()
  })
})
