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
# How long a request of a mock may take, and one that loads its data.
REQUEST_SECONDS = 60.0
LOAD_SECONDS = 600.0
DRIFT_SECONDS = 1.0
READ_TTL = 1
LOGIN = "/mirage/login"
SKILL_LEAD = "Run these commands through this env's `shell` tool.\n\n"
