import asyncio

import pytest

from mirage.shell.console import Channel
from mirage.types import MountMode, ReadPolicy, ReadSpec
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace import Workspace
from tests.e2e.s3_mock import patch_s3_multi


@pytest.mark.asyncio
async def test_a_follow_ends_once_its_pid_is_gone():
    ws = Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await (await ws.shell("printf 'a\\n' > /r/f")).stdout_str()
        io = await ws.shell(
            "(sleep 0.2; echo b >> /r/f) & "
            "tail -f -s 0.05 --pid=$! /r/f; echo rc=$?"
        )
        assert await io.stdout_str() == "a\nb\nrc=0\n"
        io = await ws.shell("tail --pid=1 /r/f")
        assert await io.stdout_str() == "a\nb\n"
        assert await io.stderr_str() == (
            "tail: warning: PID ignored; --pid=PID is useful only when "
            "following\n"
        )
    finally:
        await ws.close()


async def _printed(job, want: bytes) -> bytes:
    shown = b""
    for _ in range(40):
        shown = await job.console.snapshot(Channel.STDOUT)
        if shown == want:
            break
        await asyncio.sleep(0.05)
    return shown


@pytest.mark.asyncio
@pytest.mark.parametrize("warm", [False, True], ids=["cold", "warm"])
@pytest.mark.parametrize("policy", [ReadPolicy.FRESH, ReadPolicy.BOUNDED])
async def test_follow_prints_each_append_past_the_file_cache(policy, warm):
    # A follow polls at the dispatcher for what the backend holds now: neither
    # the cached body nor the stat the freshness probe kept has the bytes
    # it waits for, under either read policy.
    objects = {"log": b"l1\n"}
    vfs = S3VFS(
        S3Config(
            bucket="b",
            region="us-east-1",
            aws_access_key_id="x",
            aws_secret_access_key="x",
        )
    )
    with patch_s3_multi({"b": objects}):
        ws = Workspace(
            {"/s3": vfs}, mode=MountMode.WRITE, read=ReadSpec(policy=policy)
        )
        try:
            if warm:
                await (await ws.shell("cat /s3/log")).stdout_str()
            await ws.shell("tail -f -s 0.05 /s3/log &")
            job = ws.job_table.get(1, ws.default_session_id)
            assert job is not None
            assert await _printed(job, b"l1\n") == b"l1\n"
            for body in (b"l1\nl2\n", b"l1\nl2\nl3\n"):
                objects["log"] = body
                assert await _printed(job, body) == body
            assert (await ws.shell("kill %1")).exit_code == 0
        finally:
            await ws.close()
