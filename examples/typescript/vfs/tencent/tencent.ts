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
import {
  MountMode,
  TencentVFS,
  Workspace,
  TencentConfig,
} from '@struktoai/mirage-node'

const __HERE = fileURLToPath(new URL('.', import.meta.url))
dotenv.config({ path: resolve(__HERE, '../../../../.env.development') })

function configFromEnv(): TencentConfig {
  const bucket = process.env.COS_BUCKET
  const region = process.env.COS_REGION
  const accessKeyId = process.env.COS_SECRET_ID
  const secretAccessKey = process.env.COS_SECRET_KEY
  if (bucket === undefined || region === undefined || accessKeyId === undefined || secretAccessKey === undefined) {
    throw new Error('COS_BUCKET, COS_REGION, COS_SECRET_ID, COS_SECRET_KEY must be set (e.g. in .env.development)')
  }
  return { bucket, region, accessKeyId, secretAccessKey }
}

async function main(): Promise<void> {
  const config = configFromEnv()
  const ws = new Workspace({ '/cos/': new TencentVFS(config) }, { mode: MountMode.READ })
  try {
    console.log(`=== Tencent COS at ${TencentConfig.resolvedEndpoint(config)} ===`)

    let r = await ws.shell('ls /cos/')
    console.log('ls /cos/:\n' + r.stdoutText)

    r = await ws.shell("find /cos/ -name '*.json' | head -n 5")
    console.log('find *.json:\n' + r.stdoutText)
  } finally {
    await ws.close()
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
