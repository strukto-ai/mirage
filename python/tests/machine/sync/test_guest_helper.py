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
import dataclasses
import json
import tempfile
from pathlib import Path

import pytest
import pytest_asyncio

from mirage.accessor.sql import SqlAccessor
from mirage.commands.config import Context
from mirage.core.sql.fs.read import read
from mirage.core.sql.fs.readdir import read_tree
from mirage.core.sql.fs.write import write
from mirage.core.sql.sync import (
    HostPatch,
    Publication,
    Replica,
    SealRecord,
    SqlSync,
    SyncReceipt,
)
from mirage.machine.sync.guest_helper import GuestHelper
from mirage.machine.sync.transport import (
    MachineGuestTransport,
    install_guest,
    locate_guest,
)
from mirage.machine.sync.types import (
    GuestInstall,
    ScratchPolicy,
    SyncExecRequest,
    SyncFrame,
    SyncLaunch,
)
from mirage.runtime.types import RunResult
from mirage.types import PathSpec
from mirage.vfs.sql.driver import SqliteDriver
from tests.fixtures.local_machine import GUEST_FUSE, LocalMachine, idle_cgroup

ROOT = "work"
INCARNATION = "b" * 32
SCRATCH = ScratchPolicy(exclude=(), include=())

pytestmark = pytest.mark.skipif(
    not Path(GUEST_FUSE).exists(), reason="no mirage-fuse build"
)


@dataclasses.dataclass
class Ran:
    """What one supervised run printed and reported."""

    result: RunResult
    frame: SyncFrame
    stdout: str
    stderr: str
    publication: Publication | None

    def receipt(self) -> SyncReceipt:
        assert self.publication is not None
        assert self.publication.receipt is not None, self.publication
        return self.publication.receipt


class Host:
    """The host side of one synced root, driven by hand: what the command
    queue will do, in the order it does it."""

    replica = Replica("localbox:local", "local", INCARNATION)

    def __init__(
        self,
        sync: SqlSync,
        helper: GuestHelper,
        machine: LocalMachine,
        install: GuestInstall,
        path: str,
        root: str,
    ) -> None:
        self.sync = sync
        self.helper = helper
        self.machine = machine
        self.install = install
        self.path = path
        self.root = root

    async def hydrate(self) -> None:
        hydrate = await self.sync.hydrate_archive(self.replica)
        archive = await self.helper.upload(hydrate.archive)
        await self.helper.hydrate(
            root=self.root,
            path=self.path,
            incarnation=INCARNATION,
            revision=hydrate.target,
            archive=archive,
        )
        await self.sync.hydrated(self.replica, hydrate.target)

    async def armed(self, run: str) -> SyncExecRequest:
        """The request run ``run`` goes out with, armed at the lease's
        head."""
        pending = await self.sync.host_patch(self.replica)
        uploaded = (
            None
            if pending is None
            else await self.helper.upload(pending.archive)
        )
        patch = None
        if pending is not None and uploaded is not None:
            patch = HostPatch(
                pending.base or 0, pending.target, uploaded.sha256
            )
        state = await self.sync.arm(self.replica, run, patch)
        receipt = state.last_receipt
        return SyncExecRequest(
            root=self.root,
            incarnation=INCARNATION,
            run=run,
            generation=state.generation,
            epoch=state.epoch,
            head=state.head_rev,
            scratch=SCRATCH,
            discard=None
            if state.discard is None
            else (state.discard.attempt, state.discard.sha256),
            ack=None
            if state.discard is not None or receipt is None
            else (receipt.attempt, receipt.sha256, receipt.revision),
            patch=None
            if patch is None or uploaded is None
            else (patch.base, uploaded),
        )

    async def run(
        self,
        run: str,
        line: str,
        request: SyncExecRequest | None = None,
        sync: SqlSync | None = None,
    ) -> Ran:
        """Run ``line`` as run ``run`` with ``request``, and publish its
        seal."""
        asked = request or await self.armed(run)
        out: list[bytes] = []
        err: list[bytes] = []

        async def to_out(data: bytes) -> None:
            out.append(data)

        async def to_err(data: bytes) -> None:
            err.append(data)

        ctx = Context(cwd=PathSpec.from_str_path(self.path))
        synced = await self.machine.run_synced(
            ("/bin/sh", "-c", line),
            ctx,
            None,
            to_out,
            to_err,
            SyncLaunch(self.install, asked, 30.0, asyncio.Event()),
        )
        if synced.frame is None:
            raise RuntimeError("no sync frame")
        frame = synced.frame
        publication = None
        if frame.sealed is not None:
            seal = SealRecord(
                run,
                asked.epoch,
                asked.head,
                frame.sealed.archive.sha256,
                frame.sealed.exit,
                frame.sealed.proof,
                frame.sealed.image,
            )
            archive = frame.archive
            if archive is None:
                archive = b"".join(
                    [
                        part
                        async for part in self.helper.download(
                            frame.sealed.archive
                        )
                    ]
                )
            publication = await (sync or self.sync).publish(seal, archive)
        return Ran(
            synced.result,
            frame,
            b"".join(out).decode(),
            b"".join(err).decode(),
            publication,
        )

    async def listing(self) -> list[str]:
        return sorted(
            (await read_tree(self.sync.accessor, PathSpec.from_str_path("/")))
            or {}
        )


@pytest_asyncio.fixture
async def host():
    # The guest refuses a replica whose path crosses a link, as macOS's
    # temp folder does.
    base = Path(tempfile.mkdtemp(prefix="mirage-sync-host-")).resolve()
    cgroup = idle_cgroup(base)
    machine = LocalMachine(str(base / "home"))
    install = GuestInstall(
        GUEST_FUSE, str(base / "guest"), str(cgroup), str(cgroup)
    )
    driver = SqliteDriver(str(base / "db.sqlite"), owner=True)
    sync = SqlSync(SqlAccessor(driver), driver)
    await sync.activate(
        ROOT, "command", json.dumps({"exclude": [], "include": []})
    )
    made = Host(
        sync,
        GuestHelper(MachineGuestTransport(machine, install)),
        machine,
        install,
        str(base / "replica"),
        ROOT,
    )
    await made.hydrate()
    yield made
    driver.close()
    for path in sorted(base.rglob("*"), reverse=True):
        if path.is_dir() and not path.is_symlink():
            path.rmdir()
        else:
            path.unlink()
    base.rmdir()


@pytest.mark.asyncio
async def test_publishes_what_the_program_changed_and_keeps_the_frame_off_its_stderr(
    host,
):
    ran = await host.run(
        "r1",
        "mkdir -p src && printf alpha > src/a.txt && echo hi && echo warn >&2",
    )
    assert (ran.result.exit_code, ran.stdout, ran.stderr) == (
        0,
        "hi\n",
        "warn\n",
    )
    assert ran.frame.started and ran.frame.archive is not None
    assert ran.receipt().revision == 1
    assert await host.listing() == ["src", "src/a.txt"]
    assert (
        await read(host.sync.accessor, PathSpec.from_str_path("/src/a.txt"))
        == b"alpha"
    )
    again = await host.run("r2", "cat src/a.txt")
    assert (again.stdout, again.receipt().outcome) == ("alpha", "noop")
    assert (await host.sync.state()).head_rev == 1


@pytest.mark.asyncio
async def test_applies_host_writes_on_the_replica_before_the_program_runs(
    host,
):
    await host.run("r1", "printf one > a")
    await host.sync.mark_host_write()
    await write(
        host.sync.accessor,
        PathSpec.from_str_path("/notes.txt"),
        b"from the host",
    )
    ran = await host.run("r2", "cat notes.txt && printf two > a")
    assert ran.stdout == "from the host"
    assert ran.receipt().outcome == "published"
    assert (
        await read(host.sync.accessor, PathSpec.from_str_path("/a")) == b"two"
    )
    assert (Path(host.path) / "notes.txt").read_text() == "from the host"


@pytest.mark.asyncio
async def test_fetches_a_capture_past_the_inline_cap_by_its_transfer_parts(
    host,
):
    ran = await host.run("r1", "head -c 5000000 /dev/zero > big")
    assert ran.frame.archive is None
    assert ran.frame.sealed is not None and ran.frame.sealed.archive.parts == 2
    assert ran.receipt().revision == 1
    assert (
        len(await read(host.sync.accessor, PathSpec.from_str_path("/big")))
        == 5_000_000
    )


@pytest.mark.asyncio
async def test_discards_a_refused_capture_on_the_next_run(host):
    small = SqlSync(host.sync.accessor, host.sync.driver, 4)
    refused = await host.run("r1", "printf 0123456789 > big", sync=small)
    assert refused.publication == Publication("refused", code="quota")
    ran = await host.run("r2", "rm big && printf ok > small")
    assert ran.frame.started
    assert ran.receipt().revision == 1
    assert await host.listing() == ["small"]


@pytest.mark.asyncio
async def test_settles_seals_and_captures_between_runs_over_the_control_channel(
    host,
):
    refused = await host.run(
        "r1",
        "printf 0123456789 > big",
        sync=SqlSync(host.sync.accessor, host.sync.driver, 4),
    )
    assert refused.publication is not None
    assert refused.publication.outcome == "refused"
    discard = (await host.sync.state()).discard
    assert discard is not None
    dropped = await host.helper.discard_attempt(
        root=host.root,
        incarnation=INCARNATION,
        attempt=discard.attempt,
        sha256=discard.sha256,
    )
    assert dropped.sealed is None
    (Path(host.path) / "late.txt").write_text("written after the run")
    armed = await host.sync.arm(host.replica, "c1", None)
    await host.helper.close_admission(armed.generation)
    sealed = await host.helper.capture(
        root=host.root,
        incarnation=INCARNATION,
        epoch=armed.epoch,
        attempt="c1",
        base=armed.head_rev,
        scratch=SCRATCH,
    )
    seal = SealRecord(
        "c1",
        armed.epoch,
        armed.head_rev,
        sealed.archive.sha256,
        sealed.exit,
        sealed.proof,
        sealed.image,
    )
    published = await host.sync.publish(
        seal, host.helper.download(sealed.archive)
    )
    receipt = published.receipt
    assert receipt is not None
    acked = await host.helper.ack(
        root=host.root,
        incarnation=INCARNATION,
        attempt=receipt.attempt,
        sha256=receipt.sha256,
        revision=receipt.revision,
    )
    assert acked.cursor == receipt.revision
    assert await host.listing() == ["big", "late.txt"]
    assert (await host.helper.state(host.root)).roots[0].sealed is None


@pytest.mark.asyncio
async def test_names_what_a_root_knows_of_a_run(host):
    assert await host.helper.claim_of(host.root, "r1") is None
    await host.run("r1", "true")
    assert await host.helper.claim_of(host.root, "r1") == "sealed"
    await host.run("r2", "true")
    assert await host.helper.claim_of(host.root, "r1") == "finished"


@pytest.mark.asyncio
async def test_holds_the_run_groups_frozen_until_a_thaw(host):
    cgroup = Path(host.path).parent / "cgroup"
    events = cgroup / "cgroup.events"
    # What the kernel reports once the group stops.
    events.write_text("populated 0\nfrozen 1\n")
    armed = await host.sync.arm(host.replica, "c1", None)
    await host.helper.close_admission(armed.generation)
    await host.helper.freeze()
    assert (cgroup / "cgroup.freeze").read_text().strip() == "1"
    # And once it is released.
    events.write_text("populated 0\nfrozen 0\n")
    await host.helper.thaw()
    assert (cgroup / "cgroup.freeze").read_text().strip() == "0"


@pytest.mark.asyncio
async def test_drops_a_root_s_replica_and_its_folder(host):
    await host.run("r1", "printf x > x")
    await host.helper.drop_root(root=host.root, incarnation=INCARNATION)
    assert (await host.helper.state(host.root)).roots == ()
    assert not Path(host.path).exists()
    await host.helper.drop_root(root=host.root, incarnation=INCARNATION)


@pytest.mark.asyncio
async def test_reports_a_refusal_from_pre_before_the_program_runs(host):
    spent = await host.armed("r1")
    await host.run("r1", "true", spent)
    request = await host.armed("r2")
    ran = await host.run(
        "r2",
        "echo ran",
        dataclasses.replace(request, generation=spent.generation),
    )
    assert (ran.result.exit_code, ran.stdout, ran.frame.started) == (
        126,
        "",
        False,
    )
    assert ran.frame.error is not None and ran.frame.error["code"] == "fence"


@pytest.mark.asyncio
async def test_returns_no_frame_from_a_supervisor_that_could_not_read_its_request(
    host,
):
    request = await host.armed("r1")
    with pytest.raises(RuntimeError, match="no sync frame"):
        await host.run(
            "r1", "echo ran", dataclasses.replace(request, generation=0)
        )


@pytest.mark.asyncio
async def test_adds_no_machine_call_to_a_warm_run_with_nothing_to_apply(host):
    await host.run("r1", "true")
    request = await host.armed("r2")
    execs, lines = host.machine.execs, len(host.machine.lines)
    await host.run("r2", "printf x > x", request)
    assert (host.machine.execs - execs, len(host.machine.lines) - lines) == (
        1,
        0,
    )


@pytest.mark.asyncio
async def test_finds_a_guest_put_in_the_machine_home(host):
    assert await locate_guest(host.machine) is None
    await install_guest(host.machine, Path(GUEST_FUSE).read_bytes())
    home = Path(host.machine.home)
    assert await locate_guest(host.machine) == GuestInstall(
        str(home / ".mirage/bin/mirage-fuse"), str(home / ".mirage/sync")
    )


@pytest.mark.asyncio
async def test_drops_a_transfer_it_uploaded(host):
    transfer = await host.helper.upload(b"part")
    folder = Path(host.install.home) / "transfers" / transfer.id
    assert folder.is_dir()
    await host.helper.drop_transfer(transfer.id)
    assert not folder.exists()
