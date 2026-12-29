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


from daemon import Daemon
from relay import loopback
from settings import Settings
from vfs_environment import VFSEnvironment


def main() -> None:
    settings = Settings()
    with (
        loopback(settings.gateway_url) as gateway_url,
        Daemon.spawn(
            settings.mirage_python,
            ssh_port=settings.ssh_port,
            authorized_keys=settings.ssh_authorized_keys,
            host_key=settings.ssh_host_key,
        ) as daemon,
    ):
        env = VFSEnvironment(daemon, gateway_url, settings.services)
        if settings.ssh_port is not None:
            env.serve_login(settings.ssh_port)
        env.serve()


if __name__ == "__main__":
    main()
