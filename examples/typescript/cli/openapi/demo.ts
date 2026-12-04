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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { type CLI, OpenAPISpecError, RAMVFS, Workspace, openapiCli } from '@struktoai/mirage-node'
import { OpenAPIAccessor } from '@struktoai/mirage-core/accessor/openapi'
import { parseOpenAPIConfig } from '@struktoai/mirage-core/core/openapi/config'
import { loadDocument } from '@struktoai/mirage-core/core/openapi/spec'

import { generate } from './openapi_to_mirage.ts'

// Installs GitHub's REST API from its published OpenAPI spec and runs a few
// reads that need no token; shows the whole spec refused (it has more than
// 1024 operations) and the same CLI written out by openapi_to_mirage.ts.
// Mirrors demo.py. Run from examples/typescript:
//
//   npx tsx cli/openapi/demo.ts

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SPEC =
  'https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json'
const BASE = 'https://api.github.com'
const CONFIG = {
  spec: SPEC,
  base_url: BASE,
  tags: ['licenses', 'meta'],
  headers: { 'User-Agent': 'mirage-openapi-example' },
}
const LINES = [
  'github --help',
  'github licenses-get --help',
  `github licenses-get '{"license": "mit"}' | jq -c "{key, name, spdx_id}"`,
  `github licenses-get-all-commonly-used '{"per_page": 3}' | jq -r '.[].key'`,
  'github meta-get-zen',
  `github licenses-get '{"license": "no-such-license"}'`,
  `github licenses-get '{"nope": 1}'`,
]

async function run(ws: Workspace, line: string): Promise<void> {
  const result = await ws.shell(line)
  console.log(`$ ${line}\n${result.stdoutText}${result.stderrText}[exit ${String(result.exitCode)}]\n`)
}

async function main(): Promise<void> {
  const text = await new OpenAPIAccessor(parseOpenAPIConfig({ spec: SPEC, base_url: BASE })).fetchSpec()
  const document = loadDocument(text)

  try {
    await openapiCli({ spec: SPEC, base_url: BASE }, document)
  } catch (error) {
    if (!(error instanceof OpenAPISpecError)) throw error
    console.log(`the whole spec is refused: ${error.message}\n`)
  }

  let ws = new Workspace({ '/data': new RAMVFS() })
  ws.registerCli('github', await openapiCli(CONFIG, document), CONFIG)
  try {
    for (const line of LINES) await run(ws, line)
  } finally {
    await ws.close()
  }

  // Inside this folder, so the generated module resolves the example's packages.
  const out = mkdtempSync(join(HERE, '.generated-'))
  try {
    const module = join(out, 'github_cli.ts')
    writeFileSync(module, await generate('github', SPEC, ['licenses'], null, document))
    const { GITHUB } = (await import(pathToFileURL(module).href)) as { GITHUB: CLI }
    ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('github', GITHUB, CONFIG)
    try {
      await run(ws, 'github --help')
    } finally {
      await ws.close()
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) await main()
