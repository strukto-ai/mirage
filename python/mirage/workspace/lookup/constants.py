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

import re
from collections.abc import Mapping, Sequence
from dataclasses import replace

from mirage.commands.builtin.generic_bind.factory import (
    declared_facts,
    declared_stream,
)
from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.spec.compile import compile_spec
from mirage.commands.spec.constants import PARSES_KEPT
from mirage.commands.spec.flag_view import FlagBag, FlagView
from mirage.commands.spec.types import FlagValue, WordKind
from mirage.shell.constants import BUILTIN_GROUP
from mirage.shell.types import BuiltinGroup, ShellBuiltin
from mirage.types import FilterStream, Follow, LineFacts, PathSpec
from mirage.workspace.lookup.types import ProgramLookup, WrapperOptions

# Bash builtins the parser accepts but the executor cannot honor; they
# still route to the shell layer so the error names a capability gap.
UNSUPPORTED_BUILTINS = frozenset(
    {
        "bg",
        "fg",
        "complete",
        "compgen",
        "ulimit",
    }
)

NAMESPACE_COMMANDS = frozenset({"getfattr", "ln", "readlink", "setfattr"})

# The namespace programs a machine answers for a path that is its own: a
# link there is the machine's real link, not one in the namespace's table.
MACHINE_ANSWERED = frozenset({"readlink"})

# The commands of Mirage's own that report on the machine they run on,
# which is no fact of Mirage's: over machines that take programs they
# run on the one the command is about (``fact_machine``).
MACHINE_FACTS = frozenset({"arch", "uname"})

# The commands of Mirage's own that reach a server by its address, under
# the workspace's network rule and policies. One asked for ``localhost``
# means the machine the command is about, where the session's programs
# listen, so it runs there (``fact_machine``); no other one runs on a
# machine, where nothing judges its connections.
NETWORK_CLIENTS = frozenset({"curl", "wget"})

# A word that addresses the machine it is typed on: ``localhost``, a
# ``127.`` address or ``[::1]``, with or without a scheme, a user and a
# port.
LOCALHOST_WORD = re.compile(
    r"(?:[a-z][a-z0-9+.-]*://)?(?:[^/@]*@)?"
    r"(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#].*)?",
    re.IGNORECASE,
)

# The mount commands that touch nothing but the paths their words name, so
# a line of one naming only absolute paths does the same from any folder:
# a machine holding them all runs it from `/` when the session's folder is
# not its own (`cd /data && ls -l /tmp`). The rest may use the folder
# unasked: they write into it (`tar -x`, `unzip`, `split`, `ln /tmp/a`),
# run a script or a program there (`sed`, `awk`, `find -exec`, `rg
# --pre`), or read more names from a file (`md5sum -c`, `wc
# --files0-from`), so they run on a machine only from a folder of its own.
FOLDER_FREE = frozenset(
    {"cat", "dir", "grep", "head", "ls", "readlink", "stat", "tail", "vdir"}
)

# Programs the router answers by name from the mount table and the attr
# overlay (node/command_dispatch), with spec-classified words like a
# mount command's. No mount registers them, so lookup names them here
# for `type`, `command -v` and the /usr/bin listing.
ROUTED_COMMANDS = frozenset(
    {"chgrp", "chmod", "chown", "df", "mount", "touch"}
)

# The namespace and routed programs that change what they name. No mount
# registers them, so no handler declares the write; policy reads it here.
WRITING_PROGRAMS = frozenset(
    {"chgrp", "chmod", "chown", "ln", "setfattr", "touch"}
)

# The programs Debian ships as a script that runs another one with an option
# put first: egrep is `exec grep -E "$@"`, so grep is what parses the line
# and answers it, its refusals and --help included (grep 3.11, gzip 1.13).
# Each is a program wherever the one it runs is a mount command.
EXEC_WRAPPERS = {
    "egrep": ("grep", "-E"),
    "fgrep": ("grep", "-F"),
    "zegrep": ("zgrep", "-E"),
    "zfgrep": ("zgrep", "-F"),
    "rgrep": ("grep", "-r"),
    "uncompress": ("gzip", "-d"),
}

# bash reserved words that mirage's grammar implements. The parser, not
# the executor, consumes them, so they never reach route; `type` reports
# them and the CLI registry refuses them as head words. `coproc` is omitted
# because its construct is not implemented.
KEYWORDS = frozenset(
    {
        "time",
        "if",
        "then",
        "else",
        "elif",
        "fi",
        "case",
        "esac",
        "for",
        "select",
        "while",
        "until",
        "do",
        "done",
        "in",
        "function",
        "{",
        "}",
        "!",
        "[[",
        "]]",
    }
)

# ShellBuiltin subset handled through the job table in the executor.
JOB_BUILTINS = frozenset(
    {
        "wait",
        "kill",
        "jobs",
        "disown",
        "ps",
        "pgrep",
        "pkill",
        "pidof",
        "killall",
    }
)

# Builtins that report on the machines programs run on.
MACHINE_BUILTINS = frozenset({"free", "uptime", "top"})

# Those with nothing to say of the workspace itself, so a workspace that
# runs programs on no machine has no such command.
MACHINE_ONLY_BUILTINS = frozenset({"uptime", "top"})

# A program of each machine's that Mirage also answers for all of them, when
# the line asks nothing the program alone can say.
MACHINE_VIEW = "lscpu"

SHELL_NAMES = frozenset(str(b) for b in ShellBuiltin) | UNSUPPORTED_BUILTINS

# Head words no CLI is installed under (``ToolRegistry.check_name``): a
# builtin, a keyword or a namespace command answers first.
NOT_INSTALLABLE = SHELL_NAMES | JOB_BUILTINS | KEYWORDS | NAMESPACE_COMMANDS

# bash 5.2's own builtins (`compgen -b` on debian:stable-slim). `type`
# calls one of these a shell builtin and `command -v` prints it bare,
# even where a program of the same name is on PATH too (echo, test,
# pwd); any other word mirage runs is a program, reported by its path.
BASH_BUILTINS = frozenset(
    {
        ".",
        ":",
        "[",
        "alias",
        "bg",
        "bind",
        "break",
        "builtin",
        "caller",
        "cd",
        "command",
        "compgen",
        "complete",
        "compopt",
        "continue",
        "declare",
        "dirs",
        "disown",
        "echo",
        "enable",
        "eval",
        "exec",
        "exit",
        "export",
        "false",
        "fc",
        "fg",
        "getopts",
        "hash",
        "help",
        "history",
        "jobs",
        "kill",
        "let",
        "local",
        "logout",
        "mapfile",
        "popd",
        "printf",
        "pushd",
        "pwd",
        "read",
        "readarray",
        "readonly",
        "return",
        "set",
        "shift",
        "shopt",
        "source",
        "suspend",
        "test",
        "times",
        "trap",
        "true",
        "type",
        "typeset",
        "ulimit",
        "umask",
        "unalias",
        "unset",
        "wait",
    }
)

# The builtins that are the shell's own, which no program loader can
# find: `find -exec` execs through execvp and sees nothing the shell
# defined, so these heads are `find: 'cd': No such file or directory`
# (findutils 4.10 on debian:stable-slim, where `kill` is bash's alone
# since procps is absent), while `echo`, `sh`, `xargs` or `python3` are
# programs there as well as builtins here.
SHELL_ONLY_BUILTINS = frozenset(
    {
        ".",
        ":",
        "alias",
        "bg",
        "break",
        "builtin",
        "cd",
        "command",
        "compgen",
        "complete",
        "continue",
        "declare",
        "disown",
        "eval",
        "exec",
        "exit",
        "export",
        "fg",
        "getopts",
        "hash",
        "help",
        "history",
        "jobs",
        "kill",
        "let",
        "local",
        "mapfile",
        "read",
        "readarray",
        "readonly",
        "return",
        "set",
        "shift",
        "shopt",
        "source",
        "trap",
        "type",
        "typeset",
        "ulimit",
        "umask",
        "unalias",
        "unset",
        "wait",
    }
)

# Interpreter names select runtime adapters; session builtins stay in Mirage.
INTERPRETER_NAMES = frozenset(
    str(name)
    for name, group in BUILTIN_GROUP.items()
    if group is BuiltinGroup.INTERPRETERS
)

# Shell words a remote runtime's captures can take from the session: the
# interpreters, the process tools whose host programs see that runtime's
# own processes rather than mirage's managed runners, and `which`, a
# program on a machine that searches that machine's PATH (it then knows
# none of Mirage's own programs, which is what capturing it asks for).
CAPTURABLE_BUILTINS = (
    INTERPRETER_NAMES
    | frozenset({"ps", "kill", "pgrep", "pkill", "pidof", "killall", "which"})
    | MACHINE_BUILTINS
)

# Options whose argument is a program, so the words after it are that
# program's argv rather than the command's own: python3's -c and -m
# (`python3 -c 'code' -u x` hands -u to the code). This is a table
# rather than a spec field on purpose. argparse cannot express it at
# all (`add_argument("-c")` beside `nargs=REMAINDER` answers
# `unrecognized arguments: -u`), and CPython parses its own command
# line in C for the same reason, so it is one command's rule and not
# part of the shared grammar.
PROGRAM_OPTIONS: dict[str, tuple[str, ...]] = {
    "python": ("-c", "-m"),
    "python3": ("-c", "-m"),
}


def _cluster_handoff(
    word: str,
    index: int,
    carriers: tuple[str, ...],
    value_spellings: tuple[str, ...],
) -> int | None:
    """Where a short cluster's program value ends, or None if it has one.

    Args:
        word (str): the option word, dash included.
        index (int): the word's position in the command's words.
        carriers (tuple[str, ...]): the spellings whose value is a
            program.
        value_spellings (tuple[str, ...]): every short spelling that
            takes a value.
    """
    for j in range(1, len(word)):
        letter = f"-{word[j]}"
        rest = word[j + 1 :]
        if letter in carriers:
            # Attached (`-cCODE`) carries its value in this word; the
            # detached form takes the next one.
            return index + 1 if rest else index + 2
        if letter in value_spellings:
            return None
    return None


def _cluster_words(word: str, value_spellings: tuple[str, ...]) -> int:
    """How many words a short cluster with no program value consumes.

    Args:
        word (str): the option word, dash included.
        value_spellings (tuple[str, ...]): every short spelling that
            takes a value.
    """
    for j in range(1, len(word)):
        if f"-{word[j]}" in value_spellings:
            return 1 if word[j + 1 :] else 2
    return 1


def end_options_after_program(name: str, words: list[str]) -> list[str]:
    """Insert POSIX's ``--`` after a program-carrying option's value.

    The handoff already has a spelling every parser honors, so the rule
    is applied by writing one down rather than by teaching the parser a
    new kind of option. The marker is inserted unconditionally, never
    skipped because the line already carries one: CPython stops parsing
    at ``-c`` and passes a later ``--`` through as data
    (``python3 -c p -- -u`` gives the program ``['-c', '--', '-u']``),
    so the parser must consume exactly the one added here and leave any
    typed one alone.

    Only the option run before the first operand is scanned. A ``-c``
    after an operand belongs to the program (``python3 s.py -c x``), and
    the operand already ended option parsing by itself.

    The scan walks a short cluster letter by letter rather than matching
    the word's prefix, because the carrier need not be first: CPython
    reads ``python3 -uc 'p' -v`` and ``python3 -uc'p' -v`` the same way
    it reads the unclustered forms, handing ``-v`` to the program.

    Args:
        name (str): the command name as routed.
        words (list[str]): the command's words, argv[0] excluded.
    """
    carriers = PROGRAM_OPTIONS.get(name)
    if carriers is None:
        return words
    # Value spellings say which words carry a value, so `-W ignore -c p`
    # steps over `ignore` instead of reading it as the first operand.
    cs = compile_spec(SPECS[name])
    i = 0
    while i < len(words):
        word = words[i]
        if word == "--":
            return words
        if not word.startswith("-") or word == "-":
            # The first operand, which ended option parsing by itself.
            return words
        if word.startswith("--"):
            long_name = word.split("=", 1)[0]
            detached = "=" not in word and long_name in cs.long_value_spellings
            i += 2 if detached else 1
            continue
        after = _cluster_handoff(word, i, carriers, cs.value_spellings)
        if after is None:
            i += _cluster_words(word, cs.value_spellings)
            continue
        if after >= len(words):
            # Nothing to hand over, and a detached form with no value at
            # all is the parser's refusal to report, not ours to turn
            # into a program named `--`.
            return words
        return words[:after] + ["--"] + words[after:]
    return words


# As GNU coreutils 9.7 and util-linux 2.41 answer on debian:stable-slim.
PROGRAM_WRAPPERS: dict[str, WrapperOptions] = {
    "nice": WrapperOptions(
        ("-n", "--adjustment"),
        (),
        (),
        125,
        "nice: '{name}': {reason}\n",
    ),
    "nohup": WrapperOptions(
        (),
        (),
        (),
        125,
        "nohup: failed to run command '{name}': {reason}\n",
    ),
    "stdbuf": WrapperOptions(
        ("-i", "-o", "-e", "--input", "--output", "--error"),
        (),
        (),
        125,
        "stdbuf: failed to run command '{name}': {reason}\n",
    ),
    "ionice": WrapperOptions(
        ("-c", "-n", "--class", "--classdata"),
        ("-t", "--ignore"),
        ("-p", "-P", "-u", "--pid", "--pgid", "--uid"),
        1,
        "ionice: failed to execute {name}: {reason}\n",
    ),
    "setsid": WrapperOptions(
        (),
        ("-c", "-f", "-w", "--ctty", "--fork", "--wait"),
        (),
        1,
        "setsid: failed to execute {name}: {reason}\n",
    ),
}

# Every command and option that looks a program up by its name, and what
# it asks (``ProgramLookup``, whose docstring holds the rule they all
# answer by), keyed by the option that decides the question, "" for the
# command with none. `which`, `type` and `command` read a machine's
# answer by their row: a PATH answer is a path a line, a KIND one names
# the path after `NAME is `. Pinned against bash 5.2, debianutils
# `which`, GNU coreutils 9.7, findutils 4.10 and util-linux 2.41 on
# debian:stable-slim.
PROGRAM_LOOKUPS: dict[tuple[str, str], ProgramLookup] = {
    ("which", ""): ProgramLookup.PATH,
    ("which", "-a"): ProgramLookup.PATH,
    ("which", "-s"): ProgramLookup.PATH,
    ("type", "-p"): ProgramLookup.PATH,
    ("type", "-P"): ProgramLookup.PATH,
    ("command", "-v"): ProgramLookup.PATH,
    ("type", ""): ProgramLookup.KIND,
    ("type", "-t"): ProgramLookup.KIND,
    ("type", "-a"): ProgramLookup.KIND,
    ("command", "-V"): ProgramLookup.KIND,
    ("exec", ""): ProgramLookup.EXISTS,
    ("find", "-exec"): ProgramLookup.EXISTS,
    ("find", "-execdir"): ProgramLookup.EXISTS,
    ("find", "-ok"): ProgramLookup.EXISTS,
    ("find", "-okdir"): ProgramLookup.EXISTS,
    ("xargs", ""): ProgramLookup.EXISTS,
    ("timeout", ""): ProgramLookup.EXISTS,
    ("env", ""): ProgramLookup.EXISTS,
    **{(name, ""): ProgramLookup.EXISTS for name in PROGRAM_WRAPPERS},
}

# The wrappers that answer for themselves with no program left to run:
# `nice` alone prints the niceness, the rest refuse the line.
RUNNERS = frozenset({"nice", "nohup", "setsid", "stdbuf"})
LOWEST_PRIORITY = 19
DEFAULT_NICENESS = 10

_SIZE = re.compile(r"\s*\+?(\d*)(?:([kKMGTPEZYRQ])(B|iB)?)?")


def read_wrapper(
    name: str, words: Sequence[str]
) -> tuple[int | None, str | None]:
    """Where the program a wrapper runs stands in its words, and the
    stderr its first bad option or value gets; None for either when
    there is none. An option that runs no program (``--help``,
    ``ionice -p``) leaves both None.

    Args:
        name (str): a ``PROGRAM_WRAPPERS`` name.
        words (Sequence[str]): the wrapper's words, argv[0] excluded.
    """
    grammar = PROGRAM_WRAPPERS[name]
    usage = f"Try '{name} --help' for more information.\n"
    stops = (*grammar.stops, "--help", "--version")
    spellings = [
        o for o in (*grammar.values, *grammar.flags, *stops) if o[1] == "-"
    ]
    error: str | None = None
    moded = False
    i = 0
    while i < len(words):
        word = words[i]
        if word == "--":
            i += 1
            break
        if not word.startswith("-") or word == "-":
            break
        i += 1
        if name == "nice" and word[1:].isdigit():
            continue
        if word.startswith("--"):
            option, equals, given = word.partition("=")
            known = next((o for o in spellings if o.startswith(option)), None)
            if known is None:
                error = (
                    error or f"{name}: unrecognized option '{word}'\n{usage}"
                )
                continue
            if known in stops:
                return None, None
            if known in grammar.values:
                if not equals:
                    if i == len(words):
                        said = (
                            f"{name}: option '{known}' requires an "
                            f"argument\n{usage}"
                        )
                        return None, error or said
                    given = words[i]
                    i += 1
                error = error or _bad_value(name, known, given, usage)
                moded = True
            continue
        for j, letter in enumerate(word[1:], 2):
            option = f"-{letter}"
            if option in stops:
                return None, None
            if option in grammar.flags:
                continue
            if option not in grammar.values:
                error = (
                    error or f"{name}: invalid option -- '{letter}'\n{usage}"
                )
                continue
            given = word[j:]
            if not given:
                if i == len(words):
                    said = (
                        f"{name}: option requires an argument -- "
                        f"'{letter}'\n{usage}"
                    )
                    return None, error or said
                given = words[i]
                i += 1
            error = error or _bad_value(name, option, given, usage)
            moded = True
            break
    if i == len(words):
        return None, error
    if name == "stdbuf" and not moded:
        error = (
            error
            or f"stdbuf: you must specify a buffering mode option\n{usage}"
        )
    return i, error


def _bad_value(name: str, option: str, value: str, usage: str) -> str | None:
    """The stderr a wrapper's option value gets, None when it is good.

    Args:
        name (str): the wrapper.
        option (str): the option as its grammar spells it.
        value (str): the value given.
        usage (str): the wrapper's ``Try ... --help`` line.
    """
    if name == "nice":
        if re.fullmatch(r"\s*[+-]?\d+", value):
            return None
        return f"nice: invalid adjustment '{value}'\n"
    if name == "ionice" and option in ("-c", "--class"):
        if re.fullmatch(r"\s*\d+", value):
            number = int(value)
            return (
                None
                if number <= 3
                else f"ionice: unknown prio class {number}\n"
            )
        if value.lower() in ("none", "realtime", "best-effort", "idle"):
            return None
        return f"ionice: unknown scheduling class: '{value}'\n"
    if name == "ionice":
        if re.fullmatch(r"\s*[+-]?\d+", value):
            return None
        return f"ionice: invalid class data argument: '{value}'\n"
    if value == "L":
        if option in ("-i", "--input"):
            return f"stdbuf: line buffering stdin is meaningless\n{usage}"
        return None
    size = _SIZE.fullmatch(value)
    if size is None or not (size[1] or size[2]):
        return f"stdbuf: invalid mode '{value}'\n"
    power = "KMGTPEZYRQ".index(size[2].upper()) + 1 if size[2] else 0
    base = 1000 if size[3] == "B" else 1024
    if int(size[1] or 1) * base**power >= 2**64:
        return (
            f"stdbuf: invalid mode '{value}': "
            "Value too large for defined data type\n"
        )
    return None


def nice_adjustment(words: Sequence[str]) -> int | None:
    """The niceness change a ``nice`` line asks for, None when it asks
    for none: the last one typed, in any of its spellings.

    Args:
        words (Sequence[str]): the option words, a valid line's.
    """
    found = None
    i = 0
    while i < len(words):
        word = words[i]
        i += 1
        if word == "--":
            break
        given = None
        if word.startswith("--adjustment="):
            given = word.partition("=")[2]
        elif len(word) > 2 and "--adjustment".startswith(word):
            given = words[i]
            i += 1
        elif word == "-n":
            given = words[i]
            i += 1
        elif word.startswith("-n"):
            given = word[2:]
        elif word[1:].isdigit():
            given = word[1:]
        if given is not None:
            found = int(given)
    return found


# Commands the router must not resolve the last component for, even
# under a trailing slash, because none of them acts on the link's
# target and each says so in its own words. GNU tar strips the slash
# and archives the link (`tar -cf a.tar dlink/` == `tar -cf a.tar
# dlink`; only -h descends). The four destructive ones refuse outright:
# `rm dlink/` is "Is a directory", `rm -r dlink/` and `mv dlink/ d` and
# `unlink dlink/` are "Not a directory", and `rmdir dlink/` has a
# message of its own, "Symbolic link not followed". Probed on GNU
# coreutils 9.4 / tar 1.35. mkdir is here for the same reason it is in
# SELF_RESOLVING: it lstats the name it is creating, so `mkdir -p
# dangle/` collides with the link exactly as `mkdir -p dangle` does.
# Info-ZIP is the counter-example and is
# deliberately absent: `zip -y -r a.zip dlink/` descends where
# `zip -y -r a.zip dlink` stores the link.
SLASH_KEEPS_LAST = {"tar", "rm", "rmdir", "mv", "unlink", "mkdir"}


# Commands that decide the last component for themselves, so the router
# resolves only the prefix for them. chmod/chown/chgrp read -h off their
# own line (GNU `chgrp -h ops link` writes the link, not its target),
# touch reads -h the same way, ln and link are creating the name in their
# second operand, readlink's whole subject is the link it was handed, and
# mkdir is naming something that must not exist yet -- resolving its
# last component would make `mkdir -p dangle` create the link's missing
# target where GNU answers "File exists". getfattr and setfattr read -h
# off their own line and hand the dispatcher the link or its target.
# A trailing slash still applies: these are lstat-by-default, not
# slash-proof (`touch dlink/` succeeds against the target directory,
# `touch flink/` is "Not a directory"), which is why they are separate
# from SLASH_KEEPS_LAST.
SELF_RESOLVING = {
    "chmod",
    "chown",
    "chgrp",
    "touch",
    "ln",
    "link",
    "readlink",
    "mkdir",
    "getfattr",
    "setfattr",
}


def facts_of(
    name: str,
    flags: Mapping[str, FlagValue],
    operands: Sequence[str | PathSpec],
) -> LineFacts:
    """What a line of a builtin does, read off its parsed flags by the
    command's own facts; a wrapper does what the program it runs does.

    Args:
        name (str): command name.
        flags (Mapping[str, FlagValue]): the line's parsed flags.
        operands (Sequence[str | PathSpec]): its operands, in order.
    """
    runs = EXEC_WRAPPERS.get(name, (name,))[0]
    declared = declared_facts(runs)
    if isinstance(declared, LineFacts):
        facts = declared
    else:
        facts = declared(FlagView(flags, spec=SPECS[runs]), operands)
    if name in SELF_RESOLVING:
        return replace(facts, follows=Follow.NONE)
    return facts


def line_facts(
    name: str, words: Sequence[str | PathSpec], cwd: str
) -> LineFacts:
    """What a command line does, read off its words by the command's own
    grammar and facts (``facts_of``), so an abbreviation, a long
    spelling and an option's attached value read as the handler will
    read them: ``grep --recur`` and ``grep -d recurse`` walk,
    ``grep -ephrase`` does not. A command that decides its operand's
    last component itself (``SELF_RESOLVING``) follows no link.

    Args:
        name (str): command name.
        words (Sequence[str | PathSpec]): the command's words, name
            first; an operand classified as a path carries whether it is
            a pattern still to expand.
        cwd (str): the working directory a path option's value
            (``mv -t``) resolves against.
    """
    runs, *first = EXEC_WRAPPERS.get(name, (name,))
    spec = SPECS.get(runs)
    if spec is None or (
        runs != "ls" and isinstance(declared_facts(runs), LineFacts)
    ):
        return facts_of(name, {}, ())
    typed = [*first, *words[1:]]
    argv = [w if isinstance(w, str) else w.raw_path for w in typed]
    parsed = parse_command(spec, argv, cwd, runs)
    operands = [
        typed[i]
        for i, role in enumerate(parsed.word_roles)
        if role is WordKind.OPERAND
    ]
    # The parse is keyed by the words, the cwd (which `mv -t` resolves
    # in) and the grammar; a fact reads beyond it only the name it was
    # typed as (a wrapper, a self-resolving command) and which operands
    # are patterns, never a path's value. A word list typed with its
    # patterns quoted every way keeps PARSES_KEPT readings, as a spec does.
    key = (
        name,
        tuple(
            isinstance(w, PathSpec) and w.pattern is not None for w in operands
        ),
    )
    kept = parsed.facts.get(key)
    if kept is None:
        kept = facts_of(name, parse_to_kwargs(parsed), operands)
        if len(parsed.facts) >= PARSES_KEPT:
            parsed.facts.clear()
        parsed.facts[key] = kept
    return kept


def line_stream(
    name: str, words: Sequence[str], cwd: str, env: Mapping[str, str]
) -> FilterStream | None:
    """The stream a command line runs as when it reads nothing but its
    standard input, read off its words by the command's own grammar and
    its generic's ``filter_stream``: None where it declares none, where the
    grammar refuses a word or warns of one, where an option names a file,
    which the line reads or writes, and for ``--help`` and ``--version``,
    which the command path answers itself.

    Args:
        name (str): command name.
        words (Sequence[str]): the words after it, expanded.
        cwd (str): the working directory.
        env (Mapping[str, str]): the environment the command is handed.
    """
    read = declared_stream(name)
    spec = SPECS.get(name)
    if read is None or spec is None:
        return None
    parsed = parse_command(spec, list(words), cwd, name, env)
    refused = (
        parsed.option_error_kinds
        or parsed.missing_required_options
        or parsed.missing_required_operands
        or parsed.warnings
        or parsed.old_option_needs_value is not None
        or parsed.old_option_refusal is not None
        or parsed.raw_path_flags
        or parsed.supplied_path_values
    )
    # Kept in the order typed, as the command path hands its flags on.
    flags: FlagBag[FlagValue] = FlagBag(parse_to_kwargs(parsed))
    if refused or flags.get("help") is True or flags.get("version") is True:
        return None
    operands = [
        words[i]
        for i, role in enumerate(parsed.word_roles)
        if role is WordKind.OPERAND
    ]
    return read(FlagView(flags, spec=spec), operands, env, cwd)
