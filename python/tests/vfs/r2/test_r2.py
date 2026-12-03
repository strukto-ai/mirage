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

from mirage.vfs.r2 import R2Config


def test_account_id_selects_the_provider_endpoint():
    config = R2Config(bucket="b", account_id="account-123")
    assert (
        config.resolved_endpoint_url()
        == "https://account-123.r2.cloudflarestorage.com"
    )


def test_a_custom_endpoint_can_replace_the_account_id():
    with pytest.raises(ValueError, match="account_id or endpoint_url"):
        R2Config(bucket="b").resolved_endpoint_url()
    config = R2Config(
        bucket="b",
        endpoint_url="http://localhost:9000",
        key_prefix="/team/reports/",
        path_style=True,
    )
    assert config.resolved_endpoint_url() == "http://localhost:9000"
    s3 = config.to_s3_config()
    assert s3.endpoint_url == "http://localhost:9000"
    assert s3.region == config.region
    assert s3.key_prefix == "team/reports/"
    assert s3.path_style is True
