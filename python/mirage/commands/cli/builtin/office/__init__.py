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

from mirage.commands.cli.builtin.office.run import office_stream, run_command
from mirage.commands.cli.constants import VERSION_OPTION
from mirage.commands.cli.types import CLI, CLIHandler, HelpCommandRoot
from mirage.commands.cli.walk import find_child
from mirage.commands.config import Context
from mirage.commands.spec.compile import argument_dest, compile_spec
from mirage.commands.spec.constants import INT_VALUE, flag_kwarg_name
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.core.api.base import BackendClient
from mirage.core.render.json import stringify
from mirage.io.types import ByteSource, CommandOutput, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import JsonValue, PathSpec
from mirage.workspace.executor.command.types import ParsedCommand

# Descriptions and argument help as OfficeCLI 1.0.161 (iOfficeAI,
# Apache-2.0) prints them; mirage serves its .xlsx commands and reads
# .docx and .pptx files.
FILE = Argument(
    "FILE",
    type="path",
    metavar="file",
    help="Office document path (required even with open/close mode)",
)

JSON_FLAG = Argument(
    "--json",
    action="store_true",
    help="Output as JSON (AI-friendly)",
)


def _help_rows(title: str, rows: list[tuple[str, str]]) -> str:
    width = max(len(label) for label, _ in rows)
    return (
        f"{title}:\n"
        + "".join(
            f"  {label.ljust(width)}  {description}\n"
            for label, description in rows
        )
        + "\n"
    )


def _slot(arg: Argument) -> str:
    return f"<{arg.metavar or argument_dest(arg).lower()}>"


def _command_help(name: str, node: CommandSpec) -> str:
    root = bool(node.subcommands)
    description = node.description or ""
    usage = [name]
    if root:
        description = description.replace(node.name, name)
        if node.epilog:
            description += "\n\n  " + node.epilog.replace(node.name, name)
        usage.append("[command]")
    else:
        usage.append(node.name)
    arguments: list[tuple[str, str]] = []
    options: list[tuple[str, str]] = []
    for arg in node.arguments:
        label = argument_dest(arg)
        if not label.startswith("-"):
            slot = _slot(arg)
            usage.append(f"[{slot}]" if arg.nargs == "?" else slot)
            arguments.append((slot, arg.help or ""))
        elif label != "--version":
            if arg.action != "store_true":
                label += f" <{arg.metavar or label.lstrip('-')}>"
            options.append((label, arg.help or ""))
    options.append(("-?, -h, --help", "Show help and usage information"))
    if root:
        options.append(("--version", "Show version information"))
    page = f"Description:\n  {description}\n\nUsage:\n  {' '.join(usage)} [options]\n\n"
    if arguments:
        page += _help_rows("Arguments", arguments)
    page += _help_rows("Options", options)
    if root:
        commands = []
        for child in node.subcommands:
            slots = [
                _slot(arg)
                for arg in child.arguments
                if not arg.names[0].startswith("-")
            ]
            commands.append(
                (" ".join([child.name, *slots]), child.description or "")
            )
        page += _help_rows("Commands", commands)
    return page


async def run_help(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Resolve command usage from the installed grammar and schemas from OfficeCLI."""
    flags = FlagView(ctx.flags, spec=ctx.spec or CommandSpec())
    json = flags.as_bool("json")
    jsonl = flags.as_bool("jsonl")
    root = OFFICECLI.spec
    name = ctx.cli_name or root.name
    if not texts and not (json and jsonl):
        usage = _command_help(name, root)
        return encode_text(usage), IOResult()
    commands: dict[str, JsonValue] = {}
    for word in texts[:2]:
        child = find_child(root, word.lower())
        if child and child.name != "help":
            commands[child.name] = _command_help(name, child)
    config: dict[str, JsonValue] = {
        "name": name,
        "topics": list(texts),
        "json": json,
        "jsonl": jsonl,
        "commands": commands,
    }
    return office_stream("office-help", config, [], ctx)


def _invalid_property(flags: FlagView) -> CommandOutput | None:
    for prop in flags.as_list("prop"):
        key, sep, _ = prop.partition("=")
        if sep and key.strip():
            continue
        if not sep and prop.startswith("--"):
            message = f"Error: Unrecognized option '{prop}'.\n"
            return None, IOResult(exit_code=1, stderr=encode_text(message))
        problem = f"Invalid --prop '{prop}': "
        if not sep:
            problem += "expected key=value."
            error = {
                "error": problem,
                "code": "invalid_argument",
                "suggestion": (
                    f"Write --prop {prop}=<value>, or quote a value "
                    'that contains spaces (--prop text="a b").'
                ),
            }
        else:
            problem += "key is empty. Use key=value (e.g. --prop name=Title)."
            error = {"error": problem, "code": "invalid_value"}
        if flags.as_bool("json"):
            data = stringify(
                {"success": False, "error": error},
                indent=2,
            )
            return encode_text(f"{data}\n"), IOResult(exit_code=1)
        return None, IOResult(
            exit_code=1, stderr=encode_text(f"Error: {problem}\n")
        )
    return None


class OfficeCommandRoot(HelpCommandRoot):
    def format_help(self, name: str, spec: CommandSpec) -> str:
        return _command_help(name, spec)

    def argument_error(
        self, name: str, spec: CommandSpec, parsed: ParsedCommand
    ) -> CommandOutput | None:
        """OfficeCLI reports extra operands and bad values before opening a file."""
        error = self._option_error(spec, parsed)
        prefix = ""
        if error is None and not parsed.option_error_kinds:
            count = (
                len(parsed.paths)
                + len(parsed.texts)
                - len(compile_spec(spec).positional)
            )
            if count > 0 and spec.name not in ("set", "add"):
                prefix = "\n"
                words = parsed.texts or [
                    path.raw_path for path in parsed.paths
                ]
                error = "\n".join(
                    f"Unrecognized command or argument '{word}'."
                    for word in words[-count:]
                )
        if error is None:
            if spec.name in ("set", "add", "move") and not (
                parsed.option_error_kinds or parsed.missing_required_operands
            ):
                return _invalid_property(FlagView(parsed.flag_kwargs, spec))
            return None
        page = prefix + _command_help(name, spec)
        return encode_text(page), IOResult(
            exit_code=1, stderr=encode_text(f"{error}\n\n")
        )

    def _option_error(
        self, spec: CommandSpec, parsed: ParsedCommand
    ) -> str | None:
        """System.CommandLine checks scalar multiplicity and signed 32-bit values."""
        first = next(iter(parsed.option_error_kinds), None)
        if first == "needs_value":
            option = parsed.needs_value_options[0]
            return f"Required argument missing for option: '{option}'."
        if first is not None and first != "int":
            return None
        flags = FlagView(parsed.flag_kwargs, spec)
        for opt in compile_spec(spec).options:
            if opt.action != "store":
                continue
            dest = argument_dest(opt)
            key = flag_kwarg_name(dest)
            count = len(flags.places(key))
            if count > 1:
                return (
                    f"Option '{dest}' expects a single argument "
                    f"but {count} were provided."
                )
            if opt.type == "int" and count:
                raw = flags.as_str(key)
                if raw is None:
                    continue
                if (
                    not INT_VALUE.match(raw)
                    or not -(2**31) <= float(raw) < 2**31
                ):
                    expected = (
                        "System.Int32"
                        if dest == "--depth"
                        else "System.Nullable`1[System.Int32]"
                    )
                    return (
                        f"Cannot parse argument '{raw}' for option '{dest}' "
                        f"as expected type '{expected}'."
                    )
        return None

    def format_error(
        self, name: str, argv: list[str], message: str
    ) -> CommandOutput:
        """OfficeCLI prints diagnostics on stderr and usage on stdout."""
        child = find_child(self, argv[0]) if argv else None
        if child is None:
            lines = ["Required command was not provided."]
            lines.extend(
                f"Unrecognized command or argument '{word}'." for word in argv
            )
            page = ("\n" if argv else "") + _command_help(name, self)
        else:
            missing = message.partition(
                "the following arguments are required: "
            )[2]
            count = len(missing.strip().split(", ")) if missing else 0
            unknown = (
                "unrecognized option '" in message
                or "invalid option -- '" in message
            )
            if unknown and len(argv) == 2:
                # System.CommandLine fills a filename slot even with a dashed
                # word. Count it for diagnostics without running a writer.
                count = (
                    sum(
                        1
                        for arg in child.arguments
                        if not arg.names[0].startswith("-")
                        and arg.nargs != "?"
                    )
                    - 1
                )
            page = _command_help(name, child)
            if count > 0:
                lines = [
                    f"Required argument missing for command: '{child.name}'."
                ] * count
            elif unknown:
                option = message.splitlines()[0].partition(
                    "unrecognized option '"
                )[2]
                word = option.removesuffix("'") if option else argv[-1]
                if child.name in ("add", "set") or len(argv) == 2:
                    error = f"Error: Unrecognized option '{word}'.\n"
                    return None, IOResult(
                        exit_code=1, stderr=encode_text(error)
                    )
                lines = [f"Unrecognized command or argument '{word}'."]
                page = "\n" + page
            else:
                line = message.splitlines()[0].removeprefix(
                    f"{name} {child.name}: "
                )
                lines = [line]
        stderr = "\n".join(lines) + "\n\n"
        return encode_text(page), IOResult(
            exit_code=1, stderr=encode_text(stderr)
        )


OFFICECLI = CLI(
    spec=OfficeCommandRoot(
        name="officecli",
        allow_abbrev=False,
        arguments=(VERSION_OPTION,),
        description=(
            "officecli: AI-friendly CLI for Office documents "
            "(.docx, .xlsx, .pptx)"
        ),
        epilog="Schema reference: officecli help <format> [verb] [element] [--json]",
        subcommands=(
            CommandSpec(
                name="help",
                allow_abbrev=False,
                allow_dashed_operands=True,
                description=(
                    "Show the OfficeCLI schema reference for "
                    "docx, xlsx and pptx"
                ),
                arguments=(
                    Argument(
                        "FORMAT",
                        nargs="?",
                        metavar="format",
                        help="docx, xlsx, pptx, a command, or all",
                    ),
                    Argument(
                        "TOPIC",
                        nargs="?",
                        metavar="verb-or-element",
                        help="add, set, get, query, remove, or an element name",
                    ),
                    Argument(
                        "ELEMENT",
                        nargs="?",
                        metavar="element",
                        help="Element to inspect for the given verb",
                    ),
                    JSON_FLAG,
                    Argument(
                        "--jsonl",
                        action="store_true",
                        help="Emit one JSON object per line for help all",
                    ),
                ),
            ),
            CommandSpec(
                name="create",
                allow_abbrev=False,
                description="Create a blank Office document",
                arguments=(
                    Argument(
                        "FILE",
                        type="path",
                        metavar="file",
                        help="Output file path (.docx, .xlsx, .pptx)",
                    ),
                    Argument(
                        "--force",
                        action="store_true",
                        help="Overwrite an existing file.",
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="raw",
                allow_abbrev=False,
                allow_dashed_operands=True,
                description="View raw XML of a document part",
                arguments=(
                    FILE,
                    Argument(
                        "PART",
                        nargs="?",
                        metavar="part",
                        help="Document part or package XML path",
                    ),
                    Argument(
                        "--start",
                        type="int",
                        help="Start row number (Excel sheets only)",
                    ),
                    Argument(
                        "--end",
                        type="int",
                        help="End row number (Excel sheets only)",
                    ),
                    Argument(
                        "--cols",
                        help="Column filter, comma-separated (Excel only)",
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="get",
                allow_abbrev=False,
                allow_dashed_operands=True,
                description="Get a document node by path",
                arguments=(
                    FILE,
                    Argument(
                        "PATH",
                        nargs="?",
                        metavar="path",
                        help="DOM path [default: /]",
                    ),
                    Argument(
                        "--depth",
                        type="int",
                        metavar="depth",
                        help="Depth of child nodes to include [default: 1]",
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="query",
                allow_abbrev=False,
                description=(
                    "Query document elements with CSS-like selectors"
                ),
                arguments=(
                    FILE,
                    Argument(
                        "SELECTOR",
                        metavar="selector",
                        help=(
                            "CSS-like selector: element type, [attribute] "
                            "predicates with = != ~= > < >= <= and and/or, "
                            "'>' child combinator, ',' union, and a "
                            "positional [N]"
                        ),
                    ),
                    JSON_FLAG,
                    Argument(
                        "--find",
                        metavar="find",
                        help=(
                            "Filter results to elements containing this "
                            "text (case-insensitive substring)"
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="set",
                allow_abbrev=False,
                description="Modify a document node's properties",
                arguments=(
                    FILE,
                    Argument(
                        "PATH",
                        metavar="path",
                        help="DOM path to the element",
                    ),
                    Argument(
                        "--prop",
                        action="extend",
                        nargs="+",
                        metavar="prop",
                        help="Property to set (key=value)",
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="add",
                allow_abbrev=False,
                description="Add a new element to the document",
                arguments=(
                    FILE,
                    Argument(
                        "PARENT",
                        metavar="parent",
                        help=(
                            "Parent DOM path. Conventions per handler: docx "
                            "uses /body (or /body/p[N] for nested adds); "
                            "xlsx uses /Sheet1 (or any sheet name); pptx "
                            "slide uses '/' (slides hang off the "
                            "presentation root), pptx shape uses /slide[N]. "
                            "Wrap paths containing brackets in single "
                            "quotes for zsh: '/slide[1]'."
                        ),
                    ),
                    Argument(
                        "--type",
                        metavar="type",
                        help=(
                            "Element type to add (e.g. paragraph, run, "
                            "table, sheet, row, cell, slide, shape, "
                            "picture, diagram/flowchart, ole, video)"
                        ),
                    ),
                    Argument(
                        "--from",
                        metavar="from",
                        help=(
                            "Copy from an existing element path (e.g. "
                            "/slide[1]/shape[2])"
                        ),
                    ),
                    Argument(
                        "--index",
                        type="int",
                        metavar="index",
                        help=(
                            "Insert position (0-based). If omitted, "
                            "appends to end"
                        ),
                    ),
                    Argument(
                        "--after",
                        metavar="after",
                        help=(
                            "Insert after the element at this path (e.g. "
                            "p[@paraId=1A2B3C4D])"
                        ),
                    ),
                    Argument(
                        "--before",
                        metavar="before",
                        help="Insert before the element at this path",
                    ),
                    Argument(
                        "--prop",
                        action="extend",
                        nargs="+",
                        metavar="prop",
                        help=(
                            "Property to set (key=value, e.g. --prop "
                            "src=image.png --prop width=6in)"
                        ),
                    ),
                    JSON_FLAG,
                    Argument(
                        "--force",
                        action="store_true",
                        help="Force write even if document is protected",
                    ),
                ),
            ),
            CommandSpec(
                name="remove",
                allow_abbrev=False,
                description="Remove an element from the document",
                arguments=(
                    FILE,
                    Argument(
                        "PATH",
                        metavar="path",
                        help="DOM path of the element to remove",
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="move",
                allow_abbrev=False,
                description="Move an element to a new position or parent",
                arguments=(
                    FILE,
                    Argument(
                        "PATH",
                        metavar="path",
                        help="DOM path of the element to move",
                    ),
                    Argument(
                        "--to",
                        metavar="to",
                        help=(
                            "Target parent path. If omitted, reorders "
                            "within the current parent"
                        ),
                    ),
                    Argument(
                        "--index",
                        type="int",
                        metavar="index",
                        help=(
                            "Insert position (0-based) among the remaining "
                            "siblings after the element is detached — "
                            "moving p[1] to --index 2 in [P1,P2,P3,P4] "
                            "gives [P2,P3,P1,P4]. If omitted, appends to end"
                        ),
                    ),
                    Argument(
                        "--after",
                        metavar="after",
                        help="Move after the element at this path",
                    ),
                    Argument(
                        "--before",
                        metavar="before",
                        help="Move before the element at this path",
                    ),
                    Argument(
                        "--prop",
                        action="extend",
                        nargs="+",
                        metavar="prop",
                        help=(
                            "Property to set on the move (e.g. --prop "
                            "trackChange.author=Alice for tracked moves)"
                        ),
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="swap",
                allow_abbrev=False,
                description="Swap two elements in the document",
                arguments=(
                    Argument(
                        "FILE",
                        type="path",
                        metavar="file",
                        help="Office document path",
                    ),
                    Argument(
                        "PATH1",
                        metavar="path1",
                        help="DOM path of the first element",
                    ),
                    Argument(
                        "PATH2",
                        metavar="path2",
                        help="DOM path of the second element",
                    ),
                    JSON_FLAG,
                ),
            ),
            CommandSpec(
                name="batch",
                allow_abbrev=False,
                description=(
                    "Execute multiple commands from a JSON array in a "
                    "single pass"
                ),
                arguments=(
                    Argument(
                        "FILE",
                        type="path",
                        metavar="file",
                        help="Office document path",
                    ),
                    Argument(
                        "--input",
                        type="path",
                        metavar="input",
                        help=(
                            "JSON file containing batch commands. If "
                            "omitted, reads from stdin"
                        ),
                    ),
                    Argument(
                        "--commands",
                        metavar="commands",
                        help=(
                            "Inline JSON array of batch commands "
                            "(alternative to --input or stdin)"
                        ),
                    ),
                    Argument(
                        "--force",
                        action="store_true",
                        help=(
                            "Deprecated alias for the default "
                            "continue-on-error mode (kept for "
                            "compatibility)"
                        ),
                    ),
                    Argument(
                        "--stop-on-error",
                        action="store_true",
                        help=("Abort the batch as soon as any command fails"),
                    ),
                    Argument(
                        "--best-effort",
                        action="store_true",
                        help=(
                            "Apply the items that succeed even when others "
                            "fail. Default: any failure rolls back the "
                            "whole batch"
                        ),
                    ),
                    JSON_FLAG,
                ),
            ),
        ),
    ),
    handlers={
        "help": CLIHandler(fn=run_help),
        "create": CLIHandler(fn=run_command, write=True),
        "raw": CLIHandler(fn=run_command),
        "get": CLIHandler(fn=run_command),
        "query": CLIHandler(fn=run_command),
        "set": CLIHandler(fn=run_command, write=True),
        "add": CLIHandler(fn=run_command, write=True),
        "remove": CLIHandler(fn=run_command, write=True),
        "move": CLIHandler(fn=run_command, write=True),
        "swap": CLIHandler(fn=run_command, write=True),
        "batch": CLIHandler(fn=run_command, write=True),
    },
)

OFFICE = OFFICECLI
