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

import asyncio
import time

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.builtin.general.date import _each_line
from mirage.commands.config import Context
from mirage.io.stream import close_quietly
from mirage.io.types import materialize
from mirage.types import PathSpec


async def _run(ws: Workspace, line: str) -> tuple[str, str, int]:
    io = await ws.shell(line)
    return await io.stdout_str(), await io.stderr_str(), io.exit_code


@pytest.mark.asyncio
async def test_date_honors_the_command_environment_tz():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        line = "TZ=UTC date -d @0 '+%a %Z'"
        assert await _run(ws, line) == ("Thu UTC\n", "", 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_tz_never_leaks_between_workspaces():
    # Two workspaces render one instant at once, each under its own TZ:
    # the zone is read from the command environment, never set on the
    # process, so neither can move the other's clock.
    hong_kong = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    utc = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await hong_kong.shell("export TZ=Asia/Hong_Kong")
        await utc.shell("export TZ=UTC")
        line = "date -d @0 '+%H %z'"
        results = await asyncio.gather(
            *[_run(ws, line) for ws in (hong_kong, utc, hong_kong, utc)]
        )
        assert [r[0] for r in results] == [
            "08 +0800\n",
            "00 +0000\n",
            "08 +0800\n",
            "00 +0000\n",
        ]
        plain = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
        try:
            out, _, _ = await _run(plain, "date -u -d @0 '+%H %z'")
            assert out == "00 +0000\n"
        finally:
            await plain.close()
    finally:
        await hong_kong.close()
        await utc.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "host_zone", ["America/Los_Angeles", "Asia/Hong_Kong", "UTC"]
)
async def test_no_tz_is_utc_whatever_zone_the_server_is_in(
    monkeypatch, host_zone
):
    try:
        with monkeypatch.context() as patch:
            patch.setenv("TZ", host_zone)
            time.tzset()
            ws = Workspace({"/": RAMVFS()})
            try:
                for epoch in (1789430400, 1767225600):
                    assert await _run(
                        ws, f"unset TZ; date -d @{epoch} '+%Z %z'"
                    ) == ("UTC +0000\n", "", 0)
                    implicit = await _run(ws, f"unset TZ; date -d @{epoch}")
                    explicit = await _run(ws, f"TZ=UTC date -d @{epoch}")
                    assert implicit == explicit
            finally:
                await ws.close()
    finally:
        time.tzset()


# `date -d` names the refused expression through gnulib's quote(), so a
# byte outside 0x20-0x7e comes back escaped rather than interpolated raw.
# Rows measured against GNU coreutils 9.4 under `LC_ALL=C` with a raw
# `bytes` argv (`date -d x<B>`). Mirrored in date.test.ts.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,escaped",
    [
        ("date -d 'xé'", r"x\303\251"),
        ("date -d 'x\\'", r"x\\"),
    ],
)
async def test_date_invalid_date_quotes_the_expression(line, escaped):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert await _run(ws, line) == (
            "",
            f"date: invalid date '{escaped}'\n",
            1,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_empty_expression_is_today_at_midnight():
    """GNU ACCEPTS an empty (or blank) `-d`, exit 0, at today 00:00:00.

    gnulib's parse-datetime sees no component at all and falls through
    to "a date with no time". Measured on coreutils 9.4 under
    `LC_ALL=C TZ=UTC`: `date -d ''` prints today's date at 00:00:00, and
    so does `date -d '   '`. mirage used to answer
    `date: invalid date ''` and exit 1.
    """
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        out, err, code = await _run(ws, "date -u -d '' +%H:%M:%S")
        assert (out, err, code) == ("00:00:00\n", "", 0)
        today, err, code = await _run(ws, "date -u -d '' +%Y-%m-%d")
        now, _, _ = await _run(ws, "date -u +%Y-%m-%d")
        assert (today, err, code) == (now, "", 0)
    finally:
        await ws.close()


_AT = "2024-03-05T07:08:09.5Z"
_ISO_VALID = (
    "Valid arguments are:\n  - 'hours'\n  - 'minutes'\n"
    "  - 'date'\n  - 'seconds'\n  - 'ns'\n"
    "Try 'date --help' for more information.\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stderr",
    [
        (
            f"date -d {_AT} -Isu",
            "date: invalid argument 'su' for '--iso-8601'\n" + _ISO_VALID,
        ),
        (
            f"date -d {_AT} -I -R a b",
            "date: multiple output formats specified\n",
        ),
    ],
)
async def test_date_output_format_refusals(line, stderr):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert await _run(ws, line) == ("", stderr, 1)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("pulls", [0, 1])
async def test_date_f_closed_early_closes_its_input(pulls):
    closed: list[bool] = []

    async def lines():
        try:
            yield b"@0\n@1\n"
            yield b"@2\n"
        finally:
            closed.append(True)

    class Files:
        async def read(self, path, *, stream):
            return lines()

    ctx = Context(flags={"u": True}, vfs=Files())
    out, _ = await _each_line(ctx, PathSpec.from_str_path("/l"), None, "%s")
    for _ in range(pulls):
        assert await anext(out) == b"0\n"
    await close_quietly(out)
    assert closed == [True]


@pytest.mark.asyncio
async def test_date_f_prints_each_line_and_reports_the_rest():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "printf '2001-02-03 04:05:06.123456789\\n\\n  \\nnot a date\\n@5'"
            " > /l"
        )
        assert await _run(ws, "date -u -f /l '+%T.%N'") == (
            "04:05:06.123456789\n"
            "00:00:00.000000000\n"
            "00:00:00.000000000\n"
            "00:00:05.000000000\n",
            "date: invalid date 'not a date'\n",
            1,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_date_f_answers_a_line_naming_its_own_zone():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "printf 'TZ=\"Asia/Tokyo\" 2001-02-03 04:05:06\\n' > /z"
        )
        line = "TZ=America/New_York date -f /z '+%F %T %Z %z'"
        assert await _run(ws, line) == (
            "2001-02-02 14:05:06 EST -0500\n",
            "",
            0,
        )
    finally:
        await ws.close()


async def _two_nows():
    yield b"now\n"
    yield b"now\n"


class _TwoNows:
    async def read(self, path, *, stream):
        return _two_nows()


@pytest.mark.asyncio
async def test_date_f_reads_the_clock_as_each_read_returns(monkeypatch):
    moments = iter([1000.0, 2000.0])
    monkeypatch.setattr("mirage.utils.dates.system_now", lambda: next(moments))
    ctx = Context(flags={"u": True}, vfs=_TwoNows())
    out, _ = await _each_line(ctx, PathSpec.from_str_path("/l"), None, "%s")
    assert await materialize(out) == b"1000\n2000\n"


def test_date_I(env):
    result = env.run("date -I")
    assert len(result.strip()) == 10


def test_date_R(env):
    result = env.run("date -R")
    assert "," in result


def test_date_u(env):
    result = env.run("date -u")
    assert "UTC" in result or "GMT" in result or len(result.strip()) > 0


def test_date_d(env):
    result = env.run("date -d '2024-01-15'")
    assert "2024" in result or "Jan" in result


GNU_DATE = [
    (
        "TZ=UTC date -d @0 -I",
        "1970-01-01\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 -Iseconds",
        "1970-01-01T00:00:00+00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 -Iminutes",
        "1970-01-01T00:00+00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 -Ihours",
        "1970-01-01T00+00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 -Ins",
        "1970-01-01T00:00:00,000000000+00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 -Idate",
        "1970-01-01\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 --iso-8601=bogus; echo rc=$?",
        "rc=1\n",
        "date: invalid argument 'bogus' for '--iso-8601'\n"
        "Valid arguments are:\n"
        "  - 'hours'\n"
        "  - 'minutes'\n"
        "  - 'date'\n"
        "  - 'seconds'\n"
        "  - 'ns'\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 --rfc-3339=date",
        "1970-01-01\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 --rfc-3339=seconds",
        "1970-01-01 00:00:00+00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 --rfc-3339=ns",
        "1970-01-01 00:00:00.000000000+00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 --rfc-3339; echo rc=$?",
        "rc=1\n",
        "date: option '--rfc-3339' requires an argument\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 --rfc-3339=bogus; echo rc=$?",
        "rc=1\n",
        "date: invalid argument 'bogus' for '--rfc-3339'\n"
        "Valid arguments are:\n"
        "  - 'date'\n"
        "  - 'seconds'\n"
        "  - 'ns'\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 -R",
        "Thu, 01 Jan 1970 00:00:00 +0000\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 --rfc-email",
        "Thu, 01 Jan 1970 00:00:00 +0000\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 -I -R; echo rc=$?",
        "rc=1\n",
        "date: multiple output formats specified\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 -I +%s; echo rc=$?",
        "rc=1\n",
        "date: multiple output formats specified\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 +%s +%Y; echo rc=$?",
        "rc=1\n",
        "date: extra operand '+%Y'\nTry 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -d x +%T; echo rc=$?",
        "11:00:00\nrc=0\n",
        "",
        0,
    ),
    (
        "TZ=UTC date --resolution",
        "0.000000001\n",
        "",
        0,
    ),
    (
        "TZ=UTC date --resolution +%s; echo rc=$?",
        "0\nrc=0\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%F %T %Z %z %j %U %W %a %A %b %B "
        "%p %I %M %S %N %e %k %l %H %y %C %u %w %G %g %V %h %%'",
        "2000-01-02 03:04:05 UTC +0000 002 01 00 Sun Sunday Jan January AM 03 04 05 "
        "000000000  2  3  3 03 00 20 7 0 1999 99 52 Jan %\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%c|%x|%X|%D|%R|%r|%s'",
        "Sun Jan  2 03:04:05 2000|01/02/00|03:04:05|01/02/00|03:04|03:04:05 "
        "AM|946782245\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%-d %_d %0e %^a %#b %10S %-H'",
        "2  2 02 SUN JAN 0000000005 3\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%:z %::z %:::z'",
        "+00:00 +00:00:00 +00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%q %Q'",
        "1 %Q\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "TZ=UTC date -r f",
        "Sun Jan  2 03:04:05 UTC 2000\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "TZ=UTC date -r f +%s",
        "946782245\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -r nope; echo rc=$?",
        "rc=1\n",
        "date: nope: No such file or directory\n",
        0,
    ),
    (
        "printf '2000-01-02\\n@0\\n' > dates; TZ=UTC date -f dates +%F",
        "2000-01-02\n1970-01-01\n",
        "",
        0,
    ),
    (
        "printf '2000-01-02\\nbogus\\n@0\\n' > dates; "
        "TZ=UTC date -f dates +%F; "
        "echo rc=$?",
        "2000-01-02\n1970-01-01\nrc=1\n",
        "date: invalid date 'bogus'\n",
        0,
    ),
    (
        "printf '@0\\n' | TZ=UTC date -f - +%s",
        "0\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -f nope; echo rc=$?",
        "rc=1\n",
        "date: nope: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; TZ=UTC date -f d; echo rc=$?",
        "rc=1\n",
        "date: d: read error: Is a directory\n",
        0,
    ),
    (
        "TZ=UTC date -f dates -d @0; echo rc=$?",
        "rc=1\n",
        "date: the options to specify dates for printing are mutually exclusive\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -s @0; echo rc=$?",
        "Thu Jan  1 00:00:00 UTC 1970\nrc=1\n",
        "date: cannot set date: Operation not permitted\n",
        0,
    ),
    (
        "TZ=UTC date -s '2000-01-01' +%s; echo rc=$?",
        "946684800\nrc=1\n",
        "date: cannot set date: Operation not permitted\n",
        0,
    ),
    (
        "TZ=UTC date 0101000000; echo rc=$?",
        "Sat Jan  1 00:00:00 UTC 2000\nrc=1\n",
        "date: cannot set date: Operation not permitted\n",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02T03:04:05Z' +%s",
        "946782245\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 03:04:05 +0100' +%s",
        "946778645\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d 'tomorrow' > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 + 1 day' +%F",
        "2000-01-03\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d '2000-01-02 - 1 month' +%F",
        "1999-12-02\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -u -d 'next monday' > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "TZ=America/New_York date -d @0 +%Z%z",
        "EST-0500\n",
        "",
        0,
    ),
    (
        "TZ=UTC date --utc -d @0 +%T",
        "00:00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date --universal -d @0 +%T",
        "00:00:00\n",
        "",
        0,
    ),
    (
        "TZ=UTC date --date=@86400 +%F",
        "1970-01-02\n",
        "",
        0,
    ),
    (
        "TZ=UTC date --bogus; echo rc=$?",
        "rc=1\n",
        "date: unrecognized option '--bogus'\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 '+%'; echo rc=$?",
        "%\nrc=0\n",
        "",
        0,
    ),
    (
        "TZ=UTC date -d @0 '+%J'",
        "%J\n",
        "",
        0,
    ),
    (
        "getconf; echo rc=$?",
        "rc=2\n",
        "Usage: getconf [-v specification] variable_name [pathname]\n"
        "       getconf -a [pathname]\n",
        0,
    ),
    (
        "TZ=UTC date -d @0 -s @0; echo rc=$?",
        "rc=1\n",
        "date: the options to print and set the time may not be used together\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -s @0 0101; echo rc=$?",
        "rc=1\n",
        "date: the argument '0101' lacks a leading '+';\n"
        "when using an option to specify date(s), any non-option\n"
        "argument must be a format string beginning with '+'\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date --set=@0 +%s; echo rc=$?",
        "0\nrc=1\n",
        "date: cannot set date: Operation not permitted\n",
        0,
    ),
    (
        "TZ=UTC date -s @0 -I; echo rc=$?",
        "1970-01-01\nrc=1\n",
        "date: cannot set date: Operation not permitted\n",
        0,
    ),
    (
        "TZ=UTC date -s @0 -r /etc; echo rc=$?",
        "rc=1\n",
        "date: the options to print and set the time may not be used together\n"
        "Try 'date --help' for more information.\n",
        0,
    ),
    (
        "TZ=UTC date -u -s @0; echo rc=$?",
        "Thu Jan  1 00:00:00 UTC 1970\nrc=1\n",
        "date: cannot set date: Operation not permitted\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_DATE)
async def test_date_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 and tzdata (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
