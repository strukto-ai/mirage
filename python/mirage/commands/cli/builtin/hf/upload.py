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

# Warns as huggingface_hub 1.16.4's `hf upload` does (Apache-2.0; see
# licenses/third_party/huggingface_hub.txt).

import posixpath
from operator import attrgetter

from mirage.commands.cli.builtin.hf.client import (
    pull_request_result,
    repo_type_of,
    require_operands,
    require_token,
    text_out,
)
from mirage.commands.cli.builtin.hf.download import refuse_variadic
from mirage.commands.cli.builtin.hf.selection import (
    deletions_for,
    filter_repo_paths,
    repo_files,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.hf_hub.admin import create_repo
from mirage.core.hf_hub.client import HfAccountClient, hub_for
from mirage.core.hf_hub.commit import Addition, commit
from mirage.core.hf_hub.constants import (
    DEFAULT_COMMIT_MESSAGE,
    DEFAULT_IGNORE_PATTERNS,
    EMPTY_COMMIT_WARNING,
)
from mirage.core.hf_hub.transport import repo_url
from mirage.core.hf_hub.tree import fetch_repo_tree
from mirage.errors.fs import fs_strerror
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileType, PathSpec
from mirage.utils.quote import shell_quote


async def collect(
    ctx: Context, local: PathSpec
) -> tuple[list[Addition], bool]:
    """Read workspace files as additions relative to the source.

    Walk one level at a time so symlink targets outside ``local`` retain
    the names reached through the source directory.

    Args:
        ctx (Context): the invocation's context, whose files are read.
        local (PathSpec): the resolved source file or directory.

    Returns:
        tuple[list[Addition], bool]: sorted files and whether the source
        was a directory, which determines the destination semantics.
    """
    vfs = ctx.vfs
    if vfs is None:
        raise UsageError("hf upload: no workspace to read from")
    if (await vfs.stat(local)).type is not FileType.DIRECTORY:
        data = await vfs.read(local)
        name = posixpath.basename(local.virtual.rstrip("/"))
        return [Addition(name, bytes(data))], False
    rows: list[Addition] = []
    pending = [(local, "")]
    while pending:
        current, prefix = pending.pop()
        for entry in await vfs.readdir(current):
            child = current.join(entry)
            name = posixpath.join(
                prefix, posixpath.basename(child.virtual.rstrip("/"))
            )
            if (await vfs.stat(child)).type is FileType.DIRECTORY:
                pending.append((child, name))
                continue
            data = await vfs.read(child)
            rows.append(Addition(name, bytes(data)))
    return sorted(rows, key=attrgetter("path")), True


def keep(
    rows: list[Addition], include: list[str], exclude: list[str]
) -> list[Addition]:
    """Apply the line's --include and --exclude globs."""
    kept = set(filter_repo_paths([row.path for row in rows], include, exclude))
    return [row for row in rows if row.path in kept]


def in_repo_base(value: str) -> str:
    """Normalize an upload destination; ``.`` means the repository root.

    Args:
        value (str): the repo-relative operand as typed.

    Raises:
        UsageError: the operand climbs out of the repository.
    """
    cleaned = value.strip()
    if not cleaned:
        return ""
    normalized = posixpath.normpath(cleaned).lstrip("/")
    if normalized == "." or normalized == "/":
        return ""
    if normalized == ".." or normalized.startswith("../"):
        raise UsageError(
            f"path_in_repo must stay inside the repository: {value}"
        )
    return normalized.strip("/")


async def source_files(
    ctx: Context, source: PathSpec, named: bool
) -> tuple[list[Addition], bool]:
    """Collect the upload's files, refusing a source that does not exist.

    Args:
        ctx (Context): the invocation's context, whose files are read.
        source (PathSpec): the resolved source file or directory.
        named (bool): whether the line named LOCAL_PATH itself.
    """
    try:
        return await collect(ctx, source)
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise UsageError(
            f"{shell_quote(source.raw_path)}: {fs_strerror(exc)}"
            if named
            else f"'{source.raw_path}' is not a local file or folder. "
            "Please set local_path explicitly."
        ) from None


def placed(
    collected: list[Addition],
    from_dir: bool,
    base: str,
    include: list[str],
    exclude: list[str],
) -> list[Addition]:
    """Give each collected file its path in the repository.

    Folder contents spread under path_in_repo; a single file lands at it.
    Upstream applies filters only to folders.

    Args:
        collected (list[Addition]): files relative to the source.
        from_dir (bool): whether the source was a directory.
        base (str): the normalized path_in_repo.
        include (list[str]): the line's --include globs.
        exclude (list[str]): the line's --exclude globs.
    """
    if not from_dir:
        return [
            Addition(path=base or row.path, data=row.data) for row in collected
        ]
    return [
        Addition(
            path=posixpath.join(base, row.path) if base else row.path,
            data=row.data,
        )
        for row in keep(
            collected, include, [*exclude, *DEFAULT_IGNORE_PATTERNS]
        )
    ]


async def upload_cmd(
    client: HfAccountClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Upload a workspace file or folder to a repository, as one commit."""
    require_operands(texts, ["repo_id"])
    require_token(client, "upload")
    fl = FlagView(ctx.flags, ctx.spec)
    if ctx.vfs is None:
        raise UsageError("hf upload needs a workspace to read from")
    repo_id = texts[0]
    # LOCAL_PATH is path-typed, so the parser resolved it against the cwd;
    # without one, upstream's `_resolve_upload_paths` reads the file or
    # folder named after the repository (`hf upload acme/model` reads
    # `./model`) and refuses when there is none.
    source = (
        paths[0]
        if paths
        else PathSpec.from_str_path(repo_id.split("/")[-1], cwd=ctx.cwd)
    )
    operands = [*(path.raw_path for path in paths), *texts[1:]]
    include = list(fl.as_list("include"))
    exclude = list(fl.as_list("exclude"))
    deletions = list(fl.as_list("delete"))
    pattern_flags = (
        ("--include", include),
        ("--exclude", exclude),
        ("--delete", deletions),
    )
    for flag, patterns in pattern_flags:
        if patterns:
            refuse_variadic(operands, flag, patterns)
    in_repo = texts[1] if len(texts) > 1 else ""
    collected, from_dir = await source_files(ctx, source, bool(paths))
    base = in_repo_base(in_repo)
    additions = placed(collected, from_dir, base, include, exclude)
    warnings = "".join(
        f"Ignoring {flag} since a single file is uploaded.\n"
        for flag, patterns in pattern_flags
        if patterns and not from_dir
    )
    repo_type = repo_type_of(fl)
    create_pr = bool(fl.as_bool("create_pr"))
    # A contributor can propose a change without permission to create repos.
    if not create_pr:
        await create_repo(
            client,
            repo_id,
            repo_type,
            private=bool(fl.as_bool("private")),
            exist_ok=True,
        )
    hub = hub_for(client, repo_id, repo_type, fl.as_str("revision"))
    # For a folder the --delete patterns match the repo's files under
    # `path_in_repo`, and a file this commit re-adds is not deleted
    # first. A commit that would change nothing is skipped, with
    # upstream's create_commit warning.
    added = {add.path for add in additions}
    doomed = (
        [
            path
            for path in deletions_for(
                repo_files(await fetch_repo_tree(hub)), deletions, base
            )
            if path not in added
        ]
        if from_dir and deletions
        else []
    )
    reply = await commit(
        hub,
        additions=additions,
        deletions=doomed,
        message=fl.as_str("commit_message") or DEFAULT_COMMIT_MESSAGE,
        description=fl.as_str("commit_description", ""),
        create_pr=create_pr,
    )
    if create_pr:
        return pull_request_result(reply, warnings)
    if reply is None:
        warnings += EMPTY_COMMIT_WARNING
    home = repo_url(hub.endpoint, hub.repo_type, repo_id)
    url = f"{home}/tree/{hub.revision}/{base}".rstrip("/")
    return text_out(f"{url}\n", warnings)
