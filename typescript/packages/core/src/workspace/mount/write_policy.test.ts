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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { S3StorageClient } from '../../core/s3/client.ts'
import type { ConditionSupport } from '../../cache/types.ts'
import { CONDITION_SUPPORT as BOX_SUPPORT } from '../../core/box/constants.ts'
import { CONDITION_SUPPORT as DROPBOX_SUPPORT } from '../../core/dropbox/constants.ts'
import {
  AWS,
  CUSTOM,
  CUSTOM_CONDITION_SUPPORT,
  R2,
  CONDITION_SUPPORT as S3_SUPPORT,
} from '../../core/s3/constants.ts'
import { MountMode, WritePolicy } from '../../types.ts'
import type { VFS } from '../../vfs/base.ts'
import type { S3Config } from '../../vfs/s3/config.ts'
import { S3VFS } from '../../vfs/s3/s3.ts'
import { checkWriteCapability, coerceWritePolicy, writeConditions } from './write_policy.ts'

const FIXTURES = new URL('../../../../../../integ/fixtures/write/', import.meta.url)

interface ConditionsFixture {
  vfs: Record<string, string[]>
  's3+endpoint': string[]
}

interface VerdictCase {
  name: string
  vfs: string
  policy: string
  mode: string
  caches: boolean
  expect: string | null
}

const CONDITIONS = JSON.parse(
  readFileSync(new URL('conditions.json', FIXTURES), 'utf-8'),
) as ConditionsFixture
const VERDICTS = (
  JSON.parse(readFileSync(new URL('verdicts.json', FIXTURES), 'utf-8')) as {
    cases: VerdictCase[]
  }
).cases

function stub(name: string, config?: S3Config): VFS {
  // An S3 config makes it an S3 mount, whose endpoint and client are its own.
  const fields = {
    name,
    cachesReads: true,
    ...(config === undefined
      ? {
          conditionSupport:
            name === 'box'
              ? BOX_SUPPORT
              : name === 'dropbox'
                ? DROPBOX_SUPPORT
                : name === 'minio'
                  ? CUSTOM_CONDITION_SUPPORT
                  : (CONDITIONS.vfs[name]?.length ?? 0) > 0
                    ? S3_SUPPORT
                    : {},
        }
      : {}),
    ...(config !== undefined ? { client: new S3StorageClient(config) } : {}),
  }
  const proto = config !== undefined ? S3VFS.prototype : Object.prototype
  return Object.assign(Object.create(proto) as object, fields) as unknown as VFS
}

describe('coerceWritePolicy', () => {
  it.each([
    [undefined, WritePolicy.UNCONDITIONAL],
    [null, WritePolicy.UNCONDITIONAL],
    ['', WritePolicy.UNCONDITIONAL],
    ['conditional', WritePolicy.CONDITIONAL],
    ['CONDITIONAL', WritePolicy.CONDITIONAL],
    ['staged', WritePolicy.STAGED],
  ] as const)('coerces %s', (value, expected) => {
    expect(coerceWritePolicy(value)).toBe(expected)
  })

  it('names the choices for an unknown policy', () => {
    expect(() => coerceWritePolicy('banana')).toThrow(
      "unknown write policy 'banana'; expected one of: unconditional, conditional, staged",
    )
  })
})

describe('writeConditions', () => {
  it.each([
    ['none declared', undefined, 's3', AWS],
    ['regional', 'https://s3.us-west-2.amazonaws.com', 's3', AWS],
    ['china', 'https://s3.cn-north-1.amazonaws.com.cn', 's3', AWS],
    ['R2', 'https://account.r2.cloudflarestorage.com', 'r2', R2],
    ['R2 in the EU', 'https://account.eu.r2.cloudflarestorage.com', 'r2', R2],
    ['lookalike', 'https://r2.cloudflarestorage.com.test', 's3+endpoint', CUSTOM],
    ['custom', 'http://127.0.0.1:9000', 's3+endpoint', CUSTOM],
  ] as const)(
    'judges an s3 mount on its declared endpoint: %s',
    (_name, endpoint, row, provider) => {
      const config = { bucket: 'b', ...(endpoint !== undefined ? { endpoint } : {}) }
      const vfs = stub('s3', config) as S3VFS
      const want = row === 's3+endpoint' ? CONDITIONS[row] : (CONDITIONS.vfs[row] ?? [])
      expect([...writeConditions(vfs)].sort()).toEqual([...want].sort())
      expect(vfs.client.provider).toBe(provider)
      expect(vfs.resolvedEndpoint).toBe(endpoint)
    },
  )

  it('gives a presigned-URL config no condition', () => {
    // The browser's fetch client would drop a condition on the way out.
    const presigned = stub('s3', { bucket: 'b', presignedUrlProvider: () => Promise.resolve('u') })
    expect(writeConditions(presigned).length).toBe(0)
    expect(() => {
      checkWriteCapability('/x/', presigned, WritePolicy.CONDITIONAL, MountMode.WRITE, true)
    }).toThrow(
      "mount '/x/': write: conditional cannot be sent through a presigned-URL client, which carries no condition",
    )
  })
})

describe('checkWriteCapability', () => {
  it('refuses a conditional mount with only create-only support', () => {
    const vfs = Object.assign(stub('s3'), {
      conditionSupport: { put: ['absent'] } satisfies ConditionSupport,
    })
    expect(writeConditions(vfs)).toEqual([])
    expect(() => {
      checkWriteCapability('/x/', vfs, WritePolicy.CONDITIONAL, MountMode.WRITE, true)
    }).toThrow(
      "mount '/x/': write: conditional needs a backend that refuses a stale write; s3 does not",
    )
  })

  it.each(VERDICTS.map((c) => [c.name, c] as const))('matches the shared fixture: %s', (_n, c) => {
    const vfs = stub(c.vfs)
    const run = () => {
      checkWriteCapability('/x/', vfs, coerceWritePolicy(c.policy), c.mode as MountMode, c.caches)
    }
    if (c.expect === null) {
      run()
      return
    }
    // Exact, as python compares: a message with anything more is a drift.
    expect(run).toThrow(new RegExp(`^${c.expect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
  })
})
