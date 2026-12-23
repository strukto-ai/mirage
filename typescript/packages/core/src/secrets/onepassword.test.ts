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

import { afterEach, describe, expect, it } from 'vitest'

import { SecretsError } from './errors.ts'
import { OnePasswordConfig } from './config.ts'
import {
  TOKEN_VAR,
  fieldsFromItem,
  findItemId,
  findVaultId,
  parseOpRef,
  readOnepassword,
  serviceAccountToken,
  type OnePasswordClient,
  type OnePasswordItem,
} from './onepassword.ts'

// The SDK's reads themselves are node's tests (packages/node), through
// its install; these cover what any runtime's client goes through.

const client: OnePasswordClient = {
  secrets: { resolve: (ref) => Promise.resolve(`resolved ${ref}`) },
  vaults: { list: () => Promise.resolve([{ id: 'v1', title: 'Engineering' }]) },
  items: {
    list: () => Promise.resolve([{ id: 'i1', title: 'Slack' }]),
    get: () => Promise.resolve({ fields: [{ title: 'credential', value: 'xoxb' }], notes: '' }),
  },
}

function item(fields: OnePasswordItem['fields'], notes = ''): OnePasswordItem {
  return { fields, notes }
}

describe('parseOpRef', () => {
  it.each<[string, [string, string, string]]>([
    ['op://mirage/SLACK_BOT_TOKEN', ['mirage', 'SLACK_BOT_TOKEN', '']],
    ['op://mirage/tok/credential', ['mirage', 'tok', 'credential']],
    ['op://mirage/aws/keys/access_key_id', ['mirage', 'aws', 'access_key_id']],
  ])('%s splits to %j', (ref, [vault, item, field]) => {
    expect(parseOpRef(ref)).toEqual({ vault, item, field })
  })

  it.each<[string, RegExp]>([
    ['', /needs a ref/],
    ['mirage/tok', /op:\/\/ url/],
    ['op://mirage', /a vault and an item/],
    ['op://mirage/', /a vault and an item/],
    ['op:///tok', /a vault and an item/],
  ])('refuses %s', (ref, message) => {
    expect(() => parseOpRef(ref)).toThrow(SecretsError)
    expect(() => parseOpRef(ref)).toThrow(message)
  })
})

describe('fieldsFromItem', () => {
  it('keys every labelled field by its label', () => {
    expect(
      fieldsFromItem(
        item([
          { title: 'username', value: 'u' },
          { title: 'credential', value: 'shh' },
        ]),
      ),
    ).toEqual({ username: 'u', credential: 'shh' })
  })

  it('folds the note in as notesPlain', () => {
    expect(fieldsFromItem(item([{ title: 'credential', value: 'shh' }], 'hi'))).toEqual({
      credential: 'shh',
      notesPlain: 'hi',
    })
  })

  it('skips an unlabelled field', () => {
    expect(
      fieldsFromItem(
        item([
          { title: '', value: 'x' },
          { title: 'credential', value: 'shh' },
        ]),
      ),
    ).toEqual({ credential: 'shh' })
  })

  it('keeps a __proto__ field as an own property', () => {
    // Keyed assignment would run the prototype setter and leave no own
    // property, so a `key: __proto__` would report the field missing;
    // python's dict keeps the label like any other.
    const fields = fieldsFromItem(item([{ title: '__proto__', value: 'shh' }]))
    expect(Object.hasOwn(fields, '__proto__')).toBe(true)
    expect(fields.__proto__).toBe('shh')
  })

  it('keeps a notesPlain field over the note', () => {
    expect(
      fieldsFromItem(item([{ title: 'notesPlain', value: 'from-field' }], 'from-note')),
    ).toEqual({ notesPlain: 'from-field' })
  })
})

describe('findVaultId and findItemId', () => {
  it('report the name they could not match', async () => {
    await expect(findVaultId(client, 'gone')).rejects.toThrow(/vault 'gone' not found/)
    await expect(findItemId(client, 'v1', 'gone')).rejects.toThrow(/item 'gone' not found/)
  })
})

describe('readOnepassword', () => {
  it('resolves a field ref as itself, and an item ref as its fields', async () => {
    const connect = () => Promise.resolve(client)
    await expect(readOnepassword('op://Engineering/Slack/credential', connect)).resolves.toEqual({
      fields: { credential: 'resolved op://Engineering/Slack/credential' },
    })
    await expect(readOnepassword('op://Engineering/Slack', connect)).resolves.toEqual({
      fields: { credential: 'xoxb' },
    })
  })

  it('checks the ref before it connects', async () => {
    let connected = false
    const connect = () => {
      connected = true
      return Promise.resolve(client)
    }
    await expect(readOnepassword('Engineering/Slack', connect)).rejects.toThrow(SecretsError)
    expect(connected).toBe(false)
  })
})

describe('serviceAccountToken', () => {
  afterEach(() => {
    Reflect.deleteProperty(process.env, TOKEN_VAR)
  })

  it('takes the config’s token over the env’s', () => {
    process.env[TOKEN_VAR] = 'ops_env'
    expect(serviceAccountToken(OnePasswordConfig.parse({ token: 'ops_config' }))).toBe('ops_config')
    expect(serviceAccountToken(OnePasswordConfig.parse({}))).toBe('ops_env')
  })

  it('refuses when neither has one', () => {
    expect(() => serviceAccountToken(OnePasswordConfig.parse({}))).toThrow(TOKEN_VAR)
  })
})
