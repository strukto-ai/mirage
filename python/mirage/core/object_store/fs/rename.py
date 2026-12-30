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

from mirage.cache.context import (
    condition_version,
    drop_cached,
    known_versions,
    move_condition,
    settle_after,
    stale,
)
from mirage.core.object_store.driver import holds_child, keep_walk
from mirage.core.object_store.errors import ConditionLostError
from mirage.core.object_store.types import (
    A,
    C,
    ExistsFn,
    ObjectStoreDriver,
    PairFn,
)
from mirage.errors.fs import enoent, enotempty, strerror_of
from mirage.observe.context import lift_lost, lost_count, record, start_op
from mirage.types import PathSpec
from mirage.utils import key_prefix as kp


def make_rename(
    driver: ObjectStoreDriver[A, C], exists: ExistsFn[A]
) -> PairFn[A]:
    """Build file-or-prefix relocation over one driver.

    A single object moves with the driver's native file move. A
    directory owns no object of its own, so it moves as a prefix walk; a
    source that is neither is ENOENT rather than the raw store error.

    Args:
        driver (ObjectStoreDriver): the store's native surface; must
            carry a native move — a store without one leaves rename
            unwired, which the dispatcher surfaces as ENOTSUP.
        exists (ExistsFn): the backend's existence probe, for the
            same-key guard.
    """
    move_file = driver.move_file
    move_prefix = driver.move_prefix
    if move_file is None or move_prefix is None:
        raise ValueError(
            f"{driver.vfs} driver has no native move; leave rename "
            "unwired instead of building it"
        )

    async def rename(
        client: A, src_spec: PathSpec, dst_spec: PathSpec
    ) -> None:
        src = src_spec.mount_path
        dst = dst_spec.mount_path
        kpfx = driver.key_prefix_of(client)
        src_key = kp.apply(kpfx, src)
        if src_key == kp.apply(kpfx, dst):
            # POSIX rename(2): the same existing file succeeds and
            # performs no other action. Reaching the move below would
            # instead delete the object on any store that accepts the
            # self-copy, and error on the ones that reject it (#150).
            if not await exists(client, src_spec):
                raise enoent(src_spec)
            return
        timer = start_op()
        # Which of the two paths ran, because only the prefix walk moves
        # a subtree and capture retracts on the op name. A raise from
        # move_file leaves this "rename": the walk never ran, so nothing
        # under the prefix can have moved.
        op = "rename"
        # Whether the source still held a child once the walk was done.
        left = False
        # A move is a copy then a delete, so both carry a condition.
        cond, source = await move_condition(src_spec, dst_spec)

        async def move(conn: C) -> bool:
            nonlocal op, left
            src_pfx = kp.apply_dir(kpfx, src)
            if cond is not None:
                move_file_if = driver.move_file_if
                move_prefix_if = driver.move_prefix_if
                assert move_file_if is not None and move_prefix_if is not None
                if await move_file_if(
                    conn, src_key, kp.apply(kpfx, dst), cond, source
                ):
                    return True
                op = "rename_prefix"
                moved = await move_prefix_if(
                    conn,
                    src_pfx,
                    kp.apply_dir(kpfx, dst),
                    known_versions(src_spec, kpfx),
                    known_versions(dst_spec, kpfx),
                )
            else:
                try:
                    if await move_file(conn, src_key, kp.apply(kpfx, dst)):
                        return True
                except FileNotFoundError as exc:
                    raise enoent(src_spec) from exc
                # A directory owns no object of its own, so a clean False
                # here is the ordinary way into the prefix walk, not an
                # answer about it.
                op = "rename_prefix"
                moved = await move_prefix(
                    conn, src_pfx, kp.apply_dir(kpfx, dst)
                )
            # The walk lists once, so a key written under the source after
            # its page was read stayed behind: the move copied and removed
            # what it listed, and the source is not empty.
            left = moved and await holds_child(driver, conn, src_pfx)
            return moved

        async def settle(moved: bool | None) -> None:
            # None when the store raised: move_prefix is a paginated walk
            # that can fail having already moved keys, so only a clean
            # False, where nothing moved at all, is skipped.
            if moved is False:
                return
            # Two records for one op, because a move invalidates the
            # token of both paths: src's object left, dst's was replaced
            # by it. Order is free -- both are pure retractions and
            # deletions commute -- but it stops being free if either
            # carries a token.
            record(op, src_spec.virtual, driver.vfs, 0, timer)
            record(op, dst_spec.virtual, driver.vfs, 0, timer)

        def named(
            key: str, exc: ConditionLostError
        ) -> tuple[PathSpec, str | None]:
            # The path the refusal names and the version its write sent.
            if key == kp.apply(kpfx, dst):
                return dst_spec, condition_version(cond)
            sent = exc.versions.get(key, source if key == src_key else None)
            spec = (
                src_spec
                if key == src_key
                else kp.key_path(src_spec, kpfx, key)
            )
            return spec, sent if isinstance(sent, str) else None

        upto = lost_count()
        async with driver.connect(client) as conn:
            try:
                moved = await settle_after(move(conn), settle)
            except ConditionLostError as exc:
                lost, sent = named(await keep_walk(src_spec, kpfx, exc), exc)
                # The untouched end of a refused move keeps its version.
                if exc.landed:
                    await drop_cached(dst_spec)
                elif lost is dst_spec:
                    if source:
                        await drop_cached(src_spec, source)
                elif cond is not None and condition_version(cond):
                    await drop_cached(dst_spec, condition_version(cond))
                refusal = await stale(lost, landed=exc.landed, version=sent)
                refusal.recovered = exc.recovered
                refusal.recovery_error = (
                    strerror_of(exc.recovery_error)
                    if exc.recovery_error is not None
                    else None
                )
                refusal.recovery_reason = exc.recovery_reason
                raise refusal from exc
        if not moved:
            raise enoent(src_spec.virtual)
        lift_lost(src_spec, upto, subtree=op != "rename")
        lift_lost(dst_spec, upto, subtree=op != "rename")
        if left:
            raise enotempty(src_spec)

    return rename
