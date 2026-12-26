# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import io
import zipfile

import pytest

from mirage.commands.cli.builtin.office import OFFICE
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

BATCH_OK = (
    '[{"command":"set","path":"/Sheet1/E1","props":{"value":"7"}},'
    '{"command":"get","path":"/Sheet1/E1"}]'
)
BATCH_FAILS = (
    '[{"command":"set","path":"/Sheet1/F1","props":{"value":"1"}},'
    '{"command":"set","path":"/Nope/A1","props":{"value":"1"}}]'
)
SHEET_NOT_FOUND = (
    'Sheet not found: "Nope". Available sheets: [Sheet1]. Use DOM path '
    '"/Sheet1/A1" or Excel notation "Sheet1!A1".'
)
NO_MATCHES = (
    "No matches. Run 'officecli help xlsx query' for selector syntax.\n"
)
CASES = [
    (
        "help --json --jsonl",
        1,
        "",
        "error: --json and --jsonl are mutually exclusive.\n",
    ),
    ("create /w/t.xlsx", 0, "Created: /w/t.xlsx\n", ""),
    (
        "add /w/t.xlsx /Sheet1",
        1,
        "",
        "Error: Either --type or --from must be specified.\n",
    ),
    (
        "create /w/t.xlsx",
        1,
        "",
        "Error: File already exists: /w/t.xlsx. Use --force to overwrite.\n",
    ),
    (
        "set /w/t.xlsx /Sheet1/A1 --prop value=42 --prop type=string",
        0,
        "Updated /Sheet1/A1: value=42, type=string (applied: type=String)\n",
        "",
    ),
    (
        "get /w/t.xlsx /Sheet1/A1",
        0,
        '/Sheet1/A1 (cell) "42" type=String\n',
        "",
    ),
    (
        "set /w/t.xlsx /Sheet1/B1 --prop value=3.5",
        0,
        "Updated /Sheet1/B1: value=3.5\n",
        "",
    ),
    (
        "set /w/t.xlsx Sheet1!C1 --prop value=true",
        0,
        "Updated Sheet1!C1: value=true\n",
        "",
    ),
    (
        "set /w/t.xlsx /Sheet1/A3 --prop value=2024-03-15",
        0,
        "Updated /Sheet1/A3: value=2024-03-15\n",
        "",
    ),
    (
        "get /w/t.xlsx /Sheet1/A3",
        0,
        '/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 '
        "numberformat=yyyy-mm-dd\n",
        "",
    ),
    (
        "set /w/t.xlsx /Sheet1/D1 --prop formula=B1*2",
        0,
        "Updated /Sheet1/D1: formula=B1*2\n",
        "",
    ),
    ("get /w/t.xlsx /Sheet1/Z9", 0, '/Sheet1/Z9 (cell) "(empty)"\n', ""),
    (
        "get /w/t.xlsx /Sheet1",
        0,
        "/Sheet1 (sheet)\n/Sheet1/row[1] (row)\n"
        '/Sheet1/A1 (cell) "42" type=String\n'
        '/Sheet1/B1 (cell) "3.5" type=Number\n'
        '/Sheet1/C1 (cell) "true" type=String\n'
        '/Sheet1/D1 (cell) "7" type=Number formula=B1*2 computedValue=7 '
        "evaluated=true\n"
        "/Sheet1/row[3] (row)\n"
        '/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 '
        "numberformat=yyyy-mm-dd\n",
        "",
    ),
    ("get /w/t.xlsx /Sheet1 --depth 0", 0, "/Sheet1 (sheet) children=2\n", ""),
    (
        "get /w/t.xlsx | sed -E 's/ (created|modified)=[^ ]+//g'",
        0,
        "/ (workbook) "
        "author=OfficeCLI lastModifiedBy=OfficeCLI "
        "calc.fullPrecision=true calc.fullCalcOnLoad=true "
        "theme.name=Office Theme theme.colorScheme=Office "
        "theme.color.dk1=#000000 theme.color.lt1=#FFFFFF "
        "theme.color.dk2=#44546A theme.color.lt2=#E7E6E6 "
        "theme.color.accent1=#4472C4 theme.color.accent2=#ED7D31 "
        "theme.color.accent3=#A5A5A5 theme.color.accent4=#FFC000 "
        "theme.color.accent5=#5B9BD5 theme.color.accent6=#70AD47 "
        "theme.color.hlink=#0563C1 theme.color.folHlink=#954F72 "
        "theme.fontScheme=Office theme.font.major.latin=Calibri Light "
        "theme.font.major.eastAsia= theme.font.minor.latin=Calibri "
        "theme.font.minor.eastAsia= theme.formatScheme=Office "
        "extended.application=OfficeCLI/1.0.161"
        "\n/Sheet1 (sheet) children=2\n",
        "",
    ),
    (
        "get /w/t.xlsx /Sheet1/A1:B1",
        0,
        "/Sheet1/A1:B1 (range)\n"
        '/Sheet1/A1 (cell) "42" type=String\n'
        '/Sheet1/B1 (cell) "3.5" type=Number\n',
        "",
    ),
    (
        "query /w/t.xlsx 'cell:contains(4)'",
        0,
        '/Sheet1/A1 (cell) "42" type=String value=42\n'
        '/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 '
        "numberformat=yyyy-mm-dd value=45366\n",
        "",
    ),
    (
        "query /w/t.xlsx 'cell[value>10]'",
        0,
        '/Sheet1/A1 (cell) "42" type=String value=42\n'
        '/Sheet1/A3 (cell) "2024-03-15" type=Number numFmtId=164 '
        "numberformat=yyyy-mm-dd value=45366\n",
        "Warning: non-numeric 'true' for 'value' at /Sheet1/C1\n",
    ),
    ("query /w/t.xlsx zzz", 0, "", NO_MATCHES),
    (
        "query /w/t.xlsx 'cell[valu=1]'",
        0,
        "",
        "Warning: unknown key 'valu'. Available: computedValue, evaluated, "
        "formula, numberformat, numFmtId, text, type, value (did you mean 'value'?)\n"
        + NO_MATCHES,
    ),
    (
        "query /w/t.xlsx 'cell[type=Number'",
        1,
        "",
        'Error: Malformed selector: unclosed bracket in "cell[type=Number"\n',
    ),
    (
        "query /w/t.xlsx row",
        0,
        "/Sheet1/row[1] (row) children=4\n/Sheet1/row[3] (row) children=1\n",
        "",
    ),
    (
        f"batch /w/t.xlsx --commands '{BATCH_OK}'",
        0,
        "[1] Updated /Sheet1/E1: value=7\n"
        '[2] /Sheet1/E1 (cell) "7" type=Number\n\n'
        "\nBatch complete: 2 succeeded, 0 failed, 2 total\n",
        "",
    ),
    (
        f"batch /w/t.xlsx --commands '{BATCH_FAILS}'",
        1,
        "[1] Updated /Sheet1/F1: value=1\n"
        f"[2] ERROR: {SHEET_NOT_FOUND}\n"
        "\nBatch complete: 1 succeeded, 1 failed, 2 total "
        "(atomic: no changes were applied)\n",
        "",
    ),
    ("get /w/t.xlsx /Sheet1/F1", 0, '/Sheet1/F1 (cell) "(empty)"\n', ""),
    (
        "batch /w/t.xlsx --commands '{}'",
        1,
        "",
        "Error: Batch input must be a JSON array. Got: object. Wrap a single "
        'item like [{"command":"get","path":"/"}].\n',
    ),
    (
        "set /w/t.xlsx /Sheet1 --prop hidden=true",
        1,
        "",
        "Error: Cannot hide sheet 'Sheet1': a workbook must keep at least one "
        "visible sheet, or Excel refuses to open the file. Unhide another "
        "sheet first.\n",
    ),
    (
        "set /w/t.xlsx /Sheet1/A1 --prop bogus=1",
        2,
        "Error: No properties applied to /Sheet1/A1\n",
        "UNSUPPORTED props: bogus (valid cell props: value, formula, type, clear, "
        "numberformat, numfmt, format). "
        "Run 'officecli help <format> <element>' to see valid props, or "
        "raw-set for raw XML.\n",
    ),
    (
        "set /w/t.xlsx /Sheet1/A1",
        1,
        "",
        "Error: No properties to set at /Sheet1/A1. Pass at least one "
        "--prop key=value.\n",
    ),
    (
        "set /w/none.xlsx /Sheet1/A1 --prop value=1",
        1,
        "",
        "Error: File not found: /w/none.xlsx\n",
    ),
    (
        "set /w/t.xlsx /Nope/A1 --prop value=1",
        1,
        "",
        f"Error: {SHEET_NOT_FOUND}\n",
    ),
    (
        "remove /w/t.xlsx /Sheet1/comment[1]",
        1,
        "",
        "Error: No comments found in sheet\n",
    ),
    (
        "set /w/t.xlsx /Sheet1/E1 --prop value=8 --json",
        0,
        '{\n  "success": true,\n  "data": "Updated /Sheet1/E1: value=8",\n'
        '  "message": "Updated /Sheet1/E1: value=8"\n}\n',
        "",
    ),
    (
        "get /w/t.xlsx /Sheet1/E1 --json",
        0,
        '{\n  "success": true,\n  "data": {\n    "matches": 1,\n'
        '    "results": [\n      {\n        "path": "/Sheet1/E1",\n'
        '        "type": "cell",\n        "text": "8",\n'
        '        "preview": "E1",\n        "childCount": 0,\n'
        '        "format": {\n          "type": "Number"\n        },\n'
        '        "children": []\n      }\n    ]\n  }\n}\n',
        "",
    ),
    (
        "raw /w/t.xlsx",
        1,
        "",
        "Error: Unknown part: /document. Available: /workbook, /styles, "
        "/sharedstrings, /theme, /<SheetName>, /<SheetName>/drawing, "
        "/<SheetName>/chart[N], /chart[N], /<SheetName>/<relId>\n",
    ),
    (
        """raw /w/t.xlsx /Sheet1 --start 1 --end 1 --cols B | grep -o 'r="[^"]*"'""",
        0,
        'r="1"\nr="B1"\n',
        "",
    ),
]


@pytest.mark.asyncio
async def test_lines_answer_as_officecli_does():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("officecli", OFFICE)
        for line, code, out, err in CASES:
            result = await ws.shell(f"officecli {line}")
            got = (
                result.exit_code,
                (result.stdout or b"").decode(),
                (result.stderr or b"").decode(),
            )
            assert got == (code, out, err), line


@pytest.mark.asyncio
async def test_help_uses_officecli_sections_and_optional_slots():
    with Workspace({"/w": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("officecli", OFFICE)
        root = await ws.shell("officecli --help")
        page = await root.stdout_str()
        assert page.startswith("Description:\n  officecli: AI-friendly CLI")
        assert (
            "\nUsage:\n  officecli [command] [options]\n\nOptions:\n" in page
        )
        assert "  --version       Show version information" in page
        assert "\nCommands:\n" in page
        assert "  swap <file> <path1> <path2>" in page
        for args in ("help get", "get --help", "-? get", "help get --json"):
            result = await ws.shell(f"officecli {args}")
            assert result.exit_code == 0
            assert await result.stdout_str() == (
                "Description:\n  Get a document node by path\n\n"
                "Usage:\n  officecli get <file> [<path>] [options]\n\n"
                "Arguments:\n"
                "  <file>  Office document path (required even with open/close mode)\n"
                "  <path>  DOM path [default: /]\n\n"
                "Options:\n"
                "  --depth <depth>  Depth of child nodes to include [default: 1]\n"
                "  --json           Output as JSON (AI-friendly)\n"
                "  -?, -h, --help   Show help and usage information\n\n"
            )


@pytest.mark.asyncio
async def test_usage_errors_show_the_relevant_page_before_file_access():
    with Workspace({"/w": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("docs", OFFICE)
        for args, error in (
            ("", "Required command was not provided.\n"),
            ("set", "Required argument missing for command: 'set'.\n" * 2),
            (
                "raw /w/missing.xlsx --end 2147483648",
                "Cannot parse argument '2147483648' for option '--end' "
                "as expected type 'System.Nullable`1[System.Int32]'.\n",
            ),
            (
                "get /w/missing.xlsx --depth 1 --depth 2",
                "Option '--depth' expects a single argument but 2 were provided.\n",
            ),
            (
                "batch /w/missing.xlsx --input a --input b",
                "Option '--input' expects a single argument but 2 were provided.\n",
            ),
            (
                "get /w/missing.xlsx --depth many",
                "Cannot parse argument 'many' for option '--depth' "
                "as expected type 'System.Int32'.\n",
            ),
            (
                "batch /w/missing.xlsx --input",
                "Required argument missing for option: '--input'.\n",
            ),
            (
                "create /w/new.xlsx stray --force",
                "Unrecognized command or argument 'stray'.\n",
            ),
            (
                "remove /w/missing.xlsx /QA bad extra",
                "Unrecognized command or argument 'bad'.\n"
                "Unrecognized command or argument 'extra'.\n",
            ),
            (
                "create /w/new.xlsx -z",
                "Unrecognized command or argument '-z'.\n",
            ),
        ):
            result = await ws.shell(f"docs {args}")
            assert result.exit_code == 1
            assert await result.stderr_str() == error + "\n"
            verb = args.partition(" ")[0]
            page = await ws.shell(f"docs {verb} --help")
            assert await result.stdout_str() == (
                ("\n" if verb in ("create", "remove") else "")
                + await page.stdout_str()
            )
        assert (await ws.shell("test ! -e /w/new.xlsx")).exit_code == 0


@pytest.mark.asyncio
async def test_property_diagnostics_preserve_raw_bytes_and_escape_them_in_json():
    with Workspace({"/w": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("docs", OFFICE)
        command = "docs set /w/missing.xlsx /Sheet1/A1 --prop"
        raw = await ws.shell(rf"{command} value=42 $'\xff'")
        assert raw.exit_code == 1
        assert (
            raw.stderr
            == b"Error: Invalid --prop '\xff': expected key=value.\n"
        )
        unknown = await ws.shell(rf"{command} $'--\xff'")
        assert unknown.exit_code == 1
        assert unknown.stderr == b"Error: Unrecognized option '--\xff'.\n"
        structured = await ws.shell(rf"{command} value=42 $'\xff' --json")
        assert structured.exit_code == 1
        assert r"Invalid --prop '\udcff':" in await structured.stdout_str()


@pytest.mark.asyncio
async def test_properties_are_checked_together_before_any_write():
    with Workspace({"/w": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("docs", OFFICE)
        assert (await ws.shell("docs create /w/t.xlsx")).exit_code == 0
        cell = "/w/t.xlsx /Sheet1/A1"
        result = await ws.shell(f"docs set {cell} --prop=value=42 type=string")
        assert result.exit_code == 0
        page = await ws.shell("docs set --help")
        for flag in ("-h", "-?", "--help"):
            help_result = await ws.shell(
                f"docs set {cell} --prop value=bad {flag}"
            )
            assert help_result.exit_code == 0
            assert await help_result.stdout_str() == await page.stdout_str()
        missing = await ws.shell(f"docs set {cell} --prop --help")
        assert missing.exit_code == 1
        assert (
            await missing.stderr_str()
            == "Error: Unrecognized option '--help'.\n"
        )
        bad = await ws.shell(f"docs set {cell} --prop value=bad stray")
        assert bad.exit_code == 1
        assert (
            await bad.stderr_str()
            == "Error: Invalid --prop 'stray': expected key=value.\n"
        )
        bad = await ws.shell(f"docs set {cell} --prop =bad --json")
        assert bad.exit_code == 1
        assert '"code": "invalid_value"' in await bad.stdout_str()
        assert await bad.stderr_str() == ""
        bad = await ws.shell(f"docs set {cell} --prop stray --json")
        assert '"code": "invalid_argument"' in await bad.stdout_str()
        assert (
            await ws.shell("docs create /w/t.xlsx stray --force")
        ).exit_code == 1
        result = await ws.shell(f"docs get {cell}")
        assert (
            await result.stdout_str() == '/Sheet1/A1 (cell) "42" type=String\n'
        )


@pytest.mark.asyncio
async def test_unknown_options_follow_officecli_streams():
    with Workspace({"/w": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("docs", OFFICE)
        root = await ws.shell("docs --unknown")
        assert root.exit_code == 1
        assert (await root.stdout_str()).startswith("\nDescription:\n  docs:")
        assert await root.stderr_str() == (
            "Required command was not provided.\n"
            "Unrecognized command or argument '--unknown'.\n\n"
        )
        for child in OFFICE.spec.subcommands:
            verb = child.name
            result = await ws.shell(f"docs {verb} --unknown")
            assert result.exit_code == 1
            if verb in ("get", "raw"):
                assert (
                    await result.stderr_str()
                    == "Error: File not found: /--unknown\n"
                )
            elif verb in ("query", "set", "add", "move", "remove", "swap"):
                count = 2 if verb == "swap" else 1
                assert await result.stderr_str() == (
                    f"Required argument missing for command: '{verb}'.\n"
                    * count
                    + "\n"
                )
                assert (
                    await result.stdout_str()
                    == (await ws.shell(f"docs {verb} --help")).stdout.decode()
                )
            else:
                assert not await result.stdout_str()
        for line in (
            "create /w/book.xlsx --unknown",
            "create /w/book.xlsx --for",
        ):
            assert (await ws.shell(f"docs {line}")).exit_code == 1
            assert (await ws.shell("test ! -e /w/book.xlsx")).exit_code == 0
        assert (await ws.shell("docs create /w/book.xlsx")).exit_code == 0
        assert (
            await ws.shell("docs get /w/book.xlsx / --unknown")
        ).exit_code == 1
        refused = await ws.shell(
            "docs set /w/book.xlsx /Sheet1/A1 --prop value=x --unknown"
        )
        assert refused.exit_code == 1
        cell = await ws.shell("docs get /w/book.xlsx /Sheet1/A1")
        assert cell.stdout == b'/Sheet1/A1 (cell) "(empty)"\n'


@pytest.mark.asyncio
async def test_help_uses_the_registered_cli_name():
    with Workspace({"/w": RAMVFS()}, mode=MountMode.WRITE) as ws:
        for name in ("docs", "office"):
            ws.register_cli(name, OFFICE)
        for name in ("docs", "office"):
            for args, usage in (
                ("--help", f"Usage:\n  {name} [command] [options]"),
                ("help", f"Schema reference: {name} help "),
                ("help query", f"Usage:\n  {name} query <file> <selector>"),
                ("query -h", f"Usage:\n  {name} query <file> <selector>"),
                ("help docx move", f"Element reference: {name} help docx "),
                ("help docx query", f"Run '{name} help docx query <element>'"),
                ("help xlsx cell", f"{name} set "),
            ):
                result = await ws.shell(f"{name} {args}")
                assert result.exit_code == 0
                page = await result.stdout_str()
                assert usage in page
                assert "officecli " not in page
            await ws.shell(f"{name} create /w/{name}.xlsx")
            result = await ws.shell(
                f"{name} query /w/{name}.xlsx 'cell[value=absent]'"
            )
            assert f"{name} help xlsx query" in await result.stderr_str()
            result = await ws.shell(f"{name} get /w/missing.xlsx / --json")
            assert f"{name} create <path>" in await result.stdout_str()


@pytest.mark.asyncio
async def test_create_force_replaces_the_workbook():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("officecli", OFFICE)
        await ws.shell("officecli create /w/t.xlsx")
        await ws.shell("officecli set /w/t.xlsx /Sheet1/A1 --prop value=1")
        result = await ws.shell("officecli create /w/t.xlsx --force")
        assert result.exit_code == 0
        cell = await ws.shell("officecli get /w/t.xlsx /Sheet1/A1")
        assert cell.stdout == b'/Sheet1/A1 (cell) "(empty)"\n'


@pytest.mark.asyncio
async def test_batch_reads_input_files_and_stdin():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("officecli", OFFICE)
        await ws.shell("officecli create /w/t.xlsx")
        item = '[{"command":"set","path":"/Sheet1/A1","props":{"value":"5"}}]'
        await ws.shell(f"echo '{item}' > /w/in.json")
        from_file = await ws.shell(
            "officecli batch /w/t.xlsx --input /w/in.json"
        )
        assert from_file.exit_code == 0
        assert from_file.stdout.startswith(
            b"[1] Updated /Sheet1/A1: value=5\n"
        )
        piped = await ws.shell(
            'echo \'[{"command":"get","path":"/Sheet1/A1"}]\' '
            "| officecli batch /w/t.xlsx"
        )
        assert piped.stdout.startswith(
            b'[1] /Sheet1/A1 (cell) "5" type=Number\n'
        )
        missing = await ws.shell(
            "officecli batch /w/t.xlsx --input /w/missing.json"
        )
        assert (missing.exit_code, missing.stderr) == (
            1,
            b"Error: Input file not found: /w/missing.json\n",
        )


# What OfficeCLI 1.0.161 answers, as integ's office_docx_set_move_swap_remove
# and office_word_moves_refuse_nesting pin it.
PLACEMENTS = [
    ("create /w/w4.docx", 0, "Created: /w/w4.docx\n", ""),
    (
        "add /w/w4.docx /body --type paragraph --prop text=One",
        0,
        "Added paragraph at /body/p[@paraId=00100000]\n",
        "",
    ),
    (
        "add /w/w4.docx /body --type paragraph --prop text=Two",
        0,
        "Added paragraph at /body/p[@paraId=00100002]\n",
        "",
    ),
    (
        "add /w/w4.docx /body --type paragraph --prop text=Three",
        0,
        "Added paragraph at /body/p[@paraId=00100004]\n",
        "",
    ),
    ("move /w/w4.docx '/body/p[1]' --index 2", 0, "Moved to /body/p[3]\n", ""),
    (
        "swap /w/w4.docx '/body/p[1]' '/body/p[2]'",
        0,
        "Swapped /body/p[2] <-> /body/p[1]\n",
        "",
    ),
    (
        "move /w/w4.docx '/body/p[1]' --to '/body/p[2]'",
        1,
        "",
        "Error: Cannot move a paragraph into another paragraph (would create "
        "invalid <w:p><w:p>). To place after a paragraph, use `--after "
        "<path>`; to reorder within /body, omit --to.\n",
    ),
    (
        "move /w/w4.docx '/body/p[1]' --after '/body/p[1]'",
        0,
        "Moved to /body/p[1]\n",
        "",
    ),
]


@pytest.mark.asyncio
async def test_add_move_and_swap_answer_as_officecli_does():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("officecli", OFFICE)
        for line, code, out, err in PLACEMENTS:
            result = await ws.shell(f"officecli {line}")
            got = (
                result.exit_code,
                (result.stdout or b"").decode(),
                (result.stderr or b"").decode(),
            )
            assert got == (code, out, err), line


@pytest.mark.asyncio
async def test_batch_input_dash_reads_the_items_from_stdin():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("officecli", OFFICE)
        await ws.shell("officecli create /w/t.xlsx")
        await ws.shell("officecli set /w/t.xlsx /Sheet1/A1 --prop value=5")
        piped = await ws.shell(
            'echo \'[{"command":"get","path":"/Sheet1/A1"}]\' '
            "| officecli batch /w/t.xlsx --input -"
        )
        assert piped.exit_code == 0
        assert piped.stdout.startswith(
            b'[1] /Sheet1/A1 (cell) "5" type=Number\n'
        )


def test_only_get_and_query_read():
    assert {
        path for path, handler in OFFICE.handlers.items() if handler.write
    } == {"create", "set", "add", "remove", "move", "swap", "batch"}


TYPES = (
    b'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.'
    b'openxmlformats.org/package/2006/content-types"><Default Extension="rels" '
    b'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    b'<Default Extension="xml" ContentType="application/xml"/><Override '
    b'PartName="/word/document.xml" ContentType="application/vnd.'
    b'openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    b"</Types>"
)
ROOT_RELS = (
    b'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://'
    b'schemas.openxmlformats.org/package/2006/relationships"><Relationship '
    b'Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
    b'relationships/officeDocument" Target="word/document.xml"/>'
    b"</Relationships>"
)


def word(body: bytes, extra: dict[str, bytes] | None = None) -> bytes:
    """A Word document whose body is `body`, with `extra` parts that no
    relationship names."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", TYPES)
        z.writestr("_rels/.rels", ROOT_RELS)
        z.writestr(
            "word/document.xml",
            b'<w:document xmlns:w="http://schemas.openxmlformats.org/'
            b'wordprocessingml/2006/main"><w:body>'
            + body
            + b"</w:body></w:document>",
        )
        for name, data in (extra or {}).items():
            z.writestr(name, data)
    return out.getvalue()


async def office_under_cap(
    document: bytes, *lines: str
) -> list[tuple[int, bytes, bytes]]:
    with Workspace(
        {"/w/": RAMVFS()}, mode=MountMode.WRITE, max_memory="16MB"
    ) as ws:
        ws.register_cli("officecli", OFFICE)
        await ws.shell("tee /w/d.docx > /dev/null", stdin=document)
        results = []
        for line in lines:
            r = await ws.shell(line)
            results.append((r.exit_code, r.stdout or b"", r.stderr or b""))
        return results


@pytest.mark.asyncio
async def test_a_document_that_parses_past_max_memory_is_refused():
    [got] = await office_under_cap(
        word(b"<w:p/>" * 100_000), "officecli get /w/d.docx"
    )
    assert got == (1, b"", b"officecli get: memory exhausted\n")


@pytest.mark.asyncio
async def test_parts_that_fit_one_at_a_time_are_refused_together():
    pad = b" " * (10 << 20)
    rels = (
        b'<Relationships xmlns="http://schemas.openxmlformats.org/package/'
        b'2006/relationships"><Relationship Id="rId1" Type="http://schemas.'
        b'openxmlformats.org/officeDocument/2006/relationships/styles" '
        b'Target="styles.xml"/></Relationships>'
    )
    styles = (
        b'<w:styles xmlns:w="http://schemas.openxmlformats.org/'
        b'wordprocessingml/2006/main">' + pad + b"</w:styles>"
    )
    document = word(
        b"<w:p/>" + pad,
        {"word/_rels/document.xml.rels": rels, "word/styles.xml": styles},
    )
    [got] = await office_under_cap(document, "officecli get /w/d.docx")
    assert got == (1, b"", b"officecli get: memory exhausted\n")


@pytest.mark.asyncio
async def test_a_document_that_fits_max_memory_reads():
    [got] = await office_under_cap(
        word(b"<w:p/>" * 1_000), "officecli get /w/d.docx /body/p[1000]"
    )
    assert got[0] == 0, got


@pytest.mark.asyncio
async def test_a_part_nothing_links_to_is_never_inflated_and_kept():
    junk = b"<a>" + b" " * (40 << 20) + b"</a>"
    document = word(
        b"<w:p><w:r><w:t>hi</w:t></w:r></w:p>", {"word/junk.xml": junk}
    )
    got, changed, saved, raw = await office_under_cap(
        document,
        "officecli get /w/d.docx /body/p[1]",
        "officecli set /w/d.docx /body/p[1] --prop text=bye",
        "officecli get /w/d.docx /body/p[1]",
        "cat /w/d.docx",
    )
    assert (got[0], changed[0]) == (0, 0), (got, changed)
    assert b'"bye"' in saved[1], saved
    with zipfile.ZipFile(io.BytesIO(raw[1])) as z:
        assert z.read("word/junk.xml") == junk
