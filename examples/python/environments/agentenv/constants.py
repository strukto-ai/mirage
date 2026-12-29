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


ACTING_USER = "urn:agentenv:set-acting-user/v1"
CLOCK = "urn:agentenv:clock/v1"
SNAPSHOT = "application/x-tar"
GATEWAY = "gateway"
DOCUMENTS = (("vfs", "/VFS.md"), ("skill", "/SKILL.md"))
DAEMON_PORT = 8765
STARTUP_SECONDS = 60.0
# How long a request of a mock or the gateway's clock may take, and one
# that loads a mock's data.
REQUEST_SECONDS = 60.0
LOAD_SECONDS = 600.0
# How long a write may take at the gateway, which holds a call until the
# triggers it sets off are done, up to 30 seconds.
WRITE_SECONDS = 90.0
# How long the CLI that asked for it waits, so it hears of a write that was
# made.
CLI_SECONDS = WRITE_SECONDS + 30
DRIFT_SECONDS = 1.0
READ_TTL = 1
# How often the env looks for a command an agent ran over SSH.
LOG_SECONDS = 1.0
# How long a program no one waits for is given to end.
STOP_SECONDS = 5.0
LOGIN = "/mirage/login"
SKILL_LEAD = "Run these commands through this env's `shell` tool.\n\n"
# The commands that could call the gateway or a mock as someone else.
HTTP_CLIENTS = ("curl", "wget")
