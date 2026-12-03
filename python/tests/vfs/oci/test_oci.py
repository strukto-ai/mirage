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

from mirage.vfs.oci import OCIConfig


def test_endpoint_includes_the_tenancy_namespace_and_region():
    config = OCIConfig(
        bucket="b", namespace="my-namespace", region="us-ashburn-1"
    )
    assert config.resolved_endpoint_url() == (
        "https://my-namespace.compat.objectstorage.us-ashburn-1.oci.customer-oci.com"
    )
