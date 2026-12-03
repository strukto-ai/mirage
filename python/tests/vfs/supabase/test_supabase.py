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

from mirage.vfs.supabase import SupabaseConfig


def test_project_ref_selects_the_storage_endpoint():
    config = SupabaseConfig(
        bucket="b", region="us-west-2", project_ref="project-123"
    )
    assert config.resolved_endpoint_url() == (
        "https://project-123.storage.supabase.co/storage/v1/s3"
    )


def test_a_custom_endpoint_can_replace_the_project_ref():
    with pytest.raises(ValueError, match="project_ref or endpoint_url"):
        SupabaseConfig(bucket="b", region="us-west-2").resolved_endpoint_url()
    config = SupabaseConfig(
        bucket="b",
        region="us-west-2",
        endpoint_url="https://example.supabase.co/storage/v1/s3",
        session_token="session-token",
        key_prefix="/team/reports/",
    )
    assert (
        config.resolved_endpoint_url()
        == "https://example.supabase.co/storage/v1/s3"
    )
    s3 = config.to_s3_config()
    assert s3.endpoint_url == "https://example.supabase.co/storage/v1/s3"
    assert s3.region == "us-west-2"
    assert s3.aws_session_token.get_secret_value() == "session-token"
    assert s3.key_prefix == "team/reports/"
    assert s3.path_style is True
