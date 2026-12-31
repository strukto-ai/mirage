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

from mirage.context import Caller
from mirage.policy.boundary import Boundary
from mirage.types import MountMode
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace


def boundary_for(
    namespace: Namespace, mount: MountEntry | None, caller: Caller
) -> Boundary:
    """The policy boundary for an op on a path ``mount`` owns.

    The mount's prefix and mode, or for a path above every mount an
    empty prefix and full write, governed by ``/`` (``MountModePolicy``).

    Args:
        namespace (Namespace): the mount table, whose registry holds the
            policies and the decisions.
        mount (MountEntry | None): the mount owning the path, None when no
            mount does.
        caller (Caller): who makes the op.
    """
    return Boundary(
        namespace.registry.policies,
        mount.prefix if mount is not None else "",
        mount.mode if mount is not None else MountMode.WRITE,
        namespace.registry.decisions,
        caller,
        mount.vfs.call_machine() if mount is not None else None,
    )
