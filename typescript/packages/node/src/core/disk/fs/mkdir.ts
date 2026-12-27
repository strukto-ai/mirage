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

import type { DiskState } from '../client.ts'
import { mkdir as fsMkdir, stat as fsStat } from 'node:fs/promises'
import { dirname } from 'node:path'

import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { norm } from '@struktoai/mirage-core/utils/path'
import { mkdirComponentError } from './dest.ts'
import { diskError, diskWalkError } from '../errors.ts'
import { resolveInside } from '../utils.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.disk.fs.mkdir')

/**
 * Make a directory and each one missing above it, content with one that is
 * there already, as Python's `os.makedirs` is. Not Node's own recursive
 * mkdir, which hides a reason it has no case for (a read-only file system)
 * behind the ENOENT of a stat of its own.
 *
 * @param host - the directory.
 * @param parents - whether one missing above it is made first.
 */
async function makeDirs(host: string, parents = true): Promise<void> {
  try {
    await fsMkdir(host)
  } catch (err) {
    if (parents && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      await makeDirs(dirname(host))
      await makeDirs(host, false)
      return
    }
    // Asked whatever the reason: a system may give another before EEXIST.
    const found = await fsStat(host).catch((unseen: unknown) => {
      logger.debug?.(`mkdir: no stat for ${host}: ${String(unseen)}`)
      return null
    })
    if (found?.isDirectory() !== true) throw err
  }
}

export async function mkdir(client: DiskState, path: PathSpec, parents = false): Promise<void> {
  const root = client.root
  const full = await resolveInside(root, path)
  const timer = startOp()
  if (parents) {
    try {
      await makeDirs(full)
    } catch (err) {
      // The kernel names the whole path for ENOTDIR; GNU names the component
      // it tripped on, so the chain is walked only now that it is known to be
      // broken. Any other failure names the parent it could not make, which
      // GNU quotes too (`cannot create directory 'd/e'`).
      const named =
        (err as NodeJS.ErrnoException).code === 'ENOTDIR'
          ? await mkdirComponentError(root, path, norm(path.mountPath))
          : null
      throw named ?? diskWalkError(err, full, path)
    } finally {
      // Also when it threw: the chain may have made its first directories
      // before a later one failed.
      record('mkdir', path.virtual, VFSName.DISK, 0, timer)
    }
    return
  }
  // An existing target is EEXIST, not success: only -p is idempotent (GNU).
  // Every internal caller that mirrors a tree through this op (cp -r) probes
  // with isDirectory first, so it never reaches this path for a directory it
  // meant to reuse.
  try {
    await fsMkdir(full)
  } catch (err) {
    throw diskError(err, path)
  }
  record('mkdir', path.virtual, VFSName.DISK, 0, timer)
}
