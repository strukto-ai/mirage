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

from mirage.version import __version__

# The sessions each workspace holds when the host names no cap: with
# each session's 128 processes, what a shared host can carry per
# workspace.
MAX_SESSIONS = 16

MAX_STDIN_BYTES = 64 * 1024 * 1024
MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024

# Dispatcher keywords a remote VFS function call may not set: the session,
# the report and the admission flags are the server's.
RESERVED_KWARGS = frozenset(
    {
        "session_id",
        "sessionId",
        "report",
        "issuer",
        "admit_only",
        "retained",
        "stream",
        "direct",
    }
)

# Bodies read as sent, never as JSON: an upload, by its Content-Type.
RAW_BODIES = (b"multipart/", b"application/octet-stream")

# The FileStat fields an answer reports as RFC 3339 instants.
STAT_TIMES = frozenset({"modified", "atime", "ctime", "birthtime"})

# The fix a refusal for a missing ssh extra names: this release's, so
# installing it leaves the running mirage-ai as it is.
SSH_FIX = f"pip install 'mirage-ai[ssh]=={__version__}'"

# The fix a server at its max_workspaces names.
SERVER_FULL_FIX = "stop a workspace, or raise max_workspaces"

# The fix a workspace at its max_sessions names.
SESSION_LIMIT_FIX = "close a session, or raise max_sessions"
