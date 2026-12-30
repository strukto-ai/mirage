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
import type { SharePointClient } from '../client.ts'

import type { PathSpec } from '../../../types.ts'
import { enoent } from '../../../errors/fs.ts'
import { graphDelete } from '../../msgraph/client.ts'
import { driveLoc, resolveItem } from '../resolve.ts'
import { GraphError } from '../../msgraph/errors.ts'

export async function unlink(client: SharePointClient, path: PathSpec): Promise<void> {
  const resolved = await resolveItem(client, path)
  await checkItem(client.config, driveLoc(client.config, resolved, path.vfsPath), path.virtual)
  try {
    await graphDelete(client.config, driveLoc(client.config, resolved, path.vfsPath).item())
  } catch (error) {
    if (error instanceof GraphError && error.status === 404) throw enoent(path)
    throw error
  }
}
