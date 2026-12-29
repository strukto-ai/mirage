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

import { IOResult } from '../../../../../io/types.ts'
import { PathSpec } from '../../../../../types.ts'
import type { FlagValue } from '../../../../spec/types.ts'
import { relayWalkOf } from '../../../generic_bind/archive_io.ts'
import { dispatchedReadTree } from '../../../../../workspace/planner/walk.ts'
import { zipGeneric } from '../../zip_cmd.ts'
import { crossOpts, fileStreamOp, flatScopes, statOp } from '../utils.ts'
import type { CrossResult } from '../types.ts'
import type { DispatchFn } from '../../../../../runtime/types.ts'
import type { ByteSource } from '../../../../../io/types.ts'
import type { IdSource } from '../../../../../utils/ids.ts'
import { Files } from '../../../../../workspace/files.ts'
import { linkLocation, linkView, mountView, owedNames } from '../../../utils/links.ts'

/**
 * Run a zip whose archive and operands span mounts.
 *
 * Pure wiring: the shared generic plans on dispatch-relayed calls, so
 * each operand is walked on the mount that owns it and the archive lands
 * on its own. The scan still stops at a mount nested under an operand,
 * exactly as it does when the whole line is on one mount.
 */
export async function runZip(
  scopes: PathSpec[],
  flagKwargs: Record<string, FlagValue>,
  dispatch: DispatchFn,
  // The symlinks and mount boundaries the scan merges into each walk.
  vfs?: Files,
  // The directory a name -@ reads resolves against.
  cwd = '/',
  // What -@, -c and -z read.
  stdin: ByteSource | null = null,
  // The session's environment, whose TZ a member's DOS time is written in.
  env?: Record<string, string>,
  // The workspace's random source, which a new archive's temporary name is
  // drawn from.
  ids?: IdSource,
  // Told the files the command is about to read, in order.
  reads?: (files: readonly PathSpec[]) => void,
): Promise<CrossResult> {
  const links = linkView(vfs)
  const tree =
    vfs === undefined
      ? undefined
      : dispatchedReadTree(
          dispatch,
          mountView(vfs),
          links === undefined ? null : (virtual) => linkLocation(links, virtual),
          true,
        )
  const walk = relayWalkOf(
    dispatch,
    (dir: string) => owedNames(vfs, dir),
    'zip',
    tree,
    mountView(vfs),
  )
  try {
    const result = await zipGeneric(
      flatScopes(scopes),
      {
        ...crossOpts(flagKwargs),
        cwd: PathSpec.fromStrPath(cwd),
        stdin,
        vfs: vfs ?? new Files(dispatch, null, null, { logOps: false }).servedBy(null),
        ...(env !== undefined ? { env } : {}),
        ...(ids !== undefined ? { ids } : {}),
      },
      {
        stream: fileStreamOp(dispatch),
        stat: statOp(dispatch),
        walk,
        ...(reads !== undefined ? { reads } : {}),
      },
    )
    return result ?? [null, new IOResult()]
  } finally {
    await walk.reads.close()
  }
}
