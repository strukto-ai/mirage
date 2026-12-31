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

import { Boundary } from '../../policy/boundary.ts'
import { MountMode } from '../../types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { type DispatcherView } from './call.ts'

/**
 * The policy boundary for an op on a path `mount` owns: the mount's prefix
 * and mode, or for a path above every mount an empty prefix and full write,
 * governed by `/` (`MountModePolicy`). Mirrors Python's `boundary_for`.
 *
 * Args:
 *   namespace (Namespace): the mount table, whose registry holds the policies
 *     and the decisions.
 *   mount (MountEntry | null): the mount owning the path, null when none does.
 *   view (DispatcherView): who makes the op.
 */
export function boundaryFor(
  namespace: Namespace,
  mount: MountEntry | null,
  view: DispatcherView,
): Boundary {
  return new Boundary(
    namespace.registry.policies,
    mount?.prefix ?? '',
    mount?.mode ?? MountMode.WRITE,
    view.sessionId(),
    namespace.registry.decisions,
    view.access,
    view.caller ?? undefined,
    mount?.vfs.callMachine() ?? undefined,
  )
}
