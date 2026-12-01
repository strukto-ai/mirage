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
import { buildSource } from '@struktoai/mirage-core/core/openapi/spec'

import { SPEC, served } from './demo_server.ts'
import { generate } from './openapi_to_mirage.ts'

// Serves demo_server.ts, installs its spec as the `notes` CLI, and runs a few
// lines; then shows a spec refused for an undocumented operation, and the
// same CLI written out by openapi_to_mirage.ts. Mirrors demo.py. Run from
// examples/typescript:
//
//   npx tsx cli/openapi/demo.ts

const HERE = fileURLToPath(new URL('.', import.meta.url))
const LINES = [
  'notes --help',
  'notes create-note --help',
  `notes create-note '{"title": "Buy milk", "tags": ["home"]}'`,
  `notes create-note '{"title": "Ship the CLI", "tags": ["work"]}'`,
  `notes list-notes '{"tag": "home"}' | jq -r '.[].title'`,
  `notes get-note '{"id": 2}'`,
  `notes delete-note '{"id": 2}'`,
  `notes get-note '{"id": 2}'`,
  `notes list-notes '{"nope": 1}'`,
]

async function run(ws: Workspace, line: string): Promise<void> {
  const result = await ws.shell(line)
  console.log(`$ ${line}\n${result.stdoutText}${result.stderrText}[exit ${String(result.exitCode)}]\n`)
}

async function main(): Promise<void> {
  const server = await served()
  const config = { spec: `${server.url}/openapi.json`, base_url: server.url }
  // Inside this folder, so the generated module resolves the example's packages.
  const out = mkdtempSync(join(HERE, '.generated-'))
  try {
    let ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('notes', await openapiCli(config), config)
    try {
      for (const line of LINES) await run(ws, line)
    } finally {
      await ws.close()
    }

    const undocumented = structuredClone(SPEC) as { paths: Record<string, Record<string, object>> }
    delete (undocumented.paths['/notes/{id}']?.get as { summary?: string }).summary
    try {
      buildSource(undocumented)
    } catch (error) {
      if (!(error instanceof OpenAPISpecError)) throw error
      console.log(`refused: ${error.message}\n`)
    }

    const module = join(out, 'notes_cli.ts')
    writeFileSync(module, await generate('notes', config.spec, null, ['listNotes']))
    const { NOTES } = (await import(pathToFileURL(module).href)) as { NOTES: CLI }
    ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('notes', NOTES, config)
    try {
      await run(ws, 'notes --help')
    } finally {
      await ws.close()
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
    await server.close()
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) await main()
