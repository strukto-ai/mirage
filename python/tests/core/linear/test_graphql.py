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

from unittest.mock import AsyncMock, patch

import pytest

from mirage.accessor.linear import LinearAccessor
from mirage.core.linear.config import LinearConfig
from mirage.core.linear.errors import LinearAPIError
from mirage.core.linear.graphql import graphql_request


# A faithful Linear never answers without a data object, so these hand the
# client each malformed body directly.
@pytest.mark.asyncio
@pytest.mark.parametrize("body", [None, {}, {"data": []}, {"data": None}])
async def test_invalid_graphql_response_is_a_service_error(body):
    async with LinearAccessor(LinearConfig(api_key="token")) as accessor:
        with patch(
            "mirage.core.linear.graphql.api_request",
            AsyncMock(return_value=body),
        ):
            with pytest.raises(LinearAPIError, match="no data object"):
                await graphql_request(accessor, "query { viewer { id } }")
