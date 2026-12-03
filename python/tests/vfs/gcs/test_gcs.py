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

from mirage.vfs.gcs import GCSVFS, GCSConfig


def test_endpoint_is_a_configured_default():
    config = GCSConfig(bucket="b")
    assert config.endpoint_url == "https://storage.googleapis.com"
    custom = GCSConfig(bucket="b", endpoint_url="https://custom.endpoint.com")
    assert custom.endpoint_url == "https://custom.endpoint.com"


def test_hmac_credentials_reach_storage_googleapis():
    config = GCSConfig(
        bucket="my-bucket", access_key_id="GOOG123", secret_access_key="secret"
    )
    vfs = GCSVFS(config)
    assert vfs.alias_config is config
    s3 = vfs.accessor.config
    assert s3.bucket == "my-bucket"
    assert s3.endpoint_url == "https://storage.googleapis.com"
    assert s3.aws_access_key_id.get_secret_value() == "GOOG123"
    assert s3.aws_secret_access_key.get_secret_value() == "secret"
