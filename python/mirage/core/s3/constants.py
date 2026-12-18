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

import re

from mirage.cache.types import ConditionSupport

AWS_DOMAINS = ("amazonaws.com", "amazonaws.com.cn")

CONDITION_SUPPORT: ConditionSupport = {
    "put": frozenset({"absent", "match"}),
    "copy": frozenset({"absent", "match"}),
    "delete": frozenset({"match"}),
}

CUSTOM_CONDITION_SUPPORT: ConditionSupport = {"put": CONDITION_SUPPORT["put"]}

SCOPE_ERROR = 5000
CONDITION_LOST_CODES = frozenset(
    {"412", "PreconditionFailed", "409", "ConditionalRequestConflict"}
)
DENIED_CODES = frozenset({"403", "AccessDenied"})

# How many objects a read-ahead fetches at once (``concurrent_reads``),
# and so how many connections a mount's client keeps open: a bucket serves
# thousands of reads a second, and a walk over small objects waits on each
# one's round trip.
CONCURRENT_READS = 64

# A streamed upload's parts start at PART_SIZE and double every
# PART_DOUBLING parts, so an upload under 8 GiB sends the parts it always
# did and S3's 10,000 parts reach past its 5 TiB object cap; the last
# doubling (4 GiB) stays under its 5 GiB part cap.
PART_SIZE = 8 * 1024 * 1024
PART_DOUBLING = 1024
MAX_PARTS = 10000

# A streamed read asks for its object a window at a time (``read_stream``):
# the first is small, so a reader that stops early (``head``, ``grep -q``)
# costs about what it read, and so is the second, which is all a pipe's
# writer opens once its reader left (it runs on through the pipe's room,
# about one window, and one pull past it). Each next one is WINDOW_GROWTH
# times larger up to LAST_WINDOW, so a whole read costs a few more
# requests and no more bytes. From PREFETCH_WINDOW on, the next window is
# asked for once half of the current one is read.
FIRST_WINDOW = 64 * 1024
WINDOW_GROWTH = 4
LAST_WINDOW = 8 * 1024 * 1024
PREFETCH_WINDOW = 1024 * 1024

# The stores whose ETag is an object's MD5 for a single-part upload kept
# unencrypted, so md5sum can take it instead of reading the object.
MD5_ETAG_STORES = frozenset(
    {"s3", "r2", "gcs", "minio", "ceph", "digitalocean", "wasabi"}
)

# An S3 error code safe to log: a short token, not free text that could
# hold a URL or a credential.
ERROR_CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9.]{0,63}")

# Most requests a batch read sends at once: 16 line windows reserve a
# quarter of the batch's byte budget.
BATCH_READS = 16
