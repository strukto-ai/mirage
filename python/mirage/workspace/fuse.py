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
import subprocess
import sys
import tempfile
from collections.abc import Callable
from threading import Thread
from uuid import uuid4

from mirage.bridge.sync import blocking
from mirage.fuse.backend import check_mountpoint, prepare_backend
from mirage.fuse.constants import FSKIT_MOUNT_ROOT
from mirage.fuse.mount import (
    canonical_mountpoint,
    mount_background,
    unmount_with_fusermount,
)
from mirage.machine.program import serve, unserve
from mirage.types import MountBackend
from mirage.workspace.files import WorkspaceFiles
from mirage.workspace.session.session import SessionState

logger = logging.getLogger(__name__)


class FuseManager:
    def __init__(self) -> None:
        self._mountpoint: str | None = None
        # Where the kernel mounts: on Linux the path resolved at mount time,
        # which the unmount looks up in the mount table.
        self._kernel_mountpoint: str | None = None
        self._thread: Thread | None = None
        self._served: list[str] = []
        # True only for tempfile mountpoints Mirage created and may delete.
        self._owns_mountpoint: bool = False

    @property
    def mountpoint(self) -> str | None:
        return self._mountpoint

    def setup(
        self,
        files: WorkspaceFiles,
        prefix: str = "/",
        mountpoint: str | None = None,
        session: SessionState | None = None,
        backend: str | MountBackend = MountBackend.FUSE,
        owner: Callable[[], asyncio.AbstractEventLoop | None] = lambda: None,
    ) -> str:
        """Mount the workspace's files and return the live mountpoint.

        Args:
            files (WorkspaceFiles): ``ws.vfs`` to serve.
            prefix (str): mount root; non-empty scopes the tree.
            mountpoint (str | None): where to mount; None picks a temporary
                directory appropriate for the backend.
            session (SessionState | None): bind ops to this session's grants.
            backend (str | MountBackend): kernel interface to use.
            owner (Callable[[], asyncio.AbstractEventLoop | None]): the
                workspace's owner loop, which the mount's ops run on.

        Returns:
            str: the mountpoint now serving the tree.
        """
        resolved = prepare_backend(backend)
        is_fskit = resolved is MountBackend.FSKIT
        with blocking():
            if mountpoint:
                # Caller/deployment-owned mountpoints may be reused across
                # process restarts, container lifecycles, or volume mounts.
                # Mirage should unmount them, but must not delete the
                # directory itself.
                check_mountpoint(resolved, mountpoint)
                self._mountpoint = mountpoint
                self._owns_mountpoint = False
                # An FSKit mount is a volume: the system creates the
                # /Volumes entry when the filesystem goes live, and /Volumes
                # is root-owned so makedirs would fail for a normal user
                # anyway.
                if not is_fskit:
                    os.makedirs(mountpoint, exist_ok=True)
            else:
                # FSKit refuses to mount outside /Volumes, so the default
                # mountpoint moves there rather than the system temp dir. It
                # is NAMED, never created: /Volumes is root-owned (drwxr-xr-x
                # root:wheel), so mkdtemp there raises PermissionError for
                # every non-root user, and the volume directory is the
                # system's to create. Same shape as the WinFsp branch in
                # _prepare_mountpoint.
                if is_fskit:
                    self._mountpoint = (
                        f"{FSKIT_MOUNT_ROOT}/mirage-{uuid4().hex[:8]}"
                    )
                else:
                    self._mountpoint = tempfile.mkdtemp(prefix="mirage-")
                self._owns_mountpoint = True
            self._kernel_mountpoint = (
                canonical_mountpoint(self._mountpoint)
                if sys.platform == "linux"
                else self._mountpoint
            )
            self._thread = mount_background(
                files,
                self._kernel_mountpoint,
                root_prefix=prefix,
                session=session,
                backend=resolved,
                owner=owner,
            )
            self._served = serve(self._mountpoint)
        return self._mountpoint

    def unmount(self) -> None:
        if not self._mountpoint or self._kernel_mountpoint is None:
            return
        with blocking():
            if sys.platform == "darwin":
                subprocess.run(
                    ["diskutil", "unmount", "force", self._mountpoint],
                    capture_output=True,
                )
            elif sys.platform == "win32":
                # No fusermount equivalent: WinFsp tears the mount down
                # when the serving process exits.
                pass
            else:
                unmount_with_fusermount(self._kernel_mountpoint)
            # An FSKit /Volumes entry is created and removed by the system,
            # and is not ours to rmdir (nor could we: /Volumes is
            # root-owned).
            if self._owns_mountpoint and not self._mountpoint.startswith(
                FSKIT_MOUNT_ROOT + "/"
            ):
                try:
                    # Empty-directory cleanup only. If the mount is still
                    # live or the directory has contents, leave it for the
                    # caller/admin.
                    os.rmdir(self._mountpoint)
                except OSError as err:
                    # Non-empty or busy: leave it for the caller or an admin.
                    logger.debug(
                        "fuse: removing mountpoint %s failed: %r",
                        self._mountpoint,
                        err,
                    )
        unserve(self._served)
        self._served = []
        self._mountpoint = None
        self._kernel_mountpoint = None
        self._owns_mountpoint = False

    def close(self) -> None:
        self.unmount()
