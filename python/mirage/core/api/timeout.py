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

import aiohttp


def stall_timeout(seconds: float) -> aiohttp.ClientTimeout:
    """How long a request may go without progress.

    The clock runs while connecting and waiting for the answer, and
    restarts on every chunk of the body, so a download that keeps flowing
    is never cut off.

    Args:
        seconds (float): the configured timeout.

    Returns:
        aiohttp.ClientTimeout: the bound, for a session.
    """
    return aiohttp.ClientTimeout(
        total=None, sock_connect=seconds, sock_read=seconds
    )
