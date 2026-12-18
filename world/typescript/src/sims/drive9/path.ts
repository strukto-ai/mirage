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

import type { Headers } from '../../engine/index.ts'

export class Drive9Error extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function canonicalize(raw: string, isDir: boolean): string {
  const segments = raw.split('/').filter(Boolean)
  const invalidByte = Array.from(raw).some((char) => {
    const code = char.charCodeAt(0)
    return code < 32 && char !== '\n' && char !== '\t' && char !== '\r'
  })
  if (invalidByte || raw.includes('\\') || segments.some((part) => part === '.' || part === '..')) {
    throw new Drive9Error(400, 'invalid path')
  }
  const path = ('/' + segments.join('/')).normalize('NFC')
  return isDir && path !== '/' ? path + '/' : path
}

export function header(headers: Headers, name: string): string | undefined {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

export function decodeSourceHeader(headers: Headers, name: string): string {
  const source = header(headers, name)
  if (!source) throw new Drive9Error(400, 'missing ' + name + ' header')
  const encoding = header(headers, 'X-Dat9-Path-Encoding')
  if (!encoding) return source
  if (encoding !== 'base64url') throw new Drive9Error(400, 'invalid path encoding')

  const bytes = Buffer.from(source, 'base64url')
  const unpadded = bytes.toString('base64url')
  const padded = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, '=')
  if (source !== unpadded && source !== padded) throw new Drive9Error(400, 'invalid base64url path')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause
    throw new Drive9Error(400, 'invalid UTF-8 path')
  }
}

export function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/', path.length - (path.endsWith('/') ? 2 : 1)) + 1)
}

export function basename(path: string): string {
  return path.slice(parentPath(path).length, path.endsWith('/') ? -1 : undefined)
}
