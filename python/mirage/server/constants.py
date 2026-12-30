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

import re

from mirage.version import __version__

PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource"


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

# The routes answered without a credential.
PUBLIC_PATHS: frozenset[str] = frozenset(
    {"/v1/health", "/v1/daemon/ready", PROTECTED_RESOURCE_PATH}
)

# The keys the daemon's config file may hold, and the ones read as numbers.
DAEMON_CONFIG_KEYS = frozenset(
    {
        "url",
        "auth_token",
        "auth_mode",
        "allowed_hosts",
        "forwarded_allow_ips",
        "jwt_alg",
        "jwt_issuer",
        "jwt_audience",
        "jwt_pubkey",
        "jwt_pubkey_file",
        "jwt_jwks_url",
        "jwt_clock_skew_seconds",
        "jwt_authorized_parties",
        "login_client_id",
        "idle_grace_seconds",
        "graceful_timeout",
        "max_workspaces",
        "max_sessions",
        "max_memory",
        "max_env",
        "max_processes",
        "max_line_seconds",
        "rate_limits",
        "policy_file",
        "resource_store",
        "port",
        "ssh_port",
        "ssh_host",
        "ssh_host_key_file",
        "ssh_authorized_keys",
        "workers",
        "worker_type",
    }
)
NUMERIC_CONFIG_KEYS = frozenset(
    {
        "idle_grace_seconds",
        "graceful_timeout",
        "jwt_clock_skew_seconds",
        "max_workspaces",
        "max_sessions",
        "max_processes",
        "max_line_seconds",
        "port",
        "ssh_port",
        "workers",
    }
)

DEFAULT_RATE_LIMITS = "ip=1000/minute"

# What the host check reads: the names of this machine, a Host header's
# host and port, and the Sec-Fetch-Site values of a page's own request.
LOOPBACK_HOSTS: tuple[str, ...] = ("127.0.0.1", "localhost", "::1")

HOST_PATTERN = re.compile(r"^(?:\[([^\]]+)\]|([^:]+))(?::\d+)?$")

SAME_ORIGIN_FETCH_SITES: frozenset[str] = frozenset({"same-origin", "none"})

# The most a multipart body's JSON part and its snapshot part may hold.
MAX_REQUEST_PART = 1024 * 1024
MAX_SNAPSHOT_PART = 1024 * 1024 * 1024

# The header on a request the daemon already counted, when it runs
# workers: its value is the workers' $MIRAGE_WORKER_TOKEN.
COUNTED_HEADER = "x-mirage-counted"

# Under the daemon's state root: one record per workspace id naming the
# account that owns it.
OWNERS_PREFIX = "owners"
# Beside it: one record per workspace id holding the config it was created
# from, as written, which ``start`` builds again.
CONFIGS_PREFIX = "configs"

# Every workspace made from a template would claim one id, which a worker
# proxy cannot see without reading the template; the create names it.
NO_WORKSPACE_ID = (
    "a template's config cannot set workspace_id; give the id when you "
    "create from it"
)

# Where a workspace config is looked for, first match first.
WORKSPACE_CONFIG_CANDIDATES = (
    ".mirage/workspace.yaml",
    ".mirage/workspace.yml",
    "workspace.yaml",
    "workspace.yml",
    "mirage.yaml",
    "mirage.yml",
)
