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

import { LinearAccessor } from '../../../../accessor/linear.ts'
import { HttpLinearTransport } from '../../../../core/linear/graphql.ts'
import { LinearConfig } from '../../../../core/linear/config.ts'
import { Argument, CommandSpec } from '../../../spec/types.ts'
import { CLI, CLIHandler, lazyVerb } from '../../types.ts'

const TEAM_OPTION = new Argument('--team', { required: true, help: 'Team key, name, or ID' })

const ARG = new Argument('text', { metavar: '', nargs: '*' })

// The fields `issue create` and `issue update` both set, as linear-cli
// spells them.
const FIELDS = [
  new Argument('--assignee', { help: 'Assignee, by email or user ID' }),
  new Argument('--state', { help: "Workflow state name on the issue's team" }),
  new Argument('--priority', { type: 'int', help: '0=none, 1=urgent, 2=high, 3=medium, 4=low' }),
  new Argument('--label', { action: 'append', help: 'Label name, repeatable' }),
  new Argument('--due-date', { help: 'Due date (YYYY-MM-DD)' }),
  new Argument('--parent', { help: 'Parent issue key or ID' }),
]

// The linear program tree, keeping the noun/verb grammar the mount
// commands already spoke (`linear issue create`, `linear team list`).
// Issues are addressed by positional key or ID (`linear issue get
// ENG-42`); free text (descriptions, comment bodies) comes from a flag
// or stdin. Install with a LinearConfig.
export const LINEAR = new CLI({
  spec: new CommandSpec({
    name: 'linear',
    description: 'Linear GraphQL API client',
    subcommands: [
      new CommandSpec({
        name: 'team',
        description: 'Manage teams',
        subcommands: [
          new CommandSpec({ name: 'list', description: 'List teams as JSON' }),
          new CommandSpec({
            name: 'get',
            description: 'Get one team by key, name, or ID',
            arguments: [ARG],
          }),
          new CommandSpec({
            name: 'members',
            description: "List a team's members",
            arguments: [ARG],
          }),
        ],
      }),
      new CommandSpec({
        name: 'issue',
        description: 'Manage issues',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's issues",
            arguments: [TEAM_OPTION],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Get one issue by key or ID',
            arguments: [ARG],
          }),
          new CommandSpec({
            name: 'create',
            description: 'Create an issue',
            arguments: [
              TEAM_OPTION,
              new Argument('--title', { required: true }),
              new Argument('--description', { help: 'Body text (or pipe via stdin)' }),
              ...FIELDS,
            ],
          }),
          new CommandSpec({
            name: 'update',
            description: 'Update an issue',
            arguments: [
              new Argument('--title'),
              new Argument('--description', { help: 'Body text (or pipe via stdin)' }),
              ...FIELDS,
              new Argument('--clear-due-date', {
                action: 'store_true',
                help: 'Remove the due date',
              }),
              new Argument('--clear-parent', {
                action: 'store_true',
                help: 'Remove the parent issue',
              }),
              ARG,
            ],
          }),
          new CommandSpec({
            name: 'assign',
            description: 'Assign an issue to a user',
            arguments: [new Argument('--assignee-id'), new Argument('--assignee-email'), ARG],
          }),
          new CommandSpec({
            name: 'transition',
            description: 'Move an issue to a workflow state',
            arguments: [new Argument('--state-id'), new Argument('--state-name'), ARG],
          }),
          new CommandSpec({
            name: 'set-priority',
            description: "Set an issue's priority",
            arguments: [
              new Argument('--priority', {
                type: 'int',
                required: true,
                help: '0=none, 1=urgent, 2=high, 3=medium, 4=low',
              }),
              ARG,
            ],
          }),
          new CommandSpec({
            name: 'set-project',
            description: 'Attach an issue to a project',
            arguments: [
              new Argument('--project', { help: 'Project ID' }),
              new Argument('--project-name', {
                help: "Project name, looked up on the issue's team",
              }),
              ARG,
            ],
          }),
          new CommandSpec({
            name: 'relation',
            description: 'Manage issue relations',
            subcommands: [
              new CommandSpec({
                name: 'add',
                description: 'Create an issue relation',
                arguments: [
                  new Argument('issue'),
                  new Argument('relation'),
                  new Argument('related'),
                ],
              }),
              new CommandSpec({
                name: 'list',
                description: 'List incoming and outgoing relations',
                arguments: [new Argument('issue')],
              }),
              new CommandSpec({
                name: 'delete',
                description: 'Delete an issue relation',
                arguments: [
                  new Argument('issue'),
                  new Argument('relation'),
                  new Argument('related'),
                  new Argument(['--yes', '-y', '-f', '--force', '--confirm'], {
                    action: 'store_true',
                    help: 'Confirm relation deletion',
                  }),
                ],
              }),
            ],
          }),
          new CommandSpec({
            name: 'add-label',
            description: 'Add a label to an issue',
            arguments: [
              new Argument('--label', { help: 'Label ID' }),
              new Argument('--label-name', { help: "Label name, looked up on the issue's team" }),
              ARG,
            ],
          }),
          new CommandSpec({
            name: 'remove-label',
            description: 'Remove a label from an issue',
            arguments: [
              new Argument('--label', { help: 'Label ID' }),
              new Argument('--label-name', { help: "Label name, looked up on the issue's team" }),
              ARG,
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
            arguments: [TEAM_OPTION],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Get one project by ID',
            arguments: [TEAM_OPTION, ARG],
          }),
        ],
      }),
      new CommandSpec({
        name: 'cycle',
        description: 'Manage cycles',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's cycles",
            arguments: [TEAM_OPTION],
          }),
          new CommandSpec({
            name: 'current',
            description: "Get a team's current cycle",
            arguments: [TEAM_OPTION],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Get one cycle by ID',
            arguments: [TEAM_OPTION, ARG],
          }),
        ],
      }),
      new CommandSpec({
        name: 'label',
        description: 'Manage labels',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's labels",
            arguments: [TEAM_OPTION],
          }),
        ],
      }),
      new CommandSpec({
        name: 'comment',
        description: 'Manage comments',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List an issue's comments",
            arguments: [ARG],
          }),
          new CommandSpec({
            name: 'add',
            description: 'Comment on an issue',
            arguments: [new Argument('--body', { help: 'Comment text (or pipe via stdin)' }), ARG],
          }),
          new CommandSpec({
            name: 'update',
            description: 'Edit a comment',
            arguments: [
              new Argument('--comment', { required: true, help: 'Comment ID' }),
              new Argument('--body', { help: 'Comment text (or pipe via stdin)' }),
            ],
          }),
        ],
      }),
      new CommandSpec({
        name: 'user',
        description: 'Manage users',
        subcommands: [
          new CommandSpec({ name: 'list', description: 'List workspace users' }),
          new CommandSpec({ name: 'get', description: 'Get one user by email', arguments: [ARG] }),
        ],
      }),
      new CommandSpec({
        name: 'document',
        description: 'Manage documents',
        subcommands: [
          new CommandSpec({
            name: 'list',
            description: "List a team's documents",
            arguments: [TEAM_OPTION],
          }),
          new CommandSpec({
            name: 'get',
            description: 'Get one document by ID',
            arguments: [TEAM_OPTION, ARG],
          }),
        ],
      }),
      new CommandSpec({
        name: 'search',
        description: 'Search issues by text',
        arguments: [new Argument('--query'), ARG],
      }),
    ],
  }),
  handlers: {
    'team list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).teamList),
    }),
    'team get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).teamGet),
    }),
    'team members': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).teamMembers),
    }),
    'issue list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).issueList),
    }),
    'issue get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).issueGet),
    }),
    'issue create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/create.ts')).create),
      write: true,
    }),
    'issue update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/update.ts')).update),
      write: true,
    }),
    'issue assign': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/assign.ts')).assign),
      write: true,
    }),
    'issue transition': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/transition.ts')).transition),
      write: true,
    }),
    'issue set-priority': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/set_priority.ts')).setPriority),
      write: true,
    }),
    'issue set-project': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/set_project.ts')).setProject),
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
    'issue add-label': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/add_label.ts')).addLabel),
      write: true,
    }),
    'issue remove-label': new CLIHandler({
      fn: lazyVerb(async () => (await import('./issue/remove_label.ts')).removeLabel),
      write: true,
    }),
    'project list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).projectList),
    }),
    'project get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).projectGet),
    }),
    'cycle list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cycleList),
    }),
    'cycle current': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cycleCurrent),
    }),
    'cycle get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).cycleGet),
    }),
    'label list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).labelList),
    }),
    'comment list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).commentList),
    }),
    'comment add': new CLIHandler({
      fn: lazyVerb(async () => (await import('./comment/add.ts')).add),
      write: true,
    }),
    'comment update': new CLIHandler({
      fn: lazyVerb(async () => (await import('./comment/update.ts')).update),
      write: true,
    }),
    'user list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).userList),
    }),
    'user get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).userGet),
    }),
    'document list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).documentList),
    }),
    'document get': new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).documentGet),
    }),
    search: new CLIHandler({
      fn: lazyVerb(async () => (await import('./reads.ts')).search),
    }),
  },
  configModel: LinearConfig,
  // The install's accessor: one transport every leaf rides, and `team list`'s team filter.
  accessor: (config) => {
    const cfg = config as LinearConfig
    const transport = new HttpLinearTransport({
      apiKey: cfg.apiKey,
      ...(cfg.baseUrl !== undefined && cfg.baseUrl !== '' ? { baseUrl: cfg.baseUrl } : {}),
      ...(cfg.timeout !== undefined ? { timeout: cfg.timeout } : {}),
    })
    return new LinearAccessor(transport, {
      ...(cfg.teamIds !== undefined ? { teamIds: cfg.teamIds } : {}),
    })
  },
})
