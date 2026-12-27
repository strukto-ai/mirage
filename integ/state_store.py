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
import sys
from pathlib import Path

_INTEG_DIR = str(Path(__file__).parent)
sys.path[:] = [p for p in sys.path if p not in (_INTEG_DIR, "")]

import asyncio  # noqa: E402
import logging  # noqa: E402
import os  # noqa: E402
import uuid  # noqa: E402

from mirage import MountMode, Workspace  # noqa: E402
from mirage.execution.errors import WorkspaceHeldError  # noqa: E402
from mirage.execution.process.config import ProcessPermissions  # noqa: E402
from mirage.vfs.ram import RAMVFS  # noqa: E402
from mirage.vfs.s3.config import S3Config  # noqa: E402
from mirage.workspace.mount.namespace.store import NamespaceStore  # noqa: E402
from mirage.workspace.session.state import seed_var  # noqa: E402
from mirage.workspace.store.redis import RedisWorkspaceStateStore  # noqa: E402
from mirage.workspace.store.s3 import S3WorkspaceStateStore  # noqa: E402

REDIS_URL = os.environ.get("REDIS_URL", "redis://localhost:6379/0")
STORE_BACKEND = os.environ.get("STORE_BACKEND", "redis")
S3_ENDPOINT = os.environ.get("STORE_S3_ENDPOINT", "http://localhost:9000")
S3_BUCKET = os.environ.get("STORE_S3_BUCKET", "mirage-state")
WORKSPACE_ID = "xstore"
MARKER = "xstore-history-marker"
JOBS_WORKSPACE_ID = "xjobs"
JOBS_SESSION = "s"

logger = logging.getLogger(__name__)


def make_state_store(prefix: str) -> RedisWorkspaceStateStore:
    """The store under test: redis for every plane, or (STORE_BACKEND=s3)
    the sessions+meta group riding S3 as the workspace group override."""
    if STORE_BACKEND == "s3":
        s3 = S3WorkspaceStateStore(
            S3Config(
                bucket=S3_BUCKET,
                region="us-east-1",
                endpoint_url=S3_ENDPOINT,
                aws_access_key_id=os.environ.get("AWS_ACCESS_KEY_ID", "minio"),
                aws_secret_access_key=os.environ.get(
                    "AWS_SECRET_ACCESS_KEY", "minio123"
                ),
                path_style=True,
                key_prefix=prefix,
            )
        )
        return RedisWorkspaceStateStore(
            url=REDIS_URL, key_prefix=prefix, sessions=s3
        )
    return RedisWorkspaceStateStore(url=REDIS_URL, key_prefix=prefix)


fail = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global fail
    if ok:
        print(f"  OK   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        fail = 1


def make_workspace(prefix: str) -> tuple[Workspace, RedisWorkspaceStateStore]:
    store = make_state_store(prefix)
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        workspace_id=WORKSPACE_ID,
        store=store,
    )
    return ws, store


async def write(prefix: str) -> None:
    """Populate all four planes: observer (history), namespace (symlink),
    sessions (narrowed grant), and the workspace metadata record."""
    ws, store = make_workspace(prefix)
    result = await ws.shell(f"echo {MARKER}")
    check("py write: marker command", result.exit_code == 0)
    result = await ws.shell("tee /data/f.txt", stdin=b"shared-bytes\n")
    check("py write: seed file", result.exit_code == 0)
    result = await ws.shell("ln -s /data/f.txt /data/l.txt")
    check("py write: symlink", result.exit_code == 0)
    ws.create_session("narrow", mounts={"/data": "read"})
    shared = ws.create_session("shared")
    seed_var(shared, "ORIGIN", "py")
    for sid in (ws.default_session_id, "shared"):
        result = await ws.shell(
            'cloud_fn() { echo "cloud:$1"; }; readonly -f cloud_fn',
            session_id=sid,
        )
        check(f"py write: portable function in {sid}", result.exit_code == 0)
    await ws.flush_sessions()
    check(
        "py write: shared session at generation 1",
        shared.generation == 1,
        f"got {shared.generation}",
    )
    await ws.close()
    await store.close()


async def read(prefix: str) -> None:
    """Attach with only the store config + workspace id and verify every
    plane written by the other language."""
    probe = make_state_store(prefix)
    meta = await probe.load_meta(WORKSPACE_ID)
    check("py read: meta record found", meta is not None)
    check(
        "py read: meta carries a CAS generation",
        meta is not None and int(meta.get("generation", 0)) >= 1,
        f"got {meta!r}",
    )
    pointer = meta.get("default_session_id") if meta is not None else None
    check(
        "py read: default session id is uuid7",
        isinstance(pointer, str) and uuid.UUID(pointer).version == 7,
        f"got {meta!r}",
    )
    await probe.close()

    ws, store = make_workspace(prefix)
    await ws.ensure_sessions_loaded()
    check(
        "py read: adopted writer's default session",
        ws.default_session_id == pointer,
        f"got {ws.default_session_id!r} want {pointer!r}",
    )
    for sid in (ws.default_session_id, "shared"):
        result = await ws.shell("cloud_fn restored", session_id=sid)
        check(
            f"py read: foreign function runs in {sid}",
            result.exit_code == 0
            and await result.stdout_str() == "cloud:restored\n",
        )
        result = await ws.shell("unset -f cloud_fn", session_id=sid)
        check(
            f"py read: function stays readonly in {sid}",
            result.exit_code == 1
            and "readonly function" in await result.stderr_str(),
        )
    result = await ws.shell("history")
    check(
        "py read: history has marker",
        MARKER in result.stdout.decode(errors="replace"),
        f"got {result.stdout!r}",
    )
    result = await ws.shell("readlink /data/l.txt")
    check(
        "py read: symlink target",
        result.stdout.decode().strip() == "/data/f.txt",
        f"got {result.stdout!r}",
    )
    await ws.ensure_sessions_loaded()
    session = ws.get_session("narrow")
    check(
        "py read: session grant narrowed",
        session.mount_modes is not None
        and session.mount_modes.get("/data") == MountMode.READ,
    )
    check(
        "py read: generation survived the wire",
        session.generation >= 1,
        f"got {session.generation}",
    )
    result = await ws.shell("echo blocked > /data/x.txt", session_id="narrow")
    check("py read: narrowed write denied", result.exit_code != 0)

    # CAS against the record the other language wrote: the Lua compare
    # must parse its JSON bytes.
    shared = ws.get_session("shared")
    base = shared.generation
    check(
        "py read: shared session hydrated",
        shared.env.get("ORIGIN") == "ts" and base >= 1,
        f"got env={shared.env!r} generation={base}",
    )
    seed_var(shared, "REPLY", "py")
    await ws.flush_sessions()
    sess_store = store.sessions(WORKSPACE_ID)
    entries = await sess_store.load()
    check(
        "py read: flush CAS-bumped the foreign record",
        entries["shared"]["generation"] == base + 1,
        f"got {entries['shared']!r}",
    )
    stale = dict(entries["shared"])
    check(
        "py read: stale cas_set rejected",
        await sess_store.cas_set("shared", stale, base) is False,
    )
    # A third writer advances the record behind our back; the next
    # flush must adopt its generation and land serialized on top.
    ahead = dict(entries["shared"])
    ahead["generation"] = base + 5
    await sess_store.set("shared", ahead)
    seed_var(shared, "AGAIN", "py")
    await ws.flush_sessions()
    entries = await sess_store.load()
    check(
        "py read: conflict adopted and serialized",
        entries["shared"]["generation"] == base + 6
        and entries["shared"]["env"].get("AGAIN") == "py",
        f"got {entries['shared']!r}",
    )
    await ws.close()
    await store.close()


async def cas_increment(
    sess: NamespaceStore, worker: str, rounds: int
) -> None:
    """Read-modify-CAS this worker's counter, retrying until it lands."""
    for _ in range(rounds):
        for _ in range(500):
            record = (await sess.load()).get(
                "hot",
                {
                    "session_id": "hot",
                    "env": {},
                },
            )
            env = dict(record.get("env", {}))
            env[worker] = str(int(env.get(worker, "0")) + 1)
            expected = int(record.get("generation", 0))
            fields = dict(record)
            fields["env"] = env
            fields["generation"] = expected + 1
            if await sess.cas_set("hot", fields, expected):
                break
        else:
            raise SystemExit(f"{worker}: cas retry budget exhausted")


async def hammer(prefix: str, rounds: int) -> None:
    """Race the other language's hammer process on one shared record.

    Announce with one increment, wait until the peer's counter shows
    up (so both main loops genuinely overlap), then run the rest."""
    store = make_state_store(prefix)
    sess = store.sessions(WORKSPACE_ID)
    await cas_increment(sess, "py", 1)
    for _ in range(300):
        entries = await sess.load()
        if "ts" in entries.get("hot", {}).get("env", {}):
            break
        await asyncio.sleep(0.05)
    else:
        raise SystemExit("py hammer: peer never showed up")
    await cas_increment(sess, "py", rounds - 1)
    print(f"  OK   py hammer: {rounds} increments landed")
    await store.close()


async def cas_verify(prefix: str, rounds: int) -> None:
    """Both hammers done: no increment may be lost."""
    store = make_state_store(prefix)
    sess = store.sessions(WORKSPACE_ID)
    final = (await sess.load())["hot"]
    check(
        "py verify: concurrent hammers lost no updates",
        final["generation"] == 2 * rounds
        and final["env"].get("py") == str(rounds)
        and final["env"].get("ts") == str(rounds),
        f"got {final!r}",
    )
    await store.close()


def make_jobs_workspace(
    prefix: str,
) -> tuple[Workspace, RedisWorkspaceStateStore]:
    store = make_state_store(prefix)
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        workspace_id=JOBS_WORKSPACE_ID,
        session_id=JOBS_SESSION,
        store=store,
    )
    return ws, store


async def until(probe) -> bool:
    """Poll ``probe`` for up to 20 s; whether it ever answered true."""
    for _ in range(400):
        if await probe():
            return True
        await asyncio.sleep(0.05)
    return False


async def lease_own(prefix: str) -> None:
    """Hold the workspace while the other language's peer finds the job it
    runs in the store, is refused a line, and stops the job by its pid;
    then give the workspace up for the peer to run."""
    ws, store = make_jobs_workspace(prefix)
    result = await ws.shell("sleep 30 &", session_id=JOBS_SESSION)
    check("py own: sleep started", result.exit_code == 0)
    job = ws.job_table.get(1, JOBS_SESSION)
    check("py own: the job is listed here", job is not None)
    if job is not None and job.process is not None:
        try:
            async with asyncio.timeout(20):
                await job.process.join()
        except TimeoutError:
            logger.debug("py own: the job outlived 20 s", exc_info=True)
    check(
        "py own: the peer's stop ended the job by TERM",
        job is not None and (job.exit_code, job.signal) == (143, 15),
        f"got {job.exit_code if job else None} {job.signal if job else None}",
    )
    await ws.close()
    await store.close()


async def lease_peer(prefix: str) -> None:
    """Find the job the other language's owner runs through the store, be
    refused a line while the owner holds the workspace, stop the job by
    its pid, and run the workspace once the owner gave it up, numbering
    pids past the owner's."""
    ws, store = make_jobs_workspace(prefix)
    found: list[int] = []

    async def listed() -> bool:
        remote = await ws.job_table.remote_processes()
        found[:] = [
            int(pid)
            for records in remote.values()
            for pid, record in records.items()
            if record.get("command") == "sleep 30"
        ]
        return len(found) == 1

    check("py peer: the owner's job is listed", await until(listed))
    pid = found[0] if found else 0
    refused: WorkspaceHeldError | None = None
    try:
        await ws.shell("true", session_id=JOBS_SESSION)
    except WorkspaceHeldError as exc:
        refused = exc
    check(
        "py peer: a line is refused, naming the owner",
        refused is not None and refused.holder != ws.job_table.daemon,
        repr(refused),
    )
    stopped = await ws.job_table.signal_remote(
        pid, 15, JOBS_SESSION, lambda: ProcessPermissions()
    )
    check("py peer: the stop reached the owner's job", stopped)
    ran: list[str] = []

    async def runs() -> bool:
        try:
            result = await ws.shell(
                "sleep 0 & echo $!; wait", session_id=JOBS_SESSION
            )
        except WorkspaceHeldError:
            return False
        ran.append(await result.stdout_str())
        return True

    check("py peer: the workspace runs here once given up", await until(runs))
    after = int(ran[0].strip() or 0) if ran else 0
    check(
        "py peer: its pids continue past the owner's", after > pid, repr(ran)
    )
    await ws.close()
    await store.close()


async def main() -> None:
    if len(sys.argv) < 3 or not sys.argv[1] or not sys.argv[2]:
        raise SystemExit("expected a role and a store prefix")
    role, prefix = sys.argv[1:3]
    if role == "write":
        await write(prefix)
    elif role == "read":
        await read(prefix)
    elif role in ("hammer", "cas-verify"):
        count = sys.argv[3] if len(sys.argv) > 3 else ""
        rounds = int(count) if count.isascii() and count.isdecimal() else 0
        if not 1 <= rounds <= 2**53 - 1:
            raise SystemExit("expected a positive round count")
        if role == "hammer":
            await hammer(prefix, rounds)
        else:
            await cas_verify(prefix, rounds)
    elif role == "lease-own":
        await lease_own(prefix)
    elif role == "lease-peer":
        await lease_peer(prefix)
    else:
        raise SystemExit(f"unknown role: {role!r}")
    if fail:
        raise SystemExit(1)


if __name__ == "__main__":
    asyncio.run(main())
