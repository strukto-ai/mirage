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

import * as z from 'zod'
import { MsGraphConfig, optionalText, resolveMsGraphConfig } from '../msgraph/config.ts'
import { stripSlash } from '../../utils/slash.ts'
import { BackendClient } from '../api/base.ts'

export interface SharePointConfig extends MsGraphConfig {
  siteFilter?: string
  site?: string
  drive?: string
  keyPrefix?: string
}

export const SharePointConfig = z.object({
  ...MsGraphConfig.shape,
  siteFilter: z.string().optional().meta({
    description:
      "Search term passed to Graph's `/sites?search=` to choose which sites the mount lists.",
    default: '*',
  }),
  site: z
    .string()
    .optional()
    .describe(
      'Site, by display name or internal name, that scopes the mount to one document library together with `drive`. With either unset the mount lists every site as `/<site>/<library>/...`.',
    ),
  drive: z
    .string()
    .optional()
    .describe(
      'Document library in `site` that the mount uses as its root; takes effect only with `site` set.',
    ),
  keyPrefix: z
    .string()
    .refine((value) => !value.split('/').includes('..'), "keyPrefix must not contain '..' segments")
    .optional()
    .describe(
      'Folder path inside the scoped library that the mount uses as its root; takes effect only with `site` and `drive` set. `..` segments are rejected.',
    ),
})

export function resolveSharePointConfig(config: SharePointConfig) {
  const graph = resolveMsGraphConfig(config)
  const keyPrefix = stripSlash(config.keyPrefix ?? '')
  if (keyPrefix.split('/').includes('..'))
    throw new Error("keyPrefix must not contain '..' segments")
  return {
    ...graph,
    siteFilter: optionalText(config.siteFilter),
    site: optionalText(config.site),
    drive: optionalText(config.drive),
    keyPrefix,
  }
}

export class SharePointClient extends BackendClient {
  readonly config: ReturnType<typeof resolveSharePointConfig>
  // Name -> id lookups for the two namespace levels above a drive item, so
  // resolving a path does not call /sites and /drives on every op. They live
  // on the client, not the module: one client is one mount is one
  // tenant, and a site name is only unique within a tenant. A drive name is
  // only unique within its site, so its key carries the site id. Entries
  // live until the mount drops its caches (forget).
  siteCache = new Map<string, string>()
  driveCache = new Map<string, string>()

  constructor(config: SharePointConfig) {
    super()
    this.config = resolveSharePointConfig(config)
  }

  /** Drop the site and drive ids with the mount's caches. */
  override forget(): void {
    super.forget?.()
    this.siteCache = new Map()
    this.driveCache = new Map()
  }
}
