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

import type { MachineAccessor } from '../../../accessor/machine.ts'
import type { PathSpec } from '../../../types.ts'
import { checksum as posixChecksum } from '../../posix/fs/checksum.ts'
import { machinePath } from '../utils.ts'

/**
 * A file's digest, by the matching coreutils sum on its machine.
 *
 * @param accessor the mount's machines.
 * @param machine the machine's name.
 * @param path the file.
 * @param algorithm the hashlib name asked for.
 */
export function checksum(
  accessor: MachineAccessor,
  machine: string,
  path: PathSpec,
  algorithm: string,
): Promise<string | null> {
  return posixChecksum(accessor.runner(machine), machinePath(accessor, path), algorithm)
}
