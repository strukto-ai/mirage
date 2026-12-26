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
import { LinearClient } from '../../../../core/linear/client.ts'
import { HttpLinearTransport } from '../../../../core/linear/graphql.ts'
import { LinearConfig } from '../../../../core/linear/config.ts'
import {
  Argument,
  CommandSpec,
  type CommandSpecInit,
  NegativeNumberArgument,
  UsageStyle,
} from '../../../spec/types.ts'
import { CLI, CLIHandler, lazyVerb } from '../../types.ts'

const TEAM_OPTION = new Argument('--team', { required: true, help: 'Team key, name, or ID' })
const TEAM = new Argument('team', { metavar: 'TEAM', help: 'Team key, name, or ID' })
const ISSUE = new Argument('issue', {
  metavar: 'ISSUE',
  help: 'Issue key like ENG-123, or a Linear issue URL',
})
const RELATION_ARGUMENTS = [
  new Argument('issue', { metavar: 'ISSUE', help: 'Issue ID like ENG-123, or a URL' }),
  new Argument('relation', {
    metavar: 'RELATION',
    help: 'How ISSUE relates to RELATED [possible values: blocks, blocked-by, related, duplicate]',
  }),
  new Argument('related', { metavar: 'RELATED', help: 'The other issue' }),
]
const JSON = new Argument(['-j', '--json'], { action: 'store_true', help: 'Print JSON' })
const NO_PAGER = new Argument('--no-pager', {
  action: 'store_true',
  help: 'Do not page long output',
})
const YES = new Argument(['-y', '--yes'], {
  action: 'store_true',
  help: 'Do not ask for confirmation',
})
const BODY_FILE = new Argument('--body-file', {
  metavar: 'FILE',
  type: 'path',
  help: 'Read Markdown from a file (- for stdin)',
})
const BODY = new Argument(['-b', '--body'], {
  metavar: 'TEXT',
  help: 'Comment text in Markdown (or pipe via stdin)',
})
const FIELDS = [
  new Argument('--description-file', {
    metavar: 'FILE',
    type: 'path',
    help: 'Read Markdown from a file (- for stdin)',
  }),
  new Argument(['-d', '--description'], { help: 'Markdown description (or pipe via stdin)' }),
  new Argument(['-a', '--assignee'], { metavar: 'USER', help: 'Assignee name, email, ID or @me' }),
  new Argument(['-s', '--state'], { help: 'Workflow state name or type' }),
  new Argument(['-p', '--priority'], {
    help: 'Priority by name or number: 0 none, 1 urgent, 2 high, 3 medium, 4 low',
  }),
  new Argument(['-l', '--label'], {
    action: 'append',
    help: 'Set labels, replacing the current ones; repeatable',
  }),
  new Argument('--due-date', { metavar: 'DATE', help: 'Due date (YYYY-MM-DD)' }),
  new Argument('--parent', { metavar: 'ISSUE', help: 'Parent issue key' }),
  new Argument('--project', { help: 'Project ID or name' }),
]
const NO_INPUT = new Argument('--no-input', {
  action: 'store_true',
  help: 'Never prompt; fail instead when a required value is missing',
})

function withNoInput(node: CommandSpec): CommandSpec {
  const init: CommandSpecInit = node
  return new CommandSpec({
    ...init,
    arguments: [...node.arguments, NO_INPUT],
    subcommands: node.subcommands.map(withNoInput),
  })
}

function spec(): CommandSpec {
  return new CommandSpec({
    name: 'linear',
    arguments: [CLAP_VERSION_OPTION],
    description: 'Work with Linear from the command line',
    usageStyle: UsageStyle.CLAP,
    subcommands: [
      new CommandSpec({
        name: 'issue',
        description: 'Manage issues',
        subcommands: [
          new CommandSpec({
            name: 'list',
            aliases: ['mine'],
            description: 'List issues, assigned to you by default',
            arguments: [
              new Argument(['-s', '--state'], {
                action: 'append',
                metavar: 'STATE',
                help: 'Workflow state type, name or ID (repeatable, default unstarted)',
              }),
              new Argument('--all-states', {
                action: 'store_true',
                help: 'Include every workflow state',
              }),
              new Argument('--sort', {
                metavar: 'SORT',
                help: 'Order by priority (default) or manual position',
              }),
              TEAM_OPTION,
              new Argument('--assignee', {
                metavar: 'USER',
                help: 'Filter by username, email, name or @me',
              }),
              new Argument(['-A', '--all-assignees'], {
                action: 'store_true',
                help: 'Include every assignee',
              }),
              new Argument(['-U', '--unassigned'], {
                action: 'store_true',
                help: 'Only issues without an assignee',
              }),
              new Argument('--project', {
                metavar: 'PROJECT',
                help: 'Filter by project name or ID',
              }),
              new NegativeNumberArgument('--cycle', {
                metavar: 'CYCLE',
                help: 'Filter by cycle name, number, active, next, previous or offset',
              }),
              new Argument(['-l', '--label'], {
                action: 'append',
                metavar: 'LABEL',
                help: 'Require this label (repeat to require several)',
              }),
              new Argument('--created-after', {
                metavar: 'DATE',
                help: 'Created on or after a date (YYYY-MM-DD or RFC 3339)',
              }),
              new Argument('--updated-after', {
                metavar: 'DATE',
                help: 'Updated on or after a date (YYYY-MM-DD or RFC 3339)',
              }),
              new Argument('--limit', {
                metavar: 'LIMIT',
                help: 'Maximum issues to show (default 50, or all)',
              }),
              NO_PAGER,
              JSON,
            ],
          }),
          new CommandSpec({
            name: 'query',
            description: 'Search issues by text',
            arguments: [
              new Argument('--search', {
                required: true,
                help: 'Search issue titles and descriptions',
              }),
              new Argument('--search-comments', {
                action: 'store_true',
                help: 'Also search comments',
              }),
              new Argument('--all-teams', { action: 'store_true', help: 'Search across teams' }),
              new Argument('--team', { help: 'Restrict results to a team' }),
              JSON,
              NO_PAGER,
            ],
          }),
          new CommandSpec({
            name: 'view',
            description: 'Show an issue',
            arguments: [
              new Argument('issue', {
                metavar: 'ISSUE',
                nargs: '?',
                help: 'Issue key like ENG-123, or a Linear issue URL',
              }),
              new Argument('--no-comments', { action: 'store_true', help: 'Leave out comments' }),
              new Argument('--show-resolved-threads', {
                action: 'store_true',
                help: 'Include resolved comment threads',
              }),
              NO_PAGER,
              JSON,
              new Argument('--no-download', {
                action: 'store_true',
                help: 'Keep remote image and file URLs',
              }),
            ],
          }),
          new CommandSpec({
            name: 'create',
            description: 'Create an issue',
            arguments: [
              new Argument(['-t', '--title'], { required: true, help: 'Issue title' }),
              TEAM_OPTION,
              ...FIELDS,
              YES,
            ],
          }),
          new CommandSpec({
            name: 'update',
            description: 'Update an issue',
            arguments: [
              ISSUE,
              new Argument(['-t', '--title'], { help: 'New title' }),
              ...FIELDS,
              new Argument('--unassign', { action: 'store_true', help: 'Remove the assignee' }),
              new Argument('--add-label', {
                metavar: 'LABEL',
                action: 'append',
                help: 'Add a label, keeping the others; repeatable',
              }),
              new Argument('--remove-label', {
                metavar: 'LABEL',
                action: 'append',
                help: 'Remove a label, keeping the others; repeatable',
              }),
              new Argument('--clear-due-date', {
                action: 'store_true',
                help: 'Remove the due date',
              }),
              new Argument('--clear-parent', { action: 'store_true', help: 'Remove the parent' }),
              new Argument('--clear-project', {
                action: 'store_true',
                help: 'Remove the issue from its project',
              }),
            ],
          }),
          new CommandSpec({
            name: 'comment',
            description: 'Manage comments on an issue',
            subcommands: [
              new CommandSpec({
                name: 'list',
                description: "List an issue's comments",
                arguments: [ISSUE, JSON, NO_PAGER],
              }),
              new CommandSpec({
                name: 'add',
                description: 'Comment on an issue',
                arguments: [ISSUE, BODY, BODY_FILE, YES],
              }),
              new CommandSpec({
                name: 'update',
                description: 'Edit a comment',
                arguments: [
                  new Argument('comment', { metavar: 'COMMENT', help: 'Comment ID' }),
                  BODY,
                  BODY_FILE,
                  YES,
                ],
              }),
            ],
          }),
          new CommandSpec({
            name: 'relation',
            description: 'Manage issue relations',
            subcommands: [
              new CommandSpec({
                name: 'add',
                description: 'Relate two issues',
                arguments: RELATION_ARGUMENTS,
              }),
              new CommandSpec({
                name: 'list',
                description: "List an issue's relations",
                arguments: [
                  new Argument('issue', {
                    metavar: 'ISSUE',
                    nargs: '?',
                    help: 'Issue ID like ENG-123, or a URL',
                  }),
                ],
              }),
              new CommandSpec({
                name: 'delete',
                description: 'Remove a relation between two issues',
                arguments: [
                  ...RELATION_ARGUMENTS,
                  new Argument(['-y', '--yes', '-f', '--force', '--confirm'], {
                    action: 'store_true',
                    help: 'Do not ask for confirmation',
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'project',
        description: 'Manage projects',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's projects",
            arguments: [TEAM_OPTION, JSON],
          }),
          new CommandSpec({
            name: 'view',
            description: 'Show a project',
            arguments: [
              new Argument('project', { metavar: 'PROJECT', help: 'Project ID or name' }),
              JSON,
              NO_PAGER,
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'cycle',
        description: 'View team cycles',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's cycles",
            arguments: [TEAM_OPTION, JSON],
          }),
          new CommandSpec({
            name: 'view',
            description: 'Show a cycle',
            arguments: [
              new Argument('cycle', { metavar: 'CYCLE', help: 'Cycle name, number or active' }),
              TEAM_OPTION,
              JSON,
              NO_PAGER,
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'document',
        description: 'Manage documents',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's documents",
            arguments: [TEAM_OPTION, JSON],
          }),
          new CommandSpec({
            name: 'view',
            description: 'Show a document',
            arguments: [
              new Argument('document', { metavar: 'DOCUMENT', help: 'Document ID' }),
              JSON,
              NO_PAGER,
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'label',
        description: 'Manage issue labels',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's labels",
            arguments: [TEAM_OPTION, JSON],
          }),
        ],
      }),
      new CommandSpec({
        name: 'team',
        description: 'Manage teams',
        subcommands: [
          new CommandSpec({ name: 'list', description: 'List teams', arguments: [JSON] }),
          new CommandSpec({
            name: 'members',
            description: "List a team's members",
            arguments: [TEAM, JSON],
          }),
          new CommandSpec({
            name: 'states',
            description: "List a team's workflow states",
            arguments: [TEAM, JSON],
          }),
        ],
      }),
      new CommandSpec({
        name: 'user',
        description: 'List workspace members',
        subcommands: [
          new CommandSpec({ name: 'list', description: 'List workspace users', arguments: [JSON] }),
        ],
      }),
    ],
  })
}

export const LINEAR = new CLI({
  spec: withNoInput(spec()),
  handlers: {
    'issue list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).issueList),
    }),
    'issue query': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).issueQuery),
    }),
    'issue view': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).issueView),
    }),
    'issue create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/create.ts')).create),
      write: true,
    }),
    'issue update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/update.ts')).update),
      write: true,
    }),
    'issue comment list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).commentList),
    }),
    'issue comment add': new CLIHandler({
      fn: lazyVerb(async () => (await import('./comment/add.ts')).add),
      write: true,
    }),
    'issue comment update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./comment/update.ts')).update),
      write: true,
    }),
    'issue relation add': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/relation.ts')).add),
      write: true,
    }),
    'issue relation list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/relation.ts')).listRelations),
    }),
    'issue relation delete': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/relation.ts')).deleteRelation),
      write: true,
    }),
    'project list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).projectList),
    }),
    'project view': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).projectView),
    }),
    'cycle list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cycleList),
    }),
    'cycle view': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cycleView),
    }),
    'document list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).documentList),
    }),
    'document view': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).documentView),
    }),
    'label list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).labelList),
    }),
    'team list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).teamList),
    }),
    'team members': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).teamMembers),
    }),
    'team states': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).teamStates),
    }),
    'user list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).userList),
    }),
  },
  configModel: LinearConfig,
  // The install's client: one transport and team filter for all the commands.
  client: (config) => {
    const cfg = config as LinearConfig
    const transport = new HttpLinearTransport({
      apiKey: cfg.apiKey,
      ...(cfg.baseUrl !== undefined && cfg.baseUrl !== '' ? { baseUrl: cfg.baseUrl } : {}),
      ...(cfg.timeout !== undefined ? { timeout: cfg.timeout } : {}),
    })
    return new LinearClient(transport, {
      ...(cfg.teamIds !== undefined ? { teamIds: cfg.teamIds } : {}),
    })
  },
})
