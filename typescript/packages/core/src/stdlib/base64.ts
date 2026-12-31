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

export function encodeBase64(bytes: Uint8Array): string {
  let s = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(s)
}

export function decodeBase64(str: string): Uint8Array {
  const s = atob(str)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/** Base64 in the URL-safe alphabet, without the padding a URL does not need. */
export function urlsafeEncode(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Base64 in lines of 76, as `base64.encodebytes` writes a mail's part, with the line ends SMTP sends. */
export function encodebytes(bytes: Uint8Array): string {
  return (encodeBase64(bytes).match(/.{1,76}/gu) ?? []).join('\r\n')
}

const BASE85 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'

/** Bytes in the base 85 `base64.b85encode` and git write, the last four padded. */
export function b85encode(data: Uint8Array): string {
  let out = ''
  for (let at = 0; at < data.length; at += 4) {
    let word = 0
    for (let i = 0; i < 4; i++) word = word * 256 + (data[at + i] ?? 0)
    let group = ''
    for (let i = 0; i < 5; i++) {
      group = BASE85.charAt(word % 85) + group
      word = Math.floor(word / 85)
    }
    out += group
  }
  return out
}
