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

import type { PathSpec } from '@struktoai/mirage-core/types'
import { filesContaining as posixFilesContaining } from '@struktoai/mirage-core/core/posix/search'
import type { SSHAccessor } from '../../accessor/ssh.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.ssh.search')

/**
 * List candidates for `text`, including files with UTF-16 byte order marks.
 *
 * The caller verifies each match after decoding. If the server cannot
 * search every file or return NUL-delimited names, fall back to reads.
 */
export async function filesContaining(
  accessor: SSHAccessor,
  text: string,
  under: PathSpec[],
  ignoreCase: boolean,
): Promise<PathSpec[] | null> {
  try {
    return await posixFilesContaining(
      (command) => accessor.run(command),
      accessor.config.root ?? '/',
      text,
      under,
      ignoreCase,
    )
  } catch (error) {
    logger.debug?.(`ssh search left to the scan: ${String(error)}`)
    return null
  }
}
