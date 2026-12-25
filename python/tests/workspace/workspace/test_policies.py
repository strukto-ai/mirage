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

import errno
import logging
from dataclasses import FrozenInstanceError, fields, replace

import pytest

from mirage import Action, CommandContext, Deny, Policy, Workspace
from mirage.observe import context as observe_context
from mirage.policy import (
    Ask,
    CommandResultContext,
    ExecuteResultContext,
    Outcome,
    PolicyDenied,
    PolicyError,
    VfsContext,
    VfsResultContext,
)
from mirage.policy.mixin import SessionScopedMixin
from mirage.policy.profile import (
    PathsBlock,
    ProfilePolicy,
    SessionProfile,
    command_tree,
)
from mirage.policy.script import script_context
from mirage.policy.types import RouteContext
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.python.monty import loader as monty_loader
from mirage.runtime.types import ScriptSource
from mirage.shell.console.types import Channel
from mirage.types import (
    Limit,
    Matched,
    MountMode,
    OnExceed,
    PathSpec,
    PolicyDecision,
)
from mirage.utils.path import norm
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Session


def _profile(**blocks) -> dict[str, SessionProfile]:
    """The workspace's default profile, spelled as one document.

    Permissions live in exactly one place now, so what these tests used
    to pass as `permissions=` is `profiles.default`, which shapes the
    workspace's own session and every session created without a name.
    """
    return {"default": SessionProfile(**blocks)}


class NoInterpreters(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if ctx.command == "python3":
            return Deny("interpreters are off")
        return None


@pytest.mark.asyncio
async def test_workspace_guards_refuse_before_backend_io():
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_profile(
            commands=command_tree(
                {
                    "rm": {
                        "decision": "deny",
                        "reason": "production data is protected",
                        "paths": ["/data/prod/*"],
                    }
                }
            )
        ),
    )
    try:
        await ws.shell("mkdir -p /data/prod")
        await ws.vfs.write("/data/prod/x.txt", b"keep\n")
        result = await ws.shell("rm /data/prod/x.txt")
        assert result.exit_code == 1
        assert result.stderr == (
            b"rm: cannot remove '/data/prod/x.txt': Permission denied\n"
        )
        assert result.decision is not None
        assert result.decision.reason == "production data is protected"
        out = await ws.shell("cat /data/prod/x.txt")
        assert out.stdout == b"keep\n"
        ok = await ws.shell(
            "rm -f /data/prod/../other.txt 2>/dev/null; echo done"
        )
        assert b"done" in ok.stdout
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_policies_add_wins_over_runtime_placement():
    # python3 is bound to monty; the pre_command method fires ahead of
    # runtime resolution, so the refusal wins.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        machines=[MontyRuntime()],
    )
    try:
        ws.policies.add(NoInterpreters())
        result = await ws.shell("python3 -c 'print(1)'")
        # A whole-command refusal is bash's "found but may not run".
        assert result.exit_code == 126
        assert result.stderr == b"python3: Permission denied\n"
        # The reason rides beside the GNU line, not inside it.
        assert result.decision == PolicyDecision(
            kind="deny", reason="interpreters are off", policy="NoInterpreters"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_policies_constructor_param_accepts_instances():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[NoInterpreters()]
    )
    try:
        result = await ws.shell("python3 -c 'print(1)'")
        assert result.exit_code == 126
        assert result.stderr == b"python3: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_guards_cover_shell_builtins_and_namespace_routes():
    # source is a dispatch-level shell builtin and touch is
    # namespace-routed; neither reaches handle_command, so this pins
    # the method at the dispatch chokepoint.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_profile(
            commands=command_tree(
                {
                    "source": {"decision": "deny", "reason": "disabled"},
                    "touch": {
                        "decision": "deny",
                        "reason": "frozen",
                        "paths": ["/data/prod/*"],
                    },
                }
            )
        ),
    )
    try:
        result = await ws.shell("source /data/setup.sh")
        assert result.exit_code == 126
        assert result.stderr == b"source: Permission denied\n"
        assert result.decision == PolicyDecision(
            kind="deny",
            reason="disabled",
            policy="PermissionsPolicy",
            matched=Matched(command=("source",), flags=()),
        )
        result = await ws.shell("touch /data/prod/x")
        assert result.exit_code == 1
        assert result.decision and "frozen" in result.decision.reason
        ok = await ws.shell("touch /data/dev-x && echo done")
        assert b"done" in ok.stdout
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_guards_cover_path_valued_flags():
    # shuf discovers its output path from -o, not a positional operand;
    # the policy context must include flag-valued paths.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_profile(
            commands=command_tree(
                {
                    "shuf": {
                        "decision": "deny",
                        "reason": "prod is protected",
                        "paths": ["/data/prod/*"],
                    }
                }
            )
        ),
    )
    try:
        await ws.shell("mkdir -p /data/prod")
        result = await ws.shell("shuf -e a -o /data/prod/out")
        assert result.exit_code == 1
        assert (
            result.decision and "prod is protected" in result.decision.reason
        )
        listing = await ws.shell("ls /data/prod")
        assert b"out" not in listing.stdout
    finally:
        await ws.close()


class SuppressProdWrites(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if ctx.write and ctx.path.virtual.startswith("/data/prod/"):
            return Deny("write suppressed")
        return None


@pytest.mark.asyncio
async def test_touch_on_an_existing_file_is_a_write_at_the_dispatcher():
    # touch on an existing file mutates via setattr, not create; the
    # write classification must cover that op too, so the mount's mode
    # refuses it.
    ram = RAMVFS()
    seed = Workspace({"/data/": ram}, mode=MountMode.WRITE)
    await seed.shell("mkdir -p /data/prod")
    await seed.vfs.write("/data/prod/x.txt", b"keep\n")
    ws = Workspace({"/data/": ram}, mode=MountMode.READ)
    try:
        result = await ws.shell("touch /data/prod/x.txt")
        assert result.exit_code != 0
        assert b"Read-only file system" in result.stderr
    finally:
        await ws.close()
        await seed.close()


@pytest.mark.asyncio
async def test_post_vfs_deny_still_records_the_completed_write():
    # A post deny suppresses the result, not the effect: the backend
    # already mutated, so observation and caches must reflect the op.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/prod")
        ws.policies.add(SuppressProdWrites())
        with pytest.raises(PermissionError):
            await ws.vfs.write("/data/prod/x.txt", b"data\n")
        assert any(r.op == "write" for r in ws.vfs.records)
        assert await ws.vfs.read("/data/prod/x.txt") == b"data\n"
    finally:
        await ws.close()


class SuppressCapacity(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if ctx.call.name == "statfs":
            return Deny("no capacity")
        return None


@pytest.mark.asyncio
async def test_post_vfs_deny_suppresses_a_capacity_reply():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("touch /data/f")
        ws.policies.add(SuppressCapacity())
        with pytest.raises(PermissionError):
            await ws.dispatch("statfs", PathSpec.from_str_path("/data/f"))
        result = await ws.shell("stat -f -c %b /data/f")
        assert result.exit_code == 1
        assert result.stdout == b""
    finally:
        await ws.close()


class SuppressProdReads(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if not ctx.write and ctx.path.virtual.startswith("/data/prod/"):
            return Deny("no reads")
        return None


@pytest.mark.asyncio
async def test_post_vfs_deny_records_the_bytes_a_denied_read_moved():
    # The suppressed result is the only place a read's byte count
    # lived, so without carrying it on the exception the record says
    # zero and network_bytes under-reports traffic that happened.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/prod")
        await ws.vfs.write("/data/prod/x.txt", b"0123456789")
        ws.vfs.records.clear()
        ws.policies.add(SuppressProdReads())
        with pytest.raises(PermissionError):
            await ws.vfs.read("/data/prod/x.txt")
        reads = [r for r in ws.vfs.records if r.op == "read"]
        assert len(reads) == 1
        assert reads[0].bytes == 10
    finally:
        await ws.close()


class CapProdReads(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if not ctx.write and ctx.path.virtual.startswith("/data/prod/"):
            return Limit(max_bytes=3)
        return None


class CachingRAM(RAMVFS):
    caches_reads = True
    name = "s3"

    def commands(self):
        return [replace(rc, vfs=self.name) for rc in super().commands()]


@pytest.mark.asyncio
async def test_a_post_vfs_limit_is_an_answer_it_cannot_give():
    # A kernel or protocol mount reads in ranges and must get each one
    # whole, so nothing cuts a file call's result; a Limit there is a
    # programming error in the policy, raised at the seam.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/prod")
        await ws.vfs.write("/data/prod/x.txt", b"0123456789")
        ws.policies.add(CapProdReads())
        with pytest.raises(PolicyError):
            await ws.vfs.read("/data/prod/x.txt")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_denied_warm_read_is_not_counted_as_network_traffic():
    # The deny suppresses a result the cache produced, so nothing
    # crossed the network; recording it against the backend would count
    # traffic that never happened.
    ws = Workspace({"/data/": CachingRAM()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/prod")
        await ws.vfs.write("/data/prod/x.txt", b"0123456789")
        await ws.vfs.read("/data/prod/x.txt")
        ws.vfs.records.clear()
        ws.policies.add(SuppressProdReads())
        with pytest.raises(PermissionError):
            await ws.vfs.read("/data/prod/x.txt")
        rec = ws.vfs.records[-1]
        assert rec.source == "ram"
        assert rec.is_cache is True
        assert ws.vfs.network_bytes == 0
    finally:
        await ws.close()


class BrokenPostVfs(Policy):
    async def post_vfs(self, ctx: VfsResultContext):
        if ctx.write and ctx.path.virtual == "/data/prod/x.txt":
            return 42
        return None


@pytest.mark.asyncio
async def test_a_committed_write_is_recorded_when_bookkeeping_fails(
    tmp_path,
):
    # The backend applied the write, then a step after it (here an
    # invalid post_vfs return, but any foreign bookkeeping error looks
    # the same) blew up. The error must propagate AND the transfer must
    # stay on the books: the backend recorded it as it wrote, so the
    # record does not depend on what kind of exception followed.
    ws = Workspace(
        {"/data/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    )
    try:
        await ws.shell("mkdir -p /data/prod")
        ws.vfs.records.clear()
        ws.policies.add(BrokenPostVfs())
        with pytest.raises(PolicyError):
            await ws.vfs.write("/data/prod/x.txt", b"123456")
        assert await ws.vfs.read("/data/prod/x.txt") == b"123456"
        writes = [r for r in ws.vfs.records if r.op == "write"]
        assert [(r.source, r.bytes) for r in writes] == [("disk", 6)]
        assert ws.vfs.network_bytes >= 6
    finally:
        await ws.close()


class SealedPaths(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if not ctx.write and ctx.path.virtual == "/data/secret.txt":
            return Deny("secret is sealed")
        # The subtree spelling covers the root too.
        if ctx.write and (
            ctx.path.virtual == "/data/prod"
            or ctx.path.virtual.startswith("/data/prod/")
        ):
            return Deny("prod is read-only")
        return None


@pytest.mark.asyncio
async def test_pre_vfs_judges_file_calls_commands_and_redirects():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/prod")
        await ws.vfs.write("/data/secret.txt", b"sealed\n")
        await ws.vfs.write("/data/prod/keep.txt", b"keep\n")
        rec = OpRecorder()
        ws.policies.add(rec)
        ws.policies.add(SealedPaths())

        with pytest.raises(PermissionError):
            await ws.vfs.read("/data/secret.txt")
        with pytest.raises(PermissionError):
            await ws.vfs.write("/data/prod/new.txt", b"hi\n")
        rec.asked.clear()

        for line in (
            "echo hi > /data/prod/new.txt",
            "cat /data/secret.txt",
            "head -c 3 /data/secret.txt",
            "rm /data/prod/keep.txt",
            "find /data/prod -name keep.txt -delete",
            "rm -r /data/prod",
        ):
            result = await ws.shell(line)
            assert result.exit_code != 0, line
            assert result.stdout == b"", line
            assert b"Permission denied" in result.stderr, line
        assert await ws.vfs.read("/data/prod/keep.txt") == b"keep\n"
        assert not await ws.vfs.exists("/data/prod/new.txt")
        assert any(
            path == "/data/secret.txt" and not write
            for _, path, write in rec.asked
        )
        assert any(
            path == "/data/prod/new.txt" and write
            for _, path, write in rec.asked
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_path_rules_hold_walks_and_lazy_readers():
    # A walk is held per entry (GNU's unreadable-file shape: the other
    # entries still serve, stderr names the refused one), and a reader
    # the output pipeline drains after dispatch (head binds a lazy
    # stream) is refused as it is admitted.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_profile(
            commands=command_tree(
                {
                    "*": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/data/secret.txt"],
                    }
                }
            )
        ),
    )
    try:
        await Session(
            ws, ws.create_session("host", profile={}).session_id
        ).vfs.write("/data/secret.txt", b"sealed\n")
        await ws.vfs.write("/data/ok.txt", b"has sealed word\n")

        walked = await ws.shell("grep -r sealed /data")
        assert walked.exit_code == 2
        assert b"/data/ok.txt:has sealed word" in walked.stdout
        assert b"sealed\n" not in walked.stdout.replace(
            b"has sealed word\n", b""
        )
        assert b"grep: /data/secret.txt: Permission denied" in walked.stderr

        lazy = await ws.shell("head -c 3 /data/secret.txt")
        assert lazy.exit_code != 0
        assert (
            b"head: cannot open '/data/secret.txt' for reading: "
            b"Permission denied"
        ) in lazy.stderr
        fine = await ws.shell("head -c 3 /data/ok.txt")
        assert fine.exit_code == 0
        assert fine.stdout == b"has"
    finally:
        await ws.close()


SEALED_SECRET = SessionProfile(
    commands=command_tree(
        {
            "*": {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/data/secret.txt"],
            }
        }
    )
)


@pytest.mark.asyncio
async def test_path_rule_denied_entries_still_list_and_stat():
    # Presence facts stay unguarded on the command tier (mode-000
    # shape): a read-denied entry lists and stats, the read of it is
    # what fails.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/data/secret.txt", b"sealed\n")
        ws.create_session("sealed", profile=SEALED_SECRET)
        listing = await ws.shell("ls -l /data", session_id="sealed")
        assert listing.exit_code == 0
        assert b"secret.txt" in listing.stdout
        found = await ws.shell("find /data -type f", session_id="sealed")
        assert found.exit_code == 0
        assert b"/data/secret.txt" in found.stdout
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_path_rules_hold_warm_reads():
    # The read cache is shared by every session, so a copy an earlier
    # read warmed is still the rule's to admit: each command that
    # reads through the cache answers as it would cold.
    vfs = RAMVFS()
    vfs.caches_reads = True
    ws = Workspace({"/data/": vfs}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/data/secret.txt", b"sealed\n")
        await ws.vfs.write("/data/ok.txt", b"has sealed word\n")
        for line in ("cat /data/secret.txt", "cat /data/ok.txt"):
            assert (await ws.shell(line)).exit_code == 0
        ws.create_session("sealed", profile=SEALED_SECRET)
        for line in (
            "grep sealed /data/secret.txt",
            "rg sealed /data/secret.txt",
            "head -c 3 /data/secret.txt",
            "tail -c 3 /data/secret.txt",
            "wc -c /data/secret.txt",
            "grep -r sealed /data",
        ):
            io = await ws.shell(line, session_id="sealed")
            assert b"sealed\n" not in (io.stdout or b""), line
            assert io.exit_code != 0, line
        fine = await ws.shell("grep sealed /data/ok.txt", session_id="sealed")
        assert fine.stdout == b"has sealed word\n"
    finally:
        await ws.close()


class OpRecorder(Policy):
    def __init__(self) -> None:
        self.asked: list[tuple[str, str, bool]] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.asked.append((ctx.call.name, ctx.path.virtual, ctx.write))
        return None


@pytest.mark.asyncio
async def test_pre_vfs_sees_the_session_of_a_file_call():
    # VfsContext.session_id names the session a call is made as, so a
    # session-scoped policy holds on a session's own file calls.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/data/ok.txt", b"fine\n")
        rec = SessionRecorder()
        ws.policies.add(rec)
        agent = Session(ws, ws.create_session("agent").session_id).vfs
        assert await agent.read("/data/ok.txt") == b"fine\n"
        assert await ws.vfs.read("/data/ok.txt") == b"fine\n"
        reads = [sid for op, path, sid in rec.asked if path == "/data/ok.txt"]
        assert reads == ["agent", ws.default_session_id]
    finally:
        await ws.close()


class SessionRecorder(Policy):
    def __init__(self) -> None:
        self.asked: list[tuple[str, str, str]] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.asked.append((ctx.call.name, ctx.path.virtual, ctx.session_id))
        return None


class CapLines(Policy):
    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        return Limit(max_lines=2)


@pytest.mark.asyncio
async def test_user_limit_policy_caps_line_output():
    # A user Limit merges with the built-in cap (tightest wins) and
    # bounds what execute() returns.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.policies.add(CapLines())
        await ws.vfs.write("/data/big.txt", b"1\n2\n3\n4\n5\n")
        r = await ws.shell("cat /data/big.txt")
        assert (await r.stdout_str()).count("\n") == 2
        assert "output truncated" in (await r.stderr_str())
    finally:
        await ws.close()


class CapBytesHard(Policy):
    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        return Limit(max_bytes=4, on_exceed=OnExceed.ERROR)


class Boom(Policy):
    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        raise RuntimeError("boom")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy, command, stdout, stderr, exit_code, failed",
    [
        (
            CapLines,
            "printf '1\\n2\\n3\\n'; echo fourth",
            b"1\n2\n",
            b"output truncated",
            0,
            False,
        ),
        (
            CapBytesHard,
            "echo secret; echo more",
            b"",
            b"output truncated",
            1,
            False,
        ),
        (
            Boom,
            "echo secret; echo forbidden >&2",
            b"",
            b"forbidden\necho: Permission denied\n",
            126,
            True,
        ),
    ],
    ids=["truncate", "hard-limit", "failed-policy"],
)
async def test_stream_exposes_only_post_execute_approved_output(
    policy, command, stdout, stderr, exit_code, failed
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.policies.add(policy())
        execution = await ws.shell(command, stream=True)
        output = {Channel.STDOUT: bytearray(), Channel.STDERR: bytearray()}
        async with execution:
            async for event in execution.events:
                output[event.stream].extend(event.data)
            result = await execution.wait()
        assert bytes(output[Channel.STDOUT]) == stdout
        assert stderr in output[Channel.STDERR]
        assert result.exit_code == exit_code
        assert await result.materialize_stdout() == b""
        assert await result.materialize_stderr() == b""
        if failed:
            assert bytes(output[Channel.STDERR]) == stderr
            assert result.decision == PolicyDecision(
                kind="failed", reason="Boom failed", policy="Boom"
            )
        else:
            assert result.decision is None
    finally:
        await ws.close()


class SeeProducer(Policy):
    def __init__(self) -> None:
        self.seen: list[str] = []

    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        self.seen.append(ctx.producer.command)
        return None


@pytest.mark.asyncio
async def test_two_limit_policies_merge_to_the_tightest_end_to_end():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.policies.add(CapLines())
        ws.policies.add(SuppressNothingCapThree())
        await ws.vfs.write("/data/big.txt", b"1\n2\n3\n4\n5\n")
        r = await ws.shell("cat /data/big.txt")
        # CapLines says 2, SuppressNothingCapThree says 3: tightest wins.
        assert (await r.stdout_str()).count("\n") == 2
    finally:
        await ws.close()


class SuppressNothingCapThree(Policy):
    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        return Limit(max_lines=3)


@pytest.mark.asyncio
async def test_error_mode_limit_fails_the_line():
    # ANY-error: a user policy in error mode turns overflow into exit 1
    # with no stdout, GNU-style notice on stderr.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.policies.add(CapBytesHard())
        await ws.vfs.write("/data/f.txt", b"hello world\n")
        r = await ws.shell("cat /data/f.txt")
        assert r.exit_code == 1
        assert r.stdout is None or await r.stdout_str() == ""
        assert "output truncated" in (await r.stderr_str())
        ok = await ws.shell("echo ok")
        assert ok.exit_code == 0  # within the bound: no refusal
        assert await ok.stdout_str() == "ok\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_raising_post_execute_policy_fails_the_line_closed():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.policies.add(Boom())
        r = await ws.shell("echo hi")
        assert r.exit_code == 126
        err = await r.stderr_str()
        assert err == "echo: Permission denied\n"
        assert r.decision == PolicyDecision(
            kind="failed", reason="Boom failed", policy="Boom"
        )
        assert r.stdout is None or await r.stdout_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_post_execute_sees_the_rightmost_producer():
    # The provenance a policy reads follows shell semantics: the tail
    # of a pipe, the right side of `;` and `||`.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        spy = SeeProducer()
        ws.policies.add(spy)
        await ws.vfs.write("/data/f.txt", b"a\nb\n")
        await ws.shell("cat /data/f.txt | wc -l")
        await ws.shell("cat /data/f.txt ; head -n 1 /data/f.txt")
        await ws.shell("false || cat /data/f.txt")
        # Builtins carry provenance too: a policy keyed on echo sees it.
        await ws.shell("echo hi")
        await ws.shell("cat /data/f.txt ; echo done")
        assert spy.seen == ["wc", "head", "cat", "echo", "echo"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_profile_hides_bind_every_session_including_the_default():
    ram = RAMVFS()
    ws = Workspace(
        {"/data/": ram},
        mode=MountMode.WRITE,
        profiles=_profile(paths=PathsBlock(hide=("/data/finance", "*.key"))),
    )
    # The facade runs as the default session too, so the seed goes
    # through a session with an explicit empty profile, the host's entry point.
    host = Session(ws, ws.create_session("host", profile={}).session_id).vfs
    try:
        await ws.shell("mkdir -p /data/finance /data/pub")
        await host.write("/data/pub/a.txt", b"a\n")
        await host.write("/data/pub/b.key", b"k\n")
        # The default session cannot see the bound hides ...
        listing = await ws.shell("ls /data /data/pub")
        assert b"finance" not in listing.stdout
        assert b"b.key" not in listing.stdout
        assert b"a.txt" in listing.stdout
        # ... and neither can one created later from the same profile.
        ws.create_session("late")
        gone = await ws.shell("cat /data/pub/b.key", session_id="late")
        assert gone.exit_code != 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mount_sections_hides_are_written_in_full():
    # The section's entries are absolute, checked at load time to lie
    # under the mount root. They used to be relative and joined onto the
    # root, which silently doubled a path already written in full
    # (`/repo/secret` under `/repo` became `/repo/repo/secret`).
    repo = RAMVFS()
    other = RAMVFS()
    ws = Workspace(
        {
            "/repo/": (repo, MountMode.WRITE),
            "/other/": (other, MountMode.WRITE),
        },
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "mounts": {
                    "/repo": {"paths": {"hide": ["/repo/.env", "/repo/*.pem"]}}
                }
            }
        },
    )
    host = Session(ws, ws.create_session("host", profile={}).session_id).vfs
    try:
        await ws.shell("mkdir -p /repo/certs /other")
        await host.write("/repo/.env", b"S=1\n")
        await host.write("/repo/certs/k.pem", b"pem\n")
        await host.write("/repo/README", b"r\n")
        await host.write("/other/.env", b"visible\n")
        await host.write("/other/x.pem", b"visible\n")
        listing = await ws.shell("ls -a /repo /repo/certs /other")
        out = listing.stdout.decode()
        # The section reaches only under its own root, so the same two
        # names outside the mount are untouched.
        assert ".env" in out.split("/other:")[1]
        assert "x.pem" in out
        assert "k.pem" not in out
        assert "README" in out
        repo_part = out.split("/other:")[0]
        assert ".env" not in repo_part.replace("/repo/certs:", "")
        hidden = await ws.shell("cat /repo/.env")
        assert hidden.exit_code != 0
        shown = await ws.shell("cat /other/.env")
        assert shown.stdout == b"visible\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_bare_deny_refuses_with_the_default_reason():
    # A bare decision on a command name refuses it with the default
    # reason.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_profile(commands=command_tree({"shred": "deny"})),
    )
    try:
        result = await ws.shell("shred /data/x")
        assert result.exit_code == 126
        assert result.stderr == b"shred: Permission denied\n"
    finally:
        await ws.close()


# A per-command judge: deny cat under /data/sealed/ with a computed
# reason, take shred to the decisions, stay silent otherwise. A
# program returns its answer, and None is silence.
JUDGE = """
def pre_command(ctx):
    for p in ctx['paths']:
        if ctx['command'] == 'cat' and p.startswith('/data/sealed/'):
            return {'kind': 'deny', 'reason': 'sealed by ' + ctx['profile']}
    if ctx['command'] == 'shred':
        return {'kind': 'ask', 'reason': 'sign-off'}
    return None
"""

# A judge that reads what the operand holds, not what it is called:
# the shape a content policy takes when it is a program.
READER = """
def pre_command(ctx):
    for p in ctx['paths']:
        try:
            body = open(p).read()
        except OSError:
            continue
        if 'payload' in body:
            return {'kind': 'ask', 'reason': 'sign-off on payload'}
    return None
"""


def _scripted(
    programs: dict[str, str] | None = None, runtime: str = "monty"
) -> dict[str, dict[str, object]]:
    """One profile named release with a policy and nothing else, so
    what runs is purely the policy's decision.

    Args:
        programs (dict[str, str] | None): each method's program; the
            judge at pre_command when None.
        runtime (str): the runtime every program runs on.
    """
    return {
        "release": {
            "policy": {
                method: [{"script": ScriptSource(source), "runtime": runtime}]
                for method, source in (
                    programs or {"pre_command": JUDGE}
                ).items()
            },
        }
    }


@pytest.mark.asyncio
async def test_a_profile_script_judges_each_command():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=_scripted()
    )
    try:
        await ws.shell("mkdir -p /data/sealed && echo k > /data/sealed/k")
        ws.create_session("s", profile="release")
        assert (await ws.shell("echo hi", session_id="s")).exit_code == 0
        denied = await ws.shell("cat /data/sealed/k", session_id="s")
        assert denied.exit_code == 126
        assert denied.stderr == b"cat: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_script_naming_no_runtime_runs_on_monty():
    profiles = {
        "release": {
            "policy": {"pre_command": [{"script": ScriptSource(JUDGE)}]}
        }
    }
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=profiles
    )
    try:
        await ws.shell("mkdir -p /data/sealed && echo k > /data/sealed/k")
        ws.create_session("s", profile="release")
        assert (await ws.shell("echo hi", session_id="s")).exit_code == 0
        denied = await ws.shell("cat /data/sealed/k", session_id="s")
        assert denied.exit_code == 126
        assert denied.stderr == b"cat: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_script_without_monty_fails_closed(monkeypatch):
    monkeypatch.setattr(monty_loader, "_pydantic_monty", None)
    profiles = {
        "release": {
            "policy": {"pre_command": [{"script": ScriptSource(JUDGE)}]}
        }
    }
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=profiles
    )
    try:
        ws.create_session("s", profile="release")
        refused = await ws.shell("echo hi", session_id="s")
        assert refused.exit_code == 126
        assert refused.decision is not None
        assert "names runtime 'monty'" in refused.decision.reason
        assert "monty' extra" in refused.decision.reason
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_script_reads_resolved_paths_not_typed_words():
    # `cd /data && cat sealed/k` names no /data/sealed word; the gate
    # hands the script the resolved operand, so the deny still lands.
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=_scripted()
    )
    try:
        ws.create_session("s", profile="release")
        denied = await ws.shell("cd /data && cat sealed/k", session_id="s")
        assert denied.exit_code == 126
        assert denied.stderr == b"cat: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_script_only_profile_installs_everything():
    # No commands tree, so nothing is closed: a command no document names
    # runs whenever the script stays silent on it.
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=_scripted()
    )
    try:
        await ws.shell("echo x > /data/x")
        ws.create_session("s", profile="release")
        assert (await ws.shell("rm /data/x", session_id="s")).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_document_may_ride_beside_the_script():
    # Optional, not required: a profile stating both keeps its closed
    # tree, and the script adds its verdicts beside it.
    profiles = _scripted()
    profiles["release"]["commands"] = {
        "*": "deny",
        "ls": "allow",
        "cat": "allow",
        "echo": "allow",
    }
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=profiles
    )
    try:
        ws.create_session("s", profile="release")
        unlisted = await ws.shell("rm /data/x", session_id="s")
        assert unlisted.exit_code == 126
        denied = await ws.shell("cat /data/sealed/k", session_id="s")
        assert denied.exit_code == 126
        assert denied.stderr == b"cat: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_ask_it_computed_takes_the_approval_entry_point():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=_scripted()
    )
    try:
        ws.create_session("s", profile="release")
        held = await ws.shell("shred /data/x", session_id="s")
        assert held.exit_code == 126
        assert held.stderr is not None
        assert held.stderr == b"shred: Permission denied\n"
        assert held.decision is not None
        assert (held.decision.kind, held.decision.reason) == (
            "pending",
            "sign-off",
        )
        assert held.decision.ask_id
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_script_reads_what_the_line_names():
    # Content, not names: the script opens each operand through the
    # same entry point an agent's program would, so it can ask about what a
    # file holds. A directory operand is not its business, and a file
    # without the marker runs.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted({"pre_command": READER}),
    )
    try:
        await ws.shell(
            "mkdir -p /data/in && "
            "printf 'subject: invoice\\n\\na payload\\n' "
            "> /data/in/mail.txt && "
            "echo plain > /data/in/note.txt"
        )
        ws.create_session("s", profile="release")
        held = await ws.shell("cat /data/in/mail.txt", session_id="s")
        assert held.exit_code == 126
        assert held.decision is not None
        assert (held.decision.kind, held.decision.reason) == (
            "pending",
            "sign-off on payload",
        )
        plain = await ws.shell("cat /data/in/note.txt", session_id="s")
        assert plain.exit_code == 0
        assert (await ws.shell("ls /data/in", session_id="s")).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_scripted_profile_leaves_other_sessions_alone():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=_scripted()
    )
    try:
        await ws.shell("mkdir -p /data/sealed && echo k > /data/sealed/k")
        ws.create_session("s", profile="release")
        read = await ws.shell("cat /data/sealed/k")
        assert read.exit_code == 0
        assert read.stdout == b"k\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_scripted_default_profile_shapes_the_default_session():
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted(),
        profile="release",
    )
    try:
        assert (await ws.shell("echo hi")).exit_code == 0
        denied = await ws.shell("cat /data/sealed/k")
        assert denied.exit_code == 126
        assert denied.stderr == b"cat: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_script_runs_in_a_world_with_no_evaluator():
    # A profile is operator configuration, so the engine that judges for
    # it is a property of the profile. The runtime world is the ordered
    # set that serves *agent* code: it is mutable after construction and
    # drops entries silently when an optional dependency is missing, so
    # an engine resolved out of it would stop working for reasons that
    # have nothing to do with the profile.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        machines=[],
        profiles=_scripted(),
    )
    try:
        ws.create_session("s", profile="release")
        denied = await ws.shell("cat /data/sealed/k", session_id="s")
        assert denied.exit_code == 126
        assert denied.stderr == b"cat: Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_broken_script_fails_closed_per_command():
    # Silence on failure would run exactly the commands the script
    # existed to judge.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted(
            {
                "pre_command": "def pre_command(ctx):\n    raise ValueError('boom')"
            }
        ),
    )
    try:
        ws.create_session("s", profile="release")
        refused = await ws.shell("echo hi", session_id="s")
        assert refused.exit_code == 126
        assert refused.stderr == b"echo: Permission denied\n"
        assert refused.decision is not None
        assert refused.decision.reason.startswith(
            "profile 'release' policy exited "
        )
        assert (await ws.shell("echo hi")).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_runtime_policies_do_not_run_on_fails_closed():
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted(runtime="local"),
    )
    try:
        ws.create_session("s", profile="release")
        refused = await ws.shell("echo hi", session_id="s")
        assert refused.exit_code == 126
        assert refused.stderr == b"echo: Permission denied\n"
        assert refused.decision is not None
        assert refused.decision.reason == (
            "profile 'release' policy names runtime 'local'; a policy "
            "program runs on monty or wasi"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_program_returning_something_else_fails_closed():
    # Anything but an answer or None is refused rather than guessed at.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted(
            {"pre_command": "def pre_command(ctx):\n    return 'looks fine'"}
        ),
    )
    try:
        ws.create_session("s", profile="release")
        refused = await ws.shell("echo hi", session_id="s")
        assert refused.exit_code == 126
        assert refused.decision is not None
        assert refused.decision.reason.startswith(
            "profile 'release' policy must return an answer at pre_command"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_inline_document_may_not_add_a_policy():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        with pytest.raises(PolicyError, match="not a policy"):
            ws.create_session(
                "s",
                permissions=SessionProfile(
                    policy={
                        "pre_command": [
                            ProfilePolicy(
                                script=ScriptSource(JUDGE), runtime="monty"
                            )
                        ]
                    }
                ),
            )
    finally:
        await ws.close()


# A program at the op view and nowhere else: writes under /data/frozen
# are refused, and a command is never judged.
FROZEN = """
def pre_vfs(ctx):
    if ctx['write'] and ctx['path'].startswith('/data/frozen/'):
        return {'kind': 'deny', 'reason': 'frozen by ' + ctx['profile']}
"""
GATES = {"pre_vfs": FROZEN}


@pytest.mark.asyncio
async def test_a_profile_policy_judges_its_sessions_file_calls():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles=_scripted(GATES)
    )
    try:
        await ws.shell("mkdir -p /data/frozen && echo keep > /data/frozen/k")
        ws.create_session("s", profile="release")
        files = Session(ws, "s").vfs
        # A read is not a write.
        assert await files.read("/data/frozen/k") == b"keep\n"
        with pytest.raises(PermissionError):
            await files.write("/data/frozen/f", b"x\n")
        with pytest.raises(PermissionError):
            await files.unlink("/data/frozen/k")
        assert await ws.vfs.read("/data/frozen/k") == b"keep\n"
        ran = await ws.shell("echo x > /data/frozen/f", session_id="s")
        assert ran.exit_code == 1
        assert not await ws.vfs.exists("/data/frozen/f")
        # Another session is not judged by it.
        await ws.vfs.write("/data/frozen/g", b"x\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_policys_own_read_passes_the_dispatcher_its_op_method_guards():
    # pre_command opens the operand through the workspace's dispatcher while
    # pre_vfs stands at it: the read is the policy's own and is let
    # through rather than re-entering the evaluation waiting on it, so
    # the content verdict lands and the op method still refuses a write.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted({"pre_command": READER, "pre_vfs": FROZEN}),
    )
    try:
        await ws.shell(
            "mkdir -p /data/in && printf 'subject: invoice\\n\\n"
            "a payload\\n' > /data/in/mail.txt && "
            "echo plain > /data/in/note.txt"
        )
        ws.create_session("s", profile="release")
        held = await ws.shell("cat /data/in/mail.txt", session_id="s")
        assert held.exit_code == 126
        assert held.decision is not None
        assert held.decision.kind == "pending"
        assert held.decision.reason == "sign-off on payload"
        assert (
            await ws.shell("cat /data/in/note.txt", session_id="s")
        ).exit_code == 0
        with pytest.raises(PermissionError):
            await Session(ws, "s").vfs.write("/data/frozen/f", b"x\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "exit_code"),
    [
        ("find /data/src", 1),
        ("du -a /data/src", 1),
        ("du -s /data/src", 1),
        ("grep -r PRIVATE_SENTINEL /data/src", 2),
        ("rg PRIVATE_SENTINEL /data/src", 2),
    ],
)
async def test_recursive_commands_enforce_admitted_path_rules(
    command, exit_code
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/src/cache")
        await ws.vfs.write(
            "/data/src/cache/private.txt", b"PRIVATE_SENTINEL\n"
        )
        await ws.vfs.write("/data/src/public.txt", b"public\n")
        ws.create_session(
            "restricted",
            profile=SessionProfile(
                commands=command_tree(
                    {
                        "*": {
                            "decision": "deny",
                            "reason": "sealed",
                            "paths": ["/data/src/cache"],
                        }
                    }
                )
            ),
        )

        result = await ws.shell(command, session_id="restricted")

        assert result.exit_code == exit_code
        assert b"private.txt" not in (result.stdout or b"")
        assert b"PRIVATE_SENTINEL" not in (result.stdout or b"")
        assert b"/data/src/cache" in result.stderr
        assert b"Permission denied" in result.stderr
    finally:
        await ws.close()


class SealedRecursiveCache(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if (
            ctx.path.virtual == "/data/src/cache"
            or ctx.path.virtual.startswith("/data/src/cache/")
        ):
            return Deny("sealed")
        return None


class SealedRecursiveCacheDirectory(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if (
            ctx.call.name == "readdir"
            and ctx.path.virtual == "/data/src/cache"
        ):
            return Deny("sealed")
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy_type", [SealedRecursiveCache, SealedRecursiveCacheDirectory]
)
@pytest.mark.parametrize(
    ("command", "exit_code"),
    [
        ("find /data/src", 1),
        ("du -a /data/src", 1),
        ("du -s /data/src", 1),
        ("grep -r PRIVATE_SENTINEL /data/src", 2),
        ("rg PRIVATE_SENTINEL /data/src", 2),
    ],
)
async def test_recursive_commands_enforce_coded_pre_vfs_policy(
    command, exit_code, policy_type
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/src/cache")
        await ws.vfs.write(
            "/data/src/cache/private.txt", b"PRIVATE_SENTINEL\n"
        )
        await ws.vfs.write("/data/src/public.txt", b"public\n")
        ws.create_session("restricted")
        ws.policies.add(policy_type())

        result = await ws.shell(command, session_id="restricted")

        assert result.exit_code == exit_code
        assert b"private.txt" not in (result.stdout or b"")
        assert b"PRIVATE_SENTINEL" not in (result.stdout or b"")
        assert b"/data/src/cache" in result.stderr
        assert b"Permission denied" in result.stderr
    finally:
        await ws.close()


class AskReads(Policy):
    def __init__(self) -> None:
        self.seen: list[tuple[VfsContext, VfsContext]] = []
        self._pre: list[VfsContext] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self._pre.append(ctx)
        return None

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        self.seen.append((self._pre[-1], ctx))
        return Ask("read sign-off") if ctx.call.name == "read" else None


@pytest.mark.asyncio
async def test_a_post_vfs_ask_holds_the_result_back_until_approved():
    # The call ran; what came back waits on the host, and the approved
    # retry runs it again. The method saw what pre_vfs saw.
    policy = AskReads()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo x > /data/x")
        ws.policies.add(policy)
        with pytest.raises(PolicyDenied) as info:
            await ws.vfs.read("/data/x")
        assert info.value.decision is not None
        assert info.value.decision.kind == "pending"
        pre, post = policy.seen[-1]
        fields = ("call", "path", "write", "prefix", "session_id", "mode")
        assert [getattr(post, f) for f in fields] == [
            getattr(pre, f) for f in fields
        ]
        assert post.result == b"x\n"
        await ws.decisions.answer(info.value.decision.ask_id, Outcome.ALLOW)
        assert await ws.vfs.read("/data/x") == b"x\n"
    finally:
        await ws.close()


class AskRemovals(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        return Ask("removal") if ctx.command == "rm" else None


class AskEverything(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        return Ask("anything")


@pytest.mark.asyncio
async def test_every_ask_in_a_chain_is_put_to_the_host():
    # Two policies ask about one command: the host approves each, one
    # question at a time, and the command runs once both are approved.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[AskRemovals(), AskEverything()],
    )
    try:
        reasons = []
        for _ in range(2):
            held = await ws.shell("rm -f /data/x")
            assert held.decision is not None
            assert held.decision.kind == "pending"
            (record,) = ws.decisions.pending()
            reasons.append(record.reason)
            await ws.decisions.answer(record.id, Outcome.ALLOW)
        assert reasons == ["removal", "anything"]
        assert (await ws.shell("rm -f /data/x")).exit_code == 0
    finally:
        await ws.close()


class AfterCommands(Policy):
    def __init__(self) -> None:
        self.seen: list[CommandResultContext] = []

    async def post_command(self, ctx: CommandResultContext) -> Action | None:
        self.seen.append(ctx)
        return None


@pytest.mark.asyncio
async def test_post_command_sees_each_command_once_with_its_result():
    # Once per command, after it ran: the exit code is final even for a
    # command whose status settles as its output drains (grep).
    policy = AfterCommands()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo hit > /data/x")
        ws.policies.add(policy)
        await ws.shell("grep miss /data/x; cat /data/none")
        assert [(c.command, c.exit_code) for c in policy.seen] == [
            ("grep", 1),
            ("cat", 1),
        ]
        assert "No such file or directory" in policy.seen[1].stderr
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_post_command_hears_the_errors_a_reader_took_from_printf():
    # A reader keeping errors among the output takes printf's as they
    # come; the policy still hears every one.
    policy = AfterCommands()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.policies.add(policy)
        await ws.shell("printf '%d\\n' bad 2>&1 | cat")
        said = [c.stderr for c in policy.seen if c.command == "printf"]
        assert len(said) == 1
        assert said[0].count("invalid number") == 1
    finally:
        await ws.close()


class NoGrepShown(Policy):
    async def post_command(self, ctx: CommandResultContext) -> Action | None:
        return Deny("not today") if ctx.command == "grep" else None


@pytest.mark.asyncio
async def test_a_post_command_refusal_follows_what_the_command_said():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data && echo hit > x")
        ws.policies.add(NoGrepShown())
        out = await ws.shell("grep hit x none 2>&1")
        assert (out.exit_code, out.stderr or b"") == (126, b"")
        assert out.stdout == (
            b"x:hit\ngrep: none: No such file or directory\n"
            b"grep: Permission denied\n"
        )
    finally:
        await ws.close()


class NoVaultShown(Policy):
    async def post_command(self, ctx: CommandResultContext) -> Action | None:
        if any(r["path"].startswith("/data/vault/") for r in ctx.records):
            return Deny("vault reads need an operator")
        return None


@pytest.mark.asyncio
async def test_post_command_reads_the_files_its_command_read():
    # cat reads as its output is pulled, after it returned: the records
    # are its own all the same, and the command reading them is not
    # charged with them.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /data/vault && echo k > /data/vault/k")
        ws.policies.add(NoVaultShown())
        out = await ws.shell("cat /data/vault/k && echo next")
        assert (out.exit_code, out.stdout) == (126, b"k\n")
        piped = await ws.shell("cat /data/vault/k | cat")
        assert (piped.exit_code, piped.stderr) == (
            0,
            b"cat: Permission denied\n",
        )
    finally:
        await ws.close()


class AccountsAtClose(RAMVFS):
    """Streams a file a little at a time and records what a read moved
    when its stream closes, as a backend that learns it at the end does."""

    caches_reads = False

    def read(self, path: PathSpec, offset: int = 0, size: int | None = None):
        if offset or size is not None:
            return super().read(path, offset, size)
        return self._chunks(
            path, self.accessor.store.files[norm(path.vfs_path)]
        )

    async def _chunks(self, path: PathSpec, data: bytes):
        timer = observe_context.start_op()
        sent = 0
        try:
            for start in range(0, len(data), 1024):
                chunk = data[start : start + 1024]
                sent += len(chunk)
                yield chunk
        finally:
            observe_context.record("read", path.virtual, "s3", sent, timer)


class RecordsByCommand(Policy):
    def __init__(self) -> None:
        self.seen: dict[str, list[dict]] = {}

    async def post_command(self, ctx: CommandResultContext) -> Action | None:
        self.seen[ctx.command] = list(ctx.records)
        return None


@pytest.mark.asyncio
async def test_a_stream_its_reader_stops_early_closes_as_its_command():
    # head pulls cat's output after cat returned and stops after a line:
    # the read is cat's, and so is the record its backend makes as the
    # stream closes, so head is charged with nothing.
    ws = Workspace({"/data/": AccountsAtClose()}, mode=MountMode.WRITE)
    try:
        big = b"".join(b"line %d\n" % i for i in range(20000))
        await ws.vfs.write("/data/big", big)
        policy = RecordsByCommand()
        ws.policies.add(policy)
        out = await ws.shell("cat /data/big | head -1")
        assert (out.exit_code, await out.materialize_stdout()) == (
            0,
            b"line 0\n",
        )
        (read,) = policy.seen["cat"]
        assert (read["op"], read["path"]) == ("read", "/data/big")
        assert 0 < read["bytes"] < len(big)
        assert policy.seen["head"] == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_once_nod_lasts_while_the_line_streams_and_no_longer():
    # The approved retry opens /data/b only once /data/a is drained, after
    # the line returned its output: the nod still covers it. The run
    # after asks again.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/data/a", b"a\n" * 50000)
        await ws.vfs.write("/data/b", b"b\n" * 3)
        ws.create_session(
            "agent",
            profile={
                "commands": {"cat": {"decision": "ask", "paths": ["/data/b"]}}
            },
        )
        line = "cat /data/a /data/b | tail -c 4"
        held = await ws.shell(line, session_id="agent")
        assert held.decision is not None and held.decision.kind == "pending"
        (nod,) = ws.decisions.pending()
        await ws.decisions.answer(nod.id, Outcome.ALLOW)
        out = await ws.shell(line, session_id="agent")
        assert (out.exit_code, await out.materialize_stdout()) == (
            0,
            b"b\nb\n",
        )
        again = await ws.shell(line, session_id="agent")
        assert again.decision is not None and again.decision.kind == "pending"
    finally:
        await ws.close()


class AskBigReads(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.call.name == "read" and ctx.path.virtual == "/data/big":
            return Ask("big read")
        return None


@pytest.mark.asyncio
async def test_a_once_nod_covers_one_streamed_read_however_far_it_is_pulled():
    ws = Workspace({"/data/": AccountsAtClose()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/data/big", b"x" * 10000)
        ws.policies.add(AskBigReads())
        with pytest.raises(PolicyDenied) as held:
            await ws.vfs.read("/data/big", stream=True)
        await ws.decisions.answer(held.value.decision.ask_id, Outcome.ALLOW)
        stream = await ws.vfs.read("/data/big", stream=True)
        assert len(await anext(stream)) == 1024
        await stream.aclose()
        with pytest.raises(PolicyDenied) as again:
            await ws.vfs.read("/data/big", stream=True)
        assert again.value.decision.kind == "pending"
    finally:
        await ws.close()


class ReadsAround(Policy):
    def __init__(self) -> None:
        self.seen: list[tuple[str, str | None, bytes, bool]] = []
        self.refused: list[str] = []

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if ctx.command != "echo":
            return None
        assert ctx.session is not None
        assert ctx.vfs is not None
        self.seen.append(
            (
                ctx.session.cwd(),
                ctx.session.get("TEAM"),
                await ctx.vfs.read("/data/owner.txt"),
                ctx.vfs.is_mount("/data"),
            )
        )
        try:
            await ctx.vfs.write("/data/owner.txt", b"me\n")
        except OSError as exc:
            self.refused.append(errno.errorcode[exc.errno or 0])
        try:
            await ctx.session.set("TEAM", "me")
        except OSError as exc:
            self.refused.append(errno.errorcode[exc.errno or 0])
        return None


@pytest.mark.asyncio
async def test_a_method_reads_the_session_and_its_files_and_writes_nothing():
    reader = ReadsAround()
    recorder = OpRecorder()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[reader, recorder],
    )
    try:
        await ws.vfs.write("/data/owner.txt", b"core\n")
        await ws.shell("cd /data; export TEAM=core")
        recorder.asked.clear()
        assert (await ws.shell("echo hi")).stdout == b"hi\n"
        assert reader.seen == [("/data", "core", b"core\n", True)]
        assert reader.refused == ["EROFS", "EACCES"]
        # The method's own read is judged by the rules alone: no user
        # pre_vfs runs again for it.
        assert recorder.asked == []
        assert await ws.vfs.read("/data/owner.txt") == b"core\n"
        assert (await ws.shell("echo $TEAM")).stdout == b"core\n"
        # explain walks the `cd` on a copy, and the method reads that copy.
        await ws.explain("cd /; echo hi")
        assert reader.seen[-1][0] == "/"
    finally:
        await ws.close()


class SeesCaller(Policy):
    def __init__(self) -> None:
        self.seen: list[tuple[str, str, str]] = []

    def _note(self, method: str, ctx) -> None:
        caller = ctx.caller
        assert caller is not None and caller.session is not None
        self.seen.append(
            (method, caller.session.session_id, caller.session.cwd)
        )

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if ctx.command == "cat":
            self._note("pre_command", ctx)
        return None

    async def pre_vfs(self, ctx) -> Action | None:
        if ctx.path.virtual == "/data/owner.txt":
            self._note("pre_vfs", ctx)
        return None


# A program that denies with what its caller says: the same session id
# and working directory a coded policy reads off ``ctx.caller``.
CALLER = """
def pre_command(ctx):
    caller = ctx['caller']['session']
    if ctx['command'] == 'cat':
        return {
            'kind': 'deny',
            'reason': caller['session_id'] + ' in ' + caller['cwd'],
        }
"""


@pytest.mark.asyncio
async def test_a_method_sees_who_makes_the_call():
    seer = SeesCaller()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[seer])
    try:
        await ws.vfs.write("/data/owner.txt", b"core\n")
        seer.seen.clear()
        ws.create_session("agent")
        await ws.shell("cd /data", session_id="agent")
        await ws.shell("cat /data/owner.txt", session_id="agent")
        await Session(ws, "agent").vfs.read("/data/owner.txt")
        assert seer.seen == [
            ("pre_command", "agent", "/data"),
            ("pre_vfs", "agent", "/data"),
            ("pre_vfs", "agent", "/data"),
            ("pre_vfs", "agent", "/data"),
        ]
        await ws.explain("cat /data/owner.txt", session_id="agent")
        assert seer.seen[-1] == ("pre_command", "agent", "/data")
    finally:
        await ws.close()


class TouchesCaller(Policy):
    def __init__(self) -> None:
        self.refused: list[str] = []
        self.fields: set[str] = set()

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if ctx.command == "cat":
            caller = ctx.caller
            assert caller is not None and caller.session is not None
            try:
                caller.session.cwd = "/"
            except FrozenInstanceError:
                self.refused.append("cwd")
            self.fields = {f.name for f in fields(caller)}
        return None


@pytest.mark.asyncio
async def test_a_method_cannot_change_the_session_through_its_caller():
    toucher = TouchesCaller()
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[toucher]
    )
    try:
        await ws.vfs.write("/data/owner.txt", b"core\n")
        ws.create_session("agent")
        await ws.shell("cd /data", session_id="agent")
        await ws.shell("cat /data/owner.txt", session_id="agent")
        assert toucher.refused == ["cwd"]
        assert toucher.fields == {"session", "account"}
        assert (await ws.shell("pwd", session_id="agent")).stdout == (
            b"/data\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_program_sees_who_makes_the_call_as_a_coded_policy_does():
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=_scripted({"pre_command": CALLER}),
    )
    try:
        await ws.vfs.write("/data/owner.txt", b"core\n")
        ws.create_session("s", profile="release")
        await ws.shell("cd /data", session_id="s")
        denied = await ws.shell("cat owner.txt", session_id="s")
        assert denied.exit_code == 126
        assert denied.decision is not None
        assert denied.decision.reason == "s in /data"
    finally:
        await ws.close()


class SeeLine(Policy):
    def __init__(self) -> None:
        self.seen: list[ExecuteResultContext] = []

    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        self.seen.append(ctx)
        return None


def _leaves(node: dict) -> list[tuple[str, int]]:
    children = node.get("children", [])
    if not children:
        return [(node.get("command", ""), node["exit_code"])]
    return [leaf for child in children for leaf in _leaves(child)]


def _records(node: dict) -> list[str]:
    mine = [r["path"] for r in node.get("records", [])]
    return mine + [p for c in node.get("children", []) for p in _records(c)]


@pytest.mark.asyncio
async def test_post_execute_sees_the_line_its_output_and_each_result():
    # A function hands back its last command's node, and grep's status
    # settles as its output drains: each node keeps its read and status.
    spy = SeeLine()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[spy])
    try:
        await ws.shell("cd /data; echo hi | cat; false")
        ctx = spy.seen[-1]
        assert ctx.line == "cd /data; echo hi | cat; false"
        assert [c.command for c in ctx.commands] == [
            "cd",
            "echo",
            "cat",
            "false",
        ]
        assert ctx.output == b"hi\n"
        assert ctx.exit_code == 1
        assert ctx.session is not None and ctx.session.cwd() == "/data"
        assert [name.split()[0] for name, _ in _leaves(ctx.results)] == [
            "cd",
            "echo",
            "cat",
            "false",
        ]
        assert _leaves(ctx.results)[-1][1] == 1
        await ws.shell("echo hit > /data/x")
        await ws.shell("f() { cat /data/x; }; f")
        assert "/data/x" in _records(spy.seen[-1].results)
        await ws.shell("grep hit /data/x; true")
        grep, _ = spy.seen[-1].results["children"]
        assert grep["exit_code"] == 0
        assert [r["path"] for r in grep["records"]] == ["/data/x"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_post_execute_sees_the_stderr_bc_writes_as_its_output_drains():
    # bc reports a runtime error and goes on, so the line exits 0 and
    # only bc's node says the division failed.
    spy = SeeLine()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[spy])
    try:
        run = await ws.shell("printf '1/0\\n2\\n' | bc")
        assert run.stdout == b"2\n"
        assert run.exit_code == 0
        _, bc = spy.seen[-1].results["children"]
        assert bc["command"] == "bc"
        assert bc["exit_code"] == 0
        assert bc["stderr"] == (
            "Runtime error (func=(main), adr=3): Divide by zero\n"
        )
    finally:
        await ws.close()


class SeeRoute(Policy):
    def __init__(self) -> None:
        self.seen: list[list[tuple[str, str, str | None]]] = []

    async def pre_execute(self, ctx: RouteContext) -> Action | None:
        self.seen.append(
            [
                (
                    c.command,
                    c.cwd,
                    c.session.cwd() if c.session is not None else None,
                )
                for c in ctx.commands
            ]
        )
        return None


@pytest.mark.asyncio
async def test_pre_execute_shows_a_nested_command_in_the_session_it_runs_in():
    # eval's line runs after its own cd: the command in it stands in
    # /data, while eval itself stands where the line was typed.
    spy = SeeRoute()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[spy])
    try:
        await ws.shell("eval 'cd /data; cat x'")
        assert spy.seen[-1] == [
            ("eval", "/", "/"),
            ("cd", "/", "/"),
            ("cat", "/data", "/data"),
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_route_policy_reads_the_session_as_data():
    seen: list[dict] = []

    def route(ctx: RouteContext) -> None:
        seen.append(script_context(ctx))
        return None

    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, route_policy=route
    )
    try:
        await ws.shell("cd /data; export TEAM=core")
        await ws.shell("echo hi")
        assert seen[-1]["cwd"] == "/data"
        assert seen[-1]["env"]["TEAM"] == "core"
        assert "/data" in seen[-1]["mounts"]
    finally:
        await ws.close()


class SeePrefix(Policy):
    def __init__(self, name: str = "GPU") -> None:
        self.name = name
        self.routed: list[tuple[str, str | None]] = []
        self.commanded: list[tuple[str, str | None]] = []

    async def pre_execute(self, ctx: RouteContext) -> Action | None:
        self.routed.extend(
            (c.command, c.session.get(self.name) if c.session else None)
            for c in ctx.commands
        )
        return None

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        assert ctx.session is not None
        self.commanded.append((ctx.command, ctx.session.get(self.name)))
        return None


@pytest.mark.asyncio
async def test_pre_execute_reads_a_commands_own_prefix_as_pre_command_will():
    # GPU=1 is the environment of echo alone: cat beside it and the
    # line's session never hold it.
    spy = SeePrefix()
    seen: list[dict] = []

    def route(ctx: RouteContext) -> None:
        seen.append(script_context(ctx))
        return None

    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[spy],
        route_policy=route,
    )
    try:
        await ws.shell("GPU=1 MODEL='a b' echo hi | cat")
        assert spy.routed == [("echo", "1"), ("cat", None)]
        assert sorted(spy.commanded) == sorted(spy.routed)
        echo, cat = seen[-1]["commands"]
        assert (echo["env"]["GPU"], echo["env"]["MODEL"]) == ("1", "a b")
        assert "GPU" not in cat["env"]
        assert "GPU" not in seen[-1]["env"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_env_s_command_is_read_in_the_environment_env_gives_it():
    spy = SeePrefix()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[spy])
    try:
        await ws.shell(
            "GPU=1 env -u GPU echo a; env GPU=2 echo b; GPU=3 env -i echo c"
        )
        assert spy.routed == [
            ("env", "1"),
            ("echo", None),
            ("env", None),
            ("echo", "2"),
            ("env", "3"),
            ("echo", None),
        ]
        assert sorted(spy.commanded, key=str) == sorted(spy.routed, key=str)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_env_i_brings_no_startup_variable_back():
    spy = SeePrefix("PWD")
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[spy])
    try:
        await ws.shell("env -i echo c")
        assert spy.routed == [("env", "/"), ("echo", None)]
        assert sorted(spy.commanded, key=str) == sorted(spy.routed, key=str)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_nested_shell_s_line_is_read_in_a_new_shell():
    pwd, gpu = SeePrefix("PWD"), SeePrefix()
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[pwd, gpu]
    )
    try:
        await ws.shell("env -i bash -c 'echo a'")
        assert pwd.routed == [("env", "/"), ("bash", None), ("echo", "/")]
        await ws.shell("GPU=1")
        await ws.shell("bash -c 'echo b'")
        assert gpu.routed[-2:] == [("bash", "1"), ("echo", None)]
        for spy in (pwd, gpu):
            assert sorted(spy.commanded, key=str) == sorted(
                spy.routed, key=str
            )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_prefix_leaves_a_readonly_name_and_the_next_command_alone():
    spy = SeePrefix()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[spy])
    try:
        await ws.shell("readonly GPU=0")
        await ws.shell("GPU=1 cd /data; echo $GPU")
        assert spy.routed[-2:] == [("cd", "0"), ("echo", "0")]
        assert spy.commanded[-2:] == spy.routed[-2:]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_program_calls_the_workspaces_policy_functions(
    monkeypatch,
):
    monkeypatch.setenv("POLICY_DIRECTORY_TOKEN", "t0k")
    seen: list[tuple[str, str]] = []

    async def directory(command, token):
        seen.append((command, token))
        return command == "rm"

    source = """
import os

async def pre_command(ctx):
    if await directory(ctx["command"], os.environ["TOKEN"]):
        return {"kind": "deny", "reason": os.environ["WHY"]}
"""
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "release": {
                "policy": {
                    "pre_command": [
                        {
                            "script": ScriptSource(source),
                            "runtime": "monty",
                            "env": {
                                "WHY": "directory says no",
                                "TOKEN": {
                                    "from": "env",
                                    "key": "POLICY_DIRECTORY_TOKEN",
                                },
                            },
                        }
                    ]
                }
            }
        },
        policy_functions={"directory": directory},
    )
    try:
        ws.create_session("s", profile="release")
        assert (await ws.shell("echo hi", session_id="s")).exit_code == 0
        refused = await ws.shell("rm /data/x", session_id="s")
        assert refused.decision is not None
        assert refused.decision.reason == "directory says no"
        assert seen == [("echo", "t0k"), ("rm", "t0k")]
    finally:
        await ws.close()


async def _directory(command):
    return command == "rm"


@pytest.mark.asyncio
async def test_a_copy_and_a_restore_keep_the_policy_functions(tmp_path):
    source = """
async def pre_command(ctx):
    if await directory(ctx["command"]):
        return {"kind": "deny", "reason": "directory says no"}
"""
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "release": {
                "policy": {
                    "pre_command": [
                        {"script": ScriptSource(source), "runtime": "monty"}
                    ]
                }
            }
        },
        policy_functions={"directory": _directory},
    )
    ws.create_session("s", profile="release")
    tar = tmp_path / "ws.tar"
    await ws.snapshot(tar)
    copied = await ws.copy()
    restored = await Workspace.load(
        tar, policy_functions={"directory": _directory}
    )
    try:
        for each in (copied, restored):
            refused = await each.shell("rm /data/x", session_id="s")
            assert refused.decision is not None
            assert refused.decision.reason == "directory says no"
    finally:
        for each in (ws, copied, restored):
            await each.close()


class PickLines(Policy):
    def __init__(self, *indices: int) -> None:
        self.indices = indices
        self.seen: list[bytes] = []

    async def post_execute(self, ctx: ExecuteResultContext) -> None:
        assert ctx.session is not None and ctx.vfs is not None
        if ctx.select_lines:
            ctx.select_lines(self.pick)

    async def pick(self, output: bytes) -> tuple[int, ...]:
        self.seen.append(output)
        return self.indices


@pytest.mark.asyncio
async def test_terminal_selection_runs_after_caps_and_composes() -> None:
    first, last = PickLines(1, 0), PickLines(0)
    ws = Workspace({"/data": RAMVFS()}, policies=[first, CapLines(), last])
    try:
        result = await ws.shell("seq 3", record=False)
        assert first.seen == [b"1\n2\n"]
        assert last.seen == [b"2\n1\n"]
        assert await result.stdout_str() == "2\n"
        assert "output truncated" in await result.stderr_str()
        assert result.exit_code == 0
        assert ws.policies.remove(first) and ws.policies.remove(last)
        assert await (await ws.shell("seq 3")).stdout_str() == "1\n2\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_selector_skips_stdout_shared_with_a_background_job() -> None:
    policy = PickLines(1)
    ws = Workspace({"/data": RAMVFS()}, policies=[policy, CapLines()])
    try:
        jobs = ws.get_session(ws.default_session_id).tty.jobs
        await jobs.emit(Channel.STDOUT, b"job\n")
        mixed = await ws.shell("seq 2")
        assert await mixed.stdout_str() == "job\n1\n"
        assert "output truncated" in await mixed.stderr_str()
        assert not policy.seen

        await jobs.emit(Channel.STDERR, b"warning\n")
        own = await ws.shell("seq 2")
        assert await own.stdout_str() == "2\n"
        assert await own.stderr_str() == "warning\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_selector_alone_filters_cross_mount_search_and_stream() -> None:
    class LastMatch(Policy):
        async def post_execute(self, ctx: ExecuteResultContext) -> None:
            if ctx.select_lines and ctx.producer.command in {"rg", "grep"}:
                ctx.select_lines(lambda out: [out.count(b"\n") - 1])

    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/a/one", b"match\n")
        await ws.vfs.write("/b/two", b"match\n")
        for command in ("rg -l match /a /b", "grep -rl match /a /b"):
            native = await (await ws.shell(command)).materialize_stdout()
            assert len(native.splitlines()) == 2
            policy = LastMatch()
            ws.policies.add(policy)
            assert ws.policies.wants("post_execute")
            async with await ws.shell(command, stream=True) as execution:
                data = b"".join(
                    [event.data async for event in execution.events]
                )
                result = await execution.wait()
            assert data == native.splitlines(keepends=True)[-1]
            assert result.exit_code == 0
            assert ws.policies.remove(policy)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_selector_does_not_change_shell_data_flow() -> None:
    policy = PickLines(1)
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.WRITE, policies=[policy]
    )
    try:
        for line, expected in [
            ("seq 3 | head -2", b"1\n2\n"),
            ("seq 3 | cat", b"1\n2\n3\n"),
            ("seq 2; seq 1", b"1\n2\n1\n"),
            ('echo "$(seq 2)"', b"1\n2\n"),
            ("cmd=seq", b""),
            ('echo "$($cmd 2)"', b"1\n2\n"),
            ("seq 2 2>&1", b"1\n2\n"),
            (r"cat <<< $'a\nb'", b"a\nb\n"),
            ('seq 2 2> "/data/$cmd"', b"1\n2\n"),
            ("seq 3 > /data/out", b""),
            ("cat < /data/out", b"1\n2\n3\n"),
            ("seq 3 2> /data/err", b"1\n2\n3\n"),
            ("printf xyz", b"xyz"),
            ("printf 'a\\0b\\n'", b"a\0b\n"),
        ]:
            result = await ws.shell(line)
            assert result.exit_code == 0
            assert await result.materialize_stdout() == expected
        assert await ws.vfs.read("/data/out", raw=True) == b"1\n2\n3\n"
        assert not policy.seen
        for line in ("LC_ALL=C seq 2", "'se'q 2", r"\seq 2"):
            assert await (await ws.shell(line)).stdout_str() == "2\n"
        literal = await ws.shell(r"printf '%s\n' first '$(seq 2) 2>&1'")
        assert await literal.stdout_str() == "$(seq 2) 2>&1\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("gate", [Boom(), CapBytesHard()])
async def test_selector_never_receives_a_refused_result(gate: Policy) -> None:
    policy = PickLines(0)
    ws = Workspace({"/data": RAMVFS()}, policies=[policy, gate])
    try:
        result = await ws.shell("seq 4")
        assert result.exit_code != 0 and not policy.seen
        assert await result.materialize_stdout() == b""
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("order", [(-1,), (3,), (0, 0), (True,)])
async def test_invalid_line_selection_fails_closed(
    order: tuple[int, ...],
) -> None:
    ws = Workspace({"/data": RAMVFS()}, policies=[PickLines(*order)])
    try:
        result = await ws.shell("seq 3")
        assert result.exit_code == 126
        assert await result.materialize_stdout() == b""
        assert result.decision and result.decision.kind == "failed"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_selector_failure_does_not_log_exception_text(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class Broken(PickLines):
        async def pick(self, output: bytes) -> tuple[int, ...]:
            raise RuntimeError("private")

    ws = Workspace({"/data": RAMVFS()}, policies=[Broken()])
    try:
        result = await ws.shell("echo secret")
        assert result.exit_code == 126
        assert await result.materialize_stdout() == b""
        assert result.decision and result.decision.kind == "failed"
        assert [(r.name, r.levelno) for r in caplog.records] == [
            ("mirage.policy.policies", logging.ERROR)
        ]
        assert "private" not in caplog.text
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_empty_selection_suppresses_only_stdout() -> None:
    policy = PickLines()
    ws = Workspace({"/data": RAMVFS()}, policies=[policy, CapLines()])
    try:
        result = await ws.shell("seq 3")
        assert result.exit_code == 0
        assert await result.materialize_stdout() == b""
        assert "output truncated" in await result.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_line_selection_obeys_session_scope_even_with_other_post_hooks() -> (
    None
):
    class Scoped(PickLines, SessionScopedMixin):
        async def wants_for(self, method: str, session_id: str) -> bool:
            return method == "post_execute" and session_id == "agent"

    selector = Scoped(1)
    ws = Workspace({"/data": RAMVFS()}, policies=[selector])
    try:
        ws.create_session("agent")
        assert ws.policies.wants("post_execute")
        assert await ws.policies.wants_for("post_execute", "agent")
        assert not await ws.policies.wants_for(
            "post_execute", ws.default_session_id
        )
        assert (
            await (await ws.shell("seq 3", session_id="agent")).stdout_str()
            == "2\n"
        )
        ws.policies.add(CapLines())
        assert await (await ws.shell("seq 3")).stdout_str() == "1\n2\n"
        assert selector.seen == [b"1\n2\n3\n"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_selection_uses_only_lf_and_never_enters_script_context() -> (
    None
):
    class Select(Policy):
        async def post_execute(self, ctx: ExecuteResultContext) -> None:
            assert "select_lines" not in script_context(ctx)
            if ctx.select_lines:
                ctx.select_lines(lambda _: None)
                ctx.select_lines(lambda _: [1, 0])

    ws = Workspace({"/data": RAMVFS()}, policies=[Select()])
    try:
        result = await ws.shell(r"printf 'a\r\nb\vc\n'")
        assert await result.materialize_stdout() == b"b\vc\na\r\n"
    finally:
        await ws.close()
