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

import { PathSpec } from '../../../../../types.ts'
import { IOResult } from '../../../../../io/types.ts'
import { Files } from '../../../../../workspace/files.ts'
import { unzipGeneric } from '../../unzip.ts'
import { crossOpts, fileStreamOp, flatScopes } from '../utils.ts'
import type { CrossResult } from '../types.ts'
import type { DispatchFn } from '../../../../../runtime/types.ts'
import type { FlagValue } from '../../../../spec/types.ts'

/**
 * Run an unzip whose archive and -d destination span mounts.
 *
 * Pure wiring: the archive is read from its mount and every extracted path
 * lands on whichever mount owns it. `cwd` is the session's working
 * directory, which a name unzip tries beside its archive (`a.zip` for `a`)
 * resolves against; `env` the session's environment, whose TZ a DOS time is
 * read in.
 */
export async function runUnzip(
  scopes: PathSpec[],
  textArgs: string[],
  flagKwargs: Record<string, FlagValue>,
  dispatch: DispatchFn,
  cwd: string,
  env?: Record<string, string>,
): Promise<CrossResult> {
  const vfs = new Files(dispatch, null, null, { logOps: false }).servedBy(null)
  const result = await unzipGeneric(
    flatScopes(scopes),
    textArgs,
    {
      ...crossOpts(flagKwargs),
      cwd: PathSpec.fromStrPath(cwd),
      vfs,
      ...(env !== undefined ? { env } : {}),
    },
    fileStreamOp(dispatch),
  )
  return result ?? [null, new IOResult()]
}
