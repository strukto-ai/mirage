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

import math

from langfuse import Langfuse

from mirage.core.api.base import BackendClient
from mirage.vfs.langfuse.config import LangfuseConfig
from mirage.vfs.secrets import reveal_secret


class LangfuseClient(BackendClient):
    def __init__(self, config: LangfuseConfig) -> None:
        self.config = config
        self.client = Langfuse(
            public_key=config.public_key,
            secret_key=reveal_secret(config.secret_key),
            host=config.host,
            timeout=math.ceil(config.timeout),
        )
        self.api = self.client.async_api
