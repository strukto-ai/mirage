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

const PKCS1 = 'RSA PRIVATE KEY'
// AlgorithmIdentifier { rsaEncryption (1.2.840.113549.1.1.1), NULL }.
const RSA_ALGORITHM = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]

/** A DER length: short form under 128, long form above. */
function derLength(length: number): number[] {
  if (length < 0x80) return [length]
  const bytes: number[] = []
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256)
  return [0x80 | bytes.length, ...bytes]
}

/** A DER element: its tag, its length, then its content. */
function derElement(tag: number, content: ArrayLike<number>): number[] {
  return [tag, ...derLength(content.length), ...Array.from(content)]
}

/**
 * An RSA private key in PKCS#8's DER form, the only one WebCrypto imports.
 *
 * GitHub downloads App keys as PKCS#1 (`BEGIN RSA PRIVATE KEY`), which is
 * wrapped here: a PKCS#8 PrivateKeyInfo is version 0, the RSA algorithm, and
 * the PKCS#1 key as an octet string.
 *
 * Args:
 *   pem (string): the key as configured. A key kept on one line, as an env var
 *     or a dotenv entry holds it, spells its newlines `\\n`.
 */
export function pkcs8Key(pem: string): Uint8Array<ArrayBuffer> {
  const text = pem.replace(/\\n/g, '\n')
  const [, label = '', body = ''] =
    /-----BEGIN ([A-Z ]+)-----([^-]+)-----END \1-----/.exec(text) ?? []
  if (body === '') throw new Error('the private key is not in PEM format')
  const der = Uint8Array.from(atob(body.replace(/\s+/g, '')), (char) => char.charCodeAt(0))
  if (label !== PKCS1) return der
  return Uint8Array.from(
    derElement(0x30, [...derElement(0x02, [0x00]), ...RSA_ALGORITHM, ...derElement(0x04, der)]),
  )
}
