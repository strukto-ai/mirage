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
import { FileType, PathSpec } from '@struktoai/mirage-core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseCommand } from '@struktoai/mirage-core/commands/spec/parser'
import { cliSpecFor } from '@struktoai/mirage-core/commands/cli/specs'
import type * as CommitModule from '@struktoai/mirage-core/core/hf_hub/commit'
import { UsageError } from '@struktoai/mirage-core/commands/errors'
import { Files } from '@struktoai/mirage-core/workspace/files'
import { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { materialize } from '@struktoai/mirage-core/io/types'
import { yieldBytes } from '@struktoai/mirage-core/io/stream'
import type { CLIVerbFn } from '@struktoai/mirage-core/commands/cli/types'
import type { CommandFnResult, Context } from '@struktoai/mirage-core/commands/config'
import type { CommandSpec, FlagValue } from '@struktoai/mirage-core/commands/spec/types'
import { HfAccountClient } from '@struktoai/mirage-core/core/hf_hub/client'
import type { HfConfig } from '@struktoai/mirage-core/core/hf_hub/config'
import { HfHubError } from '@struktoai/mirage-core/core/hf_hub/transport'
import { EMPTY_COMMIT_WARNING } from '@struktoai/mirage-core/core/hf_hub/constants'
import { Absence } from '@struktoai/mirage-core/core/hf_hub/repo'
import type * as RepoModule from '@struktoai/mirage-core/core/hf_hub/repo'
import type * as TreeModule from '@struktoai/mirage-core/core/hf_hub/tree'
import { HF } from '../../../../clis/index.ts'
import { repoTypeOf } from '@struktoai/mirage-core/commands/cli/builtin/hf/client'
import { FlagView } from '@struktoai/mirage-core/commands/spec/flag_view'
import { refuseVariadic, selected } from '@struktoai/mirage-core/commands/cli/builtin/hf/download'
import { inRepoBase } from '@struktoai/mirage-core/commands/cli/builtin/hf/upload'
import { parseEntry } from '@struktoai/mirage-core/core/hf_hub/tree_entry'

// The verb hf registers for a leaf, whose module loads on the first call.
function leaf(path: string): (...args: Parameters<CLIVerbFn>) => Promise<CommandFnResult> {
  const fn = HF.handlers[path]?.fn
  if (fn === null || fn === undefined) throw new Error(`hf ${path} has no handler`)
  return async (...args) => fn(...args)
}

const createCmd = leaf('repos create')
const tagCreateCmd = leaf('repos tag create')
const tagDeleteCmd = leaf('repos tag delete')
const tagListCmd = leaf('repos tag list')
const listCmd = leaf('auth list')
const whoamiCmd = leaf('auth whoami')
const downloadCmd = leaf('download')
const uploadCmd = leaf('upload')
const envCmd = leaf('env')
const versionCmd = leaf('version')
const deleteCmd = leaf('repos delete-files')

const createRepoMock = vi.hoisted(() => vi.fn())
const createTagMock = vi.hoisted(() => vi.fn())
const deleteTagMock = vi.hoisted(() => vi.fn())
const listTagsMock = vi.hoisted(() => vi.fn())
const classifyAbsenceMock = vi.hoisted(() => vi.fn())
const fetchTreeMock = vi.hoisted(() => vi.fn())
const commitMock = vi.hoisted(() => vi.fn())
const whoamiMock = vi.hoisted(() => vi.fn())
const headCommitMock = vi.hoisted(() => vi.fn())

vi.mock('@struktoai/mirage-core/core/hf_hub/repo', async (orig) => ({
  ...(await orig<typeof RepoModule>()),
  classifyAbsence: classifyAbsenceMock,
  headCommit: headCommitMock,
}))

vi.mock('@struktoai/mirage-core/core/hf_hub/tree', async (orig) => ({
  ...(await orig<typeof TreeModule>()),
  fetchRepoTree: fetchTreeMock,
}))

vi.mock('@struktoai/mirage-core/core/hf_hub/commit', async (orig) => ({
  ...(await orig<typeof CommitModule>()),
  commit: commitMock,
}))

vi.mock('@struktoai/mirage-core/core/hf_hub/account', () => ({
  whoami: whoamiMock,
}))

vi.mock('@struktoai/mirage-core/core/hf_hub/admin', () => ({
  createRepo: createRepoMock,
  createTag: createTagMock,
  deleteTag: deleteTagMock,
  listTags: listTagsMock,
  whoami: vi.fn(),
}))

const CONFIG: HfConfig = { token: 'hf_test', endpoint: 'https://huggingface.co' }
const ANON: HfConfig = { endpoint: 'https://huggingface.co' }

function args(
  texts: string[] = [],
  flags: Record<string, FlagValue> = {},
  config: HfConfig = CONFIG,
  vfs?: Files,
  stdin?: string,
): [HfAccountClient, PathSpec[], string[], Context] {
  return [
    new HfAccountClient(config),
    [],
    texts,
    {
      argv: texts,
      flags,
      stdin: stdin === undefined ? null : yieldBytes(new TextEncoder().encode(stdin)),
      cwd: PathSpec.fromStrPath('/'),
      env: {},
      ...(vfs !== undefined ? { vfs } : {}),
    },
  ]
}

async function text(result: CommandFnResult): Promise<string> {
  if (result === null) throw new Error('verb produced no output')
  return new TextDecoder().decode(await materialize(result[0]))
}

function child(spec: CommandSpec, name: string): CommandSpec {
  const found = spec.subcommands.find((s) => s.name === name)
  if (found === undefined) throw new Error(`no subcommand ${name}`)
  return found
}

beforeEach(() => {
  createRepoMock.mockReset()
  createTagMock.mockReset()
  deleteTagMock.mockReset()
  listTagsMock.mockReset()
  classifyAbsenceMock.mockReset()
  fetchTreeMock.mockReset()
})

it('checks format conflicts before Click help and argument checks', async () => {
  const ws = new Workspace({})
  ws.registerCli('hub', HF, {})
  try {
    for (const [line, message] of [
      ['download --quiet -q', "'--quiet' and '-q' are mutually exclusive."],
      ['auth whoami -q --quiet --help', "'-q' and '--quiet' are mutually exclusive."],
      ['auth whoami --json --json', "'--json' and '--json' are mutually exclusive."],
      [
        'auth whoami --format json --format=agent',
        "'--format' and '--format' are mutually exclusive.",
      ],
      ['auth whoami --json --format=bad', "'--json' and '--format' are mutually exclusive."],
      ['auth whoami --format', "Option '--format' requires a value."],
      [
        'auth whoami --format=bad -q',
        "Invalid value for '--format': 'bad'. Valid values: agent, auto, human, json, quiet.",
      ],
    ] as const) {
      const result = await ws.shell('hub ' + line)
      expect(result.exitCode).toBe(2)
      expect(result.stdoutText).toBe('')
      expect(result.stderrText).toBe(`Error: ${message}\n`)
    }
    const bundled = await ws.shell('hub auth whoami -qq')
    expect(bundled.exitCode).toBe(2)
    expect(bundled.stderrText).toContain("Error: No such option '-q'.")
    const literal = await ws.shell('hub download --help -- --quiet -q')
    expect(literal.exitCode).toBe(0)
    expect(literal.stdoutText.startsWith('Usage: hub download')).toBe(true)
  } finally {
    await ws.close()
  }
})

describe('hf auth whoami', () => {
  it('can print machine-readable identity', async () => {
    whoamiMock.mockResolvedValue({ name: 'zoe', orgs: [{ name: 'acme' }] })
    expect(await text(await whoamiCmd(...args([], { quiet: true })))).toBe('zoe\n')
    expect(await text(await whoamiCmd(...args([], { json: true })))).toBe(
      '{"user": "zoe", "orgs": "acme"}\n',
    )
    expect(await text(await whoamiCmd(...args([], { format: 'agent' })))).toBe(
      'user=zoe orgs=acme\n',
    )
  })

  it('rejects conflicting output modes before auth', async () => {
    whoamiMock.mockClear()
    await expect(whoamiCmd(...args([], { format: 'auto', json: true }))).rejects.toThrow(
      'mutually exclusive',
    )
    expect(whoamiMock).not.toHaveBeenCalled()
  })

  it('labels the orgs the way upstream does', async () => {
    whoamiMock.mockResolvedValue({
      name: 'zoe',
      orgs: [{ name: 'acme' }, { name: 'widgets' }],
    })
    expect(await text(await whoamiCmd(...args()))).toBe(
      '✓ Logged in\n  user: zoe\n  orgs: acme,widgets\n',
    )
  })

  it('says nothing of orgs when there are none', async () => {
    whoamiMock.mockResolvedValue({ name: 'zoe', orgs: [] })
    expect(await text(await whoamiCmd(...args()))).toBe('✓ Logged in\n  user: zoe\n')
  })

  it('names a private endpoint, which every mirage install has', async () => {
    whoamiMock.mockResolvedValue({ name: 'zoe' })
    const config: HfConfig = { token: 'hf_test', endpoint: 'http://127.0.0.1:5199' }
    expect(await text(await whoamiCmd(...args([], {}, config)))).toBe(
      '✓ Logged in\n  user: zoe\n  endpoint: http://127.0.0.1:5199\n',
    )
  })

  it('reads the endpoint the way the request did', async () => {
    // An empty endpoint IS the public Hub -- the account substitutes API_BASE
    // and that is where whoami authenticated. Compared raw, the line would
    // announce a private endpoint with nothing after it for a request that
    // went to huggingface.co.
    whoamiMock.mockResolvedValue({ name: 'zoe' })
    const config: HfConfig = { token: 'hf_test', endpoint: '' }
    expect(await text(await whoamiCmd(...args([], {}, config)))).toBe('✓ Logged in\n  user: zoe\n')
  })

  it('prints an account without a name, and only the orgs that carry one', async () => {
    whoamiMock.mockResolvedValue({ orgs: ['acme', {}, { name: 'widgets' }] })
    expect(await text(await whoamiCmd(...args()))).toBe('✓ Logged in\n  user: \n  orgs: widgets\n')
  })
})

// Mirrors python's test_auth.py: a workspace has no token store, so the list
// is the install's one credential and never more.
describe('hf auth list', () => {
  it.each([
    [{ name: 'zoe' }, 'zoe'],
    [{}, 'install'],
  ])('reports the one install credential: %j', async (account, name) => {
    whoamiMock.mockResolvedValue(account)
    expect(await text(await listCmd(...args()))).toBe(
      `${'NAME'.padEnd(20)} TOKEN\n${name.padEnd(20)} ********\n`,
    )
  })

  it('is just a header without a token', async () => {
    expect(await text(await listCmd(...args([], {}, ANON)))).toBe(`${'NAME'.padEnd(20)} TOKEN\n`)
  })
})

describe('the hf program tree', () => {
  it('registers under its head word', () => {
    expect(cliSpecFor('hf')).toBe(HF)
  })

  it('declares a config model, which is what makes it an account CLI', () => {
    // git declares none and reads mounts instead; an account CLI reaches a
    // service and initializes from its install.
    expect(HF.configModel).not.toBeNull()
  })

  it('builds the account as the install client', () => {
    expect(HF.client(CONFIG)).toBeInstanceOf(HfAccountClient)
  })

  it('reads the repo type off the line, refusing a kind the Hub has none of', () => {
    expect(repoTypeOf(new FlagView({}))).toBe('model')
    expect(repoTypeOf(new FlagView({ repo_type: 'dataset' }))).toBe('dataset')
    expect(() => repoTypeOf(new FlagView({ repo_type: 'bucket' }))).toThrow(
      'invalid repo type: bucket',
    )
  })

  it('exposes repos commands and the repo alias', () => {
    const repos = child(HF.spec, 'repos')
    expect(repos.aliases).toEqual(['repo'])
    expect(repos.subcommands.map((s) => s.name)).toEqual(['create', 'delete-files', 'tag'])
    expect(HF.handlers['repos create']?.write).toBe(true)
    expect(HF.handlers['repos delete-files']?.write).toBe(true)
    expect(HF.handlers['repo-files delete']?.write).toBe(true)
    const tag = child(repos, 'tag')
    expect(HF.handlers['repos tag']).toBeUndefined()
    expect(tag.subcommands.map((s) => s.name)).toEqual(['create', 'list', 'delete'])
  })

  it('declares variadic filenames while continuing to parse flags', () => {
    const download = child(HF.spec, 'download')
    const parsed = parseCommand(
      download,
      ['acme/widget', 'one.json', '--revision', 'dev', 'two.json'],
      '/',
    )
    expect(parsed.args).toEqual([
      ['acme/widget', 'str'],
      ['one.json', 'str'],
      ['two.json', 'str'],
    ])
    expect(parsed.flags['--revision']).toBe('dev')
    expect(parsed.missingRequiredOperands).toEqual([])
    const deletion = child(child(HF.spec, 'repos'), 'delete-files')
    expect(parseCommand(deletion, ['acme/widget'], '/').missingRequiredOperands).toEqual([
      'PATTERNS',
    ])
    expect(
      parseCommand(deletion, ['acme/widget', '*.json', '*.txt'], '/').missingRequiredOperands,
    ).toEqual([])
  })

  it('uses the upstream repository option names', () => {
    const create = child(child(HF.spec, 'repos'), 'create')
    const names = create.arguments.flatMap((o) => o.names)
    expect(names).toEqual(expect.arrayContaining(['--type', '--repo-type', '--space-sdk']))
    expect(names).not.toContain('--space_sdk')
  })
})

describe('repos create', () => {
  it('prints the url the Hub answered', async () => {
    createRepoMock.mockResolvedValue({ url: 'https://hf.co/acme/widget' })
    expect(await text(await createCmd(...args(['acme/widget'])))).toBe(
      'https://hf.co/acme/widget\n',
    )
  })

  it('refuses a space without an sdk, naming the flag as typed', async () => {
    await expect(createCmd(...args(['acme/demo'], { repo_type: 'space' }))).rejects.toThrow(
      '--space-sdk',
    )
    await expect(
      createCmd(...args(['acme/demo'], { repo_type: 'space', space_sdk: '' })),
    ).rejects.toThrow('--space-sdk')
  })

  it('refuses without a token', async () => {
    await expect(createCmd(...args(['acme/widget'], {}, ANON))).rejects.toThrow(UsageError)
  })

  it('passes exist-ok through', async () => {
    createRepoMock.mockResolvedValue({})
    await createCmd(...args(['acme/widget'], { exist_ok: true }))
    const options = createRepoMock.mock.calls[0]?.[2] as { existOk?: boolean }
    expect(options.existOk).toBe(true)
  })

  it('falls back to the repo url it can derive', async () => {
    // The kind decides the path segment: a model sits at the origin root,
    // a dataset and a space under a plural one.
    createRepoMock.mockResolvedValue({})
    const out = await text(await createCmd(...args(['acme/rows'], { repo_type: 'dataset' })))
    expect(out).toBe('https://huggingface.co/datasets/acme/rows\n')
  })
})

describe('upstream variadic option lines', () => {
  it('lets a real filename operand through', () => {
    refuseVariadic(['a.txt'], '--include', ['*.json'])
  })

  it('refuses a glob-shaped operand, naming the spelling that works', () => {
    // Upstream's --include is nargs='*'; mirage's grammar has no variadic
    // option value, so the second pattern would land as a filename operand
    // and be looked for literally.
    expect(() => {
      refuseVariadic(['*.txt'], '--include', ['*.json'])
    }).toThrow("write --include '*.json' --include '*.txt'")
  })
})

describe('repos tag', () => {
  it('tags the named revision', async () => {
    const out = await text(
      await tagCreateCmd(...args(['acme/widget', 'v1'], { revision: 'dev', message: 'cut' })),
    )
    expect(out).toBe('Tag v1 created on acme/widget\n')
    expect(createTagMock.mock.calls[0]?.[4]).toBe('dev')
    expect(createTagMock.mock.calls[0]?.[5]).toBe('cut')
  })

  it('defaults to the default revision', async () => {
    await tagCreateCmd(...args(['acme/widget', 'v1']))
    expect(createTagMock.mock.calls[0]?.[4]).toBe('main')
  })

  it('prints one tag per line', async () => {
    listTagsMock.mockResolvedValue(['v1', 'v2'])
    expect(await text(await tagListCmd(...args(['acme/widget'])))).toBe('v1\nv2\n')
  })

  it('needs -y to delete, having no terminal to ask on', async () => {
    await expect(tagDeleteCmd(...args(['acme/widget', 'v1']))).rejects.toThrow('-y')
    expect(deleteTagMock).not.toHaveBeenCalled()
  })

  it('takes yes on stdin, which is where upstream reads it', async () => {
    await tagDeleteCmd(...args(['acme/widget', 'v1'], {}, CONFIG, undefined, 'y\n'))
    expect(deleteTagMock).toHaveBeenCalledTimes(1)
  })

  it('declines anything but yes', async () => {
    await expect(
      tagDeleteCmd(...args(['acme/widget', 'v1'], {}, CONFIG, undefined, 'n\n')),
    ).rejects.toThrow(UsageError)
    expect(deleteTagMock).not.toHaveBeenCalled()
  })

  it('deletes the tag with -y', async () => {
    const out = await text(await tagDeleteCmd(...args(['acme/widget', 'v1'], { yes: true })))
    expect(out).toBe('Tag v1 deleted on acme/widget\n')
    expect(deleteTagMock.mock.calls[0]?.slice(1, 3)).toEqual(['acme/widget', 'v1'])
  })
})

describe('path_in_repo', () => {
  it.each([
    ['', ''],
    ['.', ''],
    ['./', ''],
    ['/', ''],
    ['docs', 'docs'],
    ['/docs/', 'docs'],
    ['./docs', 'docs'],
    ['docs/../notes', 'notes'],
    ['a/b/c', 'a/b/c'],
  ])('normalizes %s to %s', (value, expected) => {
    // A Hub path is repo-relative with no leading slash and no `.` component.
    // Taking `hf upload repo /local .` literally stored every file under
    // `./`, which the resolve endpoint could not then find.
    expect(inRepoBase(value)).toBe(expected)
  })

  it.each(['..', '../out', 'docs/../../out'])('refuses %s, which climbs out', (value) => {
    expect(() => inRepoBase(value)).toThrow('stay inside the repository')
  })
})

describe('why nothing was selected', () => {
  const vfs = new Files(vi.fn())

  it.each([
    [Absence.REPO, [] as string[], 'Repository Not Found'],
    [Absence.REVISION, [] as string[], 'Invalid rev id'],
    [Absence.PRESENT, ['nope.txt'], 'Entry Not Found'],
  ])('reports %s as %s', async (absence, names, expected) => {
    fetchTreeMock.mockResolvedValue(new Map())
    classifyAbsenceMock.mockResolvedValue(absence)
    await expect(
      downloadCmd(
        ...args(
          ['acme/widget', ...names],
          { local_dir: PathSpec.fromStrPath('/work/out') },
          CONFIG,
          vfs,
        ),
      ),
    ).rejects.toThrow(expected)
  })
})

describe('a tree the Hub refuses', () => {
  const vfs = new Files(vi.fn())

  it.each([
    [401, ''],
    [403, ''],
    [404, 'RepoNotFound'],
    [404, 'RevisionNotFound'],
  ])('still names the absence for %i %s', async (status, code) => {
    fetchTreeMock.mockRejectedValue(new HfHubError('nope', status, code))
    classifyAbsenceMock.mockResolvedValue(Absence.REPO)
    await expect(
      downloadCmd(
        ...args(['acme/widget'], { local_dir: PathSpec.fromStrPath('/work/out') }, CONFIG, vfs),
      ),
    ).rejects.toThrow('Repository Not Found')
  })

  it('preserves the listing error even when the revision is visible', async () => {
    const refusal = new HfHubError('tree forbidden', 403)
    const dispatch = vi.fn()
    fetchTreeMock.mockRejectedValue(refusal)
    classifyAbsenceMock.mockResolvedValue(Absence.PRESENT)
    await expect(
      downloadCmd(
        ...args(
          ['acme/widget'],
          { local_dir: PathSpec.fromStrPath('/work/out') },
          CONFIG,
          new Files(dispatch),
        ),
      ),
    ).rejects.toBe(refusal)
    expect(classifyAbsenceMock).toHaveBeenCalledTimes(1)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('lets a server failure through', async () => {
    fetchTreeMock.mockRejectedValue(new HfHubError('boom', 500))
    await expect(
      downloadCmd(
        ...args(['acme/widget'], { local_dir: PathSpec.fromStrPath('/work/out') }, CONFIG, vfs),
      ),
    ).rejects.toThrow('boom')
    expect(classifyAbsenceMock).not.toHaveBeenCalled()
  })
})

describe('required operands', () => {
  // required positional arguments only refuses under the clap dialect, and hf is
  // argparse, so each leaf owns the check. Without it the line reached the
  // Hub and came back as an authentication error instead of naming the slot.
  it('names the one empty slot', async () => {
    await expect(tagCreateCmd(...args(['acme/widget']))).rejects.toThrow(
      'the following arguments are required: tag',
    )
    expect(createTagMock).not.toHaveBeenCalled()
  })

  it('names every empty slot', async () => {
    await expect(tagCreateCmd(...args([]))).rejects.toThrow('required: repo_id, tag')
  })

  it('refuses a delete with no tag', async () => {
    await expect(tagDeleteCmd(...args(['acme/widget'], { yes: true }))).rejects.toThrow(
      'required: tag',
    )
    expect(deleteTagMock).not.toHaveBeenCalled()
  })

  it('refuses a list with no repo', async () => {
    await expect(tagListCmd(...args([]))).rejects.toThrow('required: repo_id')
    expect(listTagsMock).not.toHaveBeenCalled()
  })
})

describe('operand and glob selection', () => {
  const tree = new Map([
    ['a.txt', { path: 'a.txt', type: 'file' }],
    ['sub', { path: 'sub', type: 'directory' }],
    ['sub/b.json', { path: 'sub/b.json', type: 'file' }],
  ] as [string, never][])

  it('downloads named files verbatim, ignoring include and exclude', () => {
    // Upstream downloads exactly the named files and does not then filter
    // them, so --include only ever narrows a whole-repo download.
    expect(selected(tree, ['sub/b.json'], ['*.txt'], ['sub/*'])).toEqual(['sub/b.json'])
  })

  it('drops directories from a whole-repo download', () => {
    expect(selected(tree, [], [], [])).toEqual(['a.txt', 'sub/b.json'])
  })
})

describe('where an upload lands', () => {
  // Upstream reads `path_in_repo` as the destination FILE for a file source
  // and as the destination FOLDER for a directory one; `_resolve_upload_paths`
  // only falls back to the basename when the operand is absent. Probed against
  // hf 0.35.3 pointed at the integ fake: `hf upload r ./a.txt docs` leaves a
  // tree of exactly ['docs']. Appending the basename either way stored it at
  // `docs/a.txt`, which the tree then reported as a directory and
  // `hf download` could not find at all.
  const tree: Record<string, { dir: boolean; data: string; kids: string[] }> = {
    '/work': { dir: true, data: '', kids: ['/work/a.txt', '/work/sub'] },
    '/work/sub': { dir: true, data: '', kids: ['/work/sub/b.txt'] },
    '/work/a.txt': { dir: false, data: 'alpha', kids: [] },
    '/work/sub/b.txt': { dir: false, data: 'beta', kids: [] },
  }
  const vfs = new Files(((op: string, spec: { virtual: string }) => {
    const node = tree[spec.virtual]
    if (node === undefined) {
      return Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' }))
    }
    if (op === 'stat') {
      return Promise.resolve([{ type: node.dir ? FileType.DIRECTORY : FileType.FILE }, null])
    }
    if (op === 'readdir') return Promise.resolve([node.kids, null])
    return Promise.resolve([new TextEncoder().encode(node.data), null])
  }) as never)

  const additions = async (local: string, ...inRepo: string[]): Promise<string[]> => {
    const [account, , texts, ctx] = args(['acme/widget', ...inRepo], {}, CONFIG, vfs)
    await uploadCmd(account, [PathSpec.fromStrPath(local)], texts, ctx)
    const call = commitMock.mock.calls[0]?.[1] as { additions: { path: string }[] }
    return call.additions.map((add) => add.path)
  }

  beforeEach(() => commitMock.mockReset())

  it.each([ANON, { ...ANON, token: '' }])(
    'refuses an anonymous upload before reading files (%j)',
    async (config) => {
      await expect(
        uploadCmd(...args(['acme/widget'], { create_pr: true }, config)),
      ).rejects.toThrow('requires a token')
    },
  )

  it('proposes the upload with the custom message and prints the pull request URL', async () => {
    const url = 'https://huggingface.co/acme/widget/discussions/33'
    commitMock.mockResolvedValue({ pullRequestUrl: url })
    const [account, , texts, ctx] = args(
      ['acme/widget'],
      { commit_message: 'Publish docs', create_pr: true },
      CONFIG,
      vfs,
    )
    const result = await uploadCmd(account, [PathSpec.fromStrPath('/work')], texts, ctx)
    expect(createRepoMock).not.toHaveBeenCalled()
    expect(await text(result)).toBe(`${url}\n`)
    expect(commitMock).toHaveBeenCalledTimes(1)
    expect(commitMock.mock.calls[0]?.[1]).toMatchObject({ message: 'Publish docs', createPr: true })
    expect(await materialize(result?.[1].stderr ?? null)).toHaveLength(0)
  })

  it('preserves a denied source before creating the repository', async () => {
    const refusal = Object.assign(new Error('source denied'), { code: 'EACCES' })
    const files = new Files(vi.fn().mockRejectedValue(refusal))
    const [account, , texts, ctx] = args(['acme/widget'], {}, CONFIG, files)
    await expect(
      uploadCmd(account, [PathSpec.fromStrPath('/work/a.txt')], texts, ctx),
    ).rejects.toBe(refusal)
    expect(createRepoMock).not.toHaveBeenCalled()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('puts a file AT path_in_repo', async () => {
    expect(await additions('/work/a.txt', 'docs')).toEqual(['docs'])
  })

  it('spreads a directory UNDER path_in_repo', async () => {
    expect(await additions('/work', 'docs')).toEqual(['docs/a.txt', 'docs/sub/b.txt'])
  })

  it('falls back to the basename when path_in_repo is absent', async () => {
    expect(await additions('/work/a.txt')).toEqual(['a.txt'])
  })

  it("deletes a folder's matching repo files, but none this commit re-adds", async () => {
    fetchTreeMock.mockResolvedValue(
      new Map([
        ['a.txt', parseEntry({ type: 'file', oid: 'oid-a', size: 1, path: 'a.txt' })],
        ['old.txt', parseEntry({ type: 'file', oid: 'oid-o', size: 1, path: 'old.txt' })],
      ]),
    )
    const [account, , texts, ctx] = args(['acme/widget'], { delete: ['*.txt'] }, CONFIG, vfs)
    await uploadCmd(account, [PathSpec.fromStrPath('/work')], texts, ctx)
    const call = commitMock.mock.calls[0]?.[1] as { deletions: string[] }
    expect(call.deletions).toEqual(['old.txt'])
  })

  it('needs a workspace', async () => {
    const [account, , texts, ctx] = args(['acme/widget'])
    await expect(
      uploadCmd(account, [PathSpec.fromStrPath('/work/a.txt')], texts, ctx),
    ).rejects.toThrow('hf upload needs a workspace to read from')
  })

  it('refuses a source that is not there, as upstream words each', async () => {
    const [account, , texts, ctx] = args(['acme/model'], {}, CONFIG, vfs)
    await expect(
      uploadCmd(account, [PathSpec.fromStrPath('/work/nope.txt')], texts, ctx),
    ).rejects.toThrow('/work/nope.txt: No such file or directory')
    await expect(uploadCmd(account, [], texts, ctx)).rejects.toThrow(
      "'model' is not a local file or folder. Please set local_path explicitly.",
    )
  })

  it('ignores a filter for a single file and warns of an empty commit, saying each', async () => {
    commitMock.mockResolvedValue(undefined)
    const [account, , texts, ctx] = args(
      ['acme/widget'],
      { include: ['*.md'], commit_message: '' },
      CONFIG,
      vfs,
    )
    const result = await uploadCmd(account, [PathSpec.fromStrPath('/work/a.txt')], texts, ctx)
    const call = commitMock.mock.calls[0]?.[1] as { message: string }
    expect(call.message).toBe('Update from mirage')
    expect(new TextDecoder().decode(await materialize(result?.[1].stderr ?? null))).toBe(
      'Ignoring --include since a single file is uploaded.\n' +
        'No files have been modified since last commit. Skipping to prevent empty commit.\n',
    )
  })
})

describe('hf env and version', () => {
  it('names the endpoint and whether a token is set', async () => {
    const shown = await text(await envCmd(...args()))
    expect(shown).toContain('- endpoint: https://huggingface.co\n- token: set\n')
    const anonymous = await text(await envCmd(...args([], {}, ANON)))
    expect(anonymous).toContain('- token: not set\n')
    expect(await text(await envCmd(...args([], {}, { token: '', endpoint: '' })))).toBe(anonymous)
  })

  it('names the program', async () => {
    expect(await text(await versionCmd(...args()))).toMatch(/^hf version \S+ \(mirage\)\n$/)
  })
})

describe('repos delete-files', () => {
  const TREE = new Map([
    ['a.txt', parseEntry({ type: 'file', oid: 'oid-a', size: 1, path: 'a.txt' })],
    ['sub/b.json', parseEntry({ type: 'file', oid: 'oid-b', size: 1, path: 'sub/b.json' })],
  ])

  it('commits the matches and names the commit', async () => {
    fetchTreeMock.mockResolvedValue(TREE)
    commitMock.mockResolvedValue({ commitUrl: 'https://hub/acme/w/commit/1' })
    expect(await text(await deleteCmd(...args(['acme/w', 'sub/*'])))).toBe(
      'Files correctly deleted from repo. Commit: https://hub/acme/w/commit/1.\n',
    )
  })

  it('makes no commit when nothing matches', async () => {
    // Upstream warns and names the commit the revision already points at.
    fetchTreeMock.mockResolvedValue(TREE)
    commitMock.mockResolvedValue(undefined)
    headCommitMock.mockResolvedValue('abc')
    const result = await deleteCmd(...args(['acme/w', 'nothing*']))
    expect(await text(result)).toBe(
      'Files correctly deleted from repo. Commit: https://huggingface.co/acme/w/commit/abc.\n',
    )
    expect(new TextDecoder().decode(await materialize(result?.[1].stderr ?? null))).toBe(
      'No files have been modified since last commit. Skipping to prevent empty commit.\n',
    )
  })

  it('only warns when there are no changes to propose', async () => {
    fetchTreeMock.mockResolvedValue(TREE)
    commitMock.mockResolvedValue(undefined)
    const result = await deleteCmd(...args(['acme/w', 'nothing*'], { create_pr: true }))
    expect(await text(result)).toBe('')
    expect(new TextDecoder().decode(await materialize(result?.[1].stderr ?? null))).toBe(
      EMPTY_COMMIT_WARNING,
    )
  })

  it('requires confirmation of the pull request even when the commit succeeded', async () => {
    fetchTreeMock.mockResolvedValue(TREE)
    commitMock.mockResolvedValue({ commitUrl: 'https://hub/acme/w/commit/1' })
    await expect(deleteCmd(...args(['acme/w', 'a.txt'], { create_pr: true }))).rejects.toThrow(
      'did not confirm a pull request',
    )
  })

  it('names the files in its default message, and passes a given one through', async () => {
    fetchTreeMock.mockResolvedValue(TREE)
    commitMock.mockReset()
    commitMock.mockResolvedValue({})
    expect(await text(await deleteCmd(...args(['acme/w', 'sub/*'], { commit_message: '' })))).toBe(
      'Files correctly deleted from repo. Commit: .\n',
    )
    await deleteCmd(...args(['acme/w', 'sub/*'], { commit_message: 'Tidy' }))
    const messages = commitMock.mock.calls.map((call) => (call[1] as { message: string }).message)
    expect(messages).toEqual(['Delete files sub/* with mirage', 'Tidy'])
  })

  it('needs its operands and a token', async () => {
    await expect(deleteCmd(...args(['acme/w']))).rejects.toBeInstanceOf(UsageError)
    await expect(deleteCmd(...args(['acme/w', 'a.txt'], {}, ANON))).rejects.toBeInstanceOf(
      UsageError,
    )
  })
})

it('uses the installed name in Click help at each level', async () => {
  const ws = new Workspace({})
  ws.registerCli('hub', HF, {})
  try {
    for (const [line, usage] of [
      ['hub --help', 'hub [OPTIONS] [COMMAND] [ARGS]...'],
      ['hub repos -h', 'hub repos [OPTIONS] [COMMAND] [ARGS]...'],
      ['hub repos tag -h', 'hub repos tag [OPTIONS] COMMAND [ARGS]...'],
      ['hub download -h', 'hub download [OPTIONS] REPO_ID [FILENAMES]...'],
      ['hub repos create --help', 'hub repos create [OPTIONS] REPO_ID'],
      ['hub repos delete-files -h', 'hub repos delete-files [OPTIONS] REPO_ID PATTERNS...'],
    ] as const) {
      const result = await ws.shell(line)
      const text = result.stdoutText
      expect(result.exitCode).toBe(0)
      expect(text.split('\n')[0]).toBe(`Usage: ${usage}`)
      expect(text).toContain('Options:')
      expect(text).toContain('-h, --help')
      if (line === 'hub --help') {
        expect(text).toContain('Main commands:')
        expect(text).toContain('Help commands:')
        expect(text).toContain('$ hub download')
      }
      if (line === 'hub repos create --help') {
        expect(text).toContain('Arguments:\n  REPO_ID  [required]')
        expect(text).toContain('--space-sdk')
      }
    }
    const manual = await ws.shell('man hub-download')
    expect(manual.exitCode).toBe(0)
    expect(manual.stdoutText).toContain('hub download [OPTIONS] REPO_ID [FILENAMES]...')
    const missing = await ws.shell('hub repos create --private')
    expect(missing.exitCode).toBe(2)
    expect(missing.stderrText).toContain('REPO_ID')
  } finally {
    await ws.close()
  }
})

it('uses the installed name and supported tree for Click refusals', async () => {
  const ws = new Workspace({})
  ws.registerCli('hub', HF, {})
  try {
    for (const command of [
      'hub',
      'hub auth',
      'hub repos',
      'hub repos tag',
      'hub repo-files',
      ...Object.keys(HF.handlers).map((path) => `hub ${path}`),
    ]) {
      const result = await ws.shell(`${command} --zz-mirage-invalid`)
      expect(result.exitCode).toBe(2)
      expect(result.stdoutText).toBe('')
      expect(result.stderrText.startsWith(`Usage: ${command} [OPTIONS]`)).toBe(true)
      expect(result.stderrText).toContain(`Try '${command} --help' for help.`)
      expect(result.stderrText).toContain("Error: No such option '--zz-mirage-invalid'.")
      if (command !== 'hub')
        expect(result.stderrText).toContain(`Run '${command} --help' for full details.`)
    }
    for (const [line, expected] of [
      ['repos bogus', "Error: No such command 'bogus'."],
      ['download --type', "Error: Option '--type' requires an argument."],
      ['download --max-workers x', "'x' is not a valid integer."],
      ['repos create --type bad', "'bad' is not one of 'model', 'dataset', 'space'."],
      ['repos create --private=x', "Error: Option '--private' does not take a value."],
      ['repos create --space_sdk', 'Did you mean: --space-sdk?'],
    ] as const) {
      const result = await ws.shell('hub ' + line)
      expect(result.exitCode).toBe(2)
      expect(result.stderrText).toContain(expected)
    }
  } finally {
    await ws.close()
  }
})
