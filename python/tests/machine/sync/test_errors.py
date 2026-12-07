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

from mirage.machine.sync import SyncConflictError, SyncModeNotImplementedError


def test_unsupported_mode_keeps_mode_and_mount():
    error = SyncModeNotImplementedError("command", "/workspace")
    assert (error.code, error.mode, error.prefix) == (
        "sync_mode_not_implemented",
        "command",
        "/workspace",
    )


def test_conflict_error_keeps_revision_and_paths():
    paths = ["/workspace/one", "/workspace/two"]
    error = SyncConflictError("/workspace", 7, paths)
    paths.clear()
    assert (error.code, error.prefix, error.base_rev, error.paths) == (
        "sync_conflict",
        "/workspace",
        7,
        ("/workspace/one", "/workspace/two"),
    )
