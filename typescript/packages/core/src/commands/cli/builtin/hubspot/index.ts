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
import { HubSpotClient } from '../../../../core/hubspot/client.ts'
import { HubSpotConfig } from '../../../../core/hubspot/config.ts'
import { ACTIVITIES } from '../../../../core/hubspot/constants.ts'
import { Argument, CommandSpec, UsageStyle } from '../../../spec/types.ts'
import { CLI, CLIHandler, lazyVerb } from '../../types.ts'

const FORMAT = new Argument('--format', {
  choices: ['jsonl', 'json', 'table'],
  help: 'How to print the result (default jsonl)',
})
const WRITE_FORMAT = new Argument('--format', {
  choices: ['jsonl', 'json'],
  help: 'How to print the result (default jsonl)',
})
const TYPE = new Argument('--type', {
  metavar: 'OBJECT_TYPE',
  required: true,
  help: 'Object type, such as contacts or deals',
})
const PROPERTIES = new Argument('--properties', {
  help: 'Properties to read, separated by commas',
})
const PAGE = [
  new Argument('--limit', { type: 'int', help: 'Most rows to read, up to 100' }),
  new Argument('--after', { help: 'Cursor of the page to read' }),
]
const FILTER = new Argument('--filter', {
  action: 'append',
  help: 'Conditions joined by AND, such as amount>1000; repeat for OR',
})
const PROPERTY = new Argument('--property', {
  action: 'append',
  help: 'name=value to set, repeatable',
})
const DRY_RUN = new Argument('--dry-run', {
  action: 'store_true',
  help: 'Show the change without making it',
})

// The program tree follows HubSpot's Agent CLI as its public guide and its
// skills (Apache-2.0, https://github.com/hubspot/agent-cli-skills) describe
// it. The install carries the account, so `auth`, `whoami` and `upgrade`
// are out of scope.
export const HUBSPOT = new CLI({
  spec: new CommandSpec({
    name: 'hubspot',
    usageStyle: UsageStyle.CLAP,
    arguments: [CLAP_VERSION_OPTION],
    description: 'Read and change HubSpot CRM records',
    subcommands: [
      new CommandSpec({
        name: 'objects',
        description: 'CRM records',
        subcommands: [
          new CommandSpec({
            name: 'types',
            description: 'List the object types',
            arguments: [FORMAT],
          }),
          new CommandSpec({
            name: 'list',
            description: 'List records',
            arguments: [TYPE, PROPERTIES, ...PAGE, FORMAT],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Read records by ID',
            arguments: [
              new Argument('id', { nargs: '*', metavar: 'IDS' }),
              TYPE,
              PROPERTIES,
              FORMAT,
            ],
          }),
          new CommandSpec({
            name: 'search',
            description: 'Find records by their properties',
            arguments: [
              TYPE,
              FILTER,
              PROPERTIES,
              new Argument('--sort', { help: 'Property to sort by' }),
              new Argument('--sort-dir', {
                choices: ['asc', 'desc'],
                help: 'Sort direction (default desc)',
              }),
              ...PAGE,
              FORMAT,
            ],
          }),
          new CommandSpec({
            name: 'count',
            description: 'Count records',
            arguments: [TYPE, FILTER, FORMAT],
          }),
          new CommandSpec({
            name: 'create',
            description: 'Create records',
            arguments: [TYPE, PROPERTY, DRY_RUN, WRITE_FORMAT],
          }),
          new CommandSpec({
            name: 'update',
            description: 'Change records, after a --dry-run',
            arguments: [
              new Argument('id', { nargs: '?', metavar: 'ID' }),
              TYPE,
              PROPERTY,
              DRY_RUN,
              new Argument('--digest', { help: 'Digest the --dry-run printed' }),
              new Argument('--confirm', { help: 'Record ID, or the number of records' }),
              WRITE_FORMAT,
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'properties',
        description: 'The properties of an object type',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: 'List properties',
            arguments: [TYPE, FORMAT],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Read a property',
            arguments: [new Argument('name', { metavar: 'NAME' }), TYPE, FORMAT],
          }),
          new CommandSpec({
            name: 'options-list',
            description: 'List the values a property allows',
            arguments: [new Argument('name', { metavar: 'NAME' }), TYPE, FORMAT],
          }),
        ],
      }),
      new CommandSpec({
        name: 'pipelines',
        description: 'Deal and ticket pipelines',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: 'List pipelines',
            arguments: [TYPE, FORMAT],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Read a pipeline',
            arguments: [new Argument('id', { metavar: 'PIPELINE_ID' }), TYPE, FORMAT],
          }),
          new CommandSpec({
            name: 'stages',
            description: "List a pipeline's stages",
            arguments: [
              TYPE,
              new Argument('--pipeline', { required: true, help: 'Pipeline ID' }),
              FORMAT,
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'associations',
        description: 'Links between records',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: 'List the records linked to one',
            arguments: [
              new Argument('--from', { required: true, help: 'Record, such as contacts:123' }),
              new Argument('--to', {
                required: true,
                help: 'Object type of the linked records',
              }),
              ...PAGE,
              FORMAT,
            ],
          }),
          new CommandSpec({
            name: 'create',
            description: 'Link records',
            arguments: [
              new Argument('--from', { help: 'Record, such as contacts:123' }),
              new Argument('--to', { help: 'Record, such as deals:456' }),
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'owners',
        description: 'Users who can own records',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: 'List owners',
            arguments: [...PAGE, FORMAT],
          }),
        ],
      }),
      new CommandSpec({
        name: 'activities',
        description: 'Calls, emails, notes, meetings and tasks',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a record's activities, newest first",
            arguments: [
              new Argument('--contact', { help: 'Contact ID' }),
              new Argument('--deal', { help: 'Deal ID' }),
              new Argument('--company', { help: 'Company ID' }),
              new Argument('--ticket', { help: 'Ticket ID' }),
              new Argument('--type', { help: 'Object type of --record' }),
              new Argument('--record', { help: 'ID of any record' }),
              new Argument('--activity-type', {
                choices: Object.keys(ACTIVITIES),
                help: 'Only this kind of activity',
              }),
              new Argument('--limit', { type: 'int', help: 'Most activities (default 100)' }),
              FORMAT,
            ],
          }),
        ],
      }),
    ],
  }),
  handlers: {
    'objects types': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).objectsTypes),
    }),
    'objects list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).objectsList),
    }),
    'objects get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).objectsGet),
    }),
    'objects search': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).objectsSearch),
    }),
    'objects count': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).objectsCount),
    }),
    'objects create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./writes.ts')).objectsCreate),
      write: true,
    }),
    'objects update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./writes.ts')).objectsUpdate),
      write: true,
    }),
    'properties list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).propertiesList),
    }),
    'properties get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).propertiesGet),
    }),
    'properties options-list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).propertiesOptions),
    }),
    'pipelines list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).pipelinesList),
    }),
    'pipelines get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).pipelinesGet),
    }),
    'pipelines stages': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).pipelinesStages),
    }),
    'associations list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).associationsList),
    }),
    'associations create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./writes.ts')).associationsCreate),
      write: true,
    }),
    'owners list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).ownersList),
    }),
    'activities list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).activitiesList),
    }),
  },
  configModel: HubSpotConfig,
  client: (config) => new HubSpotClient(config as HubSpotConfig),
})
