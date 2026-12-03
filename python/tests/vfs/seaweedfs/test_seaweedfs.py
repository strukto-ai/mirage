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

from mirage.vfs.seaweedfs import SeaweedFSConfig


def test_a_gateway_can_use_virtual_hosted_style():
    config = SeaweedFSConfig(
        bucket="b",
        endpoint_url="https://seaweedfs.example.com",
        access_key_id="weed",
        secret_access_key="weed",
        path_style=False,
    )
    s3 = config.to_s3_config()
    assert s3.endpoint_url == "https://seaweedfs.example.com"
    assert s3.path_style is False
    assert s3.aws_access_key_id.get_secret_value() == "weed"
    assert s3.aws_secret_access_key.get_secret_value() == "weed"
