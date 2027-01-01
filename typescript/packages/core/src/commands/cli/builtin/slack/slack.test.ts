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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { slackClient } from '../../../../core/slack/client.ts'
import '../../../../clis/slack.ts'
import type { SlackResponse } from '../../../../core/slack/types.ts'
import { SessionProfile } from '../../../../policy/profile.ts'
import type { Action, CommandContext } from '../../../../policy/types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { cliSpecFor } from '../../specs.ts'
import {
  AUTH,
  COMPLETE,
  HISTORY,
  POST,
  SEARCH_MESSAGES,
  SEARCHER,
  SlackWorkspace,
  TOKEN,
  UPLOAD_URL,
} from '../../../../../tests/core/slack/workspace.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { SLACK } from './index.ts'

const LUNCH = '1762214460.000001'

let origin = ''
let slack: SlackWorkspace
let ws: Workspace

beforeAll(async () => {
  origin = await serve('slack')
})

beforeEach(async () => {
  slack = new SlackWorkspace(origin)
  await slack.reset()
  ws = new Workspace({})
  ws.registerCli('slack', SLACK, { ...slack.config({ token: TOKEN, searchToken: SEARCHER }) })
})

afterEach(async () => {
  await ws.close()
  await slack.close()
})

async function call(args: string): Promise<SlackResponse> {
  const result = await ws.shell(`slack api ${args}`)
  expect(result.exitCode, result.stderrText).toBe(0)
  expect(result.stderrText).toBe('')
  const answer = JSON.parse(result.stdoutText) as SlackResponse
  expect(answer.ok).toBe(true)
  return answer
}

describe('slack api', () => {
  it('registers the supported methods and classifies writers individually', () => {
    expect(cliSpecFor('slack')).toBe(SLACK)
    expect(SLACK.client).toBe(slackClient)
    expect(SLACK.spec.subcommands.map((node) => node.name)).toEqual(['api'])
    const writers = Object.entries(SLACK.handlers)
      .filter(([, handler]) => handler.write)
      .map(([path]) => path)
    expect(writers).toEqual([
      'api chat.delete',
      'api chat.deleteScheduledMessage',
      'api chat.postMessage',
      'api chat.scheduleMessage',
      'api chat.update',
      'api conversations.open',
      'api files.completeUploadExternal',
      'api files.getUploadURLExternal',
      'api pins.add',
      'api pins.remove',
      'api reactions.add',
      'api reactions.remove',
    ])
  })

  it('blocks writes before contacting Slack even when the HTTP request would be a GET', async () => {
    const restricted = new Workspace(
      {},
      {
        policies: [
          {
            preCommand: (ctx: CommandContext): Action | null =>
              ctx.write === true ? { kind: 'deny', reason: 'read only' } : null,
          },
        ],
      },
    )
    try {
      restricted.registerCli('work', SLACK, { ...slack.config() })
      for (const command of [
        'chat.postMessage channel=C1 text=hi',
        `--json '{"channel":"C1","text":"hi"}' chat.postMessage`,
        '-XGET files.getUploadURLExternal filename=test length=1',
        `chat.postMessage --json '{"channel":"C1","text":"hi"}'`,
        'files.getUploadURLExternal -X GET filename=test length=1',
      ]) {
        expect((await restricted.shell(`work api ${command}`)).exitCode).toBe(126)
      }
      expect(await slack.count(POST)).toBe(0)
      expect(await slack.count(UPLOAD_URL)).toBe(0)
      expect((await restricted.shell('work api chat.scheduledMessages.list')).exitCode).toBe(0)
    } finally {
      await restricted.close()
    }
  })

  it('allows a session profile to deny one dotted method', async () => {
    const commands = { slack: { api: { 'chat.postMessage': 'deny' } } } as const
    ws.createSession('s', { profile: SessionProfile({ commands }) })
    const denied = await ws.shell('slack api chat.postMessage channel=C1 text=hi', {
      sessionId: 's',
    })
    expect(denied.exitCode).toBe(126)
    expect(await slack.count(POST)).toBe(0)
    expect((await ws.shell('slack api auth.test', { sessionId: 's' })).exitCode).toBe(0)
  })

  it('posts form fields by default and preserves JSON types with --json', async () => {
    await slack.run.recordRequests('authorization', 'content-type')
    expect((await call(`api.test --data 'a=b&a=c&empty=&space=a+b&percent=%2B'`)).args).toEqual({
      a: 'c',
      empty: '',
      space: 'a b',
      percent: '+',
    })
    expect((await call(`api.test --json '{"nested":[1,true],"value":null}'`)).args).toEqual({
      nested: [1, true],
      value: null,
    })
    expect(await slack.run.headers('POST', '/api/api.test')).toEqual([
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/x-www-form-urlencoded' },
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json; charset=utf-8' },
    ])
    expect(await slack.run.params('POST', '/api/api.test')).toEqual([{}, {}])
  })

  it.each(['--data', '--json'])('falls back to positionals for empty %s', async (flag) => {
    await call(`${flag} '' api.test -X GET text=hello`)
    expect(await slack.run.params('GET', '/api/api.test')).toEqual([{ text: 'hello' }])
    await call(`api.test ${flag}= '{"n":3}'`)
    expect(await slack.run.bodies('POST', '/api/api.test')).toEqual([{ n: 3 }])
  })

  it('returns a single raw page, including the cursor, on a form POST', async () => {
    const page = await call('conversations.history channel=C1 limit=1')
    expect(page).toMatchObject({
      has_more: true,
      messages: [{ text: 'the files for review' }],
    })
    expect(page).toHaveProperty('response_metadata.next_cursor')
    expect(page).not.toHaveProperty('response_metadata.next_cursor', '')
    expect(await slack.run.params('POST', HISTORY)).toEqual([{}])
    await call(`conversations.history --json '{"channel":"C1","limit":0,"inclusive":true}'`)
    expect((await slack.run.bodies('POST', HISTORY))[1]).toEqual({
      channel: 'C1',
      limit: 0,
      inclusive: true,
    })
  })

  it('merges API flags before and after a method and protects credentials', async () => {
    const result = await ws.shell(
      "slack --skip-update api -X GET --data 'text=hello+there' api.test --no-color",
    )
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdoutText)).toMatchObject({ args: { text: 'hello there' } })
    expect((await call(`--json '{"n":3}' api.test`)).args).toEqual({ n: 3 })
    const token = await ws.shell('slack api --data token=other api.test')
    expect(token.exitCode).toBe(1)
    expect(token.stderrText).toBe('token is managed by the workspace\n')
    const conflict = await ws.shell("slack api --data a=b api.test --json '{}'")
    expect(conflict.exitCode).toBe(1)
    expect(conflict.stderrText).toContain('[data json]')
  })

  it('lists method names and flags through either help spelling', async () => {
    const direct = await ws.shell('slack api --help')
    const topic = await ws.shell('slack help api')
    expect(direct.exitCode).toBe(0)
    expect(topic.exitCode).toBe(0)
    expect(topic.stdoutText).toBe(direct.stdoutText)
    for (const name of ['--json', '--data', '--method', 'conversations.history']) {
      expect(topic.stdoutText).toContain(name)
    }
    const missing = await ws.shell('slack api -X GET')
    expect(missing.exitCode).toBe(1)
    expect(missing.stderrText).toBe('requires at least 1 arg(s), only received 0\n')
  })

  it('sends form fields as query parameters on GET and leaves the body empty', async () => {
    await call('conversations.history -X get channel=C1 limit=1')
    await call(`conversations.history --method=GET --data 'channel=C1&limit=2'`)
    expect(await slack.run.params('GET', HISTORY)).toEqual([
      { channel: 'C1', limit: '1' },
      { channel: 'C1', limit: '2' },
    ])
    const { requests } = await slack.run.requestReport()
    expect(requests.map((request) => request.request_body_bytes)).toEqual([0, 0])
    expect(await slack.count(HISTORY, TOKEN)).toBe(2)
  })

  it('splits once, keeps the last value and preserves the full thread response', async () => {
    await call(`chat.postMessage channel=C2 channel=C1 text="x = y" thread_ts=${LUNCH}`)
    expect(await slack.run.params('POST', POST)).toEqual([{}])
    const page = await call(`conversations.replies channel=C1 ts=${LUNCH}`)
    expect(page.messages).toMatchObject([{ text: 'lunch at noon' }, { text: 'x = y' }])
  })

  it('keeps nested values for explicit and positional JSON and honors flag precedence', async () => {
    const input = {
      channel: 'C1',
      text: 'hello',
      blocks: [{ type: 'divider' }],
      unfurl_links: false,
    }
    const json = JSON.stringify(input)
    await call(`chat.postMessage '${json}'`)
    await call(`chat.postMessage channel=C2 --json '${json}'`)
    expect(await slack.run.bodies('POST', POST)).toEqual([input, input])
    const form = await call(`chat.postMessage text=ignored --data 'channel=C1&text=a+b%3Dc'`)
    expect(form.message).toMatchObject({ text: 'a b=c' })
  })

  it('edits and deletes a message by timestamp', async () => {
    const ts = String((await call('chat.postMessage channel=C1 text=old')).ts)
    await call(`chat.update channel=C1 ts=${ts} text=new`)
    expect((await slack.history('C1')).find((m) => m.ts === ts)?.text).toBe('new')
    await call(`chat.delete channel=C1 ts=${ts}`)
    expect((await slack.history('C1')).map((m) => m.ts)).not.toContain(ts)
  })

  it('schedules and cancels by scheduled_message_id', async () => {
    const when = String(Math.floor(Date.now() / 1000) + 3600)
    const held = await call(`chat.scheduleMessage channel=C1 text=later post_at=${when}`)
    const id = String(held.scheduled_message_id)
    expect((await call('chat.scheduledMessages.list channel=C1')).scheduled_messages).toMatchObject(
      [{ id, text: 'later' }],
    )
    await call(`chat.deleteScheduledMessage channel=C1 scheduled_message_id=${id}`)
    expect((await call('chat.scheduledMessages.list')).scheduled_messages).toEqual([])
  })

  it('lists, opens and inspects conversations and users without filtering responses', async () => {
    expect((await call('conversations.list')).channels).toContainEqual(
      expect.objectContaining({ name: 'general' }),
    )
    expect((await call('conversations.info channel=C1')).channel).toMatchObject({ id: 'C1' })
    expect((await call('conversations.members channel=C2')).members).toContain('U1')
    expect((await call('conversations.open users=U1')).channel).toMatchObject({ id: 'D1' })
    expect((await call('users.info user=U1')).user).toMatchObject({ name: 'ana' })
    expect((await call('users.list')).members).toContainEqual(
      expect.objectContaining({ is_bot: true }),
    )
    expect((await call('emoji.list')).emoji).toMatchObject({ partyparrot: 'alias:parrot' })
    expect((await call('files.list channel=C2')).files).toMatchObject([{ name: 'plan.txt' }])
  })

  it('links to a message and finds a user by email', async () => {
    const message = `channel=C1 message_ts=${LUNCH}`
    const permalink = expect.stringContaining(`/archives/C1/p${LUNCH.replace('.', '')}`)
    for (const verb of ['', '-X GET ']) {
      expect(await call(`chat.getPermalink ${verb}${message}`)).toMatchObject({
        channel: 'C1',
        permalink,
      })
      const found = await call(`users.lookupByEmail ${verb}email=ana@example.com`)
      expect(found.user).toMatchObject({ id: 'U1', name: 'ana' })
    }
  })

  it('pins and reacts using Slack timestamp and name parameters', async () => {
    const message = `channel=C1 timestamp=${LUNCH}`
    await call(`pins.add ${message}`)
    expect((await call('pins.list channel=C1')).items).toMatchObject([{ message: { ts: LUNCH } }])
    await call(`pins.remove ${message}`)
    expect((await call('pins.list channel=C1')).items).toEqual([])
    await call(`reactions.add ${message} name=tada`)
    expect((await call(`reactions.get ${message}`)).message).toMatchObject({
      reactions: [{ name: 'rocket' }, { name: 'tada' }],
    })
    await call(`reactions.remove ${message} name=tada`)
    expect((await call(`reactions.get ${message}`)).message).toMatchObject({
      reactions: [{ name: 'rocket' }],
    })
  })

  it('uses a separate search token and sends exactly the requested search parameters', async () => {
    await call('auth.test')
    await call('search.messages -X GET query=lunch count=1')
    await call('search.files query=plan')
    await call('search.all query=lunch')
    expect(await slack.count(AUTH, TOKEN)).toBe(1)
    expect(await slack.count(SEARCH_MESSAGES, SEARCHER)).toBe(1)
    expect(await slack.run.params('GET', SEARCH_MESSAGES)).toEqual([{ query: 'lunch', count: '1' }])
  })

  it('reserves an upload URL and completes the upload after the bytes arrive', async () => {
    const ticket = await call('files.getUploadURLExternal filename=reply.wav length=4')
    const data = new TextEncoder().encode('RIFF')
    const upload = await fetch(String(ticket.upload_url), { method: 'POST', body: data })
    expect(upload.ok).toBe(true)
    const finish = {
      files: [{ id: ticket.file_id, title: 'reply.wav' }],
      channel_id: 'C1',
      initial_comment: 'here',
      thread_ts: LUNCH,
    }
    const answer = await call(`files.completeUploadExternal --json '${JSON.stringify(finish)}'`)
    expect(answer.files).toMatchObject(finish.files)
    expect(await slack.run.bodies('POST', COMPLETE)).toEqual([finish])
    expect(await slack.run.read(`/files/download/${String(ticket.file_id)}`)).toEqual(data)
  })

  it.each([
    ['foo', 'invalid parameter "foo": must be in key=value format (invalid_arguments)'],
    [
      `--data a=b --json '{}'`,
      'if any flags in the group [json data] are set none of the others can be; [data json] were all set',
    ],
    ['--json bad', 'expected a JSON object'],
    ['-X PUT', 'expected GET or POST for --method'],
    [`--method get --json '{}'`, 'GET does not accept a JSON body'],
    [`-X GET '{"channel":"C1"}'`, 'GET does not accept a JSON body'],
    [`--json '{"n":NaN}'`, 'expected a JSON object'],
    [`'[]'`, 'expected a JSON object'],
    ['--data= token=override', 'token is managed by the workspace'],
    ["--json '' token=override", 'token is managed by the workspace'],
    ['token=override', 'token is managed by the workspace'],
    [`--json '{"token":"override"}'`, 'token is managed by the workspace'],
    [`--data '%74oken=override'`, 'token is managed by the workspace'],
  ])('refuses invalid input %s before dispatch', async (input, message) => {
    const result = await ws.shell(`slack api chat.postMessage ${input}`)
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText).toBe(`${message}\n`)
    expect(await slack.count(POST)).toBe(0)
  })

  it('rejects unknown methods and transport flags', async () => {
    for (const line of [
      'slack api unknown.method',
      'slack api auth.test --token override',
      'slack read-messages --channel C1',
    ]) {
      expect((await ws.shell(line)).exitCode).not.toBe(0)
    }
    expect(await slack.count(AUTH)).toBe(0)
  })

  it.each([200, 403])('preserves Slack error JSON and exits 1 on HTTP %i', async (status) => {
    const refusal = {
      ok: false,
      error: 'missing_scope',
      needed: 'channels:history',
      provided: 'channels:read',
    }
    await slack.run.answerNext('POST', HISTORY, status, refusal)
    const result = await ws.shell('slack api conversations.history channel=C1')
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe(JSON.stringify(refusal))
    expect(result.stderrText).toBe(
      'The following error was returned by the conversations.history Slack API method\n\nmissing_scope\n',
    )
  })

  it('reports the HTTP status when a failure carries no Slack response', async () => {
    await slack.run.answerNext('POST', AUTH, 403, { message: 'forbidden' })
    const result = await ws.shell('slack api auth.test')
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText).toBe(
      'The following error was returned by the auth.test Slack API method\n\nHTTP 403\n',
    )
  })

  it('masks the account and search credentials on both output streams', async () => {
    const echo = `${TOKEN}/${SEARCHER}`
    await slack.run.answerNext('POST', AUTH, 200, { ok: true, echoed: echo })
    expect((await call('auth.test')).echoed).toBe('***/***')
    await slack.run.answerNext('POST', AUTH, 200, { ok: false, error: echo })
    const result = await ws.shell('slack api auth.test')
    expect(result.exitCode).toBe(1)
    for (const output of [result.stdoutText, result.stderrText]) {
      expect(output).not.toContain(TOKEN)
      expect(output).not.toContain(SEARCHER)
      expect(output).toContain('***/***')
    }
  })
})
