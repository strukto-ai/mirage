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

import { followedTarget } from '../../../builtin/utils/paths.ts'
import { render } from './format.ts'
import type { Context } from '../../../config.ts'
import { googleGetStream, type TokenManager } from '../../../../core/google/client.ts'
import { classify } from '../../../../errors/classify.ts'
import { posixErrno, posixPhrase } from '../../../../errors/posix.ts'
import { type CommandOutput, IOResult, materialize } from '../../../../io/types.ts'
import { PathSpec } from '../../../../types.ts'
import { readerOf } from '../../../../workspace/files.ts'

const ENC = new TextEncoder()
const EXTENSIONS: readonly [string, string][] = [
  ['pdf', 'pdf'],
  ['png', 'png'],
  ['jpeg', 'jpg'],
  ['jpg', 'jpg'],
  ['gif', 'gif'],
  ['csv', 'csv'],
  ['zip', 'zip'],
  ['xml', 'xml'],
  ['html', 'html'],
  ['plain', 'txt'],
  ['octet-stream', 'bin'],
  ['spreadsheet', 'xlsx'],
  ['xlsx', 'xlsx'],
  ['document', 'docx'],
  ['docx', 'docx'],
  ['presentation', 'pptx'],
  ['pptx', 'pptx'],
  ['script', 'json'],
]

function extension(mime: string): string {
  return EXTENSIONS.find(([part]) => mime.includes(part))?.[1] ?? 'bin'
}

export function validationError(message: string): CommandOutput {
  return [
    render({ error: { code: 400, message, reason: 'validationError' } }),
    new IOResult({ exitCode: 3, stderr: ENC.encode(`error[validation]: ${message}\n`) }),
  ]
}

/** Keep the original spelling and its checked destination together. */
export function outputPath(
  ctx: Context,
  output: string | undefined,
): readonly [PathSpec, string] | undefined {
  if (output === undefined) return undefined
  if (/\p{Cc}/u.test(output)) throw new Error('--output contains invalid control characters')
  const path = PathSpec.fromStrPath(output, undefined, ctx.cwd)
  if (ctx.vfs === undefined) return [path, path.virtual]
  const reader = readerOf(ctx.vfs)
  const follow = reader.follow.bind(reader)
  const cwd = followedTarget(ctx.cwd, follow)
  const resolved = followedTarget(path, follow)
  if (resolved !== cwd && !resolved.startsWith(cwd === '/' ? '/' : cwd + '/'))
    throw new Error(
      `--output '${output}' resolves to '${resolved}' which is outside the current directory`,
    )
  return [path, resolved]
}

/** Save a non-JSON response in the calling session's filesystem. */
export async function download(
  ctx: Context,
  tm: TokenManager,
  url: string,
  output: ReturnType<typeof outputPath>,
  fmt: string,
): Promise<CommandOutput> {
  if (ctx.vfs === undefined) throw new Error('gws download needs a workspace')
  // An automatic name is known only after the response. Pin its directory now.
  const reader = readerOf(ctx.vfs)
  const [path, resolved] = output ?? [
    undefined,
    followedTarget(ctx.cwd, reader.follow.bind(reader)),
  ]
  let mime = ''
  const source = googleGetStream(tm, url, (headers) => {
    mime = headers['content-type'] ?? ''
  })
  try {
    const first = await source.next()
    let size = 0
    async function* counted(): AsyncGenerator<Uint8Array, void> {
      if (!first.done) {
        size += first.value.length
        yield first.value
      }
      for await (const chunk of source) {
        size += chunk.length
        yield chunk
      }
    }
    if (!mime || mime.includes('application/json') || mime.includes('text/json')) {
      const raw = await materialize(counted())
      if (raw.length === 0) return [null, new IOResult()]
      const text = new TextDecoder().decode(raw)
      try {
        return [render(JSON.parse(text), fmt), new IOResult()]
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
        return [ENC.encode(text + '\n'), new IOResult()]
      }
    }
    const name = path === undefined ? `download.${extension(mime)}` : resolved
    const target = path ?? PathSpec.fromStrPath(name, undefined, ctx.cwd)
    const expected = path === undefined ? PathSpec.fromStrPath(resolved).child(name) : resolved
    try {
      await ctx.vfs.dispatch('write', target, [counted()], { expected_target: expected })
    } catch (err) {
      const condition = classify(err)
      if (condition === null) throw err
      const message = `Failed to create output file: ${posixPhrase(condition)} (os error ${String(posixErrno(condition))})`
      const error = { code: 500, message, reason: 'internalError' }
      return [
        render({ error }),
        new IOResult({ exitCode: 5, stderr: ENC.encode('error: Failed to create output file\n') }),
      ]
    }
    return [
      render({ bytes: size, mimeType: mime, saved_file: name, status: 'success' }, fmt),
      new IOResult(),
    ]
  } finally {
    await source.return()
  }
}
