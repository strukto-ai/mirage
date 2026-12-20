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

import { modeType } from '@struktoai/mirage-core/utils/stat_view'
import { rawPathOf } from '@struktoai/mirage-core/utils/key_prefix'
import { FileType, type PathSpec } from '@struktoai/mirage-core/types'
import { eisdir, enoent } from '@struktoai/mirage-core/errors/fs'
import type { SSHAccessor } from '../../../accessor/ssh.ts'
import { joinRoot } from '@struktoai/mirage-core/core/posix/utils'
import { isFailure, isNoSuchFile, sftpCall } from '../utils.ts'

export async function unlink(accessor: SSHAccessor, p: PathSpec): Promise<void> {
  const sftp = await accessor.sftp()
  const virtual = rawPathOf(p)
  const remote = joinRoot(accessor.config.root ?? '/', virtual)
  try {
    await sftpCall((done) => {
      sftp.unlink(remote, done)
    })
  } catch (err) {
    if (isNoSuchFile(err)) throw enoent(p)
    // OpenSSH answers a directory with SFTP 3's one generic refusal;
    // Linux's unlink(2) says EISDIR.
    if (isFailure(err)) {
      const isDir = await new Promise<boolean>((resolveFn) => {
        sftp.stat(remote, (statErr, attrs) => {
          resolveFn(statErr ? false : modeType(attrs.mode) === FileType.DIRECTORY)
        })
      })
      if (isDir) throw eisdir(p)
    }
    throw err
  }
}
