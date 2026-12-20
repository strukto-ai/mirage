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

import { rawPathOf } from '@struktoai/mirage-core/utils/key_prefix'
import { chunks } from '@struktoai/mirage-core/io/cooperative'
import type { ByteSource } from '@struktoai/mirage-core/io/types'
import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import type { SSHAccessor } from '../../../accessor/ssh.ts'
import { joinRoot } from '@struktoai/mirage-core/core/posix/utils'
import { openForWrite, sftpCall } from '../utils.ts'

export async function append(
  accessor: SSHAccessor,
  p: PathSpec,
  data: ByteSource,
  signal?: AbortSignal,
): Promise<void> {
  const timer = startOp()
  const sftp = await accessor.sftp()
  const virtual = rawPathOf(p)
  const remote = joinRoot(accessor.config.root ?? '/', virtual)
  const handle = await openForWrite(sftp, remote, p, 'a')
  let size = 0
  try {
    for await (const chunk of chunks(data, signal)) {
      await sftpCall((done) => {
        sftp.write(handle, Buffer.from(chunk), 0, chunk.byteLength, 0, done)
      })
      size += chunk.length
    }
  } finally {
    await sftpCall((done) => {
      sftp.close(handle, done)
    })
  }
  record('append', p.virtual, VFSName.SSH, size, timer)
}
