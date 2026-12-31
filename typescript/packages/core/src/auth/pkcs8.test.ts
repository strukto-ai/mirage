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

import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { pkcs8Key } from './pkcs8.ts'

// GitHub's download format, PKCS#1.
const { privateKey: PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const NODE = createPrivateKey(PEM)
const DER = new Uint8Array(NODE.export({ type: 'pkcs8', format: 'der' }))

describe('pkcs8Key', () => {
  it('wraps a PKCS#1 key as node does', () => {
    expect(pkcs8Key(PEM)).toEqual(DER)
  })

  it('reads escaped newlines, and a PKCS#8 key as it is', () => {
    expect(pkcs8Key(PEM.replace(/\n/g, '\\n'))).toEqual(DER)
    expect(pkcs8Key(NODE.export({ type: 'pkcs8', format: 'pem' }) as string)).toEqual(DER)
  })

  it.each(['key', '', '-----BEGIN RSA PRIVATE KEY-----\nAAAA'])('refuses %j', (text) => {
    expect(() => pkcs8Key(text)).toThrow('the private key is not in PEM format')
  })
})
