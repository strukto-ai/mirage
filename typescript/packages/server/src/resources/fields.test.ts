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

import { secretStr } from '@struktoai/mirage-core/vfs/secrets'
import * as z from '@struktoai/mirage-core/zod'
import { CONFIG_SCHEMAS } from '@struktoai/mirage-node/vfs/registry'
import { describe, expect, it } from 'vitest'
import { typesOf } from './fields.ts'
import type { Field } from './types.ts'

async function fieldsOf(schema: z.ZodType): Promise<Field[]> {
  const load = () => Promise.resolve(schema)
  return (await typesOf('vfs', { vfsSchemas: { x: load } })).x ?? []
}

describe('typesOf', () => {
  it('lists a transformed setting as the type its schema takes', async () => {
    const trimmed = z.string().transform((value) => value.trim())
    const plain = { type: 'string', secret: false, required: false }
    const listed = await fieldsOf(
      z.object({
        host: trimmed.describe('Where it is.'),
        rootPath: trimmed.default('/'),
        keyPrefix: trimmed.optional(),
        port: trimmed.transform(Number).optional(),
        teams: z.array(trimmed).optional(),
        token: secretStr()
          .transform((value) => value.trim())
          .optional(),
      }),
    )
    expect(listed).toEqual([
      { ...plain, name: 'host', required: true, description: 'Where it is.' },
      { ...plain, name: 'root_path', default: '/' },
      { ...plain, name: 'key_prefix' },
      { ...plain, name: 'port' },
      { ...plain, name: 'teams', type: 'list' },
      { ...plain, name: 'token', secret: true },
    ])
  })

  it('lists a setting piped into a type as that type', async () => {
    const size = z.union([z.string(), z.number()]).transform(Number).pipe(z.number())
    const listed = await fieldsOf(
      z.object({
        maxMemory: size.default(16),
        app: z.preprocess((value) => value, z.object({ appId: z.number() })).optional(),
        host: z.preprocess(
          (value) => value,
          z.string().transform((value) => value.trim()),
        ),
      }),
    )
    expect(listed).toEqual([
      { name: 'max_memory', type: 'number', secret: false, required: false, default: 16 },
      { name: 'app.app_id', type: 'number', secret: false, required: true, group: 'app' },
      { name: 'host', type: 'string', secret: false, required: true },
    ])
  })

  // What a client does with the setting left out; none for a secret.
  it.each([
    ['box', 'root_folder_id', '0'],
    ['discord', 'base_url', 'https://discord.com/api/v10'],
    ['dropbox', 'root_path', '/'],
    ['minio', 'path_style', true],
    ['nextcloud', 'verify_ssl', true],
    ['notion', 'api_version', '2025-09-03'],
    ['r2', 'path_style', false],
    ['s3', 'path_style', false],
    ['sharepoint', 'site_filter', '*'],
    ['wandb', 'api_key', undefined],
  ])('shows the text and default of a %s %s', async (type, name, fallback) => {
    const listed = await typesOf('vfs', { vfsSchemas: CONFIG_SCHEMAS })
    const field = listed[type]?.find((f) => f.name === name)
    expect(field?.default).toBe(fallback)
    expect(field?.description).toBeTruthy()
  })

  it('leaves out what a config file cannot write', async () => {
    const listed = await fieldsOf(
      z.object({
        host: z.string(),
        headers: z.record(z.string(), z.string()).optional(),
        refresh: z.custom<() => string>((value) => typeof value === 'function').optional(),
        anything: z.transform((value) => value),
      }),
    )
    expect(listed.map((field) => field.name)).toEqual(['host'])
  })
})
