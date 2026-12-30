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

import { copyCases, checkCopyCase } from '../../../../../tests/fixtures/copy_strategies.ts'
import { it } from 'vitest'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../../test-utils.ts'

// Outputs from GNU coreutils 9.7 (debian:stable-slim) runCp as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_cp.py.
it.each(copyCases.refusals)('refuses %j for %s as GNU does', async (faults, ...row) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  await checkCopyCase(ws, row)
})

// A copy from another mount goes through transferFile. GNU's -f does not
// depend on the device: these are the outputs coreutils 9.7 gives an
// unprivileged user on one device, each refusal made there by a chmod and here
// by the mount. Mirrors test_cp_f_across_mounts_removes_a_refused_destination.
it.each(copyCases.cross_mount_refusals)(
  '-f across mounts answers %j for %s as GNU does',
  async (faults, ...row) => {
    const ws = new Workspace(
      { '/data': new FaultRAM(faults), '/data/m': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    await checkCopyCase(ws, row)
  },
)
