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

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { MountMode, SharePointVFS, Workspace } from '@struktoai/mirage-node'

dotenv.config({
  path: fileURLToPath(new URL('../../../../.env.development', import.meta.url)),
  override: true,
})

const accessToken = process.env.MS_GRAPH_DRIVE_TOKEN
if (accessToken === undefined) throw new Error('MS_GRAPH_DRIVE_TOKEN is not set')

const quote = (path: string): string => `'${path.replaceAll("'", `'\\''`)}'`

/** Print a command and its output, and return the output's lines. */
async function show(ws: Workspace, command: string): Promise<string[]> {
  console.log(`\n$ ${command}`)
  const result = await ws.shell(command)
  process.stdout.write(result.stdoutText || result.stderrText)
  return result.stdoutText.split('\n').filter((line) => line !== '')
}

const ws = new Workspace(
  { '/sharepoint/': new SharePointVFS({ accessToken }) },
  { mode: MountMode.WRITE },
)
try {
  // Sites at the top, their document libraries below, then files.
  const sites = await show(ws, 'ls /sharepoint')
  if (sites[0] === undefined) throw new Error('the token reaches no SharePoint site')
  const site = `/sharepoint/${sites[0]}`
  const libraries = await show(ws, `ls ${quote(site)}`)
  if (libraries[0] === undefined) throw new Error(`${site} has no document library`)
  const library = `${site}/${libraries[0]}`
  await show(ws, `ls -l ${quote(library)}`)

  const path = quote(`${library}/mirage-example-${randomUUID().slice(0, 8)}.txt`)
  await show(ws, `echo 'hello from mirage' > ${path} && cat ${path}`)
  await show(ws, `wc -c ${path}`)
  await show(ws, `rm ${path}`)
} finally {
  await ws.close()
}
