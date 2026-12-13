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

import { onMount } from '../../test-utils.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { materialize } from '../../io/types.ts'
import { PathSpec } from '../../types.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { SlackWorkspace } from '../../../tests/core/slack/workspace.ts'
import { SlackVFS } from './slack.ts'
import { generic } from '../../commands/builtin/generic_bind/factory.ts'

const SLACK_REALPATH = [generic('realpath')]

const DEC = new TextDecoder()

let origin = ''
let workspace: SlackWorkspace

beforeAll(async () => {
  origin = await serve('slack')
})

beforeEach(async () => {
  workspace = new SlackWorkspace(origin)
  await workspace.reset()
})

afterEach(async () => {
  await workspace.close()
})

async function runRealpath(
  paths: PathSpec[],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<string> {
  const cmd = SLACK_REALPATH[0]
  if (cmd === undefined) throw new Error('realpath not registered')
  const vfs = new SlackVFS({ accessor: workspace.accessor() })
  const result = await onMount(
    vfs,
    (files) =>
      cmd.fn(vfs.accessor, paths, [], {
        stdin: null,
        flags,
        vfs: files,
        cwd: PathSpec.fromStrPath('/'),
      }),
    '/mnt/slack',
  )
  if (result === null) return ''
  const [out] = result
  if (out === null) return ''
  const buf = out instanceof Uint8Array ? out : await materialize(out as AsyncIterable<Uint8Array>)
  return DEC.decode(buf)
}

describe('slack realpath', () => {
  it('normalizes redundant separators and dots', async () => {
    const out = await runRealpath([
      new PathSpec({
        virtual: '/mnt/slack/./channels//general__C1',
        directory: '/mnt/slack/./channels//general__C1',
        resolved: false,
        vfsPath: mountKey('/mnt/slack/./channels//general__C1', '/mnt/slack'),
      }),
    ])
    expect(out).toBe('/mnt/slack/channels/general__C1\n')
  })
})
