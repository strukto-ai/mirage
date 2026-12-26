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

from mirage.core.sharepoint.client import SharePointClient, SharePointConfig


def test_forget_drops_the_site_and_drive_ids():
    client = SharePointClient(SharePointConfig(access_token="tok"))
    client.site_cache["Engineering"] = "site-id"
    client.drive_cache[("site-id", "Documents")] = "drive-id"
    client.forget()
    assert (client.site_cache, client.drive_cache) == ({}, {})
