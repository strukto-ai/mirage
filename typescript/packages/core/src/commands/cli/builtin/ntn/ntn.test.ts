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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { NotionClient } from '../../../../core/notion/client.ts'
import { HttpNotionTransport } from '../../../../core/notion/transport.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../../io/memory.ts'
import type { ByteSource, IOResult } from '../../../../io/types.ts'
import { yieldBytes } from '../../../../io/stream.ts'
import { MountMode, PathSpec, type JsonValue } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { compileSpec } from '../../../spec/compile.ts'
import type { CommandFnResult } from '../../../config.ts'
import { cliSpecFor } from '../../specs.ts'
import {
  CHILDREN,
  DATA_SOURCE,
  DATABASE,
  DB,
  NotionWorkspace,
  PAGE,
  QUERY as QUERY_ROUTE,
  ROW,
  SEARCH,
  SOURCE,
  TOP,
} from '../../../../../tests/core/notion/workspace.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { query as unguardedQuery } from './datasources/query.ts'
import { HintedAPIError } from './failure.ts'
import { NTN } from './index.ts'
import '../../../../clis/ntn.ts'
import { notionTransport, propertyCell } from './util.ts'
import { whoamiRow } from './whoami.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'

const api = leafVerb(NTN, 'api')
const token = leafVerb(NTN, 'auth token')
const query = leafVerb(NTN, 'datasources query')
const resolve = leafVerb(NTN, 'datasources resolve')
const filesList = leafVerb(NTN, 'files list')
const create = leafVerb(NTN, 'pages create')
const edit = leafVerb(NTN, 'pages edit')
const get = leafVerb(NTN, 'pages get')
const trash = leafVerb(NTN, 'pages trash')
const whoami = leafVerb(NTN, 'whoami')

const DEC = new TextDecoder()
const ENC = new TextEncoder()

// The client of the lines refused before any call reaches Notion.
const CLIENT = new NotionClient(new HttpNotionTransport({ apiKey: 'k' }), { apiKey: 'k' })
const PAGES = '/v1/pages'
const MARKDOWN = '/v1/pages/:id/markdown'
const USERS_ME = '/v1/users/me'
const BLOCK = '/v1/blocks/:id'
// Top1's paragraph in the unit world.
const PARAGRAPH = 'b-top1'
// The unit world's integration bot and its workspace.
const BOT = 'e0000000-0000-4000-8000-000000000001'
const WORKSPACE = 'e0000000-0000-4000-8000-000000000002'

function unwrap(result: CommandFnResult): [ByteSource | null, IOResult] {
  if (result === null) throw new Error('expected a result tuple')
  return result
}

function leaf(...path: string[]) {
  let node = NTN.spec
  for (const name of path) {
    const child = node.subcommands.find((c) => c.name === name)
    if (child === undefined) throw new Error(`no subcommand ${name}`)
    node = child
  }
  return node
}

describe('ntn tree', () => {
  it('matches the official grammar and registers itself', () => {
    expect(NTN.spec.subcommands.map((g) => g.name)).toEqual([
      'api',
      'auth',
      'datasources',
      'files',
      'pages',
      'whoami',
    ])
    expect(leaf('pages').subcommands.map((v) => v.name)).toEqual(['get', 'create', 'edit', 'trash'])
    expect(leaf('datasources').subcommands.map((v) => v.name)).toEqual(['query', 'resolve'])
    expect(cliSpecFor('ntn')).toBe(NTN)
  })

  it('takes ids positionally, the way the official CLI does', () => {
    // Names are upstream's, verbatim, because they are what a missing operand
    // is refused by name with (integ/ntn_conformance.ts pins the refusal
    // against the real binary).
    const named: [string[], string][] = [
      [['pages', 'get'], 'PAGE_ID'],
      [['pages', 'edit'], 'PAGE_ID'],
      [['pages', 'trash'], 'PAGE_ID'],
      [['datasources', 'query'], 'ID_OR_URL'],
      [['datasources', 'resolve'], 'ID'],
    ]
    for (const [path, slot] of named) {
      const node = leaf(...path)
      expect(compileSpec(node).rest).toBeNull()
      expect(compileSpec(node).positional.length).toBe(1)
      expect(compileSpec(node).positional[0]?.names[0]).toBe(slot)
      expect(compileSpec(node).positional[0]?.nargs).toBeNull()
      expect(compileSpec(node).options.some((o) => o.names.includes('--page'))).toBe(false)
    }
  })

  it('leaves the api path optional, its inputs after it', () => {
    // `ntn api` with no operand prints its help rather than refusing, so its
    // path slot must not be required; the inline inputs after it are
    // upstream's own variadic slot, as its usage line `[PATH] [INPUT]...`
    // names them.
    const compiled = compileSpec(leaf('api'))
    expect(compiled.positional.map((slot) => [slot.names[0], slot.nargs])).toEqual([['PATH', '?']])
    expect([compiled.rest?.names[0], compiled.rest?.nargs]).toEqual(['INPUT', '*'])
  })

  it('backs --notion-version with the environment', () => {
    // Declared once on the shared option, so every verb that carries it honors
    // NOTION_API_VERSION identically.
    for (const path of [['pages', 'get'], ['datasources', 'query'], ['whoami']]) {
      const option = compileSpec(leaf(...path)).options.find((o) =>
        o.names.includes('--notion-version'),
      )
      expect(option?.env).toBe('NOTION_API_VERSION')
      expect(option?.metavar).toBe('VERSION')
    }
  })

  it('classifies writers', () => {
    expect(NTN.handlers[['pages', 'get'].join(' ')]?.write).toBe(false)
    for (const verb of ['create', 'edit', 'trash']) {
      expect(NTN.handlers[['pages', verb].join(' ')]?.write).toBe(true)
    }
    expect(NTN.handlers[['datasources', 'query'].join(' ')]?.write).toBe(false)
    expect(NTN.handlers[['datasources', 'resolve'].join(' ')]?.write).toBe(false)
  })
})

async function checkInvalidOptions(notion: NotionWorkspace): Promise<void> {
  const ws = new Workspace({})
  try {
    ws.registerCli('ntn', NTN, { ...notion.config() })
    for (const args of [
      '-X',
      '-d',
      '-z',
      'v1/search -X GET --method POST',
      'ls',
      'v1/users/me ls',
      'v1/users/me --help',
    ]) {
      const result = await ws.shell(`ntn api ${args}`)
      expect(result.exitCode).toBe(2)
    }
    expect((await ws.shell('ntn api help')).exitCode).toBe(0)
    const abbreviated = await ws.shell(`ntn pages edit --json --plai ${TOP} --content X`)
    expect(abbreviated.exitCode).toBe(2)
    expect(abbreviated.stderrText).toContain("unexpected argument '--plai'")
    expect(abbreviated.stderrText).toContain("tip: a similar argument exists: '--plain'")
    expect(abbreviated.stderrText).toContain('Usage: ntn pages edit --json --plain <PAGE_ID>')
    const edit = await ws.shell(`ntn pages edit --json --plain ${TOP} --content X`)
    expect(edit.exitCode).toBe(2)
    expect(edit.stderrText).toContain("'--json' cannot be used with '--plain'")
    expect(await notion.run.requests()).toEqual([])
  } finally {
    await ws.close()
  }
}

describe('ntn verbs', () => {
  let origin = ''
  let notion: NotionWorkspace

  beforeAll(async () => {
    origin = await serve('notion')
  })

  beforeEach(async () => {
    notion = new NotionWorkspace(origin)
    await notion.reset()
  })

  afterEach(async () => {
    await notion.close()
  })

  it('rides the install transport unless the line overrides the version', () => {
    expect(notionTransport(CLIENT, {})).toBe(CLIENT.transport)
    expect(notionTransport(CLIENT, { notion_version: '2099-01-01' })).not.toBe(CLIENT.transport)
  })

  it('pages get renders markdown under its frontmatter', async () => {
    // Top1's body is one paragraph.
    const [out] = unwrap(await get(notion.client(), [], [TOP], context()))
    expect(DEC.decode(out as Uint8Array)).toBe('---\ntitle: Top1\n---\n\ntop body\n')
    const [json] = unwrap(await get(notion.client(), [], [TOP], context({ flags: { json: true } })))
    const payload = JSON.parse(DEC.decode(json as Uint8Array)) as {
      markdown: { object: string }
      page: { id: string }
    }
    expect(payload.markdown.object).toBe('page_markdown')
    expect(payload.page.id).toBe(TOP)
  })

  it('pages get reduces every property kind like ntn', async () => {
    // One property of each kind the frontmatter reduces, and the frontmatter
    // the real ntn 0.21.9 printed for this very page.
    await notion.run.answerNext('GET', MARKDOWN, 200, {
      object: 'page_markdown',
      id: TOP,
      markdown: 'the body',
    })
    await notion.run.answerNext('GET', PAGE, 200, {
      object: 'page',
      id: TOP,
      properties: {
        Name: { type: 'title', title: [{ plain_text: 'Row' }] },
        Status: { type: 'status', status: { name: 'Done' } },
        Owner: { type: 'created_by', created_by: { id: 'u1' } },
        Tags: { type: 'multi_select', multi_select: [{ name: 'a' }, { name: 'b' }] },
        People: { type: 'people', people: [{ id: 'p1', name: 'Ann' }] },
        Empty: { type: 'multi_select', multi_select: [] },
        Files: { type: 'files', files: [{ name: 'f.pdf' }] },
        Rel: { type: 'relation', relation: [{ id: 'r1' }] },
        Score: { type: 'formula', formula: { type: 'number', number: 3 } },
        Roll: { type: 'rollup', rollup: { type: 'number', number: 2.5 } },
        Done: { type: 'checkbox', checkbox: true },
        Count: { type: 'number', number: 7 },
        When: { type: 'date', date: { start: '2026-02-03', end: null } },
        Url: { type: 'url', url: null },
        Note: { type: 'rich_text', rich_text: [{ plain_text: 'multi\nline' }] },
      },
    })
    const [out] = unwrap(await get(notion.client(), [], [TOP], context()))
    expect(DEC.decode(out as Uint8Array)).toBe(
      '---\n' +
        'Count: 7\n' +
        'Done: true\n' +
        'Empty: []\n' +
        'Files:\n- f.pdf\n' +
        'Name: Row\n' +
        'Note: |-\n  multi\n  line\n' +
        'Owner: u1\n' +
        'People:\n- Ann\n' +
        'Rel:\n- r1\n' +
        'Roll: 2.5\n' +
        'Score: 3\n' +
        'Status: Done\n' +
        'Tags:\n- a\n- b\n' +
        'Url: null\n' +
        'When:\n  end: null\n  start: 2026-02-03\n' +
        '---\n\n' +
        'the body',
    )
  })

  it('pages get needs a positional id', async () => {
    const [, io] = unwrap(await get(CLIENT, [], [], context()))
    expect(io.exitCode).toBe(2)
    expect(DEC.decode(io.stderr as Uint8Array)).toContain('page id is required')
  })

  it('pages create posts markdown and prints the new id', async () => {
    const [out] = unwrap(
      await create(
        notion.client(),
        [],
        [],
        context({ flags: { content: '# Hi', parent: `page:${TOP}` } }),
      ),
    )
    expect(await notion.run.bodies('POST', PAGES)).toEqual([
      { markdown: '# Hi', parent: { page_id: TOP } },
    ])
    const printed = DEC.decode(out as Uint8Array)
    const page = await notion.get('pages', printed.trimEnd())
    expect(printed).toBe(`${page.id as string}\n`)
    expect(page.parent).toMatchObject({ page_id: TOP })
  })

  it('pages create maps every --parent kind', async () => {
    for (const parent of [`database:${DB}`, `data-source:${SOURCE}`]) {
      await create(notion.client(), [], [], context({ flags: { content: '#', parent } }))
    }
    const bodies = (await notion.run.bodies('POST', PAGES)) as { parent: JsonValue }[]
    expect(bodies.map((body) => body.parent)).toEqual([
      { database_id: DB },
      { data_source_id: SOURCE },
    ])
  })

  it('pages create refuses a malformed --parent', async () => {
    const [, io] = unwrap(
      await create(CLIENT, [], [], context({ flags: { content: '#', parent: 'nope:X' } })),
    )
    expect(io.exitCode).toBe(2)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      '--parent must be page:<id>, database:<id>, or data-source:<id>\n',
    )
  })

  it('pages edit replaces the body through the markdown endpoint', async () => {
    const [out] = unwrap(
      await edit(notion.client(), [], [TOP], context({ flags: { content: '# New' } })),
    )
    expect(await notion.run.bodies('PATCH', MARKDOWN)).toEqual([
      { type: 'replace_content', replace_content: { new_str: '# New' } },
    ])
    expect(DEC.decode(out as Uint8Array)).toBe(`${TOP}\n`)
    const body = await notion.run.call<{ markdown: string }>('GET', `/v1/pages/${TOP}/markdown`)
    expect(body.markdown).toBe('# New\n')
  })

  it('pages trash refuses without --yes, the way a non-interactive shell sees it', async () => {
    const [, refused] = unwrap(await trash(notion.client(), [], [TOP], context()))
    expect(refused.exitCode).toBe(1)
    expect(DEC.decode(refused.stderr as Uint8Array)).toBe(
      'error: Cannot confirm in a non-interactive environment.\n' +
        '  hint: Use --yes to skip the confirmation prompt.\n',
    )
    expect(await notion.run.requests()).toEqual([])
    const [, done] = unwrap(
      await trash(notion.client(), [], [TOP], context({ flags: { yes: true } })),
    )
    expect(await notion.run.bodies('PATCH', PAGE)).toEqual([{ in_trash: true }])
    expect(DEC.decode(done.stderr as Uint8Array)).toBe('✔ Page trashed\n')
    expect((await notion.get('pages', TOP)).in_trash).toBe(true)
  })

  it('auth token refuses and never prints the key', async () => {
    const [out, refused] = unwrap(await token(CLIENT, [], [], context()))
    expect(out).toBeNull()
    expect(refused.exitCode).toBe(1)
    expect(DEC.decode(refused.stderr as Uint8Array)).toBe(
      'error: The authentication token stays in Mirage configuration and is never printed.\n' +
        '  hint: ntn commands use it directly.\n',
    )
  })

  it('datasources resolve lists the data source stubs', async () => {
    const [out] = unwrap(await resolve(notion.client(), [], [DB], context()))
    expect(DEC.decode(out as Uint8Array)).toBe(`${SOURCE}\tTasks\n`)
    const [json] = unwrap(
      await resolve(notion.client(), [], [DB], context({ flags: { json: true } })),
    )
    const payload = JSON.parse(DEC.decode(json as Uint8Array)) as {
      data_sources: { name: string }[]
    }
    expect(payload.data_sources[0]?.name).toBe('Tasks')
  })

  it('datasources query reports the next cursor', async () => {
    await notion.run.call('POST', PAGES, {
      json: {
        parent: { data_source_id: SOURCE },
        properties: { Name: { title: [{ text: { content: 'Row-B' } }] } },
      },
    })
    const first = await notion.run.call<{ next_cursor: string }>(
      'POST',
      `/v1/data_sources/${SOURCE}/query`,
      { json: { page_size: 1 } },
    )
    const [, io] = unwrap(
      await query(notion.client(), [], [SOURCE], context({ flags: { limit: 1 } })),
    )
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      `\nMore results available. Use --start-cursor ${first.next_cursor} to continue.\n`,
    )
  })

  it('datasources query follows a database id', async () => {
    await query(notion.client(), [], [DB], context())
    expect(await notion.paths(DATA_SOURCE)).toEqual([
      `/v1/data_sources/${DB}`,
      `/v1/data_sources/${SOURCE}`,
    ])
    expect(await notion.paths(DATABASE)).toEqual([`/v1/databases/${DB}`])
  })

  it('whoami renders the bot the key belongs to', async () => {
    // The unit world's bot is owned by its workspace, which the owner columns
    // repeat.
    const [out] = unwrap(await whoami(notion.client(), [], [], context()))
    expect(DEC.decode(out as Uint8Array)).toBe(
      `${BOT}\tmirage-unit\tbot\t\t${WORKSPACE}\tunit\t${WORKSPACE}\tunit\tworkspace\n`,
    )
  })

  it('datasources query sends one page and sorts its columns by name', async () => {
    // Notion answers a row's cells in schema order, so a column added last
    // that sorts first shows the sort: Area, empty on Row-A, leads.
    await notion.run.call('PATCH', `/v1/data_sources/${SOURCE}`, {
      json: { properties: { Area: { rich_text: {} } } },
    })
    const [out] = unwrap(
      await query(
        notion.client(),
        [],
        [SOURCE],
        context({ flags: { limit: 5, sort: ['Priority desc'] } }),
      ),
    )
    expect(await notion.run.bodies('POST', QUERY_ROUTE)).toEqual([
      { page_size: 5, sorts: [{ property: 'Priority', direction: 'descending' }] },
    ])
    expect(DEC.decode(out as Uint8Array)).toBe(`${ROW}\t\tRow-A\t2\n`)
  })

  // Upstream derives the columns from the page objects it got back, not from
  // the data source's schema, so a result set that does not cover the schema
  // prints narrower. A row created from Markdown alone holds only its title
  // column, and on its own it prints as `<id>\t<title>` rather than as one
  // title among blanks; the query is answered so.
  it('datasources query takes its columns from the returned rows', async () => {
    const row = await notion.get('pages', ROW)
    const properties = row.properties as Record<string, JsonValue>
    row.properties = { Name: properties.Name ?? null }
    await notion.run.answerNext('POST', QUERY_ROUTE, 200, {
      object: 'list',
      results: [row],
      has_more: false,
      next_cursor: null,
    })
    const [out] = unwrap(await query(notion.client(), [], [SOURCE], context()))
    expect(DEC.decode(out as Uint8Array)).toBe(`${ROW}\tRow-A\n`)
  })

  // `DELETE /v1/blocks/{id}` is the only delete verb the public API has, and
  // it is the one the MCP tool surface exposes as API-delete-a-block, so a
  // method table without it leaves an agent no way to remove anything.
  it('api can issue the one delete verb the API has', async () => {
    const [out] = unwrap(
      await api(
        notion.client(),
        [],
        [`v1/blocks/${PARAGRAPH}`],
        context({ flags: { method: 'delete' } }),
      ),
    )
    expect(await notion.run.requests()).toEqual([`DELETE /v1/blocks/${PARAGRAPH}`])
    // No body source on the line, so nothing is invented for one.
    expect(await notion.run.bodies('DELETE', BLOCK)).toEqual([null])
    const block = JSON.parse(DEC.decode(out as Uint8Array)) as Record<string, JsonValue>
    expect(block.in_trash).toBe(true)
    expect(Object.keys(block)).toEqual(Object.keys(block).sort())
  })

  it('api infers the method and strips the version prefix from the path', async () => {
    await checkInvalidOptions(notion)
    await api(notion.client(), [], ['v1/users/me'], context())
    await api(notion.client(), [], ['v1/search', 'query=Roadmap'], context())
    await api(notion.client(), [], [`v1/blocks/${TOP}/children`, 'page_size==1'], context())
    expect(await notion.run.requests()).toEqual([
      'GET /v1/users/me',
      'POST /v1/search',
      `GET /v1/blocks/${TOP}/children`,
    ])
    // No query and no body when nothing was asked for, which is what python
    // sends (`params or None`).
    expect(await notion.run.params('GET', USERS_ME)).toEqual([{}])
    expect(await notion.run.bodies('GET', USERS_ME)).toEqual([null])
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([{ query: 'Roadmap' }])
    expect(await notion.run.params('GET', CHILDREN)).toEqual([{ page_size: '1' }])
  })

  it('api keeps a query parameter on a call that is not a GET', async () => {
    // `name==value` is a query parameter whatever the method is. The
    // non-GET path used to drop params entirely.
    await api(notion.client(), [], ['v1/search', 'a=1', 'q==2'], context())
    expect(await notion.run.params('POST', SEARCH)).toEqual([{ q: '2' }])
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([{ a: '1' }])
  })

  it('api sends a non-object --data rather than refusing it', async () => {
    // There is no client-side object check upstream: probed on the wire,
    // `-d '[]'` POSTs the array. mirage used to refuse it as a usage error,
    // so a line the real CLI accepts exited 2 here.
    await api(notion.client(), [], ['v1/search'], context({ flags: { data: '[]' } }))
    // `{}` is falsy, and inferring the method from truthiness sent it as a
    // GET. The presence of a body source decides the method, not whether the
    // body has anything in it.
    await api(notion.client(), [], ['v1/search'], context({ flags: { data: '{}' } }))
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([[], {}])
  })

  it('api refuses conflicting body sources the way upstream does', async () => {
    const result = await api(CLIENT, [], ['v1/search', 'a=1'], context({ flags: { data: '{}' } }))
    const [, io] = unwrap(result)
    expect(io.exitCode).toBe(5)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'error: Request body can come from only one source, but got: ' +
        '--data, inline body inputs.\n' +
        '  hint: Use only one of: stdin JSON, `--data`, or ' +
        '`path=value` / `path:=json` inputs.\n',
    )
  })

  it('api refuses a malformed inline input with serde’s words and a hint', async () => {
    const result = await api(CLIENT, [], ['v1/search', 'a:={'], context())
    const [, io] = unwrap(result)
    expect(io.exitCode).toBe(5)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'error: Failed to parse inline request input: invalid JSON value ' +
        'in "a:={": EOF while parsing an object at line 1 column 1\n' +
        '  hint: Use `Header:Value`, `name==value`, `path=value`, or `path:=json`.\n',
    )
  })

  it('api names an input with no separator unexpected', async () => {
    const result = await api(CLIENT, [], ['v1/search', 'foo'], context())
    const [, io] = unwrap(result)
    expect(io.exitCode).toBe(5)
    expect(DEC.decode(io.stderr as Uint8Array)).toContain('unexpected input: "foo"')
  })

  it('api reads the pipe as a body source', async () => {
    await api(
      notion.client(),
      [],
      ['v1/search'],
      context({ stdin: yieldBytes(ENC.encode('{"q":1}')) }),
    )
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([{ q: 1 }])
  })

  it('api refuses a malformed pipe with its own exit 1', async () => {
    const ctx = context({ stdin: yieldBytes(ENC.encode('{')) })
    const result = await api(CLIENT, [], ['v1/search'], ctx)
    const [, io] = unwrap(result)
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('error: Invalid JSON from stdin\n')
  })

  it('api treats a blank pipe as no body source at all', async () => {
    // The conformance harness closes stdin and every other line would
    // otherwise report a conflict it never asked for.
    const result = await api(
      notion.client(),
      [],
      ['v1/search'],
      context({ flags: { data: '{}' }, stdin: yieldBytes(ENC.encode('  \n')) }),
    )
    const [, io] = unwrap(result)
    expect(io.exitCode).toBe(0)
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([{}])
  })

  it('api names an empty --data in its own words', async () => {
    const result = await api(CLIENT, [], ['v1/search'], context({ flags: { data: '  ' } }))
    const [, io] = unwrap(result)
    expect(io.exitCode).toBe(5)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'error: --data requires a valid JSON value.\n' +
        '  hint: Pass a JSON string such as `--data \'{"foo":"bar"}\'`, a file ' +
        'such as `--data @body.json`, or stdin with `--data @-`.\n',
    )
  })

  it('api sends inline headers on the wire', async () => {
    // Probed on the wire against the real ntn 0.21.9, which sends
    // `X-Foo:bar` as a request header. Recognizing the syntax and then
    // dropping the value is the failure this pins.
    await notion.run.recordRequests('X-Foo', 'X-Two', 'X-Trace')
    await api(notion.client(), [], ['v1/users/me', 'X-Foo:bar', 'X-Two:baz'], context())
    // A header value may itself contain colons.
    await api(notion.client(), [], ['v1/users/me', 'X-Trace:a:b:c'], context())
    expect(await notion.run.headers('GET', USERS_ME)).toEqual([
      { 'x-foo': 'bar', 'x-two': 'baz' },
      { 'x-trace': 'a:b:c' },
    ])
  })

  it('api keeps the selected version ahead of inline headers for one request', async () => {
    const client = notion.client()
    await notion.run.recordRequests('Notion-Version')
    await api(client, [], ['v1/users/me', 'notion-version:2022-06-28'], context())
    await api(
      client,
      [],
      ['v1/users/me', 'Notion-Version:2025-09-03'],
      context({ flags: { notion_version: '2022-06-28' } }),
    )
    await api(client, [], ['v1/users/me'], context())
    expect(await notion.run.headers('GET', USERS_ME)).toEqual([
      { 'notion-version': '2025-09-03' },
      { 'notion-version': '2022-06-28' },
      { 'notion-version': '2025-09-03' },
    ])
  })

  it('api sends no inline header when none was given', async () => {
    await notion.run.recordRequests('X-Foo')
    await api(notion.client(), [], ['v1/users/me'], context())
    expect(await notion.run.headers('GET', USERS_ME)).toEqual([{}])
  })

  it.each(['{', '"\\udc00"', '"\\ud800\\u0041"'])(
    'api refuses malformed --data exactly as upstream does: %j',
    async (data) => {
      // Probed against ntn 0.21.9: exit 1 with this wording, which is neither
      // the engine's own parse message nor a generic usage error.
      const [, io] = unwrap(await api(CLIENT, [], ['v1/search'], context({ flags: { data } })))
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(io.stderr as Uint8Array)).toBe('error: Invalid JSON from --data\n')
    },
  )

  it('api builds nested bodies from bracket paths and typed assignments', async () => {
    await api(
      notion.client(),
      [],
      ['v1/pages', `parent[page_id]=${TOP}`, 'archived:=true'],
      context(),
    )
    expect(await notion.run.bodies('POST', PAGES)).toEqual([
      { parent: { page_id: TOP }, archived: true },
    ])
  })

  // What the real ntn 0.21.9 sent for these inputs, as a server saw it.
  it.each([
    [
      'appends and nests',
      ['children[]=a', 'children[]=b', 'rows[0][x]=1', 'rows[0][y]=2', 'rows[1]=z', 'rows[0][x]=3'],
      { children: ['a', 'b'], rows: [{ x: '3', y: '2' }, 'z'] },
    ],
    ['pads with nulls', ['rows[5]=z'], { rows: [null, null, null, null, null, 'z'] }],
    ['appends then pads', ['rows[]=a', 'rows[3]=b'], { rows: ['a', null, null, 'b'] }],
    ['reads a null as absent', ['a:=null', 'a[b]=2'], { a: { b: '2' } }],
    ['fills a padded null', ['rows[3]=b', 'rows[1][x]=1'], { rows: [null, { x: '1' }, null, 'b'] }],
    ['reads a leading zero as the index', ['rows[01]=x'], { rows: [null, 'x'] }],
    ['keys an Arabic digit', ['rows[١]=x'], { rows: { '١': 'x' } }],
    ['keys a signed digit', ['rows[+1]=x'], { rows: { '+1': 'x' } }],
  ])('api builds a body from brackets like ntn: %s', async (_name, tokens, body) => {
    await api(notion.client(), [], ['v1/search', ...tokens], context())
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([body])
  })

  // A short line can name an index far past the end (rows[100000000]=x), and
  // ntn pads the array with nulls up to it. Each slot is counted as the `null,`
  // the body carries against the workspace's memory budget before any is made:
  // 20,000 slots of 5 bytes fit 100,000 bytes of room, 20,001 do not.
  it('api refuses padding past the memory budget', async () => {
    const budget = new MemoryBudget(100_000, () => 0)
    const line = (index: number): Promise<CommandFnResult> =>
      runWithMemory(budget, () =>
        api(notion.client(), [], ['v1/search', `rows[${String(index)}]=x`], context()),
      )
    await line(19_999)
    const [sent] = (await notion.run.bodies('POST', SEARCH)) as { rows: unknown[] }[]
    expect(sent?.rows).toHaveLength(20_000)
    await expect(line(20_000)).rejects.toThrow(MemoryExhausted)
  })

  // Each padding alone fitting the room says nothing of a line's paddings
  // together, so they are counted as one body's nulls: two arrays of 10,000
  // slots fill 100,000 bytes of room exactly, and one slot more refuses the
  // line, in another array or in one grown twice.
  it.each([
    ['two arrays', ['a[9999]=x', 'b[10000]=x']],
    ['one array grown twice', ['a[9999]=x', 'a[20000]=x']],
  ])("api counts a line's paddings together: %s", async (_name, tokens) => {
    const budget = new MemoryBudget(100_000, () => 0)
    const line = (words: string[]): Promise<CommandFnResult> =>
      runWithMemory(budget, () => api(notion.client(), [], ['v1/search', ...words], context()))
    await line(['a[9999]=x', 'b[9999]=x'])
    const [sent] = (await notion.run.bodies('POST', SEARCH)) as { a: unknown[]; b: unknown[] }[]
    expect(sent?.a).toHaveLength(10_000)
    expect(sent?.b).toHaveLength(10_000)
    await expect(line(tokens)).rejects.toThrow(MemoryExhausted)
  })

  function refused(result: CommandFnResult): [number, string] {
    const [out, io] = unwrap(result)
    expect(out).toBeNull()
    return [io.exitCode, DEC.decode(io.stderr as Uint8Array)]
  }

  // And its refusal when a step goes into the wrong kind of value.
  it.each([
    [['a=1', 'a[b]=2'], 'key of non-object (string): "1"'],
    [['a=1', 'a[b][c]=2'], 'key of non-object (string): "1"'],
    [['a=1', 'a[b]:=2'], 'key of non-object (string): "1"'],
    [['a:=1', 'a[b]=2'], 'key of non-object (number): 1'],
    [['a:=true', 'a[b]=2'], 'key of non-object (bool): true'],
    [['a:=[1]', 'a[b]=2'], 'key of non-object (array): [1]'],
    [['a:=[1]', 'a[b][c]=2'], 'key of non-object (array): [1]'],
    [['a:={}', 'a[0]=2'], 'index of non-array (object): {}'],
    [['a=x', 'a[0]=2'], 'index of non-array (string): "x"'],
    [['a=x', 'a[]=2'], 'end of non-array (string): "x"'],
    [['rows[2]=b', 'rows[2][x]=1'], 'key of non-object (string): "b"'],
  ])('api refuses a step into the wrong kind like ntn: %j', async (tokens, detail) => {
    expect(refused(await api(CLIENT, [], ['v1/search', ...tokens], context()))).toEqual([
      5,
      `error: Failed to parse inline request input: attempted to access ${detail}\n` +
        '  hint: Use `Header:Value`, `name==value`, `path=value`, or `path:=json`.\n',
    ])
  })

  it('api names an empty method in its own words', async () => {
    const [, io] = unwrap(
      await api(CLIENT, [], ['v1/users/me'], context({ flags: { method: '' } })),
    )
    expect(io.exitCode).toBe(5)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'error: Invalid HTTP method ``.\n  hint: Use a standard method such as GET, POST, PATCH, PUT, or DELETE.\n',
    )
  })

  it('api refuses a method outside the API', async () => {
    expect(
      refused(await api(CLIENT, [], ['v1/users/me'], context({ flags: { method: 'trace' } }))),
    ).toEqual([2, 'unsupported method: TRACE\n'])
  })

  it('datasources query passes its window and prints JSON', async () => {
    // The cursor is a made-up one, so the fake's answer is armed: what is
    // checked is the request the line sends.
    await notion.run.answerNext('POST', QUERY_ROUTE, 200, {
      object: 'list',
      results: [],
      has_more: false,
      next_cursor: null,
    })
    const [out] = unwrap(
      await query(
        notion.client(),
        [],
        [SOURCE],
        context({ flags: { sort: ['Name'], start_cursor: 'c1', json: true } }),
      ),
    )
    expect((JSON.parse(DEC.decode(out as Uint8Array)) as { object: string }).object).toBe('list')
    expect(await notion.run.bodies('POST', QUERY_ROUTE)).toEqual([
      { page_size: 25, sorts: [{ property: 'Name', direction: 'ascending' }], start_cursor: 'c1' },
    ])
  })

  it('datasources query refuses a limit under one', async () => {
    const [code, stderr] = refused(
      await query(CLIENT, [], [SOURCE], context({ flags: { limit: 0 } })),
    )
    expect(code).toBe(2)
    expect(stderr).toContain('--limit')
  })

  it('datasources query needs a workspace for --filter-file', async () => {
    expect(
      refused(
        await query(
          CLIENT,
          [],
          [SOURCE],
          context({ flags: { filter_file: PathSpec.fromStrPath('/f') } }),
        ),
      ),
    ).toEqual([2, '--filter-file needs a workspace to read files from\n'])
  })

  it('datasources query sends a --filter-file in its body', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const path = PathSpec.fromStrPath('/filter.json')
      await ws.vfs.write(path, ENC.encode('{"property": "Name", "title": {}}'))
      await query(
        notion.client(),
        [],
        [SOURCE],
        context({ flags: { filter_file: path }, vfs: ws.vfs }),
      )
    } finally {
      await ws.close()
    }
    const [body] = (await notion.run.bodies('POST', QUERY_ROUTE)) as Record<string, unknown>[]
    expect(body?.filter).toEqual({ property: 'Name', title: {} })
  })

  it('datasources query hints at an id that is neither source nor database', async () => {
    await expect(
      unguardedQuery(notion.client(), [], ['00000000-0000-4000-8000-000000000009'], context()),
    ).rejects.toBeInstanceOf(HintedAPIError)
  })

  it('datasources query does not retry a failure other than a miss as a database', async () => {
    await notion.run.answerNext('GET', DATA_SOURCE, 403, {
      object: 'error',
      status: 403,
      code: 'restricted_resource',
    })
    await expect(unguardedQuery(notion.client(), [], [SOURCE], context())).rejects.toMatchObject({
      status: 403,
    })
    expect(await notion.count(DATABASE)).toBe(0)
  })

  it('datasources query raises a database failure other than a miss', async () => {
    await notion.run.answerNext('GET', DATABASE, 500, {
      object: 'error',
      status: 500,
      code: 'internal_server_error',
    })
    const failure = unguardedQuery(
      notion.client(),
      [],
      ['00000000-0000-4000-8000-000000000009'],
      context(),
    )
    await expect(failure).rejects.toMatchObject({ status: 500 })
    await expect(failure).rejects.not.toBeInstanceOf(HintedAPIError)
  })

  it('datasources query refuses a database without data sources', async () => {
    await notion.run.answerNext('GET', DATABASE, 200, { object: 'database', data_sources: [] })
    const missing = '00000000-0000-4000-8000-000000000009'
    await expect(unguardedQuery(notion.client(), [], [missing], context())).rejects.toThrow(
      `database ${missing} has no data sources`,
    )
  })

  it.each([
    ['datasources resolve', resolve, 'database id is required'],
    ['pages edit', edit, 'page id is required'],
    ['pages trash', trash, 'page id is required'],
  ] as const)('%s refuses a missing id with exit 2', async (_name, leafFn, message) => {
    const [, io] = unwrap(await leafFn(CLIENT, [], [], context({ flags: { content: 'x' } })))
    expect(io.exitCode).toBe(2)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(`${message}\n`)
  })

  it('pages create and edit print the API object under --json', async () => {
    const [created] = unwrap(
      await create(
        notion.client(),
        [],
        [],
        context({ flags: { parent: `page:${TOP}`, content: '# New', json: true } }),
      ),
    )
    const page = JSON.parse(DEC.decode(created as Uint8Array)) as { object: string; id: string }
    expect(page.object).toBe('page')
    const [edited] = unwrap(
      await edit(
        notion.client(),
        [],
        [page.id],
        context({ flags: { content: 'new body', json: true } }),
      ),
    )
    expect((JSON.parse(DEC.decode(edited as Uint8Array)) as { object: string }).object).toBe(
      'page_markdown',
    )
  })

  it('whoami prints JSON when asked', async () => {
    const [out] = unwrap(await whoami(notion.client(), [], [], context({ flags: { json: true } })))
    expect((JSON.parse(DEC.decode(out as Uint8Array)) as { id: string }).id).toBe(BOT)
  })

  it('files list prints rows or JSON', async () => {
    const upload = await notion.run.call<Record<string, JsonValue>>('POST', '/v1/file_uploads', {
      json: { filename: 'a.txt' },
    })
    const [rows] = unwrap(await filesList(notion.client(), [], [], context()))
    expect(DEC.decode(rows as Uint8Array).split('\t')[0]).toBe(upload.id)
    const [out] = unwrap(
      await filesList(notion.client(), [], [], context({ flags: { json: true } })),
    )
    expect(
      (JSON.parse(DEC.decode(out as Uint8Array)) as { id: string }[]).map((row) => row.id),
    ).toEqual([upload.id])
  })

  it('api prints compact JSON with sorted keys', async () => {
    await notion.run.answerNext('GET', USERS_ME, 200, {
      b: 1,
      a: { '2': 2, '10': 10, ['__proto__']: 4, c: 3 },
    })
    const [out] = unwrap(await api(notion.client(), [], ['v1/users/me'], context()))
    expect(DEC.decode(out as Uint8Array)).toBe('{"a":{"10":10,"2":2,"__proto__":4,"c":3},"b":1}\n')
  })
})

describe('ntn rendering', () => {
  it('whoami repeats the workspace in the owner columns for a workspace-owned bot', () => {
    const row = whoamiRow({
      id: 'ID',
      name: 'NAME',
      type: 'bot',
      bot: {
        owner: { type: 'workspace', workspace: true },
        workspace_id: 'WSID',
        workspace_name: 'WSNAME',
      },
    })
    expect(DEC.decode(row as Uint8Array)).toBe(
      'ID\tNAME\tbot\t\tWSID\tWSNAME\tWSID\tWSNAME\tworkspace\n',
    )
  })

  it('whoami leaves the owner columns empty for a person', () => {
    const row = whoamiRow({ id: 'U1', name: 'Ada', type: 'person', person: { email: 'ada@x.com' } })
    expect(DEC.decode(row as Uint8Array)).toBe('U1\tAda\tperson\tada@x.com\t\t\t\t\t\n')
  })

  it('whoami names the owning user and their email for a user-owned bot', () => {
    const row = whoamiRow({
      id: 'ID',
      name: 'NAME',
      type: 'bot',
      bot: {
        owner: {
          type: 'user',
          user: {
            id: 'OWNERID',
            name: 'OWNERNAME',
            type: 'person',
            person: { email: 'e@x.com' },
          },
        },
        workspace_id: 'WSID',
        workspace_name: 'WSNAME',
      },
    })
    expect(DEC.decode(row as Uint8Array)).toBe(
      'ID\tNAME\tbot\te@x.com\tWSID\tWSNAME\tOWNERID\tOWNERNAME\tperson\n',
    )
  })

  it('renders each property type the way the official CLI prints it', () => {
    expect(propertyCell({ type: 'checkbox', checkbox: true })).toBe('✓')
    expect(propertyCell({ type: 'checkbox', checkbox: false })).toBe('')
    expect(propertyCell({ type: 'date', date: { start: '2026-02-01' } })).toBe('2026-02-01')
    expect(propertyCell({ type: 'date', date: null })).toBe('')
    expect(propertyCell({ type: 'select', select: { name: 'Review' } })).toBe('Review')
    expect(propertyCell({ type: 'select', select: null })).toBe('')
    expect(
      propertyCell({ type: 'multi_select', multi_select: [{ name: 'infra' }, { name: 'docs' }] }),
    ).toBe('infra, docs')
    expect(propertyCell({ type: 'multi_select', multi_select: [] })).toBe('')
    expect(propertyCell({ type: 'url', url: 'https://example.com' })).toBe('https://example.com')
    expect(propertyCell({ type: 'url', url: null })).toBe('')
    expect(propertyCell({ type: 'number', number: 2 })).toBe('2')
    expect(propertyCell({ type: 'rich_text', rich_text: [{ plain_text: 'note' }] })).toBe('note')
  })
})
