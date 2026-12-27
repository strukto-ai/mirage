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

from mirage.vfs.s3.config import S3Config
from mirage.vfs.s3.storage_id import s3_storage_location


def test_nested_prefixes_identify_the_same_object_on_one_endpoint():
    root = s3_storage_location(S3Config(bucket="docs"))
    team = s3_storage_location(S3Config(bucket="docs", key_prefix="/team/"))
    other = s3_storage_location(
        S3Config(bucket="docs", endpoint_url="https://store.example")
    )
    assert f"{root}/team/report" == f"{team}/report"
    assert f"{other}/team/report" != f"{team}/report"
