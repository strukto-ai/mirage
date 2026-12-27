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
import re
from dataclasses import dataclass, replace

from dulwich.config import ConfigFile
from dulwich.objects import Commit, ObjectID, Tag
from dulwich.refs import Ref
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.config import global_sources
from mirage.commands.cli.builtin.git.errors import (
    FetchHeadReadOnlyError,
    GitError,
    MissingRepositoryError,
)
from mirage.commands.cli.builtin.git.history import peel_to_commit
from mirage.commands.cli.builtin.git.io import write_file
from mirage.commands.cli.builtin.git.objects import (
    abbrev_for,
    add_shallow,
)
from mirage.commands.cli.builtin.git.pack import store_pack
from mirage.commands.cli.builtin.git.reflog import (
    IDENTITY,
    ZERO,
    append,
    entry,
)
from mirage.commands.cli.builtin.git.refs import (
    BRANCH_PREFIX,
    REMOTE_PREFIX,
    TAG_PREFIX,
    delete_ref,
    mapped,
    parse_refspec,
    read_head,
    valid_ref_name,
    write_ref,
)
from mirage.commands.cli.builtin.git.repo import (
    Abbreviator,
    config_bool,
    open_repo,
    read_config,
)
from mirage.commands.cli.builtin.git.revparse import refs_named
from mirage.commands.cli.builtin.git.session import prepared
from mirage.commands.cli.builtin.git.transport import (
    Advertisement,
    HttpTransport,
    LocalTransport,
    check_depth,
    display_url,
    extra_headers,
    open_transport,
    transport_depth,
)
from mirage.commands.cli.builtin.git.types import Refspec, RepoLocation
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    columns,
    multivar,
    require_vfs,
    start_point,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec
from mirage.utils.clock import system_now
from mirage.utils.ids import IdSource
from mirage.workspace.files import Files

FETCH_HEAD = "FETCH_HEAD"
ALL_TAGS = "refs/tags/*:refs/tags/*"
TERM_COLUMNS = 80
REFCOL_MIN = 10
# What a summary row spends beside its two ref names when the ref column
# is sized, counted off the row summary_lines writes: ` * ` (3), the
# summary column at the default abbrev of 7 (2 * 7 + 3) and the space
# after it make the 21 columns before the remote, and ` -> ` the 4 before
# the local. The sizing keeps that default whatever the repository's
# abbrev is: measured on git 2.47.3, a 23-character branch widens the
# column at core.abbrev=12 as well, and a 24-character one at neither.
ROW_LEAD = len(" * ") + 2 * 7 + 3 + len(" ")
ROW_ARROW = len(" -> ")
UNREACHABLE = (
    "fatal: Could not read from remote repository.\n\n"
    "Please make sure you have the correct access rights\n"
    "and the repository exists."
)
NO_REMOTE = (
    "No remote repository specified.  Please, specify either a URL "
    "or a\nremote name from which new revisions should be fetched."
)


@dataclass(frozen=True, slots=True)
class Wanted:
    """One remote ref a fetch takes, and where it lands.

    Args:
        remote (str): the remote ref name, ``HEAD`` for a bare URL.
        oid (str): the object id the remote holds there.
        local (str | None): the local ref to update, None when it only
            goes to FETCH_HEAD.
        force (bool): whether a non-fast-forward is allowed.
        merge (bool): whether FETCH_HEAD marks it for merging.
        listed (bool): whether it is written to FETCH_HEAD at all.
    """

    remote: str
    oid: str
    local: str | None
    force: bool = False
    merge: bool = False
    listed: bool = True


@dataclass(frozen=True, slots=True)
class Row:
    """One line of git's fetch summary.

    Args:
        code (str): the flag column: ``*`` new, `` `` fast-forward,
            ``+`` forced, ``-`` pruned, ``!`` rejected, ``=`` unchanged.
        summary (str): ``[new branch]``, ``a..b`` and the like.
        remote (str): the remote ref, prettified.
        local (str): the local ref, prettified, or FETCH_HEAD.
        error (str): the parenthesized note, empty for none.
        counted (bool): whether the row may widen the ref column,
            which git widens for a changed local ref only.
    """

    code: str
    summary: str
    remote: str
    local: str
    error: str = ""
    counted: bool = False


def prettify(ref: str) -> str:
    """A ref name the way git's fetch summary shortens it.

    Args:
        ref (str): the full ref name.
    """
    for prefix in (BRANCH_PREFIX, TAG_PREFIX, REMOTE_PREFIX):
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    return ref


def summary_lines(url: str, rows: list[Row], abbrev: int) -> str:
    """The ``From <url>`` block git prints to stderr after a fetch.

    Pinned against git 2.47.3 and 2.50.1: the summary column is
    ``2 * abbrev + 3`` wide and the ref column at least ten, widened by
    each changed ref whose line still fits 80 columns. A ref is padded by
    its bytes, so one outside ASCII ends short of the column.

    Args:
        url (str): the remote URL, as displayed.
        rows (list[Row]): the lines, in order.
        abbrev (int): the repository's abbreviated id length.
    """
    if not rows:
        return ""
    width = 2 * abbrev + 3
    refcol = REFCOL_MIN
    for row in rows:
        remote = columns(row.remote)
        if row.counted and (
            ROW_LEAD + remote + ROW_ARROW + columns(row.local) < TERM_COLUMNS
        ):
            refcol = max(refcol, remote)
    lines = [f"From {display_url(url)}\n"]
    for row in rows:
        note = f"  ({row.error})" if row.error else ""
        gap = " " * (refcol - len(encode_text(row.remote)))
        lines.append(
            f" {row.code} {row.summary:<{width}} "
            f"{row.remote}{gap} -> {row.local}{note}\n"
        )
    return "".join(lines)


def _is_ancestor(repo: BaseRepo, old: bytes, new: bytes) -> bool:
    """Whether ``old`` is reachable from ``new``, a fast-forward.

    Args:
        repo (BaseRepo): the repository, holding both.
        old (bytes): the ref's current id.
        new (bytes): the id it would move to.
    """
    seen: set[bytes] = set()
    stack = [new]
    while stack:
        oid = stack.pop()
        if oid == old:
            return True
        if oid in seen:
            continue
        seen.add(oid)
        obj = repo.object_store[ObjectID(oid)]
        if isinstance(obj, Commit):
            stack.extend(obj.parents)
    return False


async def _receive(
    vfs: Files,
    location: RepoLocation,
    transport: LocalTransport | HttpTransport,
    wants: list[str],
    ids: IdSource,
    depth: int | None = None,
    held: list[str] | None = None,
) -> BaseRepo:
    """Fetch what ``wants`` reaches that is missing, then reopen.

    The receiver's shallow commits go with the request, so the remote
    sends what lies past them, and the commits a depth cut are listed in
    ``.git/shallow`` before the repository is reopened, so every walk
    after it stops there.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the receiving repository.
        transport (LocalTransport | HttpTransport): the remote.
        wants (list[str]): object ids asked for.
        ids (IdSource): where the temporary pack's name is drawn from.
        depth (int | None): how many commits deep to fetch, None for
            the whole history.
        held (list[str] | None): commits already here that no ref
            names yet, offered as haves too.
    """
    repo = await open_repo(vfs, location)
    store = repo.object_store
    missing = [
        want
        for want in dict.fromkeys(wants)
        if depth is not None
        or not await asyncio.to_thread(
            store.__contains__, ObjectID(want.encode())
        )
    ]
    if not missing:
        return repo
    tips = {oid for oid in repo.refs.as_dict().values()} | {
        oid.encode() for oid in held or []
    }
    haves = [tip.decode() for tip in sorted(tips)]
    fetched = await transport.fetch_pack(
        missing,
        haves,
        store.__contains__ if tips else (lambda _oid: False),
        depth,
        tuple(sorted(oid.decode() for oid in repo.get_shallow())),
    )
    await store_pack(vfs, location.commondir, fetched.pack, ids)
    await add_shallow(
        vfs, location.commondir, fetched.shallow, fetched.unshallow
    )
    return await open_repo(vfs, location)


def ignore_funny(wanted: list[Wanted]) -> tuple[list[Wanted], str]:
    """Drop the refs whose local name git refuses to write.

    The remote names its refs, so one it advertises as
    ``refs/tags/../../x`` would land outside ``.git``. git skips such a
    ref with an error and takes the rest (pinned against git 2.50.1).

    Args:
        wanted (list[Wanted]): the refs a fetch or clone takes.

    Returns:
        tuple[list[Wanted], str]: the refs kept, and the errors git
        prints for the others.
    """
    kept, notes = [], ""
    for want in wanted:
        if want.local is None or (
            want.local.startswith("refs/") and valid_ref_name(want.local)
        ):
            kept.append(want)
        else:
            notes += f"error: * Ignoring funny ref '{want.local}' locally\n"
    return kept, notes


def followed_tags(
    repo: BaseRepo, adv: Advertisement, taken: set[str]
) -> list[Wanted]:
    """The remote tags git follows: new here, pointing at what is here.

    A tag whose name git refuses is left out. git asks for it by name
    and dies on the answer; mirage takes the rest instead.

    Args:
        repo (BaseRepo): the receiving repository, after the fetch.
        adv (Advertisement): what the remote published.
        taken (set[str]): refs the fetch already takes.
    """
    local = None
    store = repo.object_store
    follow = []
    for name, oid in adv.refs.items():
        if (
            not name.startswith(TAG_PREFIX)
            or name in taken
            or not valid_ref_name(name)
        ):
            continue
        if local is None:
            local = repo.refs.as_dict()
        if Ref(encode_text(name)) in local:
            continue
        if ObjectID(encode_text(adv.peeled.get(name, oid))) in store:
            follow.append(Wanted(name, oid, name))
    return follow


async def fetch_objects(
    vfs: Files,
    location: RepoLocation,
    transport: LocalTransport | HttpTransport,
    adv: Advertisement,
    wanted: list[Wanted],
    follow: bool,
    ids: IdSource,
    depth: int | None = None,
) -> tuple[BaseRepo, list[Wanted]]:
    """Bring in every wanted object, then the tags that follow them.

    Two rounds, as git does: the refs first, then any annotated tag
    whose target is now here but whose tag object is not. Following a
    tag must stop at its target, even at the new shallow boundary.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the receiving repository.
        transport (LocalTransport | HttpTransport): the remote.
        adv (Advertisement): what the remote published.
        wanted (list[Wanted]): the refs to take.
        follow (bool): whether tags are auto-followed.
        ids (IdSource): where temporary pack names are drawn from.
        depth (int | None): how many commits deep the refs are taken,
            None for their whole history.
    """
    repo = await _receive(
        vfs, location, transport, [want.oid for want in wanted], ids, depth
    )
    if not follow:
        return repo, wanted
    tags = await asyncio.to_thread(
        followed_tags, repo, adv, {want.remote for want in wanted}
    )
    # A lightweight tag's id is the very object followed_tags found locally.
    annotated = [tag.oid for tag in tags if tag.remote in adv.peeled]
    if annotated:
        repo = await _receive(
            vfs,
            location,
            transport,
            annotated,
            ids,
            held=[want.oid for want in wanted],
        )
    return repo, wanted + tags


def _classify(
    repo: BaseRepo, want: Wanted, old: bytes | None
) -> tuple[Row, str | None]:
    """The summary row for one ref update, and its reflog reason.

    A None reason means the ref is not written: it is unchanged, or the
    update was rejected.

    Args:
        repo (BaseRepo): the repository, after the fetch.
        want (Wanted): the update.
        old (bytes | None): what the local ref holds now.
    """
    local = want.local or ""
    remote = prettify(want.remote)
    shown = prettify(local)
    new = want.oid.encode()
    width = abbrev_for(repo)
    if old == new:
        return Row("=", "[up to date]", remote, shown), None
    # Outside heads and tags, git reports a new ref if either end
    # doesn't peel to a commit. Only two commits need an ancestry check.
    base = old
    tip: bytes | None = new
    if old is not None and not local.startswith((BRANCH_PREFIX, TAG_PREFIX)):
        previous = peel_to_commit(repo, old)
        incoming = peel_to_commit(repo, new)
        base = previous.id if previous is not None else None
        tip = incoming.id if incoming is not None else None
    if base is None or tip is None:
        if local.startswith(TAG_PREFIX):
            return Row(
                "*", "[new tag]", remote, shown, counted=True
            ), "storing tag"
        kind = (
            "[new branch]"
            if want.remote.startswith(BRANCH_PREFIX)
            else "[new ref]"
        )
        return Row("*", kind, remote, shown, counted=True), "storing head"
    if local.startswith(TAG_PREFIX) and not want.force:
        return Row(
            "!",
            "[rejected]",
            remote,
            shown,
            "would clobber existing tag",
            True,
        ), None
    ids = Abbreviator(repo).learn_blocking([base, want.oid])
    ends = (ids.cut(base, width), ids.cut(want.oid, width))
    if _is_ancestor(repo, base, tip):
        return Row(
            " ", "..".join(ends), remote, shown, counted=True
        ), "fast-forward"
    if want.force:
        return Row(
            "+", "...".join(ends), remote, shown, "forced update", True
        ), "forced-update"
    return Row(
        "!", "[rejected]", remote, shown, "non-fast-forward", True
    ), None


async def update_refs(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    wanted: list[Wanted],
    reason: str,
    logged: bool,
    blocked: dict[Wanted, Row],
) -> tuple[list[Row], bool]:
    """Move each local ref, returning the summary rows and any rejection.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the repository, after the fetch.
        location (RepoLocation): where its refs live.
        wanted (list[Wanted]): the updates, in summary order.
        reason (str): the reflog prefix, ``fetch`` plus its arguments.
        logged (bool): ``core.logAllRefUpdates``, which a bare
            repository leaves off.
        blocked (dict[Wanted, Row]): refused branch updates.
    """
    local = repo.refs.as_dict()
    rows = []
    rejected = False
    now = int(system_now())
    for want in wanted:
        if want in blocked:
            rows.append(blocked[want])
            rejected = True
            continue
        if want.local is None:
            kind = (
                "tag"
                if want.remote.startswith(TAG_PREFIX)
                else "remote-tracking branch"
                if want.remote.startswith(REMOTE_PREFIX)
                else "branch"
            )
            rows.append(Row("*", kind, prettify(want.remote), FETCH_HEAD))
            continue
        old = local.get(Ref(encode_text(want.local)))
        row, why = await asyncio.to_thread(_classify, repo, want, old)
        rows.append(row)
        rejected = rejected or row.code == "!"
        if why is None:
            continue
        await write_ref(vfs, location.commondir, want.local, want.oid.encode())
        if logged and not want.local.startswith(TAG_PREFIX):
            await append(
                vfs,
                location.commondir,
                f"logs/{want.local}",
                entry(
                    old or ZERO,
                    want.oid.encode(),
                    IDENTITY,
                    now,
                    f"{reason}: {why}",
                ),
            )
    return rows, rejected


def fetch_head(url: str, wanted: list[Wanted]) -> bytes:
    """FETCH_HEAD: every listed ref, the ones marked for merge first.

    Args:
        url (str): the remote URL, as displayed.
        wanted (list[Wanted]): the refs the fetch took.
    """
    lines = []
    for merge in (True, False):
        for want in wanted:
            if not want.listed or want.merge != merge:
                continue
            short = prettify(want.remote)
            what = (
                f"branch '{short}' of "
                if want.remote.startswith(BRANCH_PREFIX)
                else f"tag '{short}' of "
                if want.remote.startswith(TAG_PREFIX)
                else f"remote-tracking branch '{short}' of "
                if want.remote.startswith(REMOTE_PREFIX)
                else ""
                if want.remote == "HEAD"
                else f"'{want.remote}' of "
            )
            mark = "" if merge else "not-for-merge"
            lines.append(f"{want.oid}\t{mark}\t{what}{display_url(url)}\n")
    return encode_text("".join(lines))


def _local_name(dst: str | None, remote: str) -> str | None:
    """A short refspec destination, spelled out as git does.

    ``main:copy`` lands in ``refs/heads/copy`` because ``main`` is a
    branch; a tag's lands under ``refs/tags/``.

    Args:
        dst (str | None): the destination as typed.
        remote (str): the full remote ref it takes.
    """
    if dst is None or dst.startswith("refs/") or dst == "HEAD":
        return dst
    return f"{TAG_PREFIX if remote.startswith(TAG_PREFIX) else BRANCH_PREFIX}{dst}"


def _plan(
    adv: Advertisement,
    typed: list[Refspec],
    configured: list[Refspec],
    merge: str | None,
    all_tags: bool,
) -> list[Wanted]:
    """The refs a fetch takes, in the order git lists them.

    Refspecs on the line are taken for FETCH_HEAD and marked for merge,
    and the configured ones then update their remote-tracking refs
    opportunistically; without any on the line the configured ones are
    the whole fetch, and without those it is the remote's HEAD.

    Args:
        adv (Advertisement): what the remote published.
        typed (list[Refspec]): refspecs from the line.
        configured (list[Refspec]): ``remote.<name>.fetch``.
        merge (str | None): ``branch.<current>.merge`` for this remote.
        all_tags (bool): ``--tags``.
    """
    names = [name for name in adv.refs if name != "HEAD"]
    wanted: list[Wanted] = []
    specs = typed or configured
    for spec in specs:
        if "*" in spec.src:
            for name in names:
                dst = mapped(spec, name)
                if dst is not None:
                    wanted.append(
                        Wanted(
                            name,
                            adv.refs[name],
                            dst or None,
                            spec.force,
                            not typed and name == merge or bool(typed),
                        )
                    )
            continue
        # An exact object ID names the want directly. The server decides
        # whether to serve an object outside its advertised tips.
        if typed and re.fullmatch(r"[0-9a-fA-F]{40}", spec.src):
            wanted.append(
                Wanted(
                    spec.src,
                    spec.src.lower(),
                    _local_name(spec.dst, spec.src),
                    spec.force,
                    True,
                )
            )
            continue
        found = next(iter(refs_named(adv.refs, spec.src)), None)
        if found is None:
            raise GitError(f"couldn't find remote ref {spec.src}")
        wanted.append(
            Wanted(
                found,
                adv.refs[found],
                _local_name(spec.dst, found),
                spec.force,
                bool(typed) or found == merge,
            )
        )
    if not specs:
        if "HEAD" in adv.refs:
            wanted.append(Wanted("HEAD", adv.refs["HEAD"], None, merge=True))
    if typed:
        taken = {want.local for want in wanted}
        for spec in configured:
            for want in list(wanted):
                dst = mapped(spec, want.remote)
                if dst and dst not in taken:
                    taken.add(dst)
                    wanted.append(
                        replace(
                            want,
                            local=dst,
                            force=spec.force,
                            merge=False,
                            listed=False,
                        )
                    )
    if all_tags:
        spec = parse_refspec(ALL_TAGS)
        for name in names:
            if mapped(spec, name) and name not in {w.remote for w in wanted}:
                wanted.append(Wanted(name, adv.refs[name], name))
    return wanted


async def configured_headers(
    ctx: Context, config: ConfigFile | None
) -> dict[str, str]:
    """``http.extraHeader`` from the user's config, then the repository's.

    Args:
        ctx (Context): the line's context, for its env.
        config (ConfigFile | None): the repository's config, None
            before there is a repository.
    """
    values: list[bytes] = []
    env = ctx.env or {}
    if env.get("HOME") or env.get("GIT_CONFIG_GLOBAL") is not None:
        for _, user in await global_sources(ctx, False):
            values += multivar(user, (b"http",), b"extraheader")
    if config is not None:
        values += multivar(config, (b"http",), b"extraheader")
    return extra_headers(values)


def leaf_args(argv: tuple[str, ...], verb: str) -> tuple[str, ...]:
    """The words after the verb, which git's reflog reason repeats.

    Args:
        argv (tuple[str, ...]): the line's tokens after ``git``.
        verb (str): the subcommand.
    """
    return argv[argv.index(verb) + 1 :] if verb in argv else ()


async def _prune(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    adv: Advertisement,
    specs: list[Refspec],
) -> list[Row]:
    """Delete the remote-tracking refs whose remote ref is gone.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the receiving repository.
        location (RepoLocation): where its refs live.
        adv (Advertisement): what the remote published.
        specs (list[Refspec]): the refspecs that were fetched.
    """
    rows = []
    symbolic = repo.refs.get_symrefs()
    for name in sorted(
        decode_text(ref) for ref in repo.refs.as_dict() if ref not in symbolic
    ):
        for spec in specs:
            if spec.dst is None or "*" not in spec.dst:
                continue
            source = mapped(Refspec(spec.dst, spec.src, False), name)
            if source and source not in adv.refs:
                await delete_ref(vfs, location.commondir, name)
                rows.append(Row("-", "[deleted]", "(none)", prettify(name)))
                break
    return rows


async def fetch(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Download objects and refs from another repository.

    Reaches a repository in the workspace through the dispatcher and an
    ``https://`` remote over smart HTTP. Updates the remote-tracking
    refs a remote's refspecs name, follows the tags that point into what
    arrived, writes FETCH_HEAD, and prints git's summary to stderr.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts)
    # Checked before anything is read, as git refuses the value up front.
    depth = fl.as_str("depth")
    if depth is not None:
        check_depth(depth)
    # _receive opens the object store and refs after the advertisement.
    location, _ = await prepared(ctx, fl)
    vfs = require_vfs(ctx)
    cfg = await read_config(vfs, location)
    head = await read_head(vfs, location.gitdir)
    name = texts[0] if texts else None
    if name is None:
        branch = encode_text(head.branch) if head.branch else None
        remote = b"origin"
        if branch is not None:
            remote = next(
                iter(multivar(cfg, (b"branch", branch), b"remote")),
                b"origin",
            )
        name = decode_text(remote)
        if not multivar(cfg, (b"remote", remote), b"url"):
            if name == "origin" and not texts:
                raise GitError(NO_REMOTE)
    urls = multivar(cfg, (b"remote", encode_text(name)), b"url")
    url = decode_text(urls[-1]) if urls else name
    configured = (
        [
            parse_refspec(decode_text(value))
            for value in multivar(
                cfg, (b"remote", encode_text(name)), b"fetch"
            )
        ]
        if urls
        else []
    )
    merge = None
    if head.branch is not None and urls:
        remotes = multivar(
            cfg, (b"branch", encode_text(head.branch)), b"remote"
        )
        if remotes and decode_text(remotes[-1]) == name:
            merges = multivar(
                cfg, (b"branch", encode_text(head.branch)), b"merge"
            )
            merge = decode_text(merges[-1]) if merges else None
    bare = location.bare
    # Outside a work tree a relative remote is read from the folder the
    # line runs in (git 2.50.1).
    start = start_point(fl) if location.no_work_tree else location.worktree
    try:
        transport = await open_transport(
            ctx, url, start, await configured_headers(ctx, cfg)
        )
    except MissingRepositoryError as exc:
        raise GitError(
            f"'{url}' does not appear to be a git repository\n{UNREACHABLE}"
        ) from exc
    adv = await transport.advertise()
    typed = [parse_refspec(text) for text in texts[1:]]
    wanted, notes = ignore_funny(
        _plan(adv, typed, configured, merge, fl.as_bool("tags"))
    )
    # What ``-c`` says of core.bare counts here, and only here.
    linked = location.gitdir.virtual != location.commondir.virtual
    unchecked = not linked and await config_bool(
        vfs, location, b"core", b"bare", False
    )
    checked = None if unchecked else head.ref
    for want in wanted:
        if want.local is not None and want.local == checked:
            raise GitError(
                f"refusing to fetch into branch '{checked}' "
                f"checked out at '{location.worktree.virtual}'"
            )
    tag_opt = multivar(cfg, (b"remote", encode_text(name)), b"tagopt")
    follow = not fl.as_bool("no_tags") and tag_opt[-1:] != [b"--no-tags"]
    repo, taken = await fetch_objects(
        vfs,
        location,
        transport,
        adv,
        wanted,
        follow,
        ctx.ids,
        None if depth is None else transport_depth(depth),
    )
    # FETCH_HEAD can merge a tag that peels to a commit. A branch can
    # only store a commit directly, even when the update is forced.
    blocked: dict[Wanted, Row] = {}
    for index, want in enumerate(taken):
        if want.remote.lower() != want.oid and (
            not want.merge
            or want.remote == "HEAD"
            or want.remote.startswith(BRANCH_PREFIX)
        ):
            continue
        try:
            obj = await asyncio.to_thread(
                repo.object_store.__getitem__, ObjectID(want.oid.encode())
            )
        except KeyError as exc:
            raise GitError(
                f"remote error: upload-pack: not our ref {want.oid}"
            ) from exc
        if isinstance(obj, Commit):
            continue
        if want.merge and (
            not isinstance(obj, Tag)
            or await asyncio.to_thread(peel_to_commit, repo, obj.object[1])
            is None
        ):
            want = replace(want, merge=False)
            taken[index] = want
        if want.local and want.local.startswith(BRANCH_PREFIX):
            notes += (
                f"error: cannot update ref '{want.local}': trying to write "
                f"non-commit object {want.oid} to branch '{want.local}'\n"
            )
            blocked[want] = Row(
                "!",
                "[new ref]",
                want.remote,
                prettify(want.local),
                "unable to update local ref",
                True,
            )
    pruned = []
    if fl.as_bool("prune") and not typed:
        pruned = await _prune(vfs, repo, location, adv, configured)
    reason = " ".join(("fetch", *leaf_args(ctx.argv, "fetch")))
    taken.sort(key=lambda item: not item.merge)
    rows, rejected = await update_refs(
        vfs, repo, location, taken, reason, not bare, blocked
    )
    await write_file(
        vfs, location.gitdir.join(FETCH_HEAD), fetch_head(url, taken)
    )
    shown = pruned + [
        row for row in rows if row.code != "=" or fl.as_bool("verbose")
    ]
    err = notes + (
        ""
        if fl.as_bool("quiet")
        else summary_lines(url, shown, abbrev_for(repo))
    )
    return None, IOResult(
        exit_code=1 if rejected else 0, stderr=encode_text(err)
    )


def fetch_read_only(
    texts: list[str], ctx: Context, location: RepoLocation | None
) -> GitError:
    """fetch's refusal by a read-only mount, at FETCH_HEAD, named the way
    git names it from the top of the work tree.

    Args:
        texts (list[str]): the line's operands.
        ctx (Context): the line's context.
        location (RepoLocation | None): the repository it opened.
    """
    if location is None or location.gitdir == location.worktree.join(".git"):
        return FetchHeadReadOnlyError(f".git/{FETCH_HEAD}")
    return FetchHeadReadOnlyError(location.gitdir.join(FETCH_HEAD).virtual)
