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
import copy as _copy
import json
import os
import sys
import tempfile
import uuid
from contextlib import AsyncExitStack
from pathlib import Path

from dotenv import load_dotenv

from mirage import MountMode, Workspace
from mirage.cache.file.config import CacheConfig
from mirage.types import DriftPolicy, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace.snapshot import ContentDriftError

load_dotenv(".env.development")

config = S3Config(
    bucket=os.environ["AWS_S3_BUCKET"],
    region=os.environ.get("AWS_DEFAULT_REGION", "us-east-1"),
    aws_access_key_id=os.environ["AWS_ACCESS_KEY_ID"],
    aws_secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
)

deep_config = S3Config(
    bucket=os.environ["AWS_S3_BUCKET"],
    region=os.environ.get("AWS_DEFAULT_REGION", "us-east-1"),
    aws_access_key_id=os.environ["AWS_ACCESS_KEY_ID"],
    aws_secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
    key_prefix="subdata/subsubdata/",
)

backend = S3VFS(config)
deep_backend = S3VFS(deep_config)
ws = Workspace(
    {
        "/s3/": backend,
        "/deep/": deep_backend,
    },
    mode=MountMode.READ,
    cache=CacheConfig(),
)


def ops_summary() -> str:
    ops = ws.vfs
    net = ops.network_bytes
    cache = ops.cache_bytes
    return f"{len(ops.records)} ops, {net} net, {cache} cache"


async def run(cmd: str, label: str | None = None) -> str:
    r = await ws.shell(cmd)
    out = (await r.stdout_str()).strip()
    tag = label or cmd
    head = out.splitlines()[0] if out else ""
    more = f" (+{len(out.splitlines()) - 1} more)" if "\n" in out else ""
    print(f"  $ {tag}\n    {head[:110]}{more}  [exit={r.exit_code}]")
    return out


async def key_prefix_mount() -> None:
    # ── key_prefix mount: multi-segment subpath scoping ──
    # Mounts the same bucket twice: /s3/ unscoped, /deep/ scoped to
    # subdata/subsubdata/. Every operation against /deep/X resolves
    # to s3://bucket/subdata/subsubdata/X with the prefix transparent
    # to the agent.
    print("=== KEY_PREFIX MOUNT (subdata/subsubdata/) ===\n")

    print(f"  key_prefix = {deep_config.key_prefix!r}")
    print("  /deep/X  ←→  s3://bucket/subdata/subsubdata/X\n")

    # ── listings ──
    print("[listings]")
    await run("ls /deep")
    await run("ls -1 /deep")
    await run("ls -la /deep")

    # ── stat ──
    print("\n[stat]")
    await run("stat /deep/example.jsonl")
    await run("stat /deep/example.json")
    await run("stat /deep")

    # ── existence ──
    print("\n[exists]")
    await run("test -f /deep/example.jsonl && echo present || echo absent")
    await run("test -f /deep/no-such.txt && echo present || echo absent")
    await run("test -d /deep && echo dir-present")

    # ── reads ──
    print("\n[read]")
    await run("head -n 1 /deep/example.jsonl")
    await run("tail -n 1 /deep/example.jsonl")
    await run("wc -l /deep/example.jsonl")
    await run("wc -c /deep/example.json")

    # ── grep variants ──
    print("\n[grep]")
    await run("grep -c mirage /deep/example.jsonl")
    await run("grep -m 1 mirage /deep/example.jsonl")
    await run("grep -i MIRAGE /deep/example.jsonl | wc -l")
    await run("grep -n queue-operation /deep/example.jsonl | head -n 1")
    await run("grep -v queue-operation /deep/example.jsonl | wc -l")

    # ── rg (the formerly-broken double-prefix case) ──
    print("\n[rg]")
    await run("rg -l mirage /deep")
    await run("rg -c mirage /deep/example.json")
    await run("rg -n queue-operation /deep/example.jsonl | head -n 1")

    # ── find / du ──
    print("\n[find / du]")
    await run("find /deep -name '*.json'")
    await run("find /deep -name 'example.*' | wc -l")
    await run("find /deep -type f | wc -l")
    await run("du /deep/example.jsonl")

    # ── glob expansion ──
    print("\n[glob]")
    await run("echo /deep/*.json")
    await run("echo /deep/example.*")
    await run("for f in /deep/*.json; do wc -c $f; done")

    # ── jq (validates content equivalence) ──
    print("\n[jq]")
    await run("jq .metadata.version /deep/example.json")
    await run("jq '.departments[].teams[].name' /deep/example.json")

    # ── pipelines / control flow ──
    print("\n[pipelines]")
    await run("cat /deep/example.jsonl | grep mirage | wc -l")
    await run(
        "grep queue-operation /deep/example.jsonl | head -n 2 | cut -d , -f 1"
    )
    await run("grep -m 1 mirage /deep/example.jsonl && echo found")
    await run("grep ZZZ_NOPE /deep/example.jsonl || echo fallback")

    # ── parity vs /s3/ (same bucket, same object, different mount) ──
    print("\n[parity vs /s3/]")
    a = await (
        await ws.shell("grep -c mirage /deep/example.jsonl")
    ).stdout_str()
    b = await (
        await ws.shell("grep -c mirage /s3/subdata/subsubdata/example.jsonl")
    ).stdout_str()
    print(f"  /deep/example.jsonl                       grep -c: {a.strip()}")
    print(f"  /s3/subdata/subsubdata/example.jsonl      grep -c: {b.strip()}")
    print(f"  parity: {a.strip() == b.strip()}")

    # ── get_state ──
    print("\n[get_state]")
    state = deep_backend.get_state()
    print(f"  config.key_prefix = {state['config'].get('key_prefix')!r}")
    print(f"  access key        = {state['config']['aws_access_key_id']}")


async def execution() -> None:
    # ── root listing (tests stat on directory prefixes) ──
    print("\n=== ROOT LISTING ===\n")

    print("--- ls /s3/ ---")
    r = await ws.shell("ls /s3/")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- tree -L 1 /s3/ ---")
    r = await ws.shell("tree -L 1 /s3/")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- stat /s3/data ---")
    r = await ws.shell("stat /s3/data")
    print(f"  {(await r.stdout_str()).strip()}")

    # ── caching: one full read warms the file cache ──
    # Read file to populate cache (cat declares cache, wc materializes)
    print("\n--- caching: cat /s3/data/example.jsonl | wc -l ---")
    result = await ws.shell("cat /s3/data/example.jsonl | wc -l")
    print(f"  lines: {(await result.stdout_str()).strip()}")
    print(f"  Stats after caching: {ops_summary()}")

    print("\n=== EXECUTION ===\n")

    # ── simple grep ──
    print("--- grep mirage /s3/data/example.jsonl ---")
    output = await (
        await ws.shell("grep mirage /s3/data/example.jsonl")
    ).stdout_str()
    lines = output.strip().splitlines() if output.strip() else []
    print(f"  Matches: {len(lines)}")
    if lines:
        print(f"  First: {lines[0][:80]}...")
    print(f"  Stats: {ops_summary()}")

    # ── grep with limit ──
    print("\n--- grep -m 1 mirage /s3/data/example.jsonl ---")
    output = await (
        await ws.shell("grep -m 1 mirage /s3/data/example.jsonl")
    ).stdout_str()
    lines = output.strip().splitlines() if output.strip() else []
    print(f"  Matches: {len(lines)}")
    print(f"  Stats: {ops_summary()}")

    # ── pipe: grep | wc -l ──
    print("\n--- grep mirage /s3/data/example.jsonl | wc -l ---")
    result = await ws.shell("grep mirage /s3/data/example.jsonl | wc -l")
    print(f"  Count: {(await result.stdout_str()).strip()}")
    print(f"  Exit code: {result.exit_code}")
    print(f"  Stats: {ops_summary()}")

    # ── pipe: grep | head ──
    print("\n--- grep mirage /s3/data/example.jsonl | head -n 3 ---")
    result = await ws.shell("grep mirage /s3/data/example.jsonl | head -n 3")
    lines = (await result.stdout_str()).strip().splitlines()
    print(f"  Lines: {len(lines)}")
    for ln in lines:
        print(f"    {ln[:80]}...")
    print(f"  Stats: {ops_summary()}")

    # ── pipe: cat | grep | sort | uniq ──
    print(
        "\n--- cat /s3/data/example.jsonl"
        " | grep queue-operation | sort | uniq ---"
    )
    result = await ws.shell(
        "cat /s3/data/example.jsonl | grep queue-operation | sort | uniq"
    )
    lines = (
        (await result.stdout_str()).strip().splitlines()
        if (await result.stdout_str()).strip()
        else []
    )
    print(f"  Unique lines: {len(lines)}")
    print(f"  Stats: {ops_summary()}")

    # ── pipe: grep | cut (extract field) ──
    print(
        "\n--- rg queue-operation /s3/data/example.jsonl"
        " | head -n 5 | cut -d , -f 2 ---"
    )
    result = await ws.shell(
        "rg queue-operation /s3/data/example.jsonl | head -n 5 | cut -d , -f 2"
    )
    print(f"  Fields:\n    {(await result.stdout_str()).strip()}")
    print(f"  Stats: {ops_summary()}")

    # ── && chain: grep && echo ──
    print(
        "\n--- grep -m 1 mirage /s3/data/example.jsonl"
        " && echo 'found mirage' ---"
    )
    result = await ws.shell(
        "grep -m 1 mirage /s3/data/example.jsonl && echo found"
    )
    print(f"  Exit code: {result.exit_code}")
    print(
        f"  Stdout ends with: ...{(await result.stdout_str()).strip()[-30:]}"
    )
    print(f"  Stats: {ops_summary()}")

    # ── || chain: grep nonexistent || echo fallback ──
    print(
        "\n--- grep NONEXISTENT /s3/data/example.jsonl || echo 'not found' ---"
    )
    result = await ws.shell(
        "grep NONEXISTENT /s3/data/example.jsonl || echo not_found"
    )
    print(f"  Exit code: {result.exit_code}")
    print(f"  Output: {(await result.stdout_str()).strip()}")
    print(f"  Stats: {ops_summary()}")

    # ── subshell: (grep | sort | uniq) | wc -l ──
    print(
        "\n--- (grep queue-operation /s3/data/example.jsonl"
        " | sort | uniq) | wc -l ---"
    )
    result = await ws.shell(
        "(grep queue-operation /s3/data/example.jsonl | sort | uniq) | wc -l"
    )
    print(f"  Unique queue ops: {(await result.stdout_str()).strip()}")
    print(f"  Stats: {ops_summary()}")

    # ── semicolon: multiple independent reads ──
    print(
        "\n--- head -n 1 /s3/data/example.jsonl"
        " ; wc -l /s3/data/example.jsonl ---"
    )
    result = await ws.shell(
        "head -n 1 /s3/data/example.jsonl ; wc -l /s3/data/example.jsonl"
    )
    print(f"  Output: {(await result.stdout_str()).strip()}")
    print(f"  Stats: {ops_summary()}")

    # ── lazy multi-pipe: grep | grep | head | cut ──
    # Each pipe stage is an AsyncIterator[bytes]. Data streams lazily
    # from S3 through grep → grep → head → cut.  When head -n 2 has
    # emitted 2 lines it stops pulling, which back-pressures upstream:
    # the second grep stops, the first grep stops, and the S3 download
    # is abandoned early — only a fraction of the file is ever read.
    print("\n--- lazy multi-pipe: grep | grep -v | head | cut ---")
    result = await ws.shell(
        "grep queue-operation /s3/data/example.jsonl"
        " | grep -v error | head -n 2 | cut -d , -f 1"
    )
    print(f"  Output:\n    {(await result.stdout_str()).strip()}")

    # Compare: same pipeline without head reads the entire file
    result_full = await ws.shell(
        "grep queue-operation /s3/data/example.jsonl"
        " | grep -v error | cut -d , -f 1"
    )
    full_lines = (await result_full.stdout_str()).strip().splitlines()
    print(f"  Without head: {len(full_lines)} lines (full S3 download)")

    # ── recursive search ──
    print("\n--- rg -l mirage /s3/data ---")
    output = await (await ws.shell("rg -l mirage /s3/data")).stdout_str()
    lines = output.strip().splitlines() if output.strip() else []
    print(f"  Files: {lines}")
    print(f"  Stats: {ops_summary()}")


async def jq_queries() -> None:
    # ── jq: structured JSON queries ──
    print("\n=== JQ QUERIES ===\n")

    print("--- jq .metadata ---")
    result = await ws.shell("jq .metadata /s3/data/example.json")
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: all team names (nested [] iterator) ---")
    result = await ws.shell(
        'jq ".departments[].teams[].name" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: all employee names ---")
    result = await ws.shell(
        'jq ".departments[].teams[].members[].name" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: senior engineers on platform ---")
    result = await ws.shell(
        'jq ".departments[0].teams[0].members'
        ' | map(select(.level == \\"senior\\"))'
        ' | map(.name)" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: all active project names ---")
    result = await ws.shell(
        'jq ".departments[].teams[].projects'
        ' | map(select(.status == \\"active\\"))'
        ' | map(.name)" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: mirage project metrics ---")
    result = await ws.shell(
        "jq .departments[0].teams[0].projects[0].metrics /s3/data/example.json"
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: total budget ---")
    result = await ws.shell("jq .metadata.total_budget /s3/data/example.json")
    print(f"  Total budget: ${int((await result.stdout_str()).strip()):,}")

    print("\n--- jq: vendor costs ---")
    result = await ws.shell(
        'jq ".vendor_contracts | map(.annual_cost)" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: office locations ---")
    result = await ws.shell(
        'jq ".locations | map(.city)" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: all incident titles ---")
    result = await ws.shell(
        'jq ".departments[].teams[].incidents[].title" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- jq: OKR key results ---")
    result = await ws.shell(
        'jq ".okrs[0].objectives[0].key_results'
        ' | map(.description)" /s3/data/example.json'
    )
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- pipe: cat | jq (from cache) ---")
    result = await ws.shell("cat /s3/data/example.json | jq .metadata.version")
    print(f"  Version: {(await result.stdout_str()).strip()}")


async def session_and_history() -> None:
    # ── session: cd + export ──
    print("\n=== SESSION: cd + export ===\n")

    print("--- cd /s3/data && ls ---")
    await ws.shell("cd /s3/data")
    result = await ws.shell("ls")
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- export + variable expansion ---")
    await ws.shell("export SEARCH=mirage")
    result = await ws.shell("grep $SEARCH example.jsonl | head -n 2")
    print(f"  {(await result.stdout_str()).strip()[:80]}...")

    print("\n--- printenv ---")
    result = await ws.shell("printenv")
    print(f"  {(await result.stdout_str()).strip()}")

    # ── execution history: hidden recorder + GNU views ──
    print("\n=== EXECUTION HISTORY ===\n")
    events = await ws.history()
    commands = [e for e in events if e["type"] == "command"]
    exits = {
        e["parent"]: e["exit_code"] for e in events if e["type"] == "result"
    }
    print(f"  Total commands recorded: {len(commands)}")

    entry = commands[-1]
    print(f"\n  Last command: {entry['command']}")
    print(f"  Session: {entry['session']}")
    print(f"  Exit code: {exits.get(entry['id'], 'running')}")

    print("\n  --- history (shell builtin, this session) ---")
    r = await ws.shell("history 5")
    for line in (await r.stdout_str()).splitlines():
        print(f"  {line[:100]}")

    print("\n  --- tail -n 6 /.bash_history (all sessions, GNU file) ---")
    r = await ws.shell("tail -n 6 /.bash_history")
    for line in (await r.stdout_str()).splitlines():
        print(f"  {line[:100]}")

    print("\n  --- history as JSONL ---")
    for e in events[-3:]:
        print(json.dumps(e, separators=(",", ":")))


async def background_jobs() -> None:
    # ── background jobs: & operator ──
    print("\n=== BACKGROUND JOBS ===\n")

    print("--- launch two background greps (-q: a status, no output) ---")
    r = await ws.shell(
        "grep -q mirage /s3/data/example.jsonl &"
        " grep -q queue-operation /s3/data/example.jsonl &",
    )
    print(f"  Output: {(await r.stdout_str()).strip()}")

    print("\n--- ps: show running jobs ---")
    r = await ws.shell("ps u")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- jobs: list all ---")
    r = await ws.shell("jobs")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- wait %1: the first grep's exit status ---")
    r = await ws.shell("wait %1")
    print(f"  exit_code: {r.exit_code}")

    print("\n--- wait %2: the second grep's exit status ---")
    r = await ws.shell("wait %2")
    print(f"  exit_code: {r.exit_code}")

    print("\n--- background pipe: its output reaches the line that waits ---")
    r = await ws.shell(
        "grep queue-operation /s3/data/example.jsonl | head -n 3 & wait $!"
    )
    print(f"  Output:\n    {(await r.stdout_str()).strip()}")

    print("\n--- kill demo ---")
    r = await ws.shell("grep mirage /s3/data/example.jsonl & kill $!; wait $!")
    print(f"  Exit code after kill: {r.exit_code}")

    print("\n--- wait || fallback pattern ---")
    r = await ws.shell(
        "grep NONEXISTENT /s3/data/example.jsonl & miss=$!;"
        " grep mirage /s3/data/example.jsonl & hit=$!;"
        " wait $miss || wait $hit"
    )
    lines = (
        (await r.stdout_str()).strip().splitlines()
        if (await r.stdout_str()).strip()
        else []
    )
    print(f"  Fallback matches: {len(lines)}")

    print("\n--- jobs after all done ---")
    r = await ws.shell("jobs")
    print(f"  {(await r.stdout_str()).strip() or '(empty)'}")

    print("\n--- background job history ---")
    events = await ws.history()
    exits = {
        e["parent"]: e["exit_code"] for e in events if e["type"] == "result"
    }
    bg_entries = [
        e
        for e in events
        if e["type"] == "command"
        and "grep" in e["command"]
        and "&" not in e["command"]
    ]
    print(f"  Background job records: {len(bg_entries)}")
    for e in bg_entries[-4:]:
        print(f"    {e['command'][:60]}  exit={exits.get(e['id'], 'running')}")


async def glob_and_bash_history() -> None:
    # ── glob expansion ──
    print("\n=== GLOB EXPANSION ===\n")

    print("--- echo /s3/data/*.jsonl ---")
    r = await ws.shell("echo /s3/data/*.jsonl")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- ls /s3/data/*.json ---")
    r = await ws.shell("ls /s3/data/*.json")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- for f in /s3/data/*.json; do wc -l $f; done ---")
    r = await ws.shell("for f in /s3/data/*.json; do wc -l $f; done")
    print(f"  {(await r.stdout_str()).strip()}")

    print("\n--- grep mirage /s3/data/*.jsonl | head -n 2 ---")
    r = await ws.shell("grep mirage /s3/data/*.jsonl | head -n 2")
    for line in (await r.stdout_str()).strip().splitlines():
        print(f"  {line[:100]}")

    print("\n=== BASH HISTORY ===\n")

    print("--- ls -a / (dotfile view) ---")
    result = await ws.shell("ls -a /")
    print(f"  {(await result.stdout_str()).strip()}")

    print("\n--- grep glob /.bash_history | head -n 3 ---")
    result = await ws.shell("grep glob /.bash_history | head -n 3")
    for line in (await result.stdout_str()).strip().splitlines():
        print(f"  {line[:120]}")


async def cross_mount_move() -> None:
    # ── cross-mount mv: RAM → S3 (with cleanup) ──────────────────────
    # Builds a fresh workspace with RAM at /local/ and S3 at /s3/ in
    # WRITE mode. Creates a unique a.txt in RAM via tee, mvs it to S3,
    # verifies it landed there, then removes it from S3 so the bucket
    # is left clean.
    print("\n=== CROSS-MOUNT MV: RAM → S3 ===\n")
    mv_ws = Workspace(
        {
            "/local/": (RAMVFS(), MountMode.WRITE),
            "/s3/": (S3VFS(config), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    remote = f"/s3/mv-test-{uuid.uuid4().hex}.txt"
    payload = "hello from RAM\n"
    print(f"  target: {remote}")
    try:
        r = await mv_ws.shell(f'echo "{payload.rstrip()}" | tee /local/a.txt')
        print(f"  tee exit={r.exit_code} (created /local/a.txt)")

        r = await mv_ws.shell(f"mv /local/a.txt {remote}")
        print(
            f"  mv exit={r.exit_code} "
            f"stderr={(await r.stderr_str()).strip()!r}"
        )

        r = await mv_ws.shell(f"cat {remote}")
        got = await r.stdout_str()
        ok = got == payload
        print(f"  S3 read back: {got!r} ({'OK' if ok else 'MISMATCH'})")

        r = await mv_ws.shell("cat /local/a.txt")
        print(
            f"  RAM source after mv: exit={r.exit_code} "
            f"(expect non-zero — file moved away)"
        )

        # ── metadata on S3 (namespace overlay) ───────────────────────
        # S3 has no native attr slots, so chmod/chown/touch land in the
        # workspace namespace (durable, snapshot-captured) and merge
        # into dispatch-level stat.
        r = await mv_ws.shell(
            f"chmod 640 {remote} && chown 500:nogroup"
            f" {remote} && touch -t 202601021530"
            f" {remote}"
        )
        print(f"  chmod/chown/touch exit={r.exit_code}")
        st, _ = await mv_ws.dispatch("stat", PathSpec.from_str_path(remote))
        st_mode = oct(st.mode)[2:] if st.mode is not None else "-"
        print(
            f"  dispatch stat: mode={st_mode} uid={st.uid} "
            f"gid={st.gid} mtime={st.modified}"
        )
    finally:
        try:
            r = await mv_ws.shell(f"rm {remote}")
            print(f"  cleanup rm exit={r.exit_code}")
            r = await mv_ws.shell(f"cat {remote}")
            print(f"  S3 read after rm: exit={r.exit_code} (expect non-zero)")
        finally:
            await mv_ws.close()


async def persistence() -> None:
    # ── persistence: save / load / copy / deepcopy ──────────────────
    # Credentials are redacted in snapshots. The original workspace
    # owns the authenticated mounts and closes them after the replay.
    print("\n=== PERSISTENCE ===\n")
    async with AsyncExitStack() as cleanup:
        tmp = cleanup.enter_context(tempfile.TemporaryDirectory())
        snap = os.path.join(tmp, "snapshot.tar")
        await ws.snapshot(snap)
        size = os.path.getsize(snap)
        print(f"  saved → {snap} ({size} bytes)")

        # Verify creds are NOT in the raw tar bytes
        raw = Path(snap).read_bytes()
        leaked = config.aws_access_key_id and (
            config.aws_access_key_id.get_secret_value().encode() in raw
        )
        print(f"  creds leaked in tar bytes: {bool(leaked)} (expect False)")
        print(
            f"  '<REDACTED>' present in tar: "
            f"{b'<REDACTED>' in raw} (expect True)"
        )

        # Loading without mounts= must fail fast
        try:
            unexpected = await Workspace.load(snap)
            cleanup.push_async_callback(unexpected.close)
            print("  ✗ load() should have raised without mounts=")
        except ValueError as e:
            print(
                f"  ✓ load() w/o mounts raises: {str(e).splitlines()[0][:70]}…"
            )

        loaded = await Workspace.load(
            snap, mounts={"/s3/": backend, "/deep/": deep_backend}
        )
        cleanup.push_async_callback(loaded.close)
        r = await loaded.shell("ls /s3/")
        print(f"  loaded ws ls /s3/: {(await r.stdout_str()).strip()[:60]}…")

        # copy(): in-process, reuses the same S3VFS; both copies
        # see the same bucket
        cp = await ws.copy()
        cleanup.push_async_callback(cp.close)
        print(f"  copy() mounts: {[m.prefix for m in cp.mounts()]}")

        for op_name, op in (
            ("deepcopy", _copy.deepcopy),
            ("shallow copy", _copy.copy),
        ):
            try:
                op(ws)
                print(f"  ✗ {op_name} should have raised")
            except NotImplementedError as e:
                print(f"  ✓ {op_name} raises: {str(e)[:60]}…")


async def drift_and_pin() -> None:
    print("\n=== DRIFT + VERSION PIN ===\n")
    print("  requires bucket versioning enabled:")
    print(
        "  aws s3api put-bucket-versioning --bucket <bucket> "
        "--versioning-configuration Status=Enabled\n"
    )
    probe = f"/s3/drift-probe-{uuid.uuid4().hex[:8]}.txt"
    drift_backend = S3VFS(config)
    drift_ws = Workspace({"/s3/": drift_backend}, mode=MountMode.WRITE)
    async with AsyncExitStack() as cleanup:
        cleanup.push_async_callback(drift_ws.close)
        tmp = cleanup.enter_context(tempfile.TemporaryDirectory())
        drift_snap = os.path.join(tmp, "drift.tar")
        cleanup.push_async_callback(remove_probe, drift_ws, probe)
        await drift_ws.shell(f'echo "original" | tee {probe}')
        await drift_ws.shell(f"cat {probe}")
        s = await drift_ws.stat(probe)
        print(f"  wrote {probe}")
        print(f"  fingerprint={s.fingerprint}")
        print(
            f"  revision   ={s.revision} "
            f"({'versioning on' if s.revision else 'no versioning'})"
        )

        await drift_ws.snapshot(drift_snap)
        snap_size = os.path.getsize(drift_snap)
        print(f"  snapshot: {drift_snap} ({snap_size} bytes)")

        await drift_ws.shell(f'echo "mutated" | tee {probe}')
        s2 = await drift_ws.stat(probe)
        print(f"  mutated on bucket: new revision={s2.revision}")

        loaded = await Workspace.load(
            drift_snap,
            mounts={"/s3/": drift_backend},
            drift_policy=DriftPolicy.STRICT,
        )
        cleanup.push_async_callback(loaded.close)
        await loaded.cache.remove(probe)
        try:
            r = await loaded.shell(f"cat {probe}")
            served = (await r.stdout_str()).strip()
            pinned_ok = s.revision is not None and served == "original"
            label = (
                "OK pin served original"
                if pinned_ok
                else "no pin (bucket not versioned?), live fingerprint matched"
                if served == "original"
                else "UNEXPECTED"
            )
            print(f"  STRICT load → served: {served!r} ({label})")
        except ContentDriftError as e:
            print(
                f"  STRICT load raised ContentDriftError as expected: {e.path}"
            )


async def remove_probe(drift_ws: Workspace, probe: str) -> None:
    result = await drift_ws.shell(f"rm {probe}")
    if result.exit_code:
        print(await result.stderr_str(), file=sys.stderr)


async def main() -> None:
    try:
        await key_prefix_mount()
        await execution()
        await jq_queries()
        await session_and_history()
        await background_jobs()
        await glob_and_bash_history()
        await cross_mount_move()
        await persistence()
        await drift_and_pin()
    finally:
        await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
