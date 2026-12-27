import asyncio
from dataclasses import replace

from mirage.commands.cli.builtin.git.errors import (
    ShortlogOptionError,
)
from mirage.commands.cli.builtin.git.format import subject
from mirage.commands.cli.builtin.git.history import (
    bare_option,
    parse_flags,
    select,
    walk_ends,
    walk_operands,
)
from mirage.commands.cli.builtin.git.mailmap import (
    load_mailmap,
    mapped_identity,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.util import (
    option_operand,
    verb_usage,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec


async def shortlog(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Summarize repository history by author.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    word = option_operand(ctx, texts) or bare_option(fl)
    if word is not None:
        raise ShortlogOptionError(word, verb_usage(ctx))
    repo, location = await opened(ctx, fl)
    assert ctx.vfs is not None
    mailmap = await load_mailmap(ctx.vfs, location)
    words, patterns = await walk_operands(
        ctx, fl, repo, location, texts, permuted=True
    )
    # git compares no contents here, so -S and -G choose nothing.
    flags = replace(parse_flags(fl), pathspecs=patterns, pickaxe=None)
    email = fl.as_bool("email")
    numbered = fl.as_bool("numbered")
    summary = fl.as_bool("summary")

    def grouped() -> bytes:
        # The selected commits grouped by author, walked on a worker
        # thread.
        groups: dict[str, list[str]] = {}
        for commit in reversed(select(repo, walk_ends(repo, words), flags)):
            identity = mapped_identity(decode_text(commit.author), mailmap)
            if not email:
                identity = identity.rsplit(" <", 1)[0]
            groups.setdefault(identity, []).append(subject(commit))
        names = sorted(
            groups,
            key=lambda name: (-len(groups[name]) if numbered else 0, name),
        )
        return encode_text(
            "".join(
                f"{len(groups[name]):6}\t{name}\n"
                if summary
                else f"{name} ({len(groups[name])}):\n"
                + "".join(f"      {message}\n" for message in groups[name])
                + "\n"
                for name in names
            )
        )

    return await asyncio.to_thread(grouped), IOResult()
