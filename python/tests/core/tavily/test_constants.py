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

from mirage.core.tavily import constants
from mirage.core.tavily.config import TavilyConfig


def test_the_pool_waits_as_long_as_the_longest_call():
    longest = max(
        constants.SEARCH_TIMEOUT,
        constants.EXTRACT_TIMEOUT,
        constants.SITE_TIMEOUT,
        constants.RESEARCH_GET_TIMEOUT,
    )
    assert TavilyConfig().timeout >= longest
