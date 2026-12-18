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

import { deepEqual, equal, match, ok } from 'node:assert/strict'
import type { JsonValue } from '../engine/index.ts'
import { Confluence, Jira, Salesforce, Stripe, Teams } from './services.ts'
import { World } from './task.ts'

type Data = Record<string, JsonValue>

function client(base: string, headers: Record<string, string> = {}) {
  return async (
    method: string,
    path: string,
    status = 200,
    input?: Data | URLSearchParams,
    options: Record<string, string> = {},
  ) => {
    const form = input instanceof URLSearchParams
    const response = await fetch(base + path, {
      method,
      headers: {
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        ...headers,
        ...options,
      },
      ...(input === undefined ? {} : { body: form ? input.toString() : JSON.stringify(input) }),
    })
    const text = await response.text()
    equal(response.status, status, method + ' ' + path + ' ' + text)
    return (text ? JSON.parse(text) : {}) as Data
  }
}
async function jira(world: World) {
  const service = world.service('jira', { account: 'site' })
  const api = client(service.url + '/rest/api/3', { Authorization: 'Bearer simworld-site' })
  equal((await api('GET', '/serverInfo')).deploymentType, 'Cloud')
  const metadata = await api('GET', '/field')
  ok(Array.isArray(metadata) && metadata.some((f) => f.id === 'summary'))
  await api('POST', '/project', 201, { key: 'ENG', name: 'Engineering' })
  const path = '/issue/ENG-1'
  const fields = { summary: 'Export broken', project: { key: 'ENG' }, issuetype: { name: 'Bug' } }
  const made = await api('POST', '/issue', 201, { fields })
  equal(made.key, 'ENG-1')
  await api('POST', '/issue', 201, { fields: { ...fields, summary: 'Export slow' } })
  const jql = 'project = ENG AND summary ~ "export" ORDER BY key DESC'
  const search = await api('POST', '/search/jql', 200, { jql, maxResults: 1 })
  equal((search.issues as Data[])[0]?.key, 'ENG-2')
  const second = await api('POST', '/search/jql', 200, {
    jql,
    maxResults: 1,
    nextPageToken: search.nextPageToken!,
  })
  equal((second.issues as Data[])[0]?.key, 'ENG-1')
  equal(second.isLast, true)
  await api('POST', '/search/jql', 400, { jql: 'project = ENG OR project = OPS' })
  await api('POST', '/search/jql', 400, {
    jql: 'project = NOPE AND status = Done OR status = Open',
  })
  await api('PUT', path, 204, { fields: { summary: 'Fixed', labels: ['release'] } })
  await api('PUT', path + '/assignee', 204, { accountId: 'alice' })
  const choices = await api('GET', path + '/transitions')
  const done = (choices.transitions as Data[]).find((t) => t.name === 'Done')
  ok(done)
  await api('POST', path + '/transitions', 204, { transition: { id: done.id! } })
  const doc = { type: 'doc', version: 1, content: [] }
  await api('POST', path + '/comment', 201, { body: doc })
  const notes = await api('GET', path + '/comment')
  deepEqual((notes.comments as Data[])[0]?.body, doc)
  const current = await api('GET', path)
  deepEqual((current.fields as Data).status, { name: 'Done' })
  equal((await service.state.get('issues', { key: 'ENG-1' }))[0]?.assignee, 'alice')
  const another = client(service.url + '/rest/api/3', { Authorization: 'Bearer simworld-other' })
  await another('GET', path, 404)
  await client(service.url)('GET', '/rest/api/3/project', 401)
  await api('DELETE', path, 204)
  await api('GET', path, 404)
  equal((await service.state.get('comments')).length, 0)
}

async function confluence(world: World) {
  const base = world.service('confluence').url + '/wiki'
  const api = client(base)
  const s = await api('POST', '/api/v2/spaces', 200, { name: 'Handbook', key: 'DOCS' })
  const input = {
    spaceId: s.id!,
    title: 'Deploy',
    body: { representation: 'storage', value: '<p>Old</p>' },
  }
  const page = await api('POST', '/api/v2/pages', 200, input)
  const second = await api('POST', '/api/v2/pages', 200, { ...input, title: 'Rollback' })
  for (const route of ['/api/v2/pages', '/rest/api/content']) {
    const response = await fetch(base + route + '?limit=1')
    const first = (await response.json()) as Data
    const next = new URL(String((first._links as Data).next), base)
    equal(response.headers.get('link'), '<' + next.href + '>; rel="next"')
    const more = (await (await fetch(next)).json()) as Data
    equal((more.results as Data[])[0]?.id, second.id)
    equal((more._links as Data).next, undefined)
  }
  const path = '/api/v2/pages/' + String(page.id)
  await api('PUT', path, 409, { ...input, version: { number: 1 } })
  const changed = await api('PUT', path, 200, {
    ...input,
    body: { representation: 'storage', value: '<p>New</p>' },
    version: { number: 2 },
  })
  equal((changed.version as Data).number, 2)
  const history = await api('GET', '/rest/api/content/' + String(page.id) + '/history')
  equal((history.lastUpdated as Data).number, 2)
  const found = await api(
    'GET',
    '/rest/api/content/search?cql=' + encodeURIComponent('space=DOCS AND title ~ "Deploy"'),
  )
  equal((found.results as Data[])[0]?.id, page.id)
  await api('POST', '/api/v2/footer-comments', 200, {
    pageId: page.id!,
    body: { representation: 'storage', value: 'Reviewed' },
  })
  equal(((await api('GET', path + '/footer-comments')).results as Data[]).length, 1)
  await api('DELETE', path, 204)
  await api('GET', path, 404)
}
async function salesforce(world: World) {
  const api = client(world.service('salesforce').url + '/services/data/v61.0')
  const account = await api('POST', '/sobjects/Account/', 201, {
    Name: 'Acme and Sons',
    AnnualRevenue: 1000,
    Phone: '1000',
  })
  const query = (statement: string) => api('GET', '/query?q=' + encodeURIComponent(statement))
  for (const condition of ['= 1000.00', 'IN (500, 1000.00)', '!= 1000.00']) {
    const result = await query('SELECT Id FROM Account WHERE AnnualRevenue ' + condition)
    equal(result.totalSize, condition.startsWith('!=') ? 0 : 1)
  }
  equal((await query("SELECT Id FROM Account WHERE Phone = '1000.00'")).totalSize, 0)
  match(String(account.id), /^001.{15}$/)
  equal(
    (
      await api(
        'GET',
        '/query?q=' + encodeURIComponent("SELECT Id FROM Account WHERE Name = 'Acme and Sons'"),
      )
    ).totalSize,
    1,
  )
  await api('POST', '/sobjects/Contact', 400, { FirstName: 'Missing' })
  const c = await api('POST', '/sobjects/Contact', 201, {
    AccountId: account.id!,
    LastName: 'Lee',
    Email: 'person@example.org',
  })
  const path = '/sobjects/Contact/' + String(c.id)
  await api('PATCH', path, 204, { FirstName: 'Alex', Region__c: 'West' })
  const soql =
    "SELECT Id,Name,Region__c FROM Contact WHERE Email LIKE '%@example.org' ORDER BY LastName LIMIT 10"
  const list = await api('GET', '/query/?q=' + encodeURIComponent(soql))
  const row = (list.records as Data[])[0]
  equal(row?.Name, 'Alex Lee')
  equal(row?.Region__c, 'West')
  equal(row?.Id, c.id)
  const other = await api('POST', '/sobjects/Contact', 201, { LastName: 'Jones' })
  const contacts = 'SELECT Id, Region__c FROM Contact'
  const missing = await query(contacts + ' WHERE Region__c = null')
  equal(missing.totalSize, 1)
  equal((missing.records as Data[])[0]?.Id, other.id)
  equal((missing.records as Data[])[0]?.Region__c, null)
  equal((await query(contacts + " WHERE Region__c = 'West'")).totalSize, 1)
  const sorted = await query(contacts + ' ORDER BY Region__c ASC LIMIT 1')
  equal((sorted.records as Data[])[0]?.Id, other.id)
  equal((await query(contacts + " WHERE Region__c LIKE '%'")).totalSize, 1)
  await api('PATCH', path, 204, { REGION__C: 'null' })
  const updated = await api('GET', path + '?fields=REGION__C')
  equal(updated.Region__c, 'null')
  equal((await query(contacts + " WHERE REGION__C LIKE 'null'")).totalSize, 1)
  equal((await query(contacts + " WHERE REGION__C = 'null'")).totalSize, 1)
  equal((await query(contacts + ' WHERE REGION__C = null')).totalSize, 1)
  const unset = await api('GET', '/sobjects/Contact/' + String(other.id) + '?fields=Region__c')
  equal(unset.Region__c, null)
  await api('GET', '/query?q=' + encodeURIComponent(contacts + ' WHERE Bogus = null'), 400)
  await api('GET', '/query?q=' + encodeURIComponent('DELETE FROM Contact'), 400)
  await api('DELETE', path, 204)
  await api('GET', path, 404)
}
async function teams(world: World) {
  const api = client(world.service('teams').url + '/v1.0')
  await api('POST', '/teams', 202, { displayName: 'Engineering' })
  const teams = (await api('GET', '/me/joinedTeams')).value as Data[]
  const channels = '/teams/' + String(teams[0]?.id) + '/channels'
  const ch = await api('POST', channels, 201, { displayName: 'Incidents' })
  const path = channels + '/' + encodeURIComponent(String(ch.id)) + '/messages'
  const post = await api('POST', path, 201, { body: { content: 'Investigating' } })
  const thread = path + '/' + String(post.id)
  await api('POST', thread + '/replies', 201, { body: { content: 'All clear' } })
  equal(((await api('GET', path)).value as Data[]).length, 1)
  equal(((await api('GET', thread + '/replies')).value as Data[]).length, 1)
  await api('PATCH', thread, 204, { body: { content: 'Resolved' } })
  equal(((await api('GET', thread)).body as Data).content, 'Resolved')
  await api('DELETE', thread, 204)
  ok((await api('GET', thread)).deletedDateTime)
  const chat = await api('POST', '/chats', 201, {
    chatType: 'oneOnOne',
    members: [{ id: 'me' }, { id: 'other' }],
  })
  const messages = '/chats/' + String(chat.id) + '/messages'
  await api('POST', messages, 201, { body: { content: 'Update' } })
  await api('GET', messages + '/' + String(post.id), 404)
}
async function stripe(world: World) {
  const account = world.service('stripe', { account: 'acct_A' })
  const api = client(account.url + '/v1', {
    'Stripe-Account': 'acct_A',
    authorization: 'Bearer sk_test_local',
  })
  const customer = await api(
    'POST',
    '/customers',
    200,
    new URLSearchParams({ email: 'person@example.org', 'metadata[team]': 'sales' }),
  )
  deepEqual(customer.metadata, { team: 'sales' })
  const params = new URLSearchParams({
    customer: String(customer.id),
    amount: '2500',
    currency: 'usd',
    payment_method: 'pm_card_visa',
    confirm: 'true',
  })
  const key = { 'Idempotency-Key': 'pi-test' }
  const pi = await api('POST', '/payment_intents', 200, params, key)
  equal(pi.status, 'succeeded')
  deepEqual(
    await api('POST', '/payment_intents', 200, new URLSearchParams([...params].reverse()), key),
    pi,
  )
  await api('POST', '/payment_intents', 409, { amount: 100, currency: 'usd' }, key)
  equal((await account.state.get('charges')).length, 1)
  const source = { payment_intent: pi.id! }
  const replay = { 'Idempotency-Key': 'refund-test' }
  const refund = await api('POST', '/refunds', 200, { ...source, amount: 500 }, replay)
  const taken = await world.snapshot()
  await api('POST', '/refunds', 400, { ...source, amount: 2100 })
  equal((await api('POST', '/refunds', 200, source)).amount, 2000)
  const path = '/charges/' + String(pi.latest_charge)
  equal((await api('GET', path)).refunded, true)
  await world.load(taken)
  deepEqual(await api('POST', '/refunds', 200, { ...source, amount: 500 }, replay), refund)
  equal((await api('GET', path)).amount_refunded, 500)
  await api('POST', '/payment_intents', 402, {
    amount: 500,
    currency: 'usd',
    payment_method: 'pm_card_chargeDeclined',
    confirm: true,
  })
  equal((await account.state.get('paymentIntents')).length, 1)
  await client(account.url, { 'Stripe-Account': 'acct_B' })('GET', '/v1' + path, 404)
  const pending = await api('POST', '/payment_intents', 200, { amount: 100, currency: 'usd' })
  const intent = '/payment_intents/' + String(pending.id)
  await api('POST', intent + '/cancel', 200, {})
  await api('POST', intent + '/confirm', 400, { payment_method: 'pm_card_visa' })
}
export async function workflows(): Promise<void> {
  await using world = await new World({
    jira: [new Jira(undefined, { account: 'site' }), new Jira(undefined, { account: 'other' })],
    confluence: new Confluence(),
    salesforce: new Salesforce(),
    teams: new Teams(),
    stripe: [
      new Stripe(undefined, { account: 'acct_A' }),
      new Stripe(undefined, { account: 'acct_B' }),
    ],
  }).start()
  await Promise.all([jira(world), confluence(world), salesforce(world), teams(world)])
  await stripe(world)
  await world.reset()
  equal((await world.service('stripe', { account: 'acct_A' }).state.get('charges')).length, 0)
  equal((await world.service('jira', { account: 'site' }).state.get('issues')).length, 0)
}
