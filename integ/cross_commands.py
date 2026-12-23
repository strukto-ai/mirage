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
import logging
import os
import sys
import uuid

import boto3
from moto.server import ThreadedMotoServer

from mirage import MountMode, Workspace
from mirage.cache.file.config import CacheConfig
from mirage.types import PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.vfs.redis import RedisVFS
from mirage.vfs.s3 import S3VFS, S3Config

S3_BUCKET = "mirage-integ-cross"
CREDS = dict(
    aws_access_key_id="testing",
    aws_secret_access_key="testing",
    region_name="us-east-1",
)

_fail = 0


def check(label: str, cond: bool) -> None:
    global _fail
    if cond:
        print(f"OK   {label}")
    else:
        print(f"FAIL {label}")
        _fail += 1


async def run(ws: Workspace, cmd: str) -> tuple[str, str, int]:
    io = await ws.shell(cmd)
    return await io.stdout_str(), await io.stderr_str(), io.exit_code


async def seed_tree(ws: Workspace, base: str) -> None:
    await run(ws, f"mkdir -p {base}/dir/sub")
    await run(ws, f"mkdir -p {base}/dir/empty")
    await run(ws, f"printf 'aaa\\n' > {base}/dir/a.txt")
    await run(ws, f"printf 'bbb\\n' > {base}/dir/sub/b.txt")


async def check_recursive(
    ws: Workspace, dst: str, label: str, expect_dirs: bool
) -> None:
    # cp -r the whole tree across mounts and verify the files (and, for
    # backends with real directories, the empty subdirectory) landed.
    await run(ws, f"cp -r /ram/dir {dst}/copied")
    out, _, _ = await run(ws, f"cat {dst}/copied/a.txt")
    check(f"{label}: cp -r a.txt", out == "aaa\n")
    out, _, _ = await run(ws, f"cat {dst}/copied/sub/b.txt")
    check(f"{label}: cp -r sub/b.txt", out == "bbb\n")
    if expect_dirs:
        out, _, _ = await run(ws, f"ls {dst}/copied")
        check(f"{label}: cp -r preserves empty dir", "empty" in out)


async def check_no_clobber(ws: Workspace, dst: str, label: str) -> None:
    # cp -rn into an existing mapped tree: an existing file is kept, a new
    # file is still copied (GNU per-file no-clobber).
    await run(ws, f"mkdir -p {dst}/nc/dir")
    await run(ws, f"printf 'keep\\n' > {dst}/nc/dir/a.txt")
    await run(ws, f"cp -rn /ram/dir {dst}/nc")
    out, _, _ = await run(ws, f"cat {dst}/nc/dir/a.txt")
    check(f"{label}: cp -rn keeps existing file", out == "keep\n")
    out, _, _ = await run(ws, f"cat {dst}/nc/dir/sub/b.txt")
    check(f"{label}: cp -rn copies new file", out == "bbb\n")


async def check_omit_directory(ws: Workspace, dst: str, label: str) -> None:
    # cp without -r on a directory is an error (GNU), not a silent copy.
    _, err, code = await run(ws, f"cp /ram/dir {dst}/nope")
    check(
        f"{label}: cp dir without -r fails",
        code == 1 and "omitting directory" in err,
    )


async def check_read_family(ws: Workspace, dst: str, label: str) -> None:
    # Multi-file reads whose operands span two mounts must aggregate exactly
    # like the single-mount commands (GNU): cat concatenates, head/tail emit
    # ==> path <== banners, wc prints a total, grep prefixes each match.
    src = "/ram/dir/a.txt"
    other = f"{dst}/copied/sub/b.txt"
    copied = f"{dst}/copied/a.txt"
    out, _, _ = await run(ws, f"cat {src} {other}")
    check(f"{label}: cat aggregates", out == "aaa\nbbb\n")
    out, _, _ = await run(ws, f"head -n 1 {src} {copied}")
    check(
        f"{label}: head banners",
        f"==> {src} <==" in out and f"==> {copied} <==" in out,
    )
    out, _, _ = await run(ws, f"tail -n 1 {src} {other}")
    check(f"{label}: tail banners", f"==> {src} <==" in out and "bbb" in out)
    out, _, _ = await run(ws, f"wc -l {src} {copied}")
    check(f"{label}: wc total", "total" in out)
    out, _, _ = await run(ws, f"grep aaa {src} {copied}")
    check(
        f"{label}: grep prefixes",
        f"{src}:aaa" in out and f"{copied}:aaa" in out,
    )
    out, _, _ = await run(ws, f"rg aaa {src} {copied}")
    check(
        f"{label}: rg prefixes", f"{src}:aaa" in out and f"{copied}:aaa" in out
    )
    # A non-numeric -n is rejected by the shared head/tail generic, exit 1.
    _, err, code = await run(ws, f"head -n abc {src} {copied}")
    check(f"{label}: head invalid -n", code == 1 and "abc" in err)
    _, err, code = await run(ws, f"tail -n abc {src} {copied}")
    check(f"{label}: tail invalid -n", code == 1 and "abc" in err)
    # A missing operand carries the GNU strerror suffix, like single-mount:
    # cat exercises the STREAM strategy, grep the FANOUT strategy.
    miss = f"{dst}/copied/missing.txt"
    _, err, code = await run(ws, f"cat {src} {miss}")
    check(
        f"{label}: cat missing strerror",
        code == 1 and err == f"cat: {miss}: No such file or directory\n",
    )
    # grep still searches the good operand, and the missing operand still
    # decides the exit status: GNU prints the lines it did find and exits 2
    # anyway, so a match does not excuse an operand it could not read.
    out, err, code = await run(ws, f"grep aaa {src} {miss}")
    check(
        f"{label}: grep missing strerror",
        code == 2
        and f"{src}:aaa" in out
        and err == f"grep: {miss}: No such file or directory\n",
    )


async def check_partial_read(ws: Workspace, dst: str, label: str) -> None:
    # One good + one missing operand: GNU keeps the good operand's output,
    # reports the missing operand on stderr via the shared formatter, and
    # exits 1. Single-mount and cross-mount must produce identical bytes.
    src = "/ram/dir/a.txt"
    miss = f"{dst}/copied/nope.txt"
    out, err, code = await run(ws, f"cat {src} {miss}")
    check(
        f"{label}: cat keeps partial output",
        out == "aaa\n"
        and code == 1
        and err == f"cat: {miss}: No such file or directory\n",
    )
    out, err, code = await run(ws, f"wc -l {src} {miss}")
    check(
        f"{label}: wc keeps total",
        out == f"1 {src}\n1 total\n"
        and code == 1
        and err == f"wc: {miss}: No such file or directory\n",
    )
    out, err, code = await run(ws, f"head -n 1 {src} {miss}")
    check(
        f"{label}: head keeps banner",
        out == f"==> {src} <==\naaa\n"
        and code == 1
        and err
        == f"head: cannot open '{miss}' for reading: No such file or directory\n",
    )
    out, err, code = await run(ws, f"tail -n 1 {src} {miss}")
    check(
        f"{label}: tail keeps banner",
        out == f"==> {src} <==\naaa\n"
        and code == 1
        and err
        == f"tail: cannot open '{miss}' for reading: No such file or directory\n",
    )
    # nl rides the STREAM strategy cross-mount: the error line must carry
    # nl's own name, not the cat sub-run that fetched the operand.
    out, err, code = await run(ws, f"nl {src} {miss}")
    check(
        f"{label}: nl keeps output, own name",
        out == "     1\taaa\n"
        and code == 1
        and err == f"nl: {miss}: No such file or directory\n",
    )
    out, err, code = await run(ws, f"md5 {src} {miss}")
    check(
        f"{label}: md5 keeps good hash",
        out == f"5c9597f3c8245907ea71a89d9d39d08e  {src}\n"
        and code == 1
        and err == f"md5: {miss}: No such file or directory\n",
    )
    # stat fans out per operand; mtimes vary, so pin shape and exit only.
    out, err, code = await run(ws, f"stat {src} {miss}")
    check(
        f"{label}: stat keeps good row",
        f"File: {src}\n" in out
        and code == 1
        and err == f"stat: cannot statx '{miss}': No such file or directory\n",
    )
    out, err, code = await run(ws, f"cut -c1 {src} {miss}")
    check(
        f"{label}: cut keeps partial output",
        out == "a\n"
        and code == 1
        and err == f"cut: {miss}: No such file or directory\n",
    )
    out, err, code = await run(ws, f"tac {src} {miss}")
    check(
        f"{label}: tac keeps partial output",
        out == "aaa\n"
        and code == 1
        and err
        == (
            f"tac: failed to open '{miss}' for reading: "
            "No such file or directory\n"
        ),
    )
    # sed and sort exit 2 on a failed operand where the commands above exit
    # 1: the code belongs to the command, not to the errno (GNU sed 4.9,
    # coreutils 9.7).
    out, err, code = await run(ws, f"sed s/a/X/ {src} {miss}")
    check(
        f"{label}: sed keeps partial output",
        out == "Xaa\n"
        and code == 2
        and err == f"sed: can't read {miss}: No such file or directory\n",
    )
    # sort aborts on any failed operand, single- and cross-mount alike.
    out, err, code = await run(ws, f"sort {src} {miss}")
    check(
        f"{label}: sort aborts",
        out == ""
        and code == 2
        and err == f"sort: cannot read: {miss}: No such file or directory\n",
    )


async def check_compare(ws: Workspace, dst: str, label: str) -> None:
    # diff/cmp two files that live on different mounts: identical operands
    # exit 0 with no output, differing operands exit 1 and report the change.
    same = f"{dst}/copied/a.txt"
    other = f"{dst}/copied/sub/b.txt"
    src = "/ram/dir/a.txt"
    out, _, code = await run(ws, f"diff {src} {same}")
    check(f"{label}: diff identical", code == 0 and out == "")
    out, _, code = await run(ws, f"diff {src} {other}")
    check(
        f"{label}: diff differing", code == 1 and "aaa" in out and "bbb" in out
    )
    _, _, code = await run(ws, f"cmp {src} {same}")
    check(f"{label}: cmp identical", code == 0)
    out, _, code = await run(ws, f"cmp {src} {other}")
    check(f"{label}: cmp differing", code == 1 and "differ" in out)
    # A missing operand carries the GNU strerror suffix, like single-mount;
    # GNU diff exits 2 on trouble.
    miss = f"{dst}/copied/missing.txt"
    _, err, code = await run(ws, f"diff {src} {miss}")
    check(
        f"{label}: diff missing strerror",
        code == 2 and err == f"diff: {miss}: No such file or directory\n",
    )


async def check_cd_cross_mount(ws: Workspace, dst: str, label: str) -> None:
    # cd must traverse mount boundaries within one session: hop straight from
    # one mount to another, walk `..` up to the shared virtual root above all
    # mounts, take a relative `..` chain across the boundary, swap with `cd -`,
    # collapse a leading `//`, honor GNU options on a cross-mount target, and
    # search a $CDPATH that spans two mounts.
    rel = "../.." + dst + "/copied"
    bare = dst.lstrip("/")
    out, _, _ = await run(ws, f"(cd /ram/dir && cd {dst}/copied && pwd)")
    check(f"{label}: cd hops mounts", out.strip() == f"{dst}/copied")
    out, _, _ = await run(ws, "(cd /ram/dir && cd / && pwd)")
    check(f"{label}: cd / above mounts", out.strip() == "/")
    out, _, _ = await run(ws, f"(cd /ram/dir && cd {rel} && pwd)")
    check(
        f"{label}: relative .. crosses mounts", out.strip() == f"{dst}/copied"
    )
    out, _, _ = await run(
        ws, f"(cd /ram && cd {dst} && cd - > /dev/null && pwd)"
    )
    check(f"{label}: cd - swaps mounts", out.strip() == "/ram")
    out, _, _ = await run(ws, f"(cd //{bare}/copied && pwd)")
    check(f"{label}: // collapses on mount", out.strip() == f"{dst}/copied")
    out, _, _ = await run(ws, f"(cd /ram && cd -P {dst}/copied && pwd)")
    check(f"{label}: cd -P cross-mount", out.strip() == f"{dst}/copied")
    out, _, _ = await run(ws, f"(cd /ram && cd -- {dst}/copied && pwd)")
    check(f"{label}: cd -- cross-mount", out.strip() == f"{dst}/copied")
    out, _, _ = await run(
        ws, f"(export CDPATH=/ram:{dst} && cd copied && pwd)"
    )
    last = out.strip().splitlines()[-1] if out.strip() else ""
    check(f"{label}: CDPATH spans mounts", last == f"{dst}/copied")


async def check_move(ws: Workspace, dst: str, label: str) -> None:
    # mv a directory across mounts: destination gets the tree, source is gone.
    await run(ws, "mkdir -p /ram/movedir/sub")
    await run(ws, "printf 'm\\n' > /ram/movedir/sub/c.txt")
    await run(ws, f"mv /ram/movedir {dst}/moved")
    out, _, _ = await run(ws, f"cat {dst}/moved/sub/c.txt")
    check(f"{label}: mv tree to dest", out == "m\n")
    _, _, code = await run(ws, "cat /ram/movedir/sub/c.txt")
    check(f"{label}: mv removes source", code != 0)


async def check_cross_mount_cache(
    ws: Workspace, s3_client, label: str
) -> None:
    # A cross-mount read relays through the dispatcher; that relayed path must
    # serve warm bytes from the file cache, not re-fetch the backend. Warm the
    # S3 object with a single-mount cat, mutate it out-of-band via boto3, then
    # exercise the whole read family with the cached operand on /s3 and a live
    # operand on /ram. Under LAZY the cached v1 (keepme/mid/last) must win for
    # every command; a relayed path that skipped the cache would fetch v2
    # (nomatch) and these checks would fail. wc discriminates on line count
    # (cached 3 vs v2's 1) and grep on a v1-only token.
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="cache/x.txt", Body=b"keepme\nmid\nlast\n"
    )
    out, _, _ = await run(ws, "cat /s3/cache/x.txt")
    check(f"{label}: warm read caches v1", out == "keepme\nmid\nlast\n")
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="cache/x.txt", Body=b"nomatch\n"
    )
    src = "/ram/dir/a.txt"
    x = "/s3/cache/x.txt"
    out, _, _ = await run(ws, f"cat {src} {x}")
    check(
        f"{label}: cross cat serves cached", out == "aaa\nkeepme\nmid\nlast\n"
    )
    out, _, _ = await run(ws, f"printf 'pipe\\n' | cat {src} - {x}")
    check(
        f"{label}: cross cat mixes stdin and cached bytes",
        out == "aaa\npipe\nkeepme\nmid\nlast\n",
    )
    out, _, _ = await run(ws, f"head -n 1 {src} {x}")
    check(
        f"{label}: cross head serves cached",
        "keepme" in out and "nomatch" not in out,
    )
    out, _, _ = await run(ws, f"tail -n 1 {src} {x}")
    check(
        f"{label}: cross tail serves cached",
        "last" in out and "nomatch" not in out,
    )
    out, _, _ = await run(ws, f"wc -l {src} {x}")
    check(f"{label}: cross wc serves cached", "4 total" in out)
    out, _, _ = await run(ws, f"grep keepme {src} {x}")
    check(f"{label}: cross grep serves cached", f"{x}:keepme" in out)


async def check_glob_cache(ws: Workspace, s3_client, label: str) -> None:
    # Glob multi-file warm serving on a single remote mount: warm every file
    # under glob/, mutate one out-of-band, then run the read family over
    # glob/*.txt. The glob expands to both files; each must serve its cached
    # bytes (a.txt's stale v1, not v2). a.txt's v2 grows to two lines so wc and
    # the line-shape commands discriminate cache from backend; grep keys on a
    # v1-only token.
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="glob/a.txt", Body=b"alpha-v1\n"
    )
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="glob/b.txt", Body=b"bravo-v1\n"
    )
    await run(ws, "cat /s3/glob/a.txt /s3/glob/b.txt")
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="glob/a.txt", Body=b"alpha-v2\nEXTRA\n"
    )
    g = "/s3/glob/*.txt"
    out, _, _ = await run(ws, f"head -n 1 {g}")
    check(
        f"{label}: glob head serves cached",
        "alpha-v1" in out and "alpha-v2" not in out,
    )
    out, _, _ = await run(ws, f"tail -n 1 {g}")
    check(
        f"{label}: glob tail serves cached",
        "alpha-v1" in out and "EXTRA" not in out,
    )
    out, _, _ = await run(ws, f"wc -l {g}")
    check(
        f"{label}: glob wc serves cached",
        "2 total" in out and "3 total" not in out,
    )
    out, _, _ = await run(ws, f"grep alpha-v1 {g}")
    check(
        f"{label}: glob grep serves cached", "/s3/glob/a.txt:alpha-v1" in out
    )


async def check_symlinks(ws: Workspace, dst: str, label: str) -> None:
    # Namespace links are mount-agnostic: a link homed on /ram whose target
    # lives on another mount must read, write, and copy through that mount,
    # and the reverse direction (link homed on the other mount, target in
    # /ram) must behave identically.
    await run(ws, f"ln -s {dst}/copied/a.txt /ram/xl.txt")
    out, _, _ = await run(ws, "cat /ram/xl.txt")
    check(f"{label}: cat through cross-mount link", out == "aaa\n")
    out, _, _ = await run(ws, "grep aaa /ram/xl.txt")
    check(f"{label}: grep through cross-mount link", "aaa" in out)
    out, _, _ = await run(ws, "printf 'xw\n' >> /ram/xl.txt")
    out, _, _ = await run(ws, f"cat {dst}/copied/a.txt")
    check(f"{label}: append through link lands on target", out == "aaa\nxw\n")
    await run(ws, f"printf 'aaa\n' > {dst}/copied/a.txt")
    await run(ws, "cp /ram/xl.txt /ram/xl_copy.txt")
    out, _, _ = await run(ws, "cat /ram/xl_copy.txt")
    check(f"{label}: cp through link relays bytes", out == "aaa\n")
    await run(ws, f"ln -s /ram/dir/a.txt {dst}/rl.txt")
    out, _, _ = await run(ws, f"cat {dst}/rl.txt")
    check(f"{label}: link homed on {label} reads ram target", out == "aaa\n")
    await run(ws, f"ln -s {dst}/copied /ram/xdir")
    out, _, _ = await run(ws, "cat /ram/xdir/sub/b.txt")
    check(f"{label}: mid-path dir link across mounts", out == "bbb\n")
    out, _, _ = await run(ws, "ls /ram/xdir")
    check(f"{label}: ls through cross-mount dir link", "a.txt" in out)
    await run(ws, "mv /ram/xl.txt /ram/xl2.txt")
    out, _, _ = await run(ws, "readlink /ram/xl2.txt")
    check(
        f"{label}: mv keeps link target", out.strip() == f"{dst}/copied/a.txt"
    )
    _, _, code = await run(ws, f"rm /ram/xl2.txt {dst}/rl.txt /ram/xdir")
    check(f"{label}: rm links exits 0", code == 0)
    out, _, _ = await run(ws, f"cat {dst}/copied/a.txt")
    check(f"{label}: target intact after rm links", out == "aaa\n")
    await run(ws, "rm /ram/xl_copy.txt")

    await run(ws, f"ln -s {dst}/copied/a.txt /ram/sl.txt")
    _, err, code = await run(ws, f"ln -s {dst}/copied/sub/b.txt /ram/sl.txt")
    check(
        f"{label}: ln onto existing link fails",
        code == 1 and "File exists" in err,
    )
    _, _, code = await run(ws, f"ln -sf {dst}/copied/sub/b.txt /ram/sl.txt")
    out, _, _ = await run(ws, "readlink /ram/sl.txt")
    check(
        f"{label}: ln -sf re-points link",
        code == 0 and out.strip() == f"{dst}/copied/sub/b.txt",
    )
    out, _, code = await run(ws, f"readlink {dst}/copied/a.txt")
    check(f"{label}: readlink non-link exits 1", code == 1 and out == "")
    out, _, _ = await run(ws, "ls -l /ram")
    check(
        f"{label}: ls -l shows link arrow",
        f"sl.txt -> {dst}/copied/sub/b.txt" in out,
    )
    out, _, _ = await run(ws, "ls -F /ram")
    check(f"{label}: ls -F marks link with @", "sl.txt@" in out)
    await run(ws, "ln -s /ram/sl.txt /ram/sl2.txt")
    out, _, _ = await run(ws, "cat /ram/sl2.txt")
    check(f"{label}: link chain resolves across mounts", out == "bbb\n")
    await run(ws, f"mv /ram/sl2.txt {dst}/slmoved.txt")
    out, _, _ = await run(ws, f"readlink {dst}/slmoved.txt")
    check(
        f"{label}: mv link across mounts keeps target",
        out.strip() == "/ram/sl.txt",
    )
    await run(ws, f"ln -s {dst}/copied/nope.txt /ram/dl.txt")
    _, _, code = await run(ws, "cat /ram/dl.txt")
    check(f"{label}: dangling link read fails", code != 0)
    out, _, _ = await run(ws, "ls -l /ram")
    check(
        f"{label}: dangling link still listed",
        f"dl.txt -> {dst}/copied/nope.txt" in out,
    )
    _, _, code = await run(ws, f"rm /ram/sl.txt /ram/dl.txt {dst}/slmoved.txt")
    check(f"{label}: rm link surface exits 0", code == 0)


async def stat_of(ws: Workspace, path: str):
    st, _ = await ws.dispatch("stat", PathSpec.from_str_path(path))
    return st


async def check_metadata(
    ws: Workspace, dst: str, label: str, native_attrs: bool
) -> None:
    # setattr is resolve-then-act: chmod/chown/touch on a dst-homed file,
    # directly and through links homed on another mount, must land on the
    # target mount (natively or in the namespace overlay) and read back
    # through dispatch-stat identically.
    await run(ws, f"printf 'mmm\n' > {dst}/copied/m.txt")
    await run(
        ws,
        f"chmod 601 {dst}/copied/m.txt && chown 500:nogroup {dst}/copied/m.txt"
        f" && touch -t 202601021530 {dst}/copied/m.txt",
    )
    st = await stat_of(ws, f"{dst}/copied/m.txt")
    check(f"{label}: chmod lands on dst mount", st.mode == 0o601)
    check(
        f"{label}: chown lands on dst mount", (st.uid, st.gid) == (500, 65534)
    )
    check(
        f"{label}: touch stamps dst mtime",
        (st.modified or "").startswith("2026-01-02T15:30"),
    )
    await run(ws, f"ln -s {dst}/copied/m.txt /ram/ml.txt")
    await run(ws, "chmod 640 /ram/ml.txt && touch -t 202603041200 /ram/ml.txt")
    st = await stat_of(ws, f"{dst}/copied/m.txt")
    check(
        f"{label}: chmod through cross-mount link hits target",
        st.mode == 0o640,
    )
    check(
        f"{label}: touch through cross-mount link hits target",
        (st.modified or "").startswith("2026-03-04T12:00"),
    )
    await run(ws, "touch -h -t 202601010000 /ram/ml.txt")
    st = await stat_of(ws, f"{dst}/copied/m.txt")
    check(
        f"{label}: touch -h writes link node, target untouched",
        (st.modified or "").startswith("2026-03-04T12:00"),
    )
    await run(ws, f"ln -s {dst}/copied /ram/mdir")
    await run(ws, "touch -t 202601021530 /ram/mdir/created.txt")
    out, _, _ = await run(ws, f"ls {dst}/copied")
    check(
        f"{label}: touch creates through cross-mount dir link",
        "created.txt" in out,
    )
    await run(
        ws,
        f"rm /ram/ml.txt /ram/mdir {dst}/copied/m.txt"
        f" {dst}/copied/created.txt",
    )

    await run(ws, f"printf 'nnn\n' > {dst}/copied/n.txt")
    await run(ws, f"chmod g+w {dst}/copied/n.txt")
    st = await stat_of(ws, f"{dst}/copied/n.txt")
    check(
        f"{label}: symbolic chmod applies against 644 base", st.mode == 0o664
    )
    await run(ws, f"chown 500:nogroup {dst}/copied/n.txt")
    await run(ws, f"touch -t 202603041200 {dst}/copied/n.txt")
    # ls builds rows from the backend stat, which carries chmod/chown/touch
    # only when the backend applies setattr natively. Pure-overlay backends
    # (s3) render defaults here: known display gap, dispatch-stat is checked
    # above either way.
    if native_attrs:
        out, _, _ = await run(ws, f"ls -l {dst}/copied")
        check(f"{label}: ls -l renders overlay bits", "-rw-rw-r--" in out)
        rows = [line.split() for line in out.splitlines()]
        check(
            f"{label}: ls -l renders overlay owner",
            any(row[2:4] == ["500", "nogroup"] for row in rows),
        )
        check(f"{label}: ls -l renders touched mtime", "Mar  4  2026" in out)
    await run(ws, f"touch -r {dst}/copied/n.txt /ram/tref.txt")
    st = await stat_of(ws, "/ram/tref.txt")
    check(
        f"{label}: touch -r copies mtime across mounts",
        (st.modified or "").startswith("2026-03-04T12:00"),
    )
    _, _, code = await run(ws, f"touch -c {dst}/copied/absent.txt")
    out, _, _ = await run(ws, f"ls {dst}/copied")
    check(
        f"{label}: touch -c does not create",
        code == 0 and "absent.txt" not in out,
    )
    await run(ws, f"ln -s {dst}/copied/n.txt /ram/nl.txt")
    _, _, code = await run(ws, "chown -h 501:root /ram/nl.txt")
    link, _, _ = await run(ws, "stat -c '%u %g' /ram/nl.txt")
    st = await stat_of(ws, f"{dst}/copied/n.txt")
    check(
        f"{label}: chown -h leaves target owner",
        code == 0 and link == "501 0\n" and (st.uid, st.gid) == (500, 65534),
    )
    await run(ws, "printf 'x\n' >> /ram/nl.txt")
    st = await stat_of(ws, f"{dst}/copied/n.txt")
    check(
        f"{label}: append via link clears times keeps mode",
        st.mode == 0o664
        and not (st.modified or "").startswith("2026-03-04T12:00"),
    )
    await run(ws, f"rm {dst}/copied/n.txt")
    await run(ws, f"printf 'nnn\n' > {dst}/copied/n.txt")
    st = await stat_of(ws, f"{dst}/copied/n.txt")
    check(f"{label}: rm drops meta for recreated file", st.mode is None)
    await run(ws, f"rm /ram/nl.txt /ram/tref.txt {dst}/copied/n.txt")


async def check_symlink_cache(ws: Workspace, s3_client, label: str) -> None:
    # Reads through a link must share the target's cache entry: warming via
    # the link keys the cache under the REAL path, so a direct read of the
    # target serves the same cached bytes after an out-of-band mutation (and
    # vice versa a fresh link to a warmed target hits warm).
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="lcache/y.txt", Body=b"link-v1\n"
    )
    await run(ws, "ln -s /s3/lcache/y.txt /ram/cl.txt")
    out, _, _ = await run(ws, "cat /ram/cl.txt")
    check(f"{label}: warm via link reads v1", out == "link-v1\n")
    s3_client.put_object(
        Bucket=S3_BUCKET, Key="lcache/y.txt", Body=b"link-v2\n"
    )
    out, _, _ = await run(ws, "cat /s3/lcache/y.txt")
    check(
        f"{label}: direct read hits cache warmed via link", out == "link-v1\n"
    )
    out, _, _ = await run(ws, "cat /ram/cl.txt")
    check(f"{label}: link read serves cached target bytes", out == "link-v1\n")
    await run(ws, "rm /ram/cl.txt")


async def check_whoami(ws: Workspace) -> None:
    out, _, code = await run(ws, "whoami")
    check(
        "whoami: prints the profile name",
        out == "integ-agent\n" and code == 0,
    )
    out, _, _ = await run(ws, "export USER=bob; whoami")
    check("whoami: ignores $USER (GNU effective user)", out == "integ-agent\n")


async def check_reverse(ws: Workspace, dst: str, label: str) -> None:
    # Every other check copies ram -> dst. A cross-mount copy is asymmetric
    # (read path out of the source backend, write path into the destination),
    # so seed the tree on dst and bring it back the other way.
    await run(ws, f"mkdir -p {dst}/rev/sub")
    await run(ws, f"printf 'rrr\\n' > {dst}/rev/a.txt")
    await run(ws, f"printf 'sss\\n' > {dst}/rev/sub/b.txt")
    await run(ws, f"cp -r {dst}/rev /ram/rev_{label}")
    out, _, _ = await run(ws, f"cat /ram/rev_{label}/a.txt")
    check(f"{label}: cp -r back to ram a.txt", out == "rrr\n")
    out, _, _ = await run(ws, f"cat /ram/rev_{label}/sub/b.txt")
    check(f"{label}: cp -r back to ram sub/b.txt", out == "sss\n")
    out, _, _ = await run(
        ws, f"cat {dst}/rev/a.txt /ram/rev_{label}/sub/b.txt"
    )
    check(f"{label}: cat aggregates dst-first", out == "rrr\nsss\n")
    await run(ws, f"mkdir -p {dst}/revmove/sub")
    await run(ws, f"printf 'm\\n' > {dst}/revmove/sub/c.txt")
    await run(ws, f"mv {dst}/revmove /ram/revmoved_{label}")
    out, _, _ = await run(ws, f"cat /ram/revmoved_{label}/sub/c.txt")
    check(f"{label}: mv back to ram", out == "m\n")
    _, _, code = await run(ws, f"cat {dst}/revmove/sub/c.txt")
    check(f"{label}: mv back removes source", code != 0)


async def exercise(
    ws: Workspace,
    dst: str,
    label: str,
    expect_dirs: bool,
    native_attrs: bool = True,
) -> None:
    print(f"===== ram -> {label} =====")
    await check_recursive(ws, dst, label, expect_dirs)
    await check_cd_cross_mount(ws, dst, label)
    await check_read_family(ws, dst, label)
    await check_partial_read(ws, dst, label)
    await check_compare(ws, dst, label)
    await check_no_clobber(ws, dst, label)
    await check_omit_directory(ws, dst, label)
    await check_move(ws, dst, label)
    await check_symlinks(ws, dst, label)
    await check_metadata(ws, dst, label, native_attrs)
    await check_reverse(ws, dst, label)


async def main() -> None:
    logging.getLogger("werkzeug").setLevel(logging.ERROR)
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    server.start()
    host, port = server.get_host_and_port()
    endpoint = f"http://{host}:{port}"
    s3_client = boto3.client("s3", endpoint_url=endpoint, **CREDS)
    s3_client.create_bucket(Bucket=S3_BUCKET)

    mounts = {"/ram": RAMVFS(), "/ram2": RAMVFS()}
    mounts["/s3"] = S3VFS(
        S3Config(
            bucket=S3_BUCKET,
            region="us-east-1",
            endpoint_url=endpoint,
            aws_access_key_id="testing",
            aws_secret_access_key="testing",
            path_style=True,
        )
    )
    redis_url = os.environ.get("REDIS_URL")
    if redis_url:
        prefix = f"mirage-integ-cross-{uuid.uuid4().hex[:8]}/"
        mounts["/redis"] = RedisVFS(url=redis_url, key_prefix=prefix)

    # The cache checks serve warm bytes, which a workspace keeps only
    # when its config asks for a cache.
    ws = Workspace(
        mounts,
        mode=MountMode.WRITE,
        cache=CacheConfig(),
        profiles={"integ-agent": {}},
        profile="integ-agent",
    )
    try:
        await seed_tree(ws, "/ram")
        await check_whoami(ws)
        await check_partial_read(ws, "/ram", "ram-single")
        await exercise(ws, "/ram2", "ram", expect_dirs=True)
        if redis_url:
            await exercise(ws, "/redis", "redis", expect_dirs=True)
        else:
            print("SKIP redis (REDIS_URL unset)")
        await exercise(ws, "/s3", "s3", expect_dirs=False, native_attrs=False)
        await check_cross_mount_cache(ws, s3_client, "s3")
        await check_glob_cache(ws, s3_client, "s3")
        await check_symlink_cache(ws, s3_client, "s3")
    finally:
        await ws.close()
        server.stop()

    if _fail:
        print(f"\ncross commands FAILED ({_fail} checks)")
        sys.exit(1)
    print("\ncross commands OK")


if __name__ == "__main__":
    asyncio.run(main())
