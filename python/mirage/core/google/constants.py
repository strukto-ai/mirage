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

TOKEN_URL = "https://oauth2.googleapis.com/token"
DRIVE_API_BASE = "https://www.googleapis.com/drive/v3"
DOCS_API_BASE = "https://docs.googleapis.com/v1"
SLIDES_API_BASE = "https://slides.googleapis.com/v1"
SHEETS_API_BASE = "https://sheets.googleapis.com/v4"
GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1"
CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3"
FORMS_API_BASE = "https://forms.googleapis.com/v1"
PEOPLE_API_BASE = "https://people.googleapis.com/v1"
DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3"
TOKEN_BUFFER_SECONDS = 300
# Drive takes 5 MB per request; past this, resumable in 256 KiB multiples.
SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024
UPLOAD_CHUNK = 8 * 1024 * 1024

# The statuses Google's API guides ask a client to back off on: 429, the
# transient 5xx, and a 403 whose error reason says the caller is being
# throttled. A 403 for any other reason (a permission, a daily quota that
# will not refill in seconds) is final; the reasons are kept to the two
# per-user and per-project throttles every API shares. A write retries only
# the throttles, which Google answers before it applies anything.
RETRY_STATUSES = frozenset({403, 429, 500, 502, 503, 504})
WRITE_RETRY_STATUSES = frozenset({403, 429})
RATE_LIMIT_REASONS = frozenset({"rateLimitExceeded", "userRateLimitExceeded"})
MAX_RETRIES = 3
MAX_BACKOFF = 32.0

MIME_TO_EXT = {
    "application/vnd.google-apps.document": ".gdoc.json",
    "application/vnd.google-apps.spreadsheet": ".gsheet.json",
    "application/vnd.google-apps.presentation": ".gslide.json",
}

FOLDER_MIME = "application/vnd.google-apps.folder"
ITEM_FIELDS = (
    "id,name,mimeType,driveId,size,quotaBytesUsed,"
    "createdTime,modifiedTime,md5Checksum,headRevisionId,parents,trashed"
)
