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

import { checkItem } from '../../msgraph/paths.ts'
import type { SharePointAccessor } from '../../../accessor/sharepoint.ts'

import type { PathSpec } from '../../../types.ts'
import { graphDelete } from '../../msgraph/client.ts'
import { driveLoc, resolve } from '../resolve.ts'

export async function rmR(accessor: SharePointAccessor, path: PathSpec): Promise<void> {
  if (path.vfsPath === '') return
  const resolved = await resolve(accessor, path)
  if (resolved.driveId === null || resolved.itemPath === null) return
  await checkItem(accessor.config, driveLoc(accessor.config, resolved, path.vfsPath), path.virtual)
  await graphDelete(accessor.config, driveLoc(accessor.config, resolved, path.vfsPath).item())
}
