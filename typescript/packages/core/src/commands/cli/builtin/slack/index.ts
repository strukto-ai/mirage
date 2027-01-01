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

import { VERSION_OPTION } from '../../constants.ts'
import { type SlackClient, slackClient } from '../../../../core/slack/client.ts'
import { SlackConfig } from '../../../../core/slack/config.ts'
import { Argument, CommandSpec, UsageStyle } from '../../../spec/types.ts'
import { CLI, CLIHandler, lazyVerb } from '../../types.ts'

// A method is a leaf so policy can refuse a write before any request.
// The installed account supplies authentication for every method.
const METHODS: Readonly<Record<string, readonly [string, boolean, string]>> = {
  'api.test': ['Test the Slack API connection', false, 'hello=world'],
  'auth.test': ['Check the installed account', false, ''],
  'chat.delete': ['Delete a message', true, 'channel=C0123 ts=1712345678.123456'],
  'chat.deleteScheduledMessage': [
    'Cancel a scheduled message',
    true,
    'channel=C0123 scheduled_message_id=Q0123',
  ],
  'chat.getPermalink': [
    'Get a link to a message',
    false,
    'channel=C0123 message_ts=1712345678.123456',
  ],
  'chat.postMessage': [
    'Post a message to a channel or thread',
    true,
    'channel=C0123 text="Hello team"',
  ],
  'chat.scheduleMessage': [
    'Schedule a message',
    true,
    'channel=C0123 text="Reminder" post_at=$(( $(date +%s) + 3600 ))',
  ],
  'chat.scheduledMessages.list': ['List scheduled messages', false, 'channel=C0123 limit=10'],
  'chat.update': [
    'Edit a message',
    true,
    'channel=C0123 ts=1712345678.123456 text="Updated message"',
  ],
  'conversations.history': ['Read messages in a conversation', false, 'channel=C0123 limit=10'],
  'conversations.info': ['Get a conversation', false, 'channel=C0123'],
  'conversations.list': [
    'List conversations',
    false,
    'types=public_channel,private_channel limit=50',
  ],
  'conversations.members': ['List the members of a conversation', false, 'channel=C0123 limit=50'],
  'conversations.open': ['Open a direct message', true, 'users=U0123'],
  'conversations.replies': ['Read a thread', false, 'channel=C0123 ts=1712345678.123456'],
  'emoji.list': ['List custom emoji', false, ''],
  'files.completeUploadExternal': [
    'Complete a file upload',
    true,
    'channel_id=C0123 files=\'[{"id":"F0123"}]\'',
  ],
  'files.getUploadURLExternal': [
    'Request a file upload URL',
    true,
    'filename=report.csv length=1024',
  ],
  'files.list': ['List shared files', false, 'channel=C0123 count=20'],
  'pins.add': ['Pin an item', true, 'channel=C0123 timestamp=1712345678.123456'],
  'pins.list': ['List pinned items', false, 'channel=C0123'],
  'pins.remove': ['Unpin an item', true, 'channel=C0123 timestamp=1712345678.123456'],
  'reactions.add': [
    'Add a reaction',
    true,
    'channel=C0123 timestamp=1712345678.123456 name=thumbsup',
  ],
  'reactions.get': [
    'Get reactions for an item',
    false,
    'channel=C0123 timestamp=1712345678.123456',
  ],
  'reactions.remove': [
    'Remove a reaction',
    true,
    'channel=C0123 timestamp=1712345678.123456 name=thumbsup',
  ],
  'search.all': ['Search messages and files', false, 'query="release plan" count=10'],
  'search.files': ['Search files', false, 'query="quarterly report" count=10'],
  'search.messages': ['Search messages', false, 'query="in:general release" count=10'],
  'users.info': ['Get a user', false, 'user=U0123'],
  'users.list': ['List users', false, 'limit=20'],
  'users.lookupByEmail': ['Find a user by email', false, 'email=ana@example.com'],
}

const GLOBAL_OPTIONS = [
  new Argument('--no-color', { action: 'store_true', help: 'Use plain text output' }),
  new Argument(['-s', '--skip-update'], {
    action: 'store_true',
    help: 'Skip checking for updates',
  }),
]
const API_OPTIONS = [
  new Argument(['-X', '--method'], { help: 'HTTP method (POST or GET, default POST)' }),
  new Argument('--json', { help: 'JSON request body' }),
  new Argument('--data', { help: 'Form-encoded request body' }),
  ...GLOBAL_OPTIONS,
]

export const SLACK = new CLI({
  spec: new CommandSpec({
    name: 'slack',
    description: 'Slack CLI',
    usageStyle: UsageStyle.COBRA,
    allowAbbrev: false,
    arguments: [...GLOBAL_OPTIONS, VERSION_OPTION],
    epilog: 'Run slack help api to list methods and examples.',
    subcommands: [
      new CommandSpec({
        name: 'api',
        description: 'Call a Slack Web API method',
        allowAbbrev: false,
        arguments: API_OPTIONS,
        epilog: `Examples
  slack api conversations.list limit=10
  slack api -X GET conversations.history channel=C0123 limit=5
  slack api chat.postMessage --json '{"channel":"C0123","text":"Hello"}'`,
        subcommands: Object.entries(METHODS).map(
          ([name, [description, , example]]) =>
            new CommandSpec({
              name,
              description,
              allowAbbrev: false,
              epilog: `Example\n  slack api ${name} ${example}`.trimEnd(),
              arguments: [
                ...API_OPTIONS,
                new Argument('parameters', {
                  nargs: '*',
                  metavar: 'key=value',
                  help: 'Form fields or a single JSON object',
                }),
              ],
            }),
        ),
      }),
    ],
  }),
  handlers: Object.fromEntries(
    Object.entries(METHODS).map(([method, [, write]]) => [
      `api ${method}`,
      new CLIHandler({
        write,
        fn: lazyVerb<SlackClient>(async () => {
          const { api } = await import('./api.ts')
          return (client, _paths, texts, ctx) => api(method, client, texts, ctx)
        }),
      }),
    ]),
  ),
  configModel: SlackConfig,
  client: slackClient,
})
