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
import { GWS_TOKEN, seedGwsWorld } from './runners/typescript/adapters/gws.ts'
import { integRoot, loadTargets } from './runners/typescript/harness.ts'
import { start } from '../world/typescript/src/engine/index.ts'
import { gwsFake } from '../world/typescript/src/services/gws/fake.ts'

const run = promisify(execFile)
const cases = [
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
const fake = await start(gwsFake, { fixtureRoot: join(root, 'fixtures') })
try {
  process.env.GWS_URL = fake.endpoint
  const { base } = await seedGwsWorld(target)
  const cache = join(home, '.config/gws/cache')
  const cwd = join(home, 'scratch')
  mkdirSync(cache, { recursive: true })
  mkdirSync(cwd)
  symlinkSync(resolve(binary), join(home, 'gws'))
  writeFileSync(join(cache, 'drive_v3.json'), JSON.stringify(discovery(base)))
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    PATH: home + ':' + (process.env.PATH ?? ''),
    GOOGLE_WORKSPACE_CLI_TOKEN: GWS_TOKEN,
  }
  const version = await run('gws', ['--version'], { env, cwd })
  assert.equal(version.stdout.split('\n')[0], 'gws 0.22.5')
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
