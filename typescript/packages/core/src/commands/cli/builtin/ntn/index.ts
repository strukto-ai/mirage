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

import { CLAP_VERSION_OPTION } from '../../constants.ts'
import { NotionConfig } from '../../../../core/notion/config.ts'
import { Argument, CommandSpec, UsageStyle } from '../../../spec/types.ts'
import { CLI, CLIHandler, GroupedCommand, lazyVerb } from '../../types.ts'
import { guarded } from './failure.ts'
import { NotionClient } from '../../../../core/notion/client.ts'
import { HttpNotionTransport } from '../../../../core/notion/transport.ts'

// Operand names are upstream's, verbatim: they are what the refusal for a
// missing one prints, so they are part of the grammar rather than
// documentation. Each verb names its own, which is why there is no one shared
// ID slot.
const PAGE_ID = new Argument('PAGE_ID')
const DATA_SOURCE_ID = new Argument('ID_OR_URL')
const UPLOAD_ID = new Argument('UPLOAD_ID')
const DATABASE_ID = new Argument('ID')
const API_PATH = new Argument('PATH', { nargs: '?' })
const API_INPUT = new Argument('INPUT', { nargs: '*' })
const jsonOut = (): Argument =>
  new Argument('--json', { action: 'store_true', help: 'Output the raw API response as JSON' })
const plain = (): Argument =>
  new Argument('--plain', {
    action: 'store_true',
    help: 'Output as tab-separated values with no headers',
  })
// NOTION_API_VERSION is upstream's own environment fallback, and naming it
// here is what makes the flag real: the executor fills the value from the
// session, so a leaf reads one flag rather than a flag and a fallback, and a
// usage line counts the option as supplied the way clap does.
const notionVersion = (): Argument =>
  new Argument('--notion-version', {
    metavar: 'VERSION',
    env: 'NOTION_API_VERSION',
    help: 'Override the Notion-Version header',
  })
const content = (): Argument =>
  new Argument('--content', { metavar: 'MARKDOWN', help: 'Markdown body (also read from stdin)' })
// Each leaf's arguments are one clap struct, so clap's derive makes one group
// of them, members in upstream's order; one this grammar leaves out is named
// as clap prints it.
const OUTPUT_GROUP = ['--json', '--plain', '--notion-version']

// The ntn program tree, matching the official Notion CLI's grammar verb for
// verb: ids are positional, `pages get` renders Markdown with a frontmatter
// title, and the REST surface that has no typed verb is reached through
// `ntn api` exactly as upstream reaches it. There is no `ntn blocks`/`ntn
// comments`/`ntn search`; those are `ntn api v1/blocks/...`, `ntn api
// v1/comments` and `ntn api v1/search`. Upstream's interactive and deploy
// verbs (`login`, `logout`, `update`, `workers`, `notion-as-code`, `doctor`)
// are out of scope for a virtualized CLI. Install with a NotionConfig.
export const NTN = new CLI({
  spec: new CommandSpec({
    name: 'ntn',
    arguments: [CLAP_VERSION_OPTION],
    description: 'Notion CLI (Beta)',
    usageStyle: UsageStyle.CLAP,
    subcommands: [
      new GroupedCommand({
        name: 'api',
        usageStyle: UsageStyle.CLAP,
        allowAbbrev: false,
        description: 'Call the public Notion API (beta)',
        groups: [
          [
            'PATH',
            'INPUT',
            '--data',
            '--method',
            '--spec',
            '--docs',
            '--file <PATH>',
            '--notion-version',
            '--help',
          ],
        ],
        arguments: [
          new Argument(['-d', '--data'], {
            metavar: 'JSON|@PATH|@-',
            help: 'Use a JSON string as the request body',
          }),
          new Argument(['-X', '--method'], { help: 'Override the inferred HTTP method' }),
          notionVersion(),
          new Argument(['-h', '--help'], { action: 'store_true', help: 'Print API help' }),
          API_PATH,
          API_INPUT,
        ],
      }),
      new CommandSpec({
        name: 'auth',
        description: 'Inspect authentication credentials',
        subcommands: [
          new GroupedCommand({
            name: 'token',
            description: 'Token display is unavailable in Mirage',
            groups: [['--json', '--plain']],
            arguments: [
              new Argument('--json', { action: 'store_true', help: 'Output as JSON' }),
              new Argument('--plain', {
                action: 'store_true',
                help: 'Output as plain text for piping',
              }),
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'datasources',
        description: 'Manage data sources',
        subcommands: [
          new GroupedCommand({
            name: 'query',
            description: 'Query pages in a data source',
            groups: [
              [
                'ID_OR_URL',
                '--limit',
                '--start-cursor',
                '--sort',
                '--filter',
                '--filter-file',
                '--notion-version',
                '--json',
                '--plain',
              ],
            ],
            arguments: [
              new Argument('--limit', { type: 'int', help: 'Maximum rows to return' }),
              new Argument('--start-cursor', { help: 'Cursor to resume from' }),
              new Argument(['-s', '--sort'], {
                action: 'append',
                metavar: 'SPEC',
                help: "'<property> [asc|desc]'",
              }),
              new Argument('--filter', { metavar: 'JSON', help: 'Filter as a JSON object' }),
              new Argument('--filter-file', {
                type: 'path',
                metavar: 'PATH',
                help: 'Read the filter from a file',
              }),
              jsonOut(),
              plain(),
              notionVersion(),
              DATA_SOURCE_ID,
            ],
          }),
          new GroupedCommand({
            name: 'resolve',
            description: 'Resolve a Notion database ID to its data source IDs',
            groups: [['ID', '--notion-version', '--json', '--plain']],
            arguments: [jsonOut(), plain(), notionVersion(), DATABASE_ID],
          }),
        ],
      }),
      new CommandSpec({
        name: 'files',
        description: 'Manage file uploads (beta)',
        subcommands: [
          new GroupedCommand({
            name: 'create',
            description: 'Create a file upload from stdin or an external URL',
            groups: [
              [
                '--filename',
                '--content-type',
                '--external-url',
                '--json',
                '--plain',
                '--notion-version',
              ],
            ],
            arguments: [
              new Argument('--filename', {
                metavar: 'NAME',
                help: 'Override the uploaded filename when reading file bytes from stdin',
              }),
              new Argument('--content-type', {
                metavar: 'MIME',
                help: 'Override the uploaded MIME type',
              }),
              new Argument('--external-url', {
                metavar: 'URL',
                help: 'Import a publicly accessible HTTPS file instead of reading bytes from stdin',
              }),
              jsonOut(),
              plain(),
              notionVersion(),
            ],
          }),
          new GroupedCommand({
            name: 'get',
            description: 'Retrieve a file upload by id',
            groups: [['UPLOAD_ID', '--json', '--plain', '--notion-version']],
            arguments: [UPLOAD_ID, jsonOut(), plain(), notionVersion()],
          }),
          new GroupedCommand({
            name: 'list',
            aliases: ['ls'],
            description: 'List file uploads',
            groups: [OUTPUT_GROUP],
            arguments: [jsonOut(), plain(), notionVersion()],
          }),
        ],
      }),
      new CommandSpec({
        name: 'pages',
        description: 'Manage pages',
        subcommands: [
          new GroupedCommand({
            name: 'get',
            description: 'Retrieve a page as Markdown',
            groups: [['PAGE_ID', '--json', '--notion-version']],
            arguments: [jsonOut(), notionVersion(), PAGE_ID],
          }),
          new GroupedCommand({
            name: 'create',
            description: 'Create a page from Markdown content',
            groups: [['--parent', '--content', '--notion-version', '--json', '--plain']],
            arguments: [
              content(),
              new Argument('--parent', { help: 'page:<id>, database:<id>, or data-source:<id>' }),
              jsonOut(),
              plain(),
              notionVersion(),
            ],
          }),
          new GroupedCommand({
            name: 'edit',
            description: "Edit a page's content from Markdown",
            groups: [
              [
                'PAGE_ID',
                '--content',
                '--allow-deleting-content',
                '--notion-version',
                '--json',
                '--plain',
              ],
            ],
            arguments: [
              content(),
              new Argument('--allow-deleting-content', {
                action: 'store_true',
                help: 'Allow replacement to delete protected page content',
              }),
              jsonOut(),
              plain(),
              notionVersion(),
              PAGE_ID,
            ],
          }),
          new GroupedCommand({
            name: 'trash',
            description: 'Trash a page',
            groups: [['PAGE_ID', '--yes', '--notion-version']],
            arguments: [
              new Argument('--yes', { action: 'store_true', help: 'Skip the confirmation prompt' }),
              notionVersion(),
              PAGE_ID,
            ],
          }),
        ],
      }),
      new GroupedCommand({
        name: 'whoami',
        description: 'Show the authenticated Notion user',
        groups: [OUTPUT_GROUP],
        arguments: [jsonOut(), plain(), notionVersion()],
      }),
    ],
  }),
  handlers: {
    api: new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./api.ts')).api)),
      write: true,
    }),
    'auth token': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./auth/token.ts')).token)),
    }),
    'datasources query': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./datasources/query.ts')).query)),
    }),
    'datasources resolve': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./datasources/resolve.ts')).resolve)),
    }),
    'pages get': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./pages/get.ts')).get)),
    }),
    'pages create': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./pages/create.ts')).create)),
      write: true,
    }),
    'pages edit': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./pages/edit.ts')).edit)),
      write: true,
    }),
    'pages trash': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./pages/trash.ts')).trash)),
      write: true,
    }),
    'files create': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./files/create.ts')).filesCreate)),
      write: true,
    }),
    'files get': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./files/get.ts')).filesGet)),
    }),
    'files list': new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./files/list.ts')).filesList)),
    }),
    whoami: new CLIHandler({
      fn: guarded(lazyVerb(async () => (await import('./whoami.ts')).whoami)),
    }),
  },
  configModel: NotionConfig,
  client: (config) => {
    const account = config as NotionConfig
    return new NotionClient(new HttpNotionTransport(account), account)
  },
})
