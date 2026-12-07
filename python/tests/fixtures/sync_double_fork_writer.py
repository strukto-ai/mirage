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

import os
import sys
import time
from pathlib import Path

membership = Path("/proc/self/cgroup").read_text()
if os.fork():
    os._exit(0)
os.setsid()
if os.fork():
    os._exit(0)
for fd in (0, 1, 2):
    os.close(fd)
ready, heartbeat = map(Path, sys.argv[1:])
with heartbeat.open("ab", buffering=0) as writer:
    writer.write(b".")
    temporary = ready.with_suffix(".tmp")
    descendant = Path("/proc/self/cgroup").read_text()
    temporary.write_text(membership + f"{os.getpid()}\n" + descendant)
    temporary.replace(ready)
    while True:
        writer.write(b".")
        time.sleep(0.01)
