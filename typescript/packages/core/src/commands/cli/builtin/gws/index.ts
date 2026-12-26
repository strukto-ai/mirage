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

import { GwsCommandRoot } from './format.ts'
import { VERSION_OPTION } from '../../constants.ts'
import { GoogleApiClient } from '../../../../core/google/api_client.ts'
import { TokenManager } from '../../../../core/google/client.ts'
import { GoogleConfig } from '../../../../core/google/config.ts'
import { Argument, CommandSpec, UsageStyle } from '../../../spec/types.ts'
import { CLI, CLIHandler, lazyVerb } from '../../types.ts'
import { DRY_RUN, apiGroups, apiHandlers } from './api.ts'

/** The install's client: one token manager per install, not a grant per line. */
export function googleApiClient(config: unknown): GoogleApiClient {
  return new GoogleApiClient({ tokenManager: new TokenManager(config as GoogleConfig) })
}

// What every Gmail sending verb takes besides its message, as upstream
// spells it.
const EXTRAS = [
  new Argument('--cc', { metavar: 'EMAILS', help: 'CC addresses, comma-separated' }),
  new Argument('--bcc', { metavar: 'EMAILS', help: 'BCC addresses, comma-separated' }),
  new Argument(['-a', '--attach'], {
    type: 'path',
    action: 'append',
    help: 'Attach a file',
    metavar: 'PATH',
  }),
]
const MORE_TO = new Argument('--to', {
  metavar: 'EMAILS',
  help: 'More To addresses, comma-separated',
})

const HELPER_FORMAT = new Argument('--format', {
  help: 'Accept a gws output format. This helper always prints JSON.',
})

export const GWS = new CLI({
  spec: new GwsCommandRoot({
    name: 'gws',
    arguments: [VERSION_OPTION],
    description: 'gws — Google Workspace CLI',
    usageStyle: UsageStyle.CLAP,
    subcommands: [
      new CommandSpec({
        name: 'drive',
        description: 'Google Drive API commands',
        subcommands: apiGroups('drive'),
      }),
      new CommandSpec({
        name: 'sheets',
        description: 'Google Sheets API commands',
        subcommands: [
          ...apiGroups('sheets'),
          new CommandSpec({
            name: '+read',
            allowAbbrev: false,
            description: 'Read a cell range',
            arguments: [
              DRY_RUN,
              HELPER_FORMAT,
              new Argument('--spreadsheet', { metavar: 'ID', required: true }),
              new Argument('--range', { required: true }),
            ],
          }),
          new CommandSpec({
            name: '+append',
            allowAbbrev: false,
            description: 'Append rows to a spreadsheet',
            arguments: [
              DRY_RUN,
              HELPER_FORMAT,
              new Argument('--spreadsheet', { metavar: 'ID', required: true }),
              new Argument('--values', { help: 'Append a comma-separated row' }),
              new Argument('--json-values', {
                metavar: 'JSON',
                help: 'Append a JSON array of strings or rows of strings',
              }),
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'docs',
        description: 'Google Docs API commands',
        subcommands: [
          ...apiGroups('docs'),
          new CommandSpec({
            name: '+write',
            allowAbbrev: false,
            description: 'Append text to a document',
            arguments: [
              DRY_RUN,
              HELPER_FORMAT,
              new Argument('--document', { metavar: 'ID', required: true }),
              new Argument('--text', { required: true }),
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'slides',
        description: 'Google Slides API commands',
        subcommands: apiGroups('slides'),
      }),
      new CommandSpec({
        name: 'calendar',
        description: 'Google Calendar API commands',
        subcommands: apiGroups('calendar'),
      }),
      new CommandSpec({
        name: 'forms',
        description: 'Google Forms API commands',
        subcommands: apiGroups('forms'),
      }),
      new CommandSpec({
        name: 'people',
        description: 'Google People API commands',
        subcommands: apiGroups('people'),
      }),
      new CommandSpec({
        name: 'gmail',
        description: 'Google Gmail API commands',
        subcommands: [
          ...apiGroups('gmail'),
          new CommandSpec({
            name: '+send',
            allowAbbrev: false,
            description: 'Send a new email via Gmail',
            arguments: [
              DRY_RUN,
              new Argument('--to', { metavar: 'EMAILS', required: true }),
              new Argument('--subject', { required: true }),
              new Argument('--body', { metavar: 'TEXT', required: true }),
              ...EXTRAS,
            ],
          }),
          new CommandSpec({
            name: '+read',
            allowAbbrev: false,
            description: 'Read a message body or include its headers',
            arguments: [
              new Argument('--id', { required: true, help: 'The Gmail message ID to read' }),
              new Argument('--headers', {
                action: 'store_true',
                help: 'Include From, To, Subject and Date',
              }),
              new Argument('--format', {
                metavar: 'format',
                choices: ['text', 'json'],
                help: 'Output format (default: text)',
              }),
              new Argument('--html', { action: 'store_true', help: 'Return the HTML body' }),
              DRY_RUN,
            ],
          }),
          new CommandSpec({
            name: '+reply',
            allowAbbrev: false,
            description: 'Reply to the sender of a Gmail message (excludes CC)',
            arguments: [
              DRY_RUN,
              new Argument('--message-id', { metavar: 'ID', required: true }),
              new Argument('--body', { metavar: 'TEXT', required: true }),
              MORE_TO,
              ...EXTRAS,
            ],
          }),
          new CommandSpec({
            name: '+reply-all',
            allowAbbrev: false,
            description: 'Reply to a Gmail message including all recipients (To+CC)',
            arguments: [
              DRY_RUN,
              new Argument('--message-id', { metavar: 'ID', required: true }),
              new Argument('--body', { metavar: 'TEXT', required: true }),
              MORE_TO,
              ...EXTRAS,
            ],
          }),
          new CommandSpec({
            name: '+forward',
            allowAbbrev: false,
            description: 'Forward a Gmail message to a new recipient',
            arguments: [
              DRY_RUN,
              new Argument('--message-id', { metavar: 'ID', required: true }),
              new Argument('--to', { metavar: 'EMAILS', required: true }),
              new Argument('--body', { metavar: 'TEXT', help: 'Note above the forwarded message' }),
              ...EXTRAS,
            ],
          }),
          new CommandSpec({
            name: '+triage',
            allowAbbrev: false,
            description:
              'List message summaries (id, from, subject, date, snippet) for a Gmail search query',
            arguments: [
              new Argument('--query', { help: 'Gmail search query (default: "is:unread")' }),
              new Argument('--max', {
                type: 'int',
                metavar: 'N',
                help: 'Max results (default: 20)',
              }),
            ],
          }),
        ],
      }),
    ],
  }),
  handlers: {
    ...apiHandlers(),
    'sheets +read': new CLIHandler({
      fn: lazyVerb(async () => (await import('./sheets/read.ts')).read),
    }),
    'sheets +append': new CLIHandler({
      fn: lazyVerb(async () => (await import('./sheets/append.ts')).append),
      write: true,
    }),
    'docs +write': new CLIHandler({
      fn: lazyVerb(async () => (await import('./docs/write.ts')).write),
      write: true,
    }),
    'gmail +send': new CLIHandler({
      fn: lazyVerb(async () => (await import('./gmail/send.ts')).send),
      write: true,
    }),
    'gmail +read': new CLIHandler({
      fn: lazyVerb(async () => (await import('./gmail/read.ts')).read),
    }),
    'gmail +reply': new CLIHandler({
      fn: lazyVerb(async () => (await import('./gmail/reply.ts')).reply),
      write: true,
    }),
    'gmail +reply-all': new CLIHandler({
      fn: lazyVerb(async () => (await import('./gmail/reply_all.ts')).replyAll),
      write: true,
    }),
    'gmail +forward': new CLIHandler({
      fn: lazyVerb(async () => (await import('./gmail/forward.ts')).forward),
      write: true,
    }),
    'gmail +triage': new CLIHandler({
      fn: lazyVerb(async () => (await import('./gmail/triage.ts')).triage),
    }),
  },
  configModel: GoogleConfig,
  client: googleApiClient,
})
