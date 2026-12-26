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

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { PyodideRuntime } from '@struktoai/mirage-core/runtime/python/pyodide'
import {
  GoogleDriveVFS,
  LINEAR,
  MountMode,
  RAMVFS,
  S3VFS,
  Workspace,
  type GoogleDriveConfig,
  type S3Config,
} from '@struktoai/mirage-node'

const __HERE = fileURLToPath(new URL('.', import.meta.url))
dotenv.config({ path: resolve(__HERE, '../../../../.env.development'), override: true })

function buildGDrive(): GoogleDriveConfig | undefined {
  const clientId = process.env.GOOGLE_CLIENT_ID ?? ''
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET ?? ''
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN ?? ''
  if (clientId === '' || clientSecret === '' || refreshToken === '') return undefined
  return { clientId, clientSecret, refreshToken }
}

function buildS3(): S3Config | undefined {
  const bucket = process.env.AWS_S3_BUCKET ?? ''
  const region = process.env.AWS_DEFAULT_REGION ?? process.env.AWS_REGION ?? ''
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID ?? ''
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY ?? ''
  if (bucket === '' || region === '' || accessKeyId === '' || secretAccessKey === '') return undefined
  return { bucket, region, accessKeyId, secretAccessKey }
}

async function py(ws: Workspace, label: string, code: string): Promise<void> {
  console.log(`\n--- ${label} ---`)
  await ws.vfs.write('/ram/__demo.py', code)
  const r = await ws.shell('python3 /ram/__demo.py')
  if (r.stdoutText !== '') process.stdout.write(r.stdoutText)
  if (r.exitCode !== 0) console.error(`  exit=${String(r.exitCode)} ${r.stderrText.trim().slice(0, 200)}`)
}

async function main(): Promise<void> {
  const ws = new Workspace({}, {
    mode: MountMode.EXEC,
    machines: [new PyodideRuntime({ config: { packages: ['pillow'] } })],
  })
  // The demo scripts live under /ram, so the mount carries x.
  ws.addMount('/ram', new RAMVFS(), MountMode.EXEC)

  const linearKey = process.env.LINEAR_API_KEY
  const gdrive = buildGDrive()
  if (gdrive !== undefined) ws.addMount('/gdrive', new GoogleDriveVFS(gdrive), MountMode.READ)
  const s3 = buildS3()
  if (s3 !== undefined) ws.addMount('/s3', new S3VFS(s3), MountMode.READ)

  console.log('Mounts:', ws.mounts().map((m) => m.prefix).join(', '))

  try {
    // 1. Plain RAM read+write — the simplest case.
    await ws.vfs.write('/ram/hello.txt', 'world')
    await py(
      ws,
      '1. RAM read+write via Python open()',
      `
with open('/ram/hello.txt') as f:
    print('read:', f.read())
with open('/ram/out.txt', 'w') as f:
    f.write('written from python')
print('wrote /ram/out.txt')
`,
    )
    console.log('host sees:', new TextDecoder().decode(await ws.vfs.read('/ram/out.txt')))

    // 2. Lazy-on-miss — host writes a new path AFTER preload; Python still sees it.
    await ws.shell('mkdir -p /ram/synth/today')
    await ws.vfs.write('/ram/synth/today/note.md', 'lazy demo')
    await py(
      ws,
      '2. Lazy-on-miss: a path the preload never walked',
      `
import os
print('listdir:', os.listdir('/ram/synth/today'))
print('read:', open('/ram/synth/today/note.md').read())
`,
    )

    // 3. Cloud reads (skip when creds missing).
    if (linearKey) {
      ws.registerCli('linear', LINEAR, { apiKey: linearKey })
      const teams = await ws.shell('linear team list --json > /ram/teams.json')
      if (teams.exitCode !== 0) throw new Error(teams.stderrText)
      await py(
        ws,
        '3. Read Linear CLI output via Python',
        `
import json
with open('/ram/teams.json') as f:
    teams = json.load(f)
if teams:
    print('team:', teams[0]['name'], teams[0]['key'])
`,
      )
    }
    if (gdrive !== undefined) {
      await py(
        ws,
        '4. Google Drive: read the first doc in the root',
        `
import os, json
docs = sorted(n for n in os.listdir('/gdrive') if n.endswith('.gdoc.json'))[:1]
if docs:
    data = json.load(open(f'/gdrive/{docs[0]}'))
    print('doc:', data.get('title') or list(data.keys())[:5])
`,
      )
    }
    if (s3 !== undefined) {
      await py(
        ws,
        '5. S3: list root, read first small object',
        `
import os
entries = sorted(os.listdir('/s3'))[:5]
print('entries:', entries)
for name in entries:
    p = f'/s3/{name}'
    if os.path.isfile(p):
        with open(p, 'rb') as f:
            data = f.read(120)
        print(f'{p}:', data[:60])
        break
`,
      )
    }

    // 6. PIL save — flagship: native lib writes to a mount.
    await py(
      ws,
      '6. PIL: save PNG to /ram, host reads bytes',
      `
from PIL import Image
img = Image.new('RGB', (4, 4), color='red')
img.save('/ram/icon.png')
print('saved /ram/icon.png')
`,
    )
    const png = await ws.vfs.read('/ram/icon.png')
    console.log(`host sees ${String(png.length)} bytes (PNG magic: ${[...png.slice(0, 4)].map((b) => b.toString(16)).join(' ')})`)

    if (linearKey) {
      await py(
        ws,
        '7. Summarize Linear team data in RAM',
        `
import json
with open('/ram/teams.json') as f:
    teams = json.load(f)
out = [{'name': team['name'], 'key': team['key']} for team in teams[:3]]
with open('/ram/summary.json', 'w') as f:
    json.dump(out, f, indent=2)
print(f'wrote {len(out)} teams to /ram/summary.json')
`,
      )
      console.log(
        'host sees:',
        new TextDecoder().decode(await ws.vfs.read('/ram/summary.json')).slice(0, 200),
      )
    }
  } finally {
    await ws.close()
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
