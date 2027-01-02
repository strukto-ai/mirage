from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import aclosing
from dataclasses import replace
from functools import partial

from mirage.commands.builtin.generic.decompress import decompress_inputs
from mirage.commands.builtin.generic.grep import ends_early, max_count
from mirage.commands.builtin.grep_pattern import (
    matcher_syntax,
    resolve_pattern,
)
from mirage.commands.builtin.grep_scan import exit_code_for
from mirage.commands.builtin.grep_stream import (
    open_grep,
    stream_config,
    stream_input,
)
from mirage.commands.builtin.types import GrepFlags, WalkFilters
from mirage.commands.builtin.utils.constants import (
    GREP_STDIN_LABEL,
    STDIN_OPERAND,
)
from mirage.commands.builtin.utils.links import LinkResolver
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.commands.builtin.utils.stream import operand_label
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.stream import OutputStream, close_quietly, ensure_stream
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.rs.stream import close_stream
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec, PolymorphicReadFn, StatFn

# gzip 1.13's zgrep with no pattern, exit 2; zegrep and zfgrep exec
# zgrep, so they say the same. The host line also carries the
# script's line number and its $0 path, which name a file mirage
# does not have.
ZGREP_NO_PATTERN = "zgrep: missing pattern; try `zgrep --help' for help"


def parse_flags(fl: FlagView, never_match: bool) -> GrepFlags:
    """Read zgrep's supported flags into the shared grep configuration.

    Args:
        fl (FlagView): The spec-bound flags.
        never_match (bool): An empty pattern file matches nothing.
    """
    # -l and -L list names whatever -q says, and -l wins in either order
    # (zgrep 1.13).
    files_only = fl.as_bool("files_with_matches")
    files_without_match = fl.as_bool("files_without_match") and not files_only
    count = max_count(fl)
    return GrepFlags(
        ignore_case=fl.as_bool("ignore_case"),
        invert=fl.as_bool("invert_match"),
        count_only=fl.as_bool("count"),
        files_only=files_only,
        files_without_match=files_without_match,
        line_numbers=fl.as_bool("line_number"),
        byte_offsets=fl.as_bool("byte_offset"),
        fixed_string=fl.as_bool("fixed_strings") and not never_match,
        syntax=matcher_syntax(fl),
        with_filename=fl.as_bool("with_filename"),
        no_filename=fl.as_bool("no_filename"),
        only_matching=fl.as_bool("only_matching"),
        quiet=fl.as_bool("quiet")
        and count != 0
        and not (files_only or files_without_match),
        whole_word=fl.as_bool("word_regexp"),
        line_regexp=fl.as_bool("line_regexp"),
        max_count=count,
        no_messages=False,
        recursive=False,
        after_context=None,
        before_context=None,
        binary_mode="binary",
        filters=WalkFilters(),
    )


async def zgrep_generic(
    paths: list[PathSpec],
    texts: Sequence[str] = (),
    flags: Mapping[str, FlagValue] | None = None,
    *,
    read: PolymorphicReadFn,
    stdin: ByteSource | None = None,
    stat: StatFn | None = None,
    resolver: LinkResolver | None = None,
    utf8: bool = False,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(flags, spec=SPECS["zgrep"])
    pattern, never_match = await resolve_pattern(
        texts,
        fl,
        normalized_read(read),
        ZGREP_NO_PATTERN,
    )
    decompressed = partial(
        decompress_inputs,
        read=read,
        stdin=stdin,
        to_stdout=True,
        force=True,
        quiet=True,
        stat=stat,
        resolver=resolver,
    )
    try:
        f = parse_flags(fl, never_match)
        if ends_early(f, None if never_match else pattern):
            # The grep that zgrep runs on a file ends before it counts.
            f = replace(f, count_only=False)
        stream, warnings = open_grep(
            stream_config(
                f,
                None if never_match or f.max_count == 0 else pattern,
                utf8,
                origins=fl.as_list("file"),
            )
        )
    except UsageError as exc:
        # Each file's grep refuses the line.
        said = b""
        for p in paths or [STDIN_OPERAND]:
            body, io = await decompressed([p])
            await close_quietly(body)
            said += await io.materialize_stderr() + encode_text(f"{exc}\n")
        return None, IOResult(exit_code=exc.exit_code, stderr=said)
    show_filename = not f.no_filename and (f.with_filename or len(paths) > 1)
    result = IOResult(exit_code=1)

    async def run() -> AsyncIterator[bytes]:
        any_match = False
        failed = False
        try:
            for p in paths or [STDIN_OPERAND]:
                body, io = await decompressed([p])
                selected = IOResult(exit_code=1)
                output = stream_input(
                    ensure_stream(body or b""),
                    stream,
                    operand_label(p, GREP_STDIN_LABEL),
                    show_filename,
                    selected,
                    consume_all=True,
                    list_label=p.raw_path,
                )
                try:
                    async with aclosing(output):
                        async for chunk in output:
                            yield chunk
                finally:
                    any_match = any_match or selected.exit_code == 0
                    failed = (
                        failed or io.exit_code == 1 or selected.exit_code == 2
                    )
                    diagnostic = (
                        await io.materialize_stderr()
                        + warnings
                        + await selected.materialize_stderr()
                    )
                    if diagnostic:
                        result.stderr = (
                            await materialize(result.stderr) + diagnostic
                        )
                    result.exit_code = exit_code_for(any_match, failed, False)
        finally:
            await close_stream(stream)

    async def close() -> None:
        await close_stream(stream)
        await close_quietly(stdin)

    return OutputStream(run(), close), result


__all__ = ["zgrep_generic"]
