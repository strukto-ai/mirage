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

import { readFileSync } from 'node:fs'
import { crc32, deflateRawSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { MountMode } from '../../../../types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { CommandSpec } from '../../../spec/types.ts'
import { OFFICE } from './index.ts'
import { officeCatalog, runCommand } from './run.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

const CASES: [string, number, string, string][] = [
  ['help --json --jsonl', 1, '', 'error: --json and --jsonl are mutually exclusive.\n'],
  ['create /w/t.xlsx', 0, 'Created: /w/t.xlsx\n', ''],
  ['add /w/t.xlsx /Sheet1', 1, '', 'Error: Either --type or --from must be specified.\n'],
  ['create /w/t.xlsx', 1, '', 'Error: File already exists: /w/t.xlsx. Use --force to overwrite.\n'],
  [
    'set /w/t.xlsx /Sheet1/A1 --prop value=42 --prop type=string',
    0,
    'Updated /Sheet1/A1: value=42, type=string (applied: type=String)\n',
    '',
  ],
  ['get /w/t.xlsx /Sheet1/A1', 0, '/Sheet1/A1 (cell) "42" type=String\n', ''],
  ['set /w/t.xlsx /Sheet1/B1 --prop value=3.5', 0, 'Updated /Sheet1/B1: value=3.5\n', ''],
  ['set /w/t.xlsx Sheet1!C1 --prop value=true', 0, 'Updated Sheet1!C1: value=true\n', ''],
  [
    'set /w/t.xlsx /Sheet1/A3 --prop value=2024-03-15',
    0,
    'Updated /Sheet1/A3: value=2024-03-15\n',
    '',
  ],
  [
    'get /w/t.xlsx /Sheet1/A3',
    0,
    '/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 numberformat=yyyy-mm-dd\n',
    '',
  ],
  ['set /w/t.xlsx /Sheet1/D1 --prop formula=B1*2', 0, 'Updated /Sheet1/D1: formula=B1*2\n', ''],
  ['get /w/t.xlsx /Sheet1/Z9', 0, '/Sheet1/Z9 (cell) "(empty)"\n', ''],
  [
    'get /w/t.xlsx /Sheet1',
    0,
    '/Sheet1 (sheet)\n/Sheet1/row[1] (row)\n/Sheet1/A1 (cell) "42" type=String\n/Sheet1/B1 (cell) "3.5" type=Number\n/Sheet1/C1 (cell) "true" type=String\n/Sheet1/D1 (cell) "7" type=Number formula=B1*2 computedValue=7 evaluated=true\n/Sheet1/row[3] (row)\n/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 numberformat=yyyy-mm-dd\n',
    '',
  ],
  ['get /w/t.xlsx /Sheet1 --depth 0', 0, '/Sheet1 (sheet) children=2\n', ''],
  [
    "get /w/t.xlsx | sed -E 's/ (created|modified)=[^ ]+//g'",
    0,
    '/ (workbook) author=OfficeCLI lastModifiedBy=OfficeCLI calc.fullPrecision=true calc.fullCalcOnLoad=true theme.name=Office Theme theme.colorScheme=Office theme.color.dk1=#000000 theme.color.lt1=#FFFFFF theme.color.dk2=#44546A theme.color.lt2=#E7E6E6 theme.color.accent1=#4472C4 theme.color.accent2=#ED7D31 theme.color.accent3=#A5A5A5 theme.color.accent4=#FFC000 theme.color.accent5=#5B9BD5 theme.color.accent6=#70AD47 theme.color.hlink=#0563C1 theme.color.folHlink=#954F72 theme.fontScheme=Office theme.font.major.latin=Calibri Light theme.font.major.eastAsia= theme.font.minor.latin=Calibri theme.font.minor.eastAsia= theme.formatScheme=Office extended.application=OfficeCLI/1.0.161\n/Sheet1 (sheet) children=2\n',
    '',
  ],
  [
    'get /w/t.xlsx /Sheet1/A1:B1',
    0,
    '/Sheet1/A1:B1 (range)\n/Sheet1/A1 (cell) "42" type=String\n/Sheet1/B1 (cell) "3.5" type=Number\n',
    '',
  ],
  [
    "query /w/t.xlsx 'cell:contains(4)'",
    0,
    '/Sheet1/A1 (cell) "42" type=String value=42\n/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 numberformat=yyyy-mm-dd value=45366\n',
    '',
  ],
  [
    "query /w/t.xlsx 'cell[value>10]'",
    0,
    '/Sheet1/A1 (cell) "42" type=String value=42\n/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 numberformat=yyyy-mm-dd value=45366\n',
    "Warning: non-numeric 'true' for 'value' at /Sheet1/C1\n",
  ],
  [
    'query /w/t.xlsx zzz',
    0,
    '',
    "No matches. Run 'officecli help xlsx query' for selector syntax.\n",
  ],
  [
    "query /w/t.xlsx 'cell[valu=1]'",
    0,
    '',
    "Warning: unknown key 'valu'. Available: computedValue, evaluated, formula, numberformat, numFmtId, text, type, value (did you mean 'value'?)\nNo matches. Run 'officecli help xlsx query' for selector syntax.\n",
  ],
  [
    "query /w/t.xlsx 'cell[type=Number'",
    1,
    '',
    'Error: Malformed selector: unclosed bracket in "cell[type=Number"\n',
  ],
  [
    'query /w/t.xlsx row',
    0,
    '/Sheet1/row[1] (row) children=4\n/Sheet1/row[3] (row) children=1\n',
    '',
  ],
  [
    'batch /w/t.xlsx --commands \'[{"command":"set","path":"/Sheet1/E1","props":{"value":"7"}},{"command":"get","path":"/Sheet1/E1"}]\'',
    0,
    '[1] Updated /Sheet1/E1: value=7\n[2] /Sheet1/E1 (cell) "7" type=Number\n\n\nBatch complete: 2 succeeded, 0 failed, 2 total\n',
    '',
  ],
  [
    'batch /w/t.xlsx --commands \'[{"command":"set","path":"/Sheet1/F1","props":{"value":"1"}},{"command":"set","path":"/Nope/A1","props":{"value":"1"}}]\'',
    1,
    '[1] Updated /Sheet1/F1: value=1\n[2] ERROR: Sheet not found: "Nope". Available sheets: [Sheet1]. Use DOM path "/Sheet1/A1" or Excel notation "Sheet1!A1".\n\nBatch complete: 1 succeeded, 1 failed, 2 total (atomic: no changes were applied)\n',
    '',
  ],
  ['get /w/t.xlsx /Sheet1/F1', 0, '/Sheet1/F1 (cell) "(empty)"\n', ''],
  [
    "batch /w/t.xlsx --commands '{}'",
    1,
    '',
    'Error: Batch input must be a JSON array. Got: object. Wrap a single item like [{"command":"get","path":"/"}].\n',
  ],
  [
    'set /w/t.xlsx /Sheet1 --prop hidden=true',
    1,
    '',
    "Error: Cannot hide sheet 'Sheet1': a workbook must keep at least one visible sheet, or Excel refuses to open the file. Unhide another sheet first.\n",
  ],
  [
    'set /w/t.xlsx /Sheet1/A1 --prop bogus=1',
    2,
    'Error: No properties applied to /Sheet1/A1\n',
    "UNSUPPORTED props: bogus (valid cell props: value, formula, type, clear, numberformat, numfmt, format). Run 'officecli help <format> <element>' to see valid props, or raw-set for raw XML.\n",
  ],
  [
    'set /w/t.xlsx /Sheet1/A1',
    1,
    '',
    'Error: No properties to set at /Sheet1/A1. Pass at least one --prop key=value.\n',
  ],
  ['set /w/none.xlsx /Sheet1/A1 --prop value=1', 1, '', 'Error: File not found: /w/none.xlsx\n'],
  [
    'set /w/t.xlsx /Nope/A1 --prop value=1',
    1,
    '',
    'Error: Sheet not found: "Nope". Available sheets: [Sheet1]. Use DOM path "/Sheet1/A1" or Excel notation "Sheet1!A1".\n',
  ],
  ['remove /w/t.xlsx /Sheet1/comment[1]', 1, '', 'Error: No comments found in sheet\n'],
  [
    'set /w/t.xlsx /Sheet1/E1 --prop value=8 --json',
    0,
    '{\n  "success": true,\n  "data": "Updated /Sheet1/E1: value=8",\n  "message": "Updated /Sheet1/E1: value=8"\n}\n',
    '',
  ],
  [
    'get /w/t.xlsx /Sheet1/E1 --json',
    0,
    '{\n  "success": true,\n  "data": {\n    "matches": 1,\n    "results": [\n      {\n        "path": "/Sheet1/E1",\n        "type": "cell",\n        "text": "8",\n        "preview": "E1",\n        "childCount": 0,\n        "format": {\n          "type": "Number"\n        },\n        "children": []\n      }\n    ]\n  }\n}\n',
    '',
  ],
  [
    'raw /w/t.xlsx',
    1,
    '',
    'Error: Unknown part: /document. Available: /workbook, /styles, /sharedstrings, /theme, /<SheetName>, /<SheetName>/drawing, /<SheetName>/chart[N], /chart[N], /<SheetName>/<relId>\n',
  ],
  [
    `raw /w/t.xlsx /Sheet1 --start 1 --end 1 --cols B | grep -o 'r="[^"]*"'`,
    0,
    'r="1"\nr="B1"\n',
    '',
  ],
]

// What OfficeCLI 1.0.161 answers, as integ's office_docx_set_move_swap_remove
// and office_word_moves_refuse_nesting pin it.
const PLACEMENTS: [string, number, string, string][] = [
  ['create /w/w4.docx', 0, 'Created: /w/w4.docx\n', ''],
  [
    'add /w/w4.docx /body --type paragraph --prop text=One',
    0,
    'Added paragraph at /body/p[@paraId=00100000]\n',
    '',
  ],
  [
    'add /w/w4.docx /body --type paragraph --prop text=Two',
    0,
    'Added paragraph at /body/p[@paraId=00100002]\n',
    '',
  ],
  [
    'add /w/w4.docx /body --type paragraph --prop text=Three',
    0,
    'Added paragraph at /body/p[@paraId=00100004]\n',
    '',
  ],
  ["move /w/w4.docx '/body/p[1]' --index 2", 0, 'Moved to /body/p[3]\n', ''],
  ["swap /w/w4.docx '/body/p[1]' '/body/p[2]'", 0, 'Swapped /body/p[2] <-> /body/p[1]\n', ''],
  [
    "move /w/w4.docx '/body/p[1]' --to '/body/p[2]'",
    1,
    '',
    'Error: Cannot move a paragraph into another paragraph (would create invalid <w:p><w:p>). To place after a paragraph, use `--after <path>`; to reorder within /body, omit --to.\n',
  ],
  ["move /w/w4.docx '/body/p[1]' --after '/body/p[1]'", 0, 'Moved to /body/p[1]\n', ''],
]

function workspace(): Workspace {
  const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('officecli', OFFICE)
  return ws
}

describe('office', () => {
  it('answers each line as OfficeCLI does', async () => {
    const ws = workspace()
    try {
      for (const [line, code, out, err] of CASES) {
        const result = await ws.shell(`officecli ${line}`)
        expect(
          [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)],
          line,
        ).toEqual([code, out, err])
      }
    } finally {
      await ws.close()
    }
  })

  it('uses OfficeCLI sections and optional slots in command help', async () => {
    const ws = workspace()
    try {
      const page = (await ws.shell('officecli --help')).stdoutText
      expect(page.startsWith('Description:\n  officecli: AI-friendly CLI')).toBe(true)
      expect(page).toContain('\nUsage:\n  officecli [command] [options]\n\nOptions:\n')
      expect(page).toContain('  --version       Show version information')
      expect(page).toContain('\nCommands:\n')
      expect(page).toContain('  swap <file> <path1> <path2>')
      for (const args of ['help get', 'get --help', '-? get', 'help get --json']) {
        const result = await ws.shell(`officecli ${args}`)
        expect(result.exitCode).toBe(0)
        expect(result.stdoutText).toBe(
          'Description:\n  Get a document node by path\n\n' +
            'Usage:\n  officecli get <file> [<path>] [options]\n\n' +
            'Arguments:\n' +
            '  <file>  Office document path (required even with open/close mode)\n' +
            '  <path>  DOM path [default: /]\n\n' +
            'Options:\n' +
            '  --depth <depth>  Depth of child nodes to include [default: 1]\n' +
            '  --json           Output as JSON (AI-friendly)\n' +
            '  -?, -h, --help   Show help and usage information\n\n',
        )
      }
    } finally {
      await ws.close()
    }
  })

  it('shows the relevant usage page before file access', async () => {
    const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      ws.registerCli('docs', OFFICE)
      for (const [args, error] of [
        ['', 'Required command was not provided.\n'],
        ['set', "Required argument missing for command: 'set'.\n".repeat(2)],
        [
          'raw /w/missing.xlsx --end 2147483648',
          "Cannot parse argument '2147483648' for option '--end' as expected type 'System.Nullable`1[System.Int32]'.\n",
        ],
        [
          'get /w/missing.xlsx --depth 1 --depth 2',
          "Option '--depth' expects a single argument but 2 were provided.\n",
        ],
        [
          'batch /w/missing.xlsx --input a --input b',
          "Option '--input' expects a single argument but 2 were provided.\n",
        ],
        [
          'get /w/missing.xlsx --depth many',
          "Cannot parse argument 'many' for option '--depth' as expected type 'System.Int32'.\n",
        ],
        ['batch /w/missing.xlsx --input', "Required argument missing for option: '--input'.\n"],
        ['create /w/new.xlsx stray --force', "Unrecognized command or argument 'stray'.\n"],
        [
          'remove /w/missing.xlsx /QA bad extra',
          "Unrecognized command or argument 'bad'.\nUnrecognized command or argument 'extra'.\n",
        ],
        ['create /w/new.xlsx -z', "Unrecognized command or argument '-z'.\n"],
      ] as const) {
        const result = await ws.shell(`docs ${args}`)
        expect(result.exitCode).toBe(1)
        expect(result.stderrText).toBe(error + '\n')
        const verb = args.split(' ')[0] ?? ''
        const page = await ws.shell(`docs ${verb} --help`)
        expect(result.stdoutText).toBe(
          (verb === 'create' || verb === 'remove' ? '\n' : '') + page.stdoutText,
        )
      }
      expect((await ws.shell('test ! -e /w/new.xlsx')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('preserves raw property bytes in text and escapes them in JSON', async () => {
    const ws = workspace()
    try {
      const command = 'officecli set /w/missing.xlsx /Sheet1/A1 --prop'
      const raw = await ws.shell(`${command} value=42 $'\\xff'`)
      expect(raw.exitCode).toBe(1)
      expect(raw.stderr).toEqual(
        encodeText("Error: Invalid --prop '\udcff': expected key=value.\n"),
      )
      const unknown = await ws.shell(`${command} $'--\\xff'`)
      expect(unknown.exitCode).toBe(1)
      expect(unknown.stderr).toEqual(encodeText("Error: Unrecognized option '--\udcff'.\n"))
      const structured = await ws.shell(`${command} value=42 $'\\xff' --json`)
      expect(structured.exitCode).toBe(1)
      expect(structured.stdoutText).toContain("Invalid --prop '\\udcff':")
    } finally {
      await ws.close()
    }
  })

  it('checks properties together before any write', async () => {
    const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      ws.registerCli('docs', OFFICE)
      expect((await ws.shell('docs create /w/t.xlsx')).exitCode).toBe(0)
      const cell = '/w/t.xlsx /Sheet1/A1'
      expect((await ws.shell(`docs set ${cell} --prop=value=42 type=string`)).exitCode).toBe(0)
      const page = await ws.shell('docs set --help')
      for (const flag of ['-h', '-?', '--help']) {
        const help = await ws.shell(`docs set ${cell} --prop value=bad ${flag}`)
        expect(help.exitCode).toBe(0)
        expect(help.stdoutText).toBe(page.stdoutText)
      }
      const missing = await ws.shell(`docs set ${cell} --prop --help`)
      expect(missing.exitCode).toBe(1)
      expect(missing.stderrText).toBe("Error: Unrecognized option '--help'.\n")
      const bad = await ws.shell(`docs set ${cell} --prop value=bad stray`)
      expect(bad.exitCode).toBe(1)
      expect(bad.stderrText).toBe("Error: Invalid --prop 'stray': expected key=value.\n")
      const empty = await ws.shell(`docs set ${cell} --prop =bad --json`)
      expect(empty.exitCode).toBe(1)
      expect(empty.stdoutText).toContain('"code": "invalid_value"')
      expect(empty.stderrText).toBe('')
      expect((await ws.shell(`docs set ${cell} --prop stray --json`)).stdoutText).toContain(
        '"code": "invalid_argument"',
      )
      expect((await ws.shell('docs create /w/t.xlsx stray --force')).exitCode).toBe(1)
      expect((await ws.shell(`docs get ${cell}`)).stdoutText).toBe(
        '/Sheet1/A1 (cell) "42" type=String\n',
      )
    } finally {
      await ws.close()
    }
  })

  it('separates unknown option diagnostics from help and refuses writes before I/O', async () => {
    const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      ws.registerCli('docs', OFFICE)
      const root = await ws.shell('docs --unknown')
      expect(root.exitCode).toBe(1)
      expect(root.stdoutText.startsWith('\nDescription:\n  docs:')).toBe(true)
      expect(root.stderrText).toBe(
        "Required command was not provided.\nUnrecognized command or argument '--unknown'.\n\n",
      )
      for (const { name: verb } of OFFICE.spec.subcommands) {
        const result = await ws.shell(`docs ${verb} --unknown`)
        expect(result.exitCode).toBe(1)
        if (['get', 'raw'].includes(verb)) {
          expect(result.stderrText).toBe('Error: File not found: /--unknown\n')
        } else if (['query', 'set', 'add', 'move', 'remove', 'swap'].includes(verb)) {
          const count = verb === 'swap' ? 2 : 1
          expect(result.stderrText).toBe(
            `Required argument missing for command: '${verb}'.\n`.repeat(count) + '\n',
          )
          expect(result.stdoutText).toBe((await ws.shell(`docs ${verb} --help`)).stdoutText)
        } else {
          expect(result.stdoutText).toBe('')
        }
      }
      for (const line of ['create /w/book.xlsx --unknown', 'create /w/book.xlsx --for']) {
        expect((await ws.shell(`docs ${line}`)).exitCode).toBe(1)
        expect((await ws.shell('test ! -e /w/book.xlsx')).exitCode).toBe(0)
      }
      expect((await ws.shell('docs create /w/book.xlsx')).exitCode).toBe(0)
      expect((await ws.shell('docs get /w/book.xlsx / --unknown')).exitCode).toBe(1)
      const refused = await ws.shell('docs set /w/book.xlsx /Sheet1/A1 --prop value=x --unknown')
      expect(refused.exitCode).toBe(1)
      const cell = await ws.shell('docs get /w/book.xlsx /Sheet1/A1')
      expect(cell.stdoutText).toBe('/Sheet1/A1 (cell) "(empty)"\n')
    } finally {
      await ws.close()
    }
  })

  it('uses the registered CLI name in help and recovery commands', async () => {
    const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      for (const name of ['docs', 'office']) ws.registerCli(name, OFFICE)
      for (const name of ['docs', 'office']) {
        for (const [args, usage] of [
          ['--help', `Usage:\n  ${name} [command] [options]`],
          ['help', `Schema reference: ${name} help `],
          ['help query', `Usage:\n  ${name} query <file> <selector>`],
          ['query -h', `Usage:\n  ${name} query <file> <selector>`],
          ['help docx move', `Element reference: ${name} help docx `],
          ['help docx query', `Run '${name} help docx query <element>'`],
          ['help xlsx cell', `${name} set `],
        ] as const) {
          const result = await ws.shell(`${name} ${args}`)
          expect(result.exitCode).toBe(0)
          const page = DEC.decode(result.stdout)
          expect(page).toContain(usage)
          expect(page).not.toContain('officecli ')
        }
        await ws.shell(`${name} create /w/${name}.xlsx`)
        const query = await ws.shell(`${name} query /w/${name}.xlsx 'cell[value=absent]'`)
        expect(DEC.decode(query.stderr)).toContain(`${name} help xlsx query`)
        const missing = await ws.shell(`${name} get /w/missing.xlsx / --json`)
        expect(DEC.decode(missing.stdout)).toContain(`${name} create <path>`)
      }
    } finally {
      await ws.close()
    }
  })

  it('replaces the workbook under create --force', async () => {
    const ws = workspace()
    try {
      await ws.shell('officecli create /w/t.xlsx')
      await ws.shell('officecli set /w/t.xlsx /Sheet1/A1 --prop value=1')
      expect((await ws.shell('officecli create /w/t.xlsx --force')).exitCode).toBe(0)
      const cell = await ws.shell('officecli get /w/t.xlsx /Sheet1/A1')
      expect(DEC.decode(cell.stdout)).toBe('/Sheet1/A1 (cell) "(empty)"\n')
    } finally {
      await ws.close()
    }
  })

  it('reads batch items from an input file and from stdin', async () => {
    const ws = workspace()
    try {
      await ws.shell('officecli create /w/t.xlsx')
      const item = '[{"command":"set","path":"/Sheet1/A1","props":{"value":"5"}}]'
      await ws.shell(`echo '${item}' > /w/in.json`)
      const fromFile = await ws.shell('officecli batch /w/t.xlsx --input /w/in.json')
      expect(fromFile.exitCode).toBe(0)
      expect(DEC.decode(fromFile.stdout).startsWith('[1] Updated /Sheet1/A1: value=5\n')).toBe(true)
      const piped = await ws.shell(
        `echo '[{"command":"get","path":"/Sheet1/A1"}]' | officecli batch /w/t.xlsx`,
      )
      expect(DEC.decode(piped.stdout).startsWith('[1] /Sheet1/A1 (cell) "5" type=Number\n')).toBe(
        true,
      )
      const missing = await ws.shell('officecli batch /w/t.xlsx --input /w/missing.json')
      expect([missing.exitCode, DEC.decode(missing.stderr)]).toEqual([
        1,
        'Error: Input file not found: /w/missing.json\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('answers add, move and swap as OfficeCLI does', async () => {
    const ws = workspace()
    try {
      for (const [line, code, out, err] of PLACEMENTS) {
        const result = await ws.shell(`officecli ${line}`)
        expect(
          [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)],
          line,
        ).toEqual([code, out, err])
      }
    } finally {
      await ws.close()
    }
  })

  it('reads batch items from stdin under --input -', async () => {
    const ws = workspace()
    try {
      await ws.shell('officecli create /w/t.xlsx')
      await ws.shell('officecli set /w/t.xlsx /Sheet1/A1 --prop value=5')
      const piped = await ws.shell(
        `echo '[{"command":"get","path":"/Sheet1/A1"}]' | officecli batch /w/t.xlsx --input -`,
      )
      expect(piped.exitCode).toBe(0)
      expect(DEC.decode(piped.stdout).startsWith('[1] /Sheet1/A1 (cell) "5" type=Number\n')).toBe(
        true,
      )
    } finally {
      await ws.close()
    }
  })

  it('refuses a call without the workbook operand', () => {
    expect(() =>
      runCommand(null, [], [], context({ spec: new CommandSpec({ name: 'get' }) })),
    ).toThrow('office: the workbook operand is missing')
  })

  it('reads only under get and query', () => {
    const writers = Object.entries(OFFICE.handlers)
      .filter(([, handler]) => handler.write)
      .map(([path]) => path)
      .sort()
    expect(writers).toEqual(['add', 'batch', 'create', 'move', 'remove', 'set', 'swap'])
  })
})

const TYPES =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ' +
  'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" ' +
  'Target="word/document.xml"/></Relationships>'

/** A zip of `parts`, each deflated. */
function zip(parts: [string, Uint8Array][]): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let at = 0
  for (const [name, data] of parts) {
    const packed = deflateRawSync(data)
    const fields = (sig: number, size: number): Buffer => {
      const head = Buffer.alloc(size)
      head.writeUInt32LE(sig, 0)
      return head
    }
    const local = fields(0x04034b50, 30)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(Buffer.byteLength(name), 26)
    const central = fields(0x02014b50, 46)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc32(data), 16)
    central.writeUInt32LE(packed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(Buffer.byteLength(name), 28)
    central.writeUInt32LE(at, 42)
    const entry = Buffer.concat([local, Buffer.from(name), packed])
    locals.push(entry)
    centrals.push(Buffer.concat([central, Buffer.from(name)]))
    at += entry.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(parts.length, 8)
  end.writeUInt16LE(parts.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(at, 16)
  return new Uint8Array(Buffer.concat([...locals, directory, end]))
}

/** A Word document whose body is `body`, with `extra` parts no relationship names. */
function word(body: string, extra: [string, Uint8Array][] = []): Uint8Array {
  return zip([
    ['[Content_Types].xml', ENC.encode(TYPES)],
    ['_rels/.rels', ENC.encode(ROOT_RELS)],
    [
      'word/document.xml',
      ENC.encode(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
      ),
    ],
    ...extra,
  ])
}

type Ran = [number, Uint8Array, string]

async function officeUnderCap(document: Uint8Array, ...lines: string[]): Promise<Ran[]> {
  const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE, maxMemory: '16MB' })
  try {
    ws.registerCli('officecli', OFFICE)
    await ws.shell('tee /w/d.docx > /dev/null', { stdin: document })
    const results: [number, Uint8Array, string][] = []
    for (const line of lines) {
      const r = await ws.shell(line)
      results.push([r.exitCode, r.stdout, DEC.decode(r.stderr)])
    }
    return results
  } finally {
    await ws.close()
  }
}

describe('office under max_memory', () => {
  it('refuses a document that parses past max_memory', async () => {
    const got = await officeUnderCap(word('<w:p/>'.repeat(100_000)), 'officecli get /w/d.docx')
    expect(got).toEqual([[1, new Uint8Array(), 'officecli get: memory exhausted\n']])
  })

  it('refuses parts that fit one at a time together', async () => {
    const pad = ' '.repeat(10 << 20)
    const rels =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
    const styles = `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${pad}</w:styles>`
    const got = await officeUnderCap(
      word('<w:p/>' + pad, [
        ['word/_rels/document.xml.rels', ENC.encode(rels)],
        ['word/styles.xml', ENC.encode(styles)],
      ]),
      'officecli get /w/d.docx',
    )
    expect(got).toEqual([[1, new Uint8Array(), 'officecli get: memory exhausted\n']])
  })

  it('reads a document that fits', async () => {
    const got = await officeUnderCap(
      word('<w:p/>'.repeat(1_000)),
      'officecli get /w/d.docx /body/p[1000]',
    )
    expect(got[0]?.[0]).toBe(0)
  })

  it('never inflates a part nothing links to, and keeps it', async () => {
    const junk = ENC.encode('<a>' + ' '.repeat(40 << 20) + '</a>')
    const [got, changed, saved, raw] = (await officeUnderCap(
      word('<w:p><w:r><w:t>hi</w:t></w:r></w:p>', [['word/junk.xml', junk]]),
      'officecli get /w/d.docx /body/p[1]',
      'officecli set /w/d.docx /body/p[1] --prop text=bye',
      'officecli get /w/d.docx /body/p[1]',
      'cat /w/d.docx',
    )) as [Ran, Ran, Ran, Ran]
    expect([got[0], changed[0], saved[0]]).toEqual([0, 0, 0])
    expect(DEC.decode(saved[1])).toContain('"bye"')
    const savedZip = Buffer.from(raw[1])
    const central = savedZip.lastIndexOf('word/junk.xml') - 46
    expect(savedZip.readUInt32LE(central)).toBe(0x02014b50)
    expect(savedZip.readUInt32LE(central + 16)).toBe(crc32(junk))
  })
})

it('skips the catalog for an already aborted command', async () => {
  await expect(officeCatalog(AbortSignal.abort('before'))).rejects.toMatchObject({
    name: 'AbortError',
    cause: 'before',
  })
})

it('checks cancellation again between a successful load and catalog creation', async () => {
  vi.resetModules()
  const cold = await import('./run.ts')
  const loader = await import('../../../../rs/module.ts')
  const load = loader.loadModule
  const controller = new AbortController()
  const spy = vi.spyOn(loader, 'loadModule').mockImplementationOnce(async (source, signal) => {
    const compiled = await load(source, signal)
    controller.abort('loaded')
    return compiled
  })
  try {
    await expect(cold.officeCatalog(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
      cause: 'loaded',
    })
    expect((await cold.officeCatalog()).byteLength).toBeGreaterThan(0)
    expect(spy).toHaveBeenCalledTimes(2)
  } finally {
    spy.mockRestore()
    vi.resetModules()
  }
})

it('reads the catalog once for helps started together, one aborted, after a failed load', async () => {
  const { default: source } = await import('#mirage-office-catalog-wasm')
  const module = source instanceof WebAssembly.Module ? source : await source()
  let arrive = (_module: WebAssembly.Module): void => undefined
  const compiling = new Promise<WebAssembly.Module>((resolve) => {
    arrive = resolve
  })
  let started = (): void => undefined
  const loading = new Promise<void>((resolve) => {
    started = resolve
  })
  const load = vi
    .fn(() => {
      started()
      return compiling
    })
    .mockRejectedValueOnce(new Error('read refused'))
  vi.doMock('#mirage-office-catalog-wasm', () => ({ default: load, AHEAD: false }))
  vi.resetModules()
  try {
    const cold = await import('./run.ts')
    await expect(cold.officeCatalog()).rejects.toThrow('read refused')
    const controller = new AbortController()
    const stopped = cold.officeCatalog(controller.signal)
    const kept = Promise.all([cold.officeCatalog(), cold.officeCatalog()])
    await loading
    controller.abort('stop')
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
    arrive(module)
    const [first, second] = await kept
    expect(first.byteLength).toBeGreaterThan(0)
    expect(second).toBe(first)
  } finally {
    vi.doUnmock('#mirage-office-catalog-wasm')
    vi.resetModules()
  }
}, 30_000)

it('hands help the catalog the build wrapped, byte for byte', async () => {
  const built = readFileSync(
    new URL(
      '../../../../../../../../rust/mirage-rs/src/commands/cli/builtin/office/help/catalog.bin',
      import.meta.url,
    ),
  )
  expect(Buffer.compare(Buffer.from(await officeCatalog()), built)).toBe(0)
})
