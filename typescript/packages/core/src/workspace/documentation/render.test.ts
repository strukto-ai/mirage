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

import { describe, expect, it } from 'vitest'
import { NTN } from '../../commands/cli/builtin/ntn/index.ts'
import { SEARCH } from '../../commands/cli/builtin/search/index.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { command } from '../../commands/config.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { ALL_COMMANDS } from '../../policy/builtin/output_cap.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { FileStat, FileType, Limit, MountMode, type PathSpec } from '../../types.ts'
import { norm } from '../../utils/path.ts'
import { BaseVFS } from '../../vfs/base.ts'
import { methodName } from '../../vfs/call.ts'
import { DifyVFS } from '../../vfs/dify/dify.ts'
import { NotionVFS } from '../../vfs/direct/notion.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SharePointVFS } from '../../vfs/sharepoint/sharepoint.ts'
import { Workspace } from '../workspace/workspace.ts'
import { CHANGES, INDEX_KEY } from './constants.ts'
import { buildCli } from '../../commands/cli/mcp/build.ts'
import type { MCPTool } from '../../commands/cli/mcp/types.ts'

const SUPPORTED = '## Supported Unix Commands for VFS'
const LIMITS = '## Limitations of Unix Commands for VFS'

const POST = command({
  name: 'post',
  vfs: 'dify',
  spec: new CommandSpec(),
  fn: () => [null, new IOResult()],
  write: true,
})

class TreeCopyVFS extends RAMVFS {
  override dirCopy(src: PathSpec, dst: PathSpec): Promise<void> {
    const store = this.accessor.store
    const [s, d] = [norm(src.mountPath), norm(dst.mountPath)]
    for (const key of [...store.dirs].filter((k) => k === s || k.startsWith(`${s}/`)))
      store.dirs.add(d + key.slice(s.length))
    for (const [key, data] of [...store.files].filter(([k]) => k.startsWith(`${s}/`)))
      store.files.set(d + key.slice(s.length), data)
    return Promise.resolve()
  }
}

// The text of one path's row in one of VFS.md's tables; an empty section is
// the first table.
function row(markdown: string, section: string, path: string): string {
  const body = section === '' ? markdown : (markdown.split(section)[1] ?? '')
  return (body.split(`| \`${path}\` | `)[1] ?? '').split(' |\n')[0] ?? ''
}

function dify(): DifyVFS {
  return new DifyVFS({ apiKey: 'k', baseUrl: 'https://dify.test', datasetId: 'd' })
}

const ACCOUNT = new CLI({
  spec: new CommandSpec({ name: 'acct', subcommands: [new CommandSpec({ name: 'list' })] }),
  handlers: { list: new CLIHandler({ fn: () => null }) },
  configModel: (input: Record<string, unknown>) => ({ token: String(input.token) }),
})

const TOOL = new CLI({
  spec: new CommandSpec({
    name: 'tool',
    arguments: [new Argument('--token', { required: true })],
    subcommands: [new CommandSpec({ name: 'run' })],
  }),
  handlers: { run: new CLIHandler({ fn: () => null }) },
})

const NOTES = new CLI({
  spec: new CommandSpec({
    name: 'notes',
    subcommands: [new CommandSpec({ name: 'show' }), new CommandSpec({ name: 'add' })],
  }),
  handlers: {
    show: new CLIHandler({ fn: () => null }),
    add: new CLIHandler({ fn: () => null, write: true }),
  },
})

function issueTool(i: number): MCPTool {
  const properties: Record<string, { type: string; description: string }> = {}
  for (let k = 0; k < 6; k++)
    properties[`field_${String(k)}`] = {
      type: 'string',
      description: `The ${String(k)}th field of the issue, as the API spells it.`,
    }
  return {
    name: `issue_action_${String(i)}`,
    description: `Do action ${String(i)} on an issue.\nWhen to use action ${String(i)}.`,
    inputSchema: { type: 'object', properties },
    annotations: { readOnlyHint: i % 2 === 0 },
  }
}

function flagsCli(tools: number): CLI {
  return buildCli({
    title: 'Issues',
    tools: Array.from({ length: tools }, (_, i) => issueTool(i)),
  })
}

// A service whose files a line reads, renames and deletes, with a whole-word
// search of its own.
class DocsVFS extends BaseVFS {
  override readonly name = 'docs'
  override readonly wholeWordSearch = true
  override readonly searchNeedsWalkLimit = true
  override vfsMd = '```text\n{prefix}\n  owned/\n```\n\n- `rm` a file to delete it.'

  override readdir(): Promise<FileStat[]> {
    return Promise.resolve([])
  }

  override stat(): Promise<FileStat> {
    return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
  }

  override read(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array())
  }

  override unlink(): Promise<void> {
    return Promise.resolve()
  }

  override rename(): Promise<void> {
    return Promise.resolve()
  }

  override filesContaining(): Promise<null> {
    return Promise.resolve(null)
  }
}

function gws(): CLI {
  const spec = new CommandSpec({
    name: 'gws',
    arguments: [new Argument('--format')],
    subcommands: [
      new CommandSpec({
        name: 'drive',
        subcommands: [
          new CommandSpec({ name: 'list', description: 'List files.' }),
          new CommandSpec({ name: 'delete', description: 'Delete one.' }),
        ],
      }),
    ],
  })
  return new CLI({
    spec,
    handlers: {
      'drive list': new CLIHandler({ fn: () => null }),
      'drive delete': new CLIHandler({ fn: () => null }),
    },
  })
}

const SETUP = 'echo hello > /m/f; mkdir /m/d0 /m/d1; echo x > /m/d1/a'
const RUNS: Record<string, string> = {
  '`>`': 'echo hi > /m/n',
  '`>>`': 'echo hi >> /m/f',
  '`tee`': 'echo hi | tee /m/t',
  '`tee -a`': 'echo hi | tee -a /m/f',
  '`touch` of a new file': 'touch /m/new',
  '`cp`': 'cp /m/f /m/c',
  '`cp -r`': 'cp -r /m/d1 /m/d3',
  '`mkdir`': 'mkdir /m/d',
  '`mv`': 'mv /m/f /m/g',
  '`rm`': 'rm /m/f',
  '`unlink`': 'unlink /m/f',
  '`rm -r`': 'rm -r /m/d1',
  '`rmdir`': 'rmdir /m/d0',
  '`truncate`': 'truncate -s 0 /m/f',
  '`sed -i`': 'sed -i s/h/j/ /m/f',
}

async function seeded(
  ops: readonly string[],
  vfs: RAMVFS = new RAMVFS(),
  profile: Record<string, unknown> | null = null,
): Promise<Workspace> {
  const seed = new Workspace({ '/m': [vfs, MountMode.WRITE] })
  expect((await seed.shell(SETUP)).exitCode).toBe(0)
  const base = BaseVFS.prototype as unknown as Record<string, unknown>
  for (const op of ops)
    (vfs as unknown as Record<string, unknown>)[methodName(op)] = base[methodName(op)]
  return new Workspace(
    { '/m': [vfs, MountMode.WRITE] },
    {
      mode: MountMode.WRITE,
      profiles: profile === null ? {} : { default: SessionProfile(profile) },
    },
  )
}

describe('vfsMd', () => {
  it('opens with its frontmatter', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    expect(await ws.vfsMd()).toMatch(
      /^---\nname: workspace-filesystem\ndescription: The virtual filesystem layout of this workspace\.\n---\n\n# Virtual Filesystem\n/,
    )
  })

  it('states each mount mode', async () => {
    const ws = new Workspace(
      {
        '/': [new RAMVFS(), MountMode.EXEC],
        '/data': [new RAMVFS(), MountMode.READ],
        '/scratch': [new RAMVFS(), MountMode.WRITE],
      },
      { mode: MountMode.WRITE },
    )
    expect(await ws.vfsMd()).toContain(
      '| Path | Description |\n| --- | --- |\n' +
        '| `/` | exec |\n' +
        '| `/data` | read |\n' +
        '| `/dev` | write |\n' +
        '| `/scratch` | write |\n',
    )
  })

  it('names a VFS only where it is more than plain files', async () => {
    class Searching extends RAMVFS {
      override filesContaining(): Promise<null> {
        return Promise.resolve(null)
      }
    }
    const ws = new Workspace(
      {
        '/': [new RAMVFS(), MountMode.WRITE],
        '/bucket': [Object.assign(new RAMVFS(), { name: 's3' }), MountMode.WRITE],
        '/docs': [new DocsVFS(), MountMode.READ],
        '/found': [Object.assign(new Searching(), { name: 'dropbox' }), MountMode.WRITE],
      },
      { mode: MountMode.WRITE },
    )
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('| `/bucket` | write |\n')
    expect(markdown).not.toContain('`s3`')
    expect(markdown).toContain('| `/docs` | `docs`, read |\n')
    expect(markdown).toContain('| `/found` | `dropbox`, write |\n')
  })

  it('shows a layout only where the VFS has one', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE], '/docs': [new DocsVFS(), MountMode.READ] },
      { mode: MountMode.WRITE },
    )
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('## VFS Layout\n\n### `/docs`\n\n```text\n/docs\n  owned/')
    expect(markdown).not.toContain('### `/`\n')
  })

  it('keeps literal braces', async () => {
    const ws = new Workspace(
      { '/sp': [new SharePointVFS({ accessToken: 'tok' }), MountMode.READ] },
      { mode: MountMode.READ },
    )
    expect(await ws.vfsMd()).toContain('/{site_name}/{library_name}/{path_to_file}')
    expect(await ws.vfsMd()).not.toContain('{prefix}')
  })

  it('says what each path supports', async () => {
    const ws = new Workspace(
      {
        '/': [new RAMVFS(), MountMode.WRITE],
        '/data': [new RAMVFS(), MountMode.READ],
        '/docs': [new DocsVFS(), MountMode.WRITE],
      },
      { mode: MountMode.WRITE },
    )
    const markdown = await ws.vfsMd()
    expect(row(markdown, SUPPORTED, '/')).toBe('Almost all Unix commands.')
    expect(row(markdown, SUPPORTED, '/docs')).toBe(
      'Commands that read files (`ls`, `cat`, `grep`, `find`, `jq` and the rest), and `mv`, `rm` and `unlink`. ' +
        '`grep -r` and `rg` with `-w` or `-x` ask `docs` which files may match.',
    )
    expect(row(markdown, LIMITS, '/data')).toMatch(/^Read only: no command changes files\./)
    expect(row(markdown, LIMITS, '/docs')).toMatch(
      /^Not supported: `>`, `>>`, `tee`, `tee -a`, `touch` of a new file, `cp`, `cp -r`, `mkdir`, `rm -r`, `rmdir`, `truncate`, `sed -i`\. For substring searches, `grep -r` and `rg` read every file\./,
    )
    expect(row(markdown, LIMITS, '/')).toMatch(
      /`grep -r`, `find` and `du` stop after 10000 files; a glob matching more, `tar -c`, `cp -r` and `rm -r` are refused\.$/,
    )
  })

  // Twin of test_vfs_md_leaves_out_a_cli_over_the_mount.
  it('leaves out a CLI over the mount', async () => {
    const ws = new Workspace({ '/kb': [dify(), MountMode.READ] })
    ws.registerCli('search', SEARCH)
    expect(await ws.vfsMd()).not.toContain('search')
  })

  it('names no command the profile denies', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({ commands: { rm: 'deny', grep: 'deny', tree: 'deny' } }),
        },
      },
    )
    const markdown = await ws.vfsMd()
    expect(markdown).not.toContain('`rm`')
    expect(markdown).not.toContain('`rm -r`')
    expect(markdown).toContain('`rmdir`')
    expect(markdown).not.toContain('`grep')
    expect(markdown).not.toContain('tree')
    expect(markdown).toContain('`find` and `du` stop after')
  })

  it('reads read where no command changes files', async () => {
    const ws = new Workspace({ '/kb': [dify(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('| `/kb` | `dify`, read |')
    expect(row(markdown, LIMITS, '/kb')).toMatch(/^Read only: no command changes files\./)
  })

  it("shows the user's own text", async () => {
    const docs = new DocsVFS()
    docs.vfsMd = '{prefix}/owned holds our team docs.'
    const ws = new Workspace({ '/docs': [docs, MountMode.READ] })
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('/docs/owned holds our team docs.')
    expect(markdown).not.toContain('<date>_<title>')
  })

  it('places a layout as Markdown', async () => {
    const docs = new DocsVFS()
    docs.vfsMd = 'Run:\n\n```sh\nls {prefix}\n```\n\n- Done.'
    const ws = new Workspace({ '/docs': [docs, MountMode.READ] })
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('### `/docs`\n\nRun:\n\n```sh\nls /docs\n```\n\n- Done.\n\n')
  })

  it('keeps a layout text under a fence-forming prefix', async () => {
    const ws = new Workspace({ '/a\n```': [new DocsVFS(), MountMode.READ] })
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('````text\n```text\n/a\n```\n  owned/')
    expect(markdown).toContain('`rm` a file to delete it.\n````')
  })

  it('keeps a layout text under a backtick prefix', async () => {
    const docs = new DocsVFS()
    docs.vfsMd = 'Run ``ls {prefix}/x`` or `ls`.'
    const ws = new Workspace({ '/mail``archive': [docs, MountMode.READ] })
    expect(await ws.vfsMd()).toContain('```text\nRun ``ls /mail``archive/x`` or `ls`.\n```')
  })

  it.each([
    [null, null, null],
    ['notion', 'mcp', null],
    ['ntn', 'mcp', null],
    ['ntn', 'ntn', '`ntn pages get <page-id>`'],
    ['work', 'ntn', '`work pages get <page-id>`'],
    ['w{prefix}$&', 'ntn', '`w{prefix}$& pages get <page-id>`'],
  ])('names a companion CLI only as installed (%s as %s)', async (head, program, note) => {
    const ws = new Workspace({ '/notion': [new NotionVFS({ apiKey: 'k' }), MountMode.READ] })
    if (head !== null && program === 'ntn') ws.registerCli(head, NTN, { apiKey: 'k' })
    if (head !== null && program === 'mcp') {
      ws.registerCli(head, buildCli({ title: 'Notion', tools: [issueTool(0)] }), {
        url: 'http://x/mcp',
      })
    }
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('data_source.json')
    if (note === null) expect(markdown).not.toContain('pages get')
    else expect(markdown.split('pages get').length - 1).toBe(1)
    if (note !== null) expect(markdown).toContain(note)
  })

  it('names each search command the profile allows', async () => {
    const ws = new Workspace(
      { '/docs': [new DocsVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: { default: SessionProfile({ commands: { rg: 'deny' } }) },
      },
    )
    const markdown = await ws.vfsMd()
    expect(markdown).not.toContain('`rg`')
    expect(markdown).toContain('`grep -r` with `-w` or `-x` asks `docs` which files may match.')
    expect(markdown).toContain('For substring searches, `grep -r` reads every file.')
  })

  it('follows a rule written for paths', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE], '/data': [new RAMVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({ commands: { rm: { decision: 'deny', paths: ['/data/*'] } } }),
        },
      },
    )
    const markdown = await ws.vfsMd()
    expect(row(markdown, SUPPORTED, '/')).toBe('Almost all Unix commands.')
    expect(row(markdown, SUPPORTED, '/data')).not.toContain('`rm`')
    expect(row(markdown, SUPPORTED, '/data')).toContain('`mv`')
  })

  it('summarizes nothing for an allow list', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: { default: SessionProfile({ commands: { '*': 'deny', cat: 'allow' } }) },
      },
    )
    expect(row(await ws.vfsMd(), SUPPORTED, '/')).toBe(
      'Commands that read files (`cat` and the rest), and `>` and `>>`.',
    )
  })

  it('counts a command an option only tightens', async () => {
    const ws = new Workspace(
      { '/docs': [new DocsVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: { '*': 'deny', cat: 'allow', rm: { '*': 'allow', '-r': 'deny' } },
          }),
        },
      },
    )
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('| `/docs` | `docs`, write |')
    expect(row(markdown, SUPPORTED, '/docs')).toBe(
      'Commands that read files (`cat` and the rest), and `rm`.',
    )
  })

  it('names no option the tree denies', async () => {
    const ws = new Workspace(
      { '/docs': [new DocsVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: { '*': 'deny', cat: 'allow', grep: { '*': 'allow', '-r': 'deny' } },
          }),
        },
      },
    )
    expect(await ws.vfsMd()).not.toContain('`grep -r`')
  })

  it('lists only permitted word and line flags', async () => {
    const ws = new Workspace(
      { '/docs': [new DocsVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: { grep: { '-r': { '-w': 'deny' } }, rg: { '-x': 'deny' } },
          }),
        },
      },
    )
    const markdown = await ws.vfsMd()
    const supported = row(markdown, SUPPORTED, '/docs')
    expect(supported).toContain('`grep -r` with `-x` asks `docs`')
    expect(supported).toContain('`rg` with `-w` asks `docs`')
    expect(supported).not.toContain('`-w` or `-x`')
  })

  it('omits indexed search when both flags are denied', async () => {
    const ws = new Workspace(
      { '/docs': [new DocsVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: {
              grep: { '-r': { '-w': 'deny', '-x': 'deny' } },
              rg: { '-w': 'deny', '-x': 'deny' },
            },
          }),
        },
      },
    )
    const markdown = await ws.vfsMd()
    const supported = row(markdown, SUPPORTED, '/docs')
    expect(supported).toContain('`grep`')
    expect(supported).not.toContain('which files may match')
    expect(row(markdown, LIMITS, '/docs')).not.toContain('For substring searches')
  })

  it("counts a writer of the mount's own", async () => {
    const ws = new Workspace({ '/kb': [dify(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    ws.mount('/kb').registerCommands(POST)
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('| `/kb` | `dify`, write |')
    expect(row(markdown, SUPPORTED, '/kb')).toContain('`post`')
    expect(row(markdown, LIMITS, '/kb')).toMatch(/^No Unix command changes files\./)
  })

  it('names no writer of a read-only mount', async () => {
    const ws = new Workspace({ '/kb': [dify(), MountMode.READ] })
    ws.mount('/kb').registerCommands(POST)
    expect(row(await ws.vfsMd(), SUPPORTED, '/kb')).not.toContain('`post`')
  })

  it('reads a tree leaf by leaf', async () => {
    const ws = new Workspace(
      { '/kb': [dify(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: { '*': 'deny', cat: 'allow', notes: { show: 'allow' } },
          }),
        },
      },
    )
    ws.mount('/kb').registerCommands([NOTES])
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('| `/kb` | `dify`, read |')
    expect(row(markdown, SUPPORTED, '/kb')).toContain('`notes`')
  })

  it('counts unlink as a change', async () => {
    const ws = new Workspace(
      { '/docs': [new DocsVFS(), MountMode.WRITE] },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', cat: 'allow', unlink: 'allow' } }),
        },
      },
    )
    const markdown = await ws.vfsMd()
    expect(markdown).toContain('| `/docs` | `docs`, write |')
    expect(row(markdown, SUPPORTED, '/docs')).toBe(
      'Commands that read files (`cat` and the rest), and `unlink`.',
    )
  })

  it('describes each path shown with its own mode', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE], '/data': [new RAMVFS(), MountMode.WRITE] },
      { mode: MountMode.WRITE },
    )
    await ws.setSessionProfile(
      ws.defaultSessionId,
      SessionProfile({ paths: { show: { '/data/public': 'r' } } }),
    )
    const markdown = await ws.vfsMd()
    expect(row(markdown, LIMITS, '/data/public')).toMatch(/^Read only: no command changes files\./)
    expect(row(markdown, SUPPORTED, '/data/public')).toMatch(/^Commands that read files/)
    await ws.close()
  })

  it('names no search a mount turned off', async () => {
    const docs = new DocsVFS()
    const ws = new Workspace(
      { '/docs': [docs, MountMode.READ, { [ALL_COMMANDS]: new Limit({ walkLimit: -1 }) }] },
      { mode: MountMode.READ },
    )
    expect(await ws.vfsMd()).not.toContain('search')
  })

  it.each([
    [[]],
    [['write']],
    [['write', 'append', 'pwrite', 'truncate']],
    [['mkdir']],
    [['unlink']],
    [['rmdir']],
    [['rm_r']],
    [['rmdir', 'rm_r']],
    [['rename']],
  ])('VFS.md says what each command runs on without %j', async (ops: string[]) => {
    expect(CHANGES.map((c) => c.label)).toEqual(Object.keys(RUNS))
    const limits = row(await (await seeded(ops)).vfsMd(), LIMITS, '/m')
    const missing = limits.includes('Not supported: ')
      ? ((limits.split('Not supported: ')[1] ?? '').split('.')[0]?.split(', ') ?? [])
      : []
    for (const [label, line] of Object.entries(RUNS)) {
      const result = await (await seeded(ops)).shell(line)
      expect([label, result.exitCode === 0]).toEqual([label, !missing.includes(label)])
    }
  })

  it('says cp -r copies a whole tree in one call', async () => {
    const ws = await seeded(['mkdir'], new TreeCopyVFS())
    expect(row(await ws.vfsMd(), LIMITS, '/m')).toMatch(/^Not supported: `mkdir`\. /)
    expect((await ws.shell('cp -r /m/d1 /m/d3')).exitCode).toBe(0)
    expect((await ws.shell('cat /m/d3/a')).stdoutText).toBe('x\n')
  })

  it('judges tee -a by its own ops', async () => {
    const ws = await seeded(['write'], new RAMVFS(), {
      commands: { '*': 'deny', cat: 'allow', tee: 'allow' },
    })
    const markdown = await ws.vfsMd()
    expect(row(markdown, SUPPORTED, '/m')).toContain('`tee -a`')
    expect(row(markdown, LIMITS, '/m')).toMatch(/^Not supported: `>`, `tee`\. /)
  })

  it('counts rm -r on a file where only unlink works', async () => {
    const ws = await seeded(['write', 'append', 'rmdir', 'rm_r'], new RAMVFS(), {
      commands: { '*': 'deny', cat: 'allow', rm: 'allow' },
    })
    expect(row(await ws.vfsMd(), '', '/m')).toBe('write')
    expect((await ws.shell('rm -r /m/f')).exitCode).toBe(0)
  })
})

const HEAD =
  '---\nname: workspace-commands\ndescription: The CLIs registered in this workspace and how to call them.\n---\n\n'

function drive(): CLI {
  return new CLI({
    spec: new CommandSpec({
      name: 'drv',
      subcommands: [
        new CommandSpec({
          name: 'files',
          subcommands: [new CommandSpec({ name: 'list' }), new CommandSpec({ name: 'delete' })],
        }),
        new CommandSpec({ name: 'about' }),
      ],
    }),
    handlers: {
      'files list': new CLIHandler({ fn: () => null }),
      'files delete': new CLIHandler({ fn: () => null }),
      about: new CLIHandler({ fn: () => null }),
    },
  })
}

describe('skillMd', () => {
  it('lists the CLIs the profile allows', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      { profiles: { default: SessionProfile({ commands: { hidden: 'deny' } }) } },
    )
    for (const name of ['shown', 'hidden'])
      ws.registerCli(
        name,
        new CLI({
          spec: new CommandSpec({
            name,
            subcommands: [new CommandSpec({ name: 'a' }), new CommandSpec({ name: 'b' })],
          }),
          handlers: {
            a: new CLIHandler({ fn: () => null }),
            b: new CLIHandler({ fn: () => null }),
          },
        }),
      )
    expect(await ws.skillMd()).toBe(HEAD + `# Commands\n\n${INDEX_KEY}\n\nshown (2): a b\n`)
  })

  it('lists a nested CLI by its first level', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli('drv', drive())
    expect(await ws.skillMd()).toMatch(/\n\ndrv \(2\): files about\n$/)
    expect((await ws.shell('drv files --help')).exitCode).toBe(0)
  })

  it('lists only a first level leading to an allowed leaf', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      { profiles: { default: SessionProfile({ commands: { drv: { about: 'deny' } } }) } },
    )
    ws.registerCli('drv', drive())
    expect(await ws.skillMd()).toMatch(/\n\ndrv \(1\): files\n$/)
  })

  it('lists a first level with any allowed leaf under it', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { drv: { files: { delete: 'deny' } } } }),
        },
      },
    )
    ws.registerCli('drv', drive())
    expect(await ws.skillMd()).toMatch(/\n\ndrv \(2\): files about\n$/)
  })

  it('indexes a leaf the profile allows, whose --help answers', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', drv: { about: 'allow' } } }),
        },
      },
    )
    ws.registerCli('drv', drive())
    expect(await ws.skillMd()).toMatch(/\n\ndrv \(1\): about\n$/)
    expect((await ws.shell('drv about --help')).exitCode).toBe(0)
  })

  it('keeps the pages where a listed name refuses --help', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', drv: { files: { list: 'allow' } } } }),
        },
      },
    )
    ws.registerCli('drv', drive())
    const skill = await ws.skillMd()
    expect((await ws.shell('drv files --help')).exitCode).not.toBe(0)
    expect(skill).toContain('# Available commands')
    expect(skill).toContain('## `drv files list`')
    expect(skill).not.toContain('delete')
    expect(skill).not.toContain('about')
  })

  it('keeps the pages of a CLI with a child that takes no --help', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli(
      'tool',
      new CLI({
        spec: new CommandSpec({
          name: 'tool',
          subcommands: [
            new CommandSpec({ name: 'raw', addHelp: false }),
            new CommandSpec({ name: 'plain' }),
          ],
        }),
        handlers: {
          raw: new CLIHandler({ fn: () => null }),
          plain: new CLIHandler({ fn: () => null }),
        },
      }),
    )
    const skill = await ws.skillMd()
    expect(skill).toContain('# Available commands')
    expect(skill).toContain('## `tool raw`')
    expect(skill).not.toContain('tool (')
  })

  it('keeps the pages where the profile refuses --help', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      { profiles: { default: SessionProfile({ commands: { drv: { about: { '-*': 'deny' } } } }) } },
    )
    ws.registerCli('drv', drive())
    expect((await ws.shell('drv about --help')).exitCode).not.toBe(0)
    const skill = await ws.skillMd()
    expect(skill).toContain('## `drv about`')
    expect(skill).not.toContain('drv (')
  })

  it('keeps the pages where a deeper subcommand takes no --help', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli(
      'tool',
      new CLI({
        spec: new CommandSpec({
          name: 'tool',
          subcommands: [
            new CommandSpec({
              name: 'group',
              subcommands: [
                new CommandSpec({ name: 'raw', addHelp: false }),
                new CommandSpec({ name: 'plain' }),
              ],
            }),
          ],
        }),
        handlers: {
          'group raw': new CLIHandler({ fn: () => null }),
          'group plain': new CLIHandler({ fn: () => null }),
        },
      }),
    )
    const skill = await ws.skillMd()
    expect(skill).toContain('## `tool group raw`')
    expect(skill).not.toContain('tool (')
  })

  it('keeps the page of a CLI whose root takes options', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli('tool', TOOL)
    expect(await ws.skillMd()).toBe(
      HEAD +
        '# Available commands\n\n' +
        'These commands are registered with this shell; `--help` after a command or subcommand shows its usage.\n\n' +
        '## `tool`\n\n```text\nusage: tool --token TOKEN [-h] {run} ...\n\n' +
        'commands:\n  run\n\noptions:\n  --token TOKEN  (required)\n' +
        '  -h, --help     Show this help and exit\n```\n',
    )
  })

  it('gives index lines beside the pages of other CLIs', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { fx: { 'issue-action-1': 'deny' } } }),
        },
      },
    )
    ws.registerCli('fx', flagsCli(3), { url: 'http://x/mcp' })
    ws.registerCli('tool', TOOL)
    expect(await ws.skillMd()).toContain(
      `# Commands\n\n${INDEX_KEY}\n\n` +
        'fx (2): issue-action-0 issue-action-2\n\n' +
        '## `tool`\n\n```text\nusage: tool',
    )
  })

  it('gives a CLI one line however many tools it has', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli('fx', flagsCli(200), { url: 'http://x/mcp' })
    const skill = await ws.skillMd()
    expect(skill.trimEnd().split('\n').at(-1)).toMatch(
      /^fx \(200\): issue-action-0 issue-action-1 /,
    )
    expect(skill).not.toContain('--field-0')
  })

  it('keeps the path to an allowed leaf', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', gws: { drive: { list: 'allow' } } } }),
        },
      },
    )
    ws.registerCli('gws', gws())
    const skill = await ws.skillMd()
    expect(skill).toContain('## `gws`\n')
    expect(skill).toContain('## `gws drive`\n')
    expect(skill).toContain('## `gws drive list`')
    expect(skill).not.toContain('delete')
  })

  it('keeps the options of a group above an allowed leaf', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', tool: { run: 'allow' } } }),
        },
      },
    )
    ws.registerCli('tool', TOOL)
    const skill = await ws.skillMd()
    expect(skill).toContain('## `tool`\n')
    expect(skill).toContain('--token')
    expect(skill).toContain('## `tool run`')
  })

  it('names no service CLI a path-hiding profile leaves out', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ paths: { hide: ['/vault'] }, commands: { '*': 'allow' } }),
        },
      },
    )
    ws.registerCli('acct', ACCOUNT, { token: 't' })
    expect(await ws.skillMd()).toMatch(/No CLIs are registered\.\n$/)
  })

  it('keeps a leaf its tree allows', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', gws: { drive: { list: 'allow' } } } }),
        },
      },
    )
    ws.registerCli('gws', gws())
    const skill = await ws.skillMd()
    expect(skill).toContain('## `gws drive list`')
    expect(skill).not.toContain('delete')
  })

  it('stops at the page of a command that answers --help', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli('gws', gws())
    const skill = await ws.skillMd()
    expect(skill).toContain('## `gws`\n')
    expect(skill).toContain('drive')
    expect(skill).not.toContain('## `gws drive')
  })

  it('keeps the page of a subcommand with no --help, however deep', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli(
      'tool',
      new CLI({
        spec: new CommandSpec({
          name: 'tool',
          arguments: [new Argument('--format')],
          subcommands: [
            new CommandSpec({
              name: 'group',
              subcommands: [
                new CommandSpec({ name: 'raw', description: 'Takes anything.', addHelp: false }),
                new CommandSpec({ name: 'plain', description: 'Takes nothing.' }),
              ],
            }),
          ],
        }),
        handlers: {
          'group raw': new CLIHandler({ fn: () => null }),
          'group plain': new CLIHandler({ fn: () => null }),
        },
      }),
    )
    const skill = await ws.skillMd()
    expect(skill).toContain('## `tool group raw`')
    expect(skill).not.toContain('## `tool group`\n')
    expect(skill).not.toContain('## `tool group plain`')
  })

  it('stops below the top where the profile allows only a group', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({ commands: { '*': 'deny', gws: { drive: 'allow' } } }),
        },
      },
    )
    ws.registerCli('gws', gws())
    const skill = await ws.skillMd()
    expect(skill).toContain('## `gws`\n')
    expect(skill).toContain('## `gws drive`\n')
    expect(skill).not.toContain('## `gws drive list`')
  })

  it('lists no denied subcommand', async () => {
    const ws = new Workspace(
      { '/': [new RAMVFS(), MountMode.WRITE] },
      {
        profiles: {
          default: SessionProfile({
            commands: { '*': 'deny', gws: { drive: { '*': 'allow', delete: 'deny' } } },
          }),
        },
      },
    )
    ws.registerCli('gws', gws())
    const skill = await ws.skillMd()
    expect(skill).toContain('## `gws drive`')
    expect(skill.toLowerCase()).not.toContain('delete')
  })

  it('says when no CLI is registered', async () => {
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
    expect(await ws.skillMd()).toMatch(/No CLIs are registered\.\n$/)
  })
})
