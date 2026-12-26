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

import { CLI, CLIHandler, OptionalCommandRoot, lazyVerb } from '../../types.ts'
import { Argument } from '../../../spec/index.ts'
import { CommandSpec, UsageStyle } from '../../../spec/types.ts'
import { HfAccountClient } from '../../../../core/hf_hub/client.ts'
import { HfConfig } from '../../../../core/hf_hub/config.ts'

const REPO_TYPE = new Argument(['--repo-type', '--type'], {
  choices: ['model', 'dataset', 'space'],
  default: 'model',
  metavar: 'REPO_TYPE',
  help: 'Repository type (model, dataset or space)',
})
const REVISION = new Argument('--revision', {
  metavar: 'REVISION',
  help: 'A branch name, a tag, or a commit hash',
})
const INCLUDE = new Argument('--include', {
  action: 'append',
  metavar: 'INCLUDE',
  help: 'Glob patterns to match files',
})
const EXCLUDE = new Argument('--exclude', {
  action: 'append',
  metavar: 'EXCLUDE',
  help: 'Glob patterns to exclude files',
})
const COMMIT_MESSAGE = new Argument('--commit-message', {
  metavar: 'COMMIT_MESSAGE',
  help: 'The summary of the generated commit',
})
const COMMIT_DESCRIPTION = new Argument('--commit-description', {
  metavar: 'COMMIT_DESCRIPTION',
  help: 'The description of the generated commit',
})
const CREATE_PR = new Argument('--create-pr', {
  action: 'store_true',
  help: 'Upload the content as a new Pull Request',
})
const QUIET = new Argument(['-q', '--quiet'], {
  action: 'store_true',
  help: 'Print only the path to the downloaded files',
})
const OUTPUT_OPTIONS = [
  new Argument('--format', {
    choices: ['auto', 'human', 'agent', 'json', 'quiet'],
    help: 'Output format (default auto)',
  }),
  new Argument('--json', { action: 'store_true', help: 'JSON output' }),
  new Argument(['-q', '--quiet'], { action: 'store_true', help: 'Quiet output' }),
]
const PRIVATE = new Argument('--private', {
  action: 'store_true',
  help: 'Create a private repo if it does not exist yet',
})

const REPO_ID = new Argument('REPO_ID')

const AUTH = new CommandSpec({
  name: 'auth',
  description: 'Manage authentication (login, logout, etc.).',
  subcommands: [
    new CommandSpec({
      name: 'whoami',
      arguments: OUTPUT_OPTIONS,
      description: 'Find out which huggingface.co account you are logged in as.',
    }),
    new CommandSpec({ name: 'list', description: 'List all stored access tokens' }),
  ],
})

const SPACE_SDK = new Argument('--space-sdk', {
  choices: ['gradio', 'streamlit', 'docker', 'static'],
  metavar: 'SPACE_SDK',
  help: 'SDK required when creating a Space with --type space',
})

const TAG = new Argument('TAG')

const REPO_TAG = new CommandSpec({
  name: 'tag',
  description: 'Manage tags for a repo on the Hub.',
  subcommands: [
    new CommandSpec({
      name: 'create',
      description: 'Create a tag for a repo.',
      arguments: [
        new Argument(['-m', '--message'], {
          metavar: 'MESSAGE',
          help: 'The description of the tag to create',
        }),
        REVISION,
        REPO_TYPE,
        REPO_ID,
        TAG,
      ],
    }),
    new CommandSpec({
      name: 'list',
      description: 'List tags for a repo.',
      arguments: [REPO_TYPE, REPO_ID],
    }),
    new CommandSpec({
      name: 'delete',
      description: 'Delete a tag from a repo.',
      arguments: [
        new Argument(['-y', '--yes'], {
          action: 'store_true',
          help: 'Answer Yes to prompts automatically',
        }),
        REPO_TYPE,
        REPO_ID,
        TAG,
      ],
    }),
  ],
})

const REPO = new OptionalCommandRoot({
  name: 'repos',
  aliases: ['repo'],
  description: 'Manage repos on the Hub.',
  subcommands: [
    new CommandSpec({
      name: 'create',
      description: 'Create a new repo on the Hub.',
      arguments: [
        REPO_TYPE,
        PRIVATE,
        SPACE_SDK,
        new Argument('--exist-ok', {
          action: 'store_true',
          help: 'Do not raise an error if repo already exists',
        }),
        new Argument('--resource-group-id', {
          metavar: 'RESOURCE_GROUP_ID',
          help: 'Resource group in which to create the repo. Resource groups is only available for Enterprise Hub organizations.',
        }),
        REPO_ID,
      ],
    }),
    deleteFiles('delete-files'),
    REPO_TAG,
  ],
})

function deleteFiles(name: string): CommandSpec {
  return new CommandSpec({
    name,
    description: 'Delete files from a repo on the Hub.',
    arguments: [
      REPO_TYPE,
      REVISION,
      COMMIT_MESSAGE,
      COMMIT_DESCRIPTION,
      CREATE_PR,
      REPO_ID,
      new Argument('PATTERNS', { nargs: '+' }),
    ],
  })
}

export const HF = new CLI({
  spec: new OptionalCommandRoot({
    name: 'hf',
    usageStyle: UsageStyle.CLICK,
    description: 'Hugging Face Hub CLI',
    epilog: 'Examples\n  $ hf download acme/model config.json --local-dir /work',
    subcommands: [
      AUTH,
      REPO,
      new CommandSpec({
        name: 'repo-files',
        description: 'Deprecated. Use repos delete-files.',
        subcommands: [deleteFiles('delete')],
      }),
      new CommandSpec({
        name: 'download',
        description: 'Download files from the Hub.',
        arguments: [
          REPO_TYPE,
          REVISION,
          INCLUDE,
          EXCLUDE,
          new Argument('--cache-dir', {
            type: 'path',
            metavar: 'CACHE_DIR',
            help: 'Workspace directory to hold the cache; defaults to HF_HUB_CACHE or HF_HOME/hub from the session',
          }),
          new Argument('--force-download', {
            action: 'store_true',
            help: 'Download even when the cache already holds the file',
          }),
          new Argument('--local-dir', {
            type: 'path',
            metavar: 'LOCAL_DIR',
            help: 'Download straight into this directory, with no cache in between',
          }),
          new Argument('--max-workers', {
            type: 'int',
            metavar: 'MAX_WORKERS',
            help: 'Maximum number of workers to use for downloading files. Default is 8.',
          }),
          new Argument('--dry-run', {
            action: 'store_true',
            help: 'Show the files and sizes without downloading',
          }),
          ...OUTPUT_OPTIONS,
          REPO_ID,
          new Argument('FILENAMES', { nargs: '*' }),
        ],
      }),
      new CommandSpec({
        name: 'upload',
        description: 'Upload a file or a folder to the Hub. Recommended for single-commit uploads.',
        arguments: [
          REPO_TYPE,
          REVISION,
          PRIVATE,
          INCLUDE,
          EXCLUDE,
          new Argument('--delete', {
            action: 'append',
            metavar: 'DELETE',
            help: 'Glob patterns for files to delete from the repo while committing',
          }),
          COMMIT_MESSAGE,
          COMMIT_DESCRIPTION,
          CREATE_PR,
          QUIET,
          REPO_ID,
          new Argument('LOCAL_PATH', { type: 'path', nargs: '?' }),
          new Argument('PATH_IN_REPO', { nargs: '?' }),
        ],
      }),
      new CommandSpec({ name: 'env', description: 'Print information about the environment.' }),
      new CommandSpec({
        name: 'version',
        aliases: ['--version'],
        description: 'Print information about the hf version.',
      }),
    ],
  }),
  handlers: {
    'auth whoami': new CLIHandler({
      fn: lazyVerb(async () => (await import('./auth.ts')).whoamiCmd),
    }),
    'auth list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./auth.ts')).listCmd),
    }),
    'repos create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./repo.ts')).createCmd),
      write: true,
    }),
    'repos tag create': new CLIHandler({
      fn: lazyVerb(async () => (await import('./repo.ts')).tagCreateCmd),
      write: true,
    }),
    'repos tag list': new CLIHandler({
      fn: lazyVerb(async () => (await import('./repo.ts')).tagListCmd),
    }),
    'repos tag delete': new CLIHandler({
      fn: lazyVerb(async () => (await import('./repo.ts')).tagDeleteCmd),
      write: true,
    }),
    'repos delete-files': new CLIHandler({
      fn: lazyVerb(async () => (await import('./files.ts')).deleteCmd),
      write: true,
    }),
    'repo-files delete': new CLIHandler({
      fn: lazyVerb(async () => (await import('./files.ts')).deleteCmd),
      write: true,
    }),
    download: new CLIHandler({
      fn: lazyVerb(async () => (await import('./download.ts')).downloadCmd),
      write: true,
    }),
    upload: new CLIHandler({
      fn: lazyVerb(async () => (await import('./upload.ts')).uploadCmd),
      write: true,
    }),
    env: new CLIHandler({
      fn: lazyVerb(async () => (await import('./env.ts')).envCmd),
    }),
    version: new CLIHandler({
      fn: lazyVerb(async () => (await import('./env.ts')).versionCmd),
    }),
  },
  configModel: HfConfig,
  client: (config) => new HfAccountClient(config as HfConfig),
})
