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

import pytest

from mirage.commands.builtin.generic.cp.flags import parse_flags, update_mode
from mirage.commands.builtin.generic.cp.types import CpFlags
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.spec.flag_view import FlagView
from mirage.types import CopyDeref


def test_parse_cp_flags_conflicts_and_grammar():
    def view(bag):
        return FlagView(bag, spec=SPECS["cp"])

    with pytest.raises(UsageError) as exc:
        parse_flags(view({"backup": True, "update": "none-fail"}))
    assert "mutually exclusive" in str(exc.value)
    assert parse_flags(view({})).update is None
    assert parse_flags(view({"backup": "t"})).backup == "numbered"
    assert parse_flags(view({"backup": "nil"})).backup == "existing"


# Both of cp's argument clauses name the refused word through gnulib's
# quote(), so a byte outside 0x20-0x7e comes back escaped rather than
# interpolated raw. Rows measured against GNU coreutils 9.4 under
# `LC_ALL=C` with a raw `bytes` argv (`cp --update=<w>`,
# `cp --backup=<w>`). Mirrored in cp.test.ts.
QUOTED_WORDS = [
    ("xé", r"x\303\251"),
    ("x\r", r"x\r"),
    ("x\x01", r"x\001"),
    ("x\x7f", r"x\177"),
    ("x'", r"x\'"),
    ("x\\", r"x\\"),
]


@pytest.mark.parametrize(
    "flag,clause", [("update", "--update"), ("backup", "backup type")]
)
@pytest.mark.parametrize("value,escaped", QUOTED_WORDS)
def test_argument_clause_quotes_the_word(flag, clause, value, escaped):
    with pytest.raises(UsageError) as exc:
        parse_flags(FlagView({flag: value}, spec=SPECS["cp"]))
    assert str(exc.value).startswith(
        f"cp: invalid argument '{escaped}' for '{clause}'\n"
    )
    assert exc.value.exit_code == 1


# Measured against GNU coreutils 9.7 on debian:stable-slim, LC_ALL=C.
@pytest.mark.parametrize(
    "command,value,mode",
    [
        ("cp", "older", "older"),
        ("cp", "a", "all"),
        ("cp", "o", "older"),
        ("cp", "old", "older"),
        ("mv", "all", "all"),
        ("mv", "older", "older"),
        ("mv", "a", "all"),
        ("mv", "al", "all"),
        ("mv", "o", "older"),
        ("mv", "old", "older"),
        ("mv", "none-", "none-fail"),
    ],
)
def test_update_accepts_a_mode_or_an_unambiguous_prefix(command, value, mode):
    assert (
        update_mode(command, FlagView({"update": value}, spec=SPECS[command]))
        == mode
    )


# `n` is a prefix of `none` and of `none-fail`, which are two values, so
# 9.7 refuses it rather than reading it as `none`.
@pytest.mark.parametrize("command", ["cp", "mv"])
@pytest.mark.parametrize("value", ["n", "no", "non"])
def test_update_refuses_a_prefix_spanning_two_values(command, value):
    with pytest.raises(UsageError) as exc:
        update_mode(command, FlagView({"update": value}, spec=SPECS[command]))
    assert str(exc.value).startswith(
        f"{command}: ambiguous argument '{value}' for '--update'\n"
    )
    assert exc.value.exit_code == 1


def _cp_flags(*argv: str) -> CpFlags:
    spec = SPECS["cp"]
    words = [*argv, "/data/a", "/data/b"]
    return parse_flags(
        FlagView(
            parse_to_kwargs(parse_command(spec, words, "/", "cp")), spec=spec
        )
    )


@pytest.mark.parametrize(
    "argv,deref",
    [
        (["-R"], CopyDeref.NEVER),
        (["-a"], CopyDeref.NEVER),
        (["-d"], CopyDeref.NEVER),
        (["-L", "-P"], CopyDeref.NEVER),
        (["-P", "-L"], CopyDeref.ALWAYS),
        (["-a", "-L"], CopyDeref.ALWAYS),
    ],
)
def test_the_last_link_option_wins_and_recursion_defaults_to_never(
    argv, deref
):
    # cp.c: -L, -P, -H, -d and -a each set the dereference policy, so the
    # last one wins; with none, a recursive copy copies links as links and
    # any other copy follows them.
    assert _cp_flags(*argv).dereference is deref


@pytest.mark.parametrize(
    "argv,keep",
    [
        (["-p"], {"mode", "ownership", "timestamps"}),
        (["--preserve"], {"mode", "ownership", "timestamps"}),
        (["--preserve=mode,time"], {"mode", "timestamps"}),
        (["-p", "--no-preserve=mode"], {"ownership", "timestamps"}),
        (["--no-preserve=mode", "-p"], {"mode", "ownership", "timestamps"}),
        (["--preserve=context", "--no-preserve=context"], set()),
    ],
)
def test_preserve_options_read_in_the_order_typed(argv, keep):
    assert _cp_flags(*argv).preserve == frozenset(keep)


@pytest.mark.parametrize(
    "argv,message",
    [
        (
            ["--preserve=context"],
            "cp: cannot preserve security context without an SELinux-enabled"
            " kernel",
        ),
        (["-l", "-s"], "cp: cannot make both hard and symbolic links\n"),
    ],
)
def test_options_cp_cannot_honour_are_refused(argv, message):
    # Pinned on debian:stable-slim, which has no SELinux.
    with pytest.raises(UsageError) as exc:
        _cp_flags(*argv)
    assert str(exc.value).startswith(message)
    assert exc.value.exit_code == 1
