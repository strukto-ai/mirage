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

import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { GWS } from '@struktoai/mirage-core/clis/gws'
import { GWS_TOKEN, seedGwsWorld } from './runners/typescript/adapters/gws.ts'
import { integRoot, loadTargets } from './runners/typescript/harness.ts'
import { start } from '../world/typescript/src/engine/index.ts'
import { gwsSim } from '../world/typescript/src/sims/gws/sim.ts'

const run = promisify(execFile)
const cases = [
  'gw_unknown_nested_verb',
  'gw_missing_required',
  'gw_gmail_missing_to',
  'gw_params_malformed',
  'gw_json_malformed',
  'gw_gmail_read_format_bad',
  'gw_gmail_read_headers',
  'gw_gmail_read_json',
  'gw_gmail_read_html',
  'gw_gmail_read_bad_flag',
  'gw_bad_leaf_flag',
  'gw_get_refuses_body',
  'gw_bare_helper',
  'gw_helper_names',
  'gw_helper_dry_run',
  'gw_sheets_read_seeded',
  'gw_sheets_append_row_shapes',
  'gw_sheets_invalid_rows',
  'gw_format_aliases',
  'gw_sheets_append_extra',
  'gw_sheets_repeated_format',
  'gw_gmail_repeated_subject',
  'gw_drive_repeated_json',
  'gw_list_default',
  'gw_list_page_all',
  'gw_media_missing',
  'gw_params_missing_key',
  'gw_page_limit_bad',
  'gw_export_seeded',
  'gw_export_default',
  'gw_export_formats',
  'gw_export_preview',
  'gw_export_missing_folder',
  'gw_export_outside_cwd',
  // gws 0.22.5 recomputes CSV columns on each page and prints YAML keys
  // verbatim, with no space before an empty collection. Compare raw text.
  'gw_csv_page_local_columns',
  'gw_yaml_unquoted_property_keys',
  'gw_yaml_inline_empty_collections',
  // Write only after the read and export checks have used the seeded files.
  'gw_sheets_append',
  'gw_docs_write',
]

// Seed only the Drive routes under test in the CLI's discovery cache. Both
// discovery and OAuth stay offline, and no developer credentials are inherited.
function discovery(base: string) {
  const fileId = { type: 'string', location: 'path', required: true }
  const mimeType = { type: 'string', location: 'query', required: true }
  const query = { type: 'string', location: 'query' }
  const methods = {
    create: {
      id: 'drive.files.create',
      httpMethod: 'POST',
      path: 'files',
      parameters: {},
      request: { $ref: 'File' },
    },
    export: {
      id: 'drive.files.export',
      httpMethod: 'GET',
      path: 'files/{fileId}/export',
      supportsMediaDownload: true,
      parameterOrder: ['fileId'],
      parameters: { fileId, mimeType },
    },
    get: {
      id: 'drive.files.get',
      httpMethod: 'GET',
      path: 'files/{fileId}',
      supportsMediaDownload: true,
      parameterOrder: ['fileId'],
      parameters: { fileId, alt: query },
    },
    list: {
      id: 'drive.files.list',
      httpMethod: 'GET',
      path: 'files',
      parameters: {
        q: query,
        fields: query,
        orderBy: query,
        pageToken: query,
        pageSize: { type: 'integer', location: 'query' },
      },
    },
  }
  return {
    name: 'drive',
    version: 'v3',
    id: 'drive:v3',
    rootUrl: base + '/',
    servicePath: 'drive/v3/',
    baseUrl: base + '/drive/v3/',
    schemas: {
      File: {
        id: 'File',
        type: 'object',
        properties: {
          name: { type: 'string' },
          mimeType: { type: 'string' },
          parents: { type: 'array', items: { type: 'string' } },
          appProperties: { type: 'object', additionalProperties: { type: 'string' } },
        },
      },
    },
    resources: { files: { methods } },
  }
}

function helperResources() {
  const path = { type: 'string', location: 'path', required: true }
  const values = 'v4/spreadsheets/{spreadsheetId}/values/{range}'
  const parameters = { spreadsheetId: path, range: path }
  const get = { id: 'sheets.spreadsheets.values.get', httpMethod: 'GET', path: values, parameters }
  const append = {
    id: 'sheets.spreadsheets.values.append',
    httpMethod: 'POST',
    path: values + ':append',
    parameters: { ...parameters, valueInputOption: { type: 'string', location: 'query' } },
  }
  const batchUpdate = {
    id: 'docs.documents.batchUpdate',
    httpMethod: 'POST',
    path: 'v1/documents/{documentId}:batchUpdate',
    parameters: { documentId: path },
  }
  const send = {
    id: 'gmail.users.messages.send',
    httpMethod: 'POST',
    path: 'gmail/v1/users/{userId}/messages/send',
    parameters: { userId: path },
    supportsMediaUpload: true,
    mediaUpload: {
      protocols: {
        simple: { multipart: true, path: '/upload/gmail/v1/users/{userId}/messages/send' },
      },
    },
  }
  return {
    sheets: { spreadsheets: { resources: { values: { methods: { get, append } } } } },
    docs: { documents: { methods: { batchUpdate } } },
    gmail: { users: { resources: { messages: { methods: { send } } } } },
  }
}

interface Check {
  id: string
  command: string
  expect: { exit: number; stdout: string; stderr: string }
}

const binary = process.env.GWS_BIN
assert(binary, 'Set GWS_BIN to the pinned Google Workspace CLI')
const root = integRoot()
const target = loadTargets(root).get('cli-gws')
assert(target)
const suite = JSON.parse(readFileSync(join(root, 'cli/gws.json'), 'utf8')) as { cases: Check[] }
const home = realpathSync(mkdtempSync(join(tmpdir(), 'gws-conformance-')))
const fake = await start(gwsSim, { fixtureRoot: join(root, 'fixtures') })
try {
  process.env.GWS_URL = fake.endpoint
  const { base } = await seedGwsWorld(target)
  const cache = join(home, '.config/gws/cache')
  const cwd = join(home, 'scratch')
  mkdirSync(cache, { recursive: true })
  mkdirSync(cwd)
  symlinkSync(resolve(binary), join(home, 'gws'))
  writeFileSync(join(cache, 'drive_v3.json'), JSON.stringify(discovery(base)))
  // Native helper previews use Discovery paths even when no request is sent.
  const helpers = helperResources()
  for (const [name, version] of [
    ['docs', 'v1'],
    ['sheets', 'v4'],
    ['gmail', 'v1'],
  ] as const) {
    const servicePath = ''
    const doc = {
      name,
      version,
      id: name + ':' + version,
      rootUrl: base + '/',
      servicePath,
      baseUrl: base + '/' + servicePath,
      schemas: {},
      resources: helpers[name],
    }
    writeFileSync(join(cache, name + '_' + version + '.json'), JSON.stringify(doc))
  }
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    PATH: home + ':' + (process.env.PATH ?? ''),
    GOOGLE_WORKSPACE_CLI_TOKEN: GWS_TOKEN,
  }
  const version = await run('gws', ['--version'], { env, cwd })
  assert.equal(version.stdout.split('\n')[0], 'gws 0.22.5')
  let checked = 0
  for (const service of GWS.spec.subcommands) {
    for (const helper of service.subcommands) {
      if (!helper.name.startsWith('+')) continue
      const command = service.name + ' ' + helper.name
      const { stdout } = await run('gws', [service.name, helper.name, '--help'], { env, cwd })
      assert(stdout.includes('Usage: gws ' + helper.name + ' '), command)
      const flags = new Set<string>()
      for (const match of stdout.matchAll(/^ +(?:(-\w), +)?(--[\w-]+)/gm)) {
        if (match[1]) flags.add(match[1])
        if (match[2]) flags.add(match[2])
      }
      for (const arg of helper.arguments)
        for (const flag of arg.names) assert(flags.has(flag), command + ': unsupported ' + flag)
      assert.deepEqual(helper.aliases, [], command)
      checked++
      console.log('ok [gws] ' + command + ' --help')
    }
  }
  assert.equal(checked, 9)
  for (const id of cases) {
    const test = suite.cases.find((c) => c.id === id)
    assert(test, id)
    const command = test.command.replaceAll('/scratch', '"$PWD"')
    let result
    try {
      result = { ...(await run('bash', ['-c', command], { env, cwd, timeout: 20000 })), exit: 0 }
    } catch (err) {
      const failure = err as { code?: number; stdout: string; stderr: string }
      if (typeof failure.code !== 'number') throw err
      result = { exit: failure.code, stdout: failure.stdout, stderr: failure.stderr }
    }
    assert.deepEqual(
      {
        exit: result.exit,
        stdout: result.stdout.replaceAll(home, ''),
        stderr: result.stderr.replaceAll(home, ''),
      },
      test.expect,
      id,
    )
    console.log(`ok [gws] ${id}`)
  }
} finally {
  await fake.close()
  rmSync(home, { recursive: true, force: true })
}
