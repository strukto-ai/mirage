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
import { slackAccessor } from '../../../../accessor/slack.ts'
import { cliSpecFor } from '../../specs.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { CommandSpec } from '../../../spec/types.ts'
import type { ByteSource, IOResult } from '../../../../io/types.ts'
import { SLACK } from './index.ts'
import '../../../../clis/slack.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import {
  COMPLETE,
  HISTORY,
  POST,
  SEARCH_MESSAGES,
  SEARCHER,
  SlackWorkspace,
} from '../../../../../tests/core/slack/workspace.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'

const deleteMessage = leafVerb(SLACK, 'delete-message')
const deleteScheduledMessage = leafVerb(SLACK, 'delete-scheduled-message')
const editMessage = leafVerb(SLACK, 'edit-message')
const emojiList = leafVerb(SLACK, 'emoji-list')
const listChannels = leafVerb(SLACK, 'list-channels')
const listFiles = leafVerb(SLACK, 'list-files')
const listMembers = leafVerb(SLACK, 'list-members')
const listPins = leafVerb(SLACK, 'list-pins')
const listScheduledMessages = leafVerb(SLACK, 'list-scheduled-messages')
const memberInfo = leafVerb(SLACK, 'member-info')
const openConversation = leafVerb(SLACK, 'open-conversation')
const pinMessage = leafVerb(SLACK, 'pin-message')
const react = leafVerb(SLACK, 'react')
const reactions = leafVerb(SLACK, 'reactions')
const readMessages = leafVerb(SLACK, 'read-messages')
const scheduleMessage = leafVerb(SLACK, 'schedule-message')
const search = leafVerb(SLACK, 'search')
const sendMessage = leafVerb(SLACK, 'send-message')
const unpinMessage = leafVerb(SLACK, 'unpin-message')
const uploadFile = leafVerb(SLACK, 'upload-file')

function leafSpec(leaf: string): CommandSpec {
  const spec = SLACK.spec.subcommands.find((s) => s.name === leaf)
  if (spec === undefined) throw new Error(`no slack leaf ${leaf}`)
  return spec
}

function leafContext(leaf: string, flags: Record<string, string | number> = {}): Context {
  return context({ flags, spec: leafSpec(leaf) })
}

const DEC = new TextDecoder()
// "lunch at noon" in general.
const LUNCH = '1762214460.000001'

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

function unwrap(result: CommandFnResult): [ByteSource | null, IOResult] {
  if (result === null) throw new Error('expected a result tuple')
  return result
}

const VERBS = [
  'send-message',
  'edit-message',
  'delete-message',
  'upload-file',
  'read-messages',
  'open-conversation',
  'list-channels',
  'schedule-message',
  'list-scheduled-messages',
  'delete-scheduled-message',
  'react',
  'reactions',
  'pin-message',
  'unpin-message',
  'list-pins',
  'member-info',
  'list-members',
  'list-files',
  'emoji-list',
  'search',
]

describe('slack tree', () => {
  it('matches the OpenClaw vocabulary and registers itself', () => {
    expect(SLACK.spec.subcommands.map((v) => v.name)).toEqual(VERBS)
    expect(cliSpecFor('slack')).toBe(SLACK)
    expect(SLACK.accessor).toBe(slackAccessor)
  })

  it('classifies writers', () => {
    const writers = new Set(
      SLACK.spec.subcommands.filter((v) => SLACK.handlers[v.name]?.write).map((v) => v.name),
    )
    expect(writers).toEqual(
      new Set([
        'send-message',
        'edit-message',
        'delete-message',
        'upload-file',
        'open-conversation',
        'schedule-message',
        'delete-scheduled-message',
        'react',
        'pin-message',
        'unpin-message',
      ]),
    )
  })
})

describe('slack verbs', () => {
  it('send-message posts, and threads when --thread-ts is given', async () => {
    const accessor = workspace.accessor()
    await sendMessage(accessor, [], [], leafContext('send-message', { channel: 'C1', text: 'hi' }))
    await sendMessage(
      accessor,
      [],
      [],
      leafContext('send-message', { channel: 'C1', text: 'hi', thread_ts: LUNCH }),
    )
    expect(await workspace.run.bodies('POST', POST)).toEqual([
      { channel: 'C1', text: 'hi' },
      { channel: 'C1', thread_ts: LUNCH, text: 'hi' },
    ])
    const [post] = await workspace.history('C1')
    expect([post?.text, post?.thread_ts]).toEqual(['hi', undefined])
    const read = leafContext('read-messages', { channel: 'C1', thread_ts: LUNCH })
    const [out] = unwrap(await readMessages(accessor, [], [], read))
    const thread = JSON.parse(DEC.decode(out as Uint8Array)) as Record<string, string>[]
    expect(thread.map((m) => m.text)).toEqual(['lunch at noon', 'hi'])
  })

  it('read-messages defaults the limit to 20', async () => {
    const [out] = unwrap(
      await readMessages(
        workspace.accessor(),
        [],
        [],
        leafContext('read-messages', { channel: 'C1' }),
      ),
    )
    expect(await workspace.run.params('GET', HISTORY)).toEqual([{ channel: 'C1', limit: '20' }])
    const texts = (JSON.parse(DEC.decode(out as Uint8Array)) as { text: string }[]).map(
      (m) => m.text,
    )
    expect(texts.slice(0, 2)).toEqual(['the deploy is done at acme', 'coffee is ready'])
  })

  it('read-messages and search keep an explicit zero', async () => {
    const accessor = workspace.accessor()
    await readMessages(accessor, [], [], context({ flags: { channel: 'C1', limit: 0 } }))
    await search(accessor, [], [], context({ flags: { query: 'q', count: 0, page: 0 } }))
    expect(await workspace.run.params('GET', HISTORY)).toEqual([{ channel: 'C1', limit: '0' }])
    expect((await workspace.run.params('GET', SEARCH_MESSAGES))[0]).toMatchObject({
      query: 'q',
      count: '0',
      page: '0',
    })
  })

  it('list-pins renders the items array', async () => {
    await workspace.pin('C1', LUNCH)
    const [out] = unwrap(
      await listPins(workspace.accessor(), [], [], leafContext('list-pins', { channel: 'C1' })),
    )
    const items = JSON.parse(DEC.decode(out as Uint8Array)) as {
      type: string
      message: { ts: string }
    }[]
    expect(items.map((i) => [i.type, i.message.ts])).toEqual([['message', LUNCH]])
  })

  function json(result: CommandFnResult): Promise<unknown> {
    const [out] = unwrap(result)
    return Promise.resolve(JSON.parse(DEC.decode(out as Uint8Array)) as unknown)
  }

  it('react adds a reaction and reactions lists them', async () => {
    const accessor = workspace.accessor()
    const added = (await json(
      await react(
        accessor,
        [],
        [],
        leafContext('react', { channel: 'C1', ts: LUNCH, emoji: 'tada' }),
      ),
    )) as { ok: boolean }
    expect(added.ok).toBe(true)
    const message = (await json(
      await reactions(accessor, [], [], leafContext('reactions', { channel: 'C1', ts: LUNCH })),
    )) as { ts: string; reactions: { name: string }[] }
    expect(message.ts).toBe(LUNCH)
    expect(message.reactions.map((r) => r.name)).toEqual(['rocket', 'tada'])
  })

  it('pins, lists and unpins', async () => {
    const accessor = workspace.accessor()
    const pins = async (): Promise<string[]> =>
      (
        (await json(
          await listPins(accessor, [], [], leafContext('list-pins', { channel: 'C1' })),
        )) as { message: { ts: string } }[]
      ).map((item) => item.message.ts)
    expect(
      (
        (await json(
          await pinMessage(
            accessor,
            [],
            [],
            leafContext('pin-message', { channel: 'C1', ts: LUNCH }),
          ),
        )) as { ok: boolean }
      ).ok,
    ).toBe(true)
    expect(await pins()).toEqual([LUNCH])
    expect(
      (
        (await json(
          await unpinMessage(
            accessor,
            [],
            [],
            leafContext('unpin-message', { channel: 'C1', ts: LUNCH }),
          ),
        )) as { ok: boolean }
      ).ok,
    ).toBe(true)
    expect(await pins()).toEqual([])
  })

  it('member-info and list-members name the users', async () => {
    const accessor = workspace.accessor()
    const info = (await json(
      await memberInfo(accessor, [], [], leafContext('member-info', { user: 'U1' })),
    )) as { name: string }
    expect(info.name).toBe('ana')
    const named = (await json(
      await listMembers(accessor, [], [], leafContext('list-members', { query: 'ana' })),
    )) as { name: string }[]
    expect(named.map((u) => u.name)).toEqual(['ana'])
    const everyone = (await json(
      await listMembers(accessor, [], [], leafContext('list-members')),
    )) as { name: string }[]
    expect(everyone.map((u) => u.name)).toEqual(['ana', 'ben'])
    const inRandom = (await json(
      await listMembers(accessor, [], [], leafContext('list-members', { channel: 'C2' })),
    )) as { name: string }[]
    expect(inRandom.map((u) => u.name)).toEqual(['ana'])
  })

  it.each<[string, string[]]>([
    ['ANA', ['ana']],
    ['ito', ['ben']],
    ['ben@example.com', ['ben']],
    ['bot', []],
    ['', ['ana', 'ben']],
  ])('list-members matches people by %j', async (query, names) => {
    const members = (await json(
      await listMembers(workspace.accessor(), [], [], leafContext('list-members', { query })),
    )) as { name: string }[]
    expect(members.map((user) => user.name)).toEqual(names)
  })

  it('member-info without a user is your own', async () => {
    const ben = workspace.accessor({ token: SEARCHER })
    const own = (await json(await memberInfo(ben, [], [], leafContext('member-info')))) as {
      name: string
    }
    expect(own.name).toBe('ben')
  })

  it.each([
    [{ count: 3 }, ['data.bin', 'notes.txt', 'report.pdf']],
    [{ count: 3, page: 2 }, ['plan.txt']],
    [{ channel: 'C2' }, ['plan.txt']],
    [{ user: 'U2' }, []],
  ])('list-files lists the shared files for %j', async (flags, names) => {
    const listed = (await json(
      await listFiles(workspace.accessor(), [], [], leafContext('list-files', flags)),
    )) as { files: { name: string }[] }
    expect(listed.files.map((f) => f.name).sort()).toEqual(names)
  })

  it('edits and deletes what the bot posted', async () => {
    // A bot token may change only what the bot posted.
    const accessor = workspace.accessor()
    const ts = await workspace.post('C1', 'old')
    const edited = (await json(
      await editMessage(
        accessor,
        [],
        [],
        leafContext('edit-message', { channel: 'C1', ts, text: 'new' }),
      ),
    )) as { ok: boolean; ts: string }
    expect([edited.ok, edited.ts]).toEqual([true, ts])
    expect((await workspace.history('C1')).find((m) => m.ts === ts)?.text).toBe('new')
    const deleted = (await json(
      await deleteMessage(accessor, [], [], leafContext('delete-message', { channel: 'C1', ts })),
    )) as { ok: boolean }
    expect(deleted.ok).toBe(true)
    expect((await workspace.history('C1')).map((m) => m.ts)).not.toContain(ts)
  })

  it('upload-file shares the workspace file in a thread', async () => {
    const ws = new Workspace({ '/tmp': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const path = PathSpec.fromStrPath('/tmp/reply.wav')
      await ws.vfs.write(path, new TextEncoder().encode('RIFF'))
      const answer = (await json(
        await uploadFile(
          workspace.accessor(),
          [],
          [],
          context({
            flags: { channel: 'C1', file: path, initial_comment: 'here', thread_ts: LUNCH },
            spec: leafSpec('upload-file'),
            vfs: ws.vfs,
          }),
        ),
      )) as { files: { id: string }[] }
      const shared = answer.files[0]
      expect(await workspace.run.bodies('POST', COMPLETE)).toEqual([
        {
          files: [{ id: shared?.id, title: 'reply.wav' }],
          channel_id: 'C1',
          initial_comment: 'here',
          thread_ts: LUNCH,
        },
      ])
      expect(DEC.decode(await workspace.run.read(`/files/download/${shared?.id ?? ''}`))).toBe(
        'RIFF',
      )
      await expect(
        uploadFile(
          workspace.accessor(),
          [],
          [],
          context({
            flags: { channel: 'C1', file: PathSpec.fromStrPath('/tmp/nope.wav') },
            spec: leafSpec('upload-file'),
            vfs: ws.vfs,
          }),
        ),
      ).rejects.toThrow('read /tmp/nope.wav: No such file')
    } finally {
      await ws.close()
    }
  })

  it('list-channels filters by name, and open-conversation opens a DM', async () => {
    const accessor = workspace.accessor()
    const names = async (flags: Record<string, string>): Promise<string[]> =>
      (
        (await json(await listChannels(accessor, [], [], leafContext('list-channels', flags)))) as {
          name: string
        }[]
      ).map((c) => c.name)
    expect(await names({})).toContain('general')
    expect(await names({ query: 'GENER' })).toEqual(['general'])
    const opened = (await json(
      await openConversation(accessor, [], [], leafContext('open-conversation', { users: 'U1' })),
    )) as { channel: { id: string } }
    expect(opened.channel.id).toBe('D1')
  })

  it('schedules, lists and cancels a message', async () => {
    const accessor = workspace.accessor()
    const waiting = async (): Promise<string[]> =>
      (
        (await json(
          await listScheduledMessages(
            accessor,
            [],
            [],
            leafContext('list-scheduled-messages', { channel: 'C1' }),
          ),
        )) as { text: string }[]
      ).map((m) => m.text)
    const later = String(Math.floor(Date.now() / 1000) + 3600)
    const flags = { channel: 'C1', text: 'call Ana', post_at: later }
    const held = (await json(
      await scheduleMessage(accessor, [], [], leafContext('schedule-message', flags)),
    )) as { scheduled_message_id: string }
    expect(await waiting()).toEqual(['call Ana'])
    const id = held.scheduled_message_id
    await deleteScheduledMessage(
      accessor,
      [],
      [],
      leafContext('delete-scheduled-message', { channel: 'C1', id }),
    )
    expect(await waiting()).toEqual([])
  })

  it('emoji-list renders the emoji mapping', async () => {
    const [out] = unwrap(await emojiList(workspace.accessor(), [], [], leafContext('emoji-list')))
    expect(JSON.parse(DEC.decode(out as Uint8Array))).toEqual({
      shipit: 'https://emoji.example/shipit.png',
      partyparrot: 'alias:parrot',
    })
  })
})
