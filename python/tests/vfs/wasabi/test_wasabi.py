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

import pytest

from mirage.vfs.wasabi import WasabiConfig


@pytest.mark.parametrize("region", ["eu-central-1", "us-west-1", "us-east-2"])
def test_nondefault_region_uses_a_regional_host(region):
    config = WasabiConfig(bucket="b", region=region)
    assert (
        config.to_s3_config().endpoint_url
        == f"https://s3.{region}.wasabisys.com"
    )
