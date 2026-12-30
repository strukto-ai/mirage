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

PAGE_SIZE = 100

MAX_BATCH = 100

# The types every account has, with HubSpot's id for each.
OBJECT_TYPES = {
    "contacts": "0-1",
    "companies": "0-2",
    "deals": "0-3",
    "tickets": "0-5",
    "products": "0-7",
    "line_items": "0-8",
    "quotes": "0-14",
    "notes": "0-46",
    "meetings": "0-47",
    "calls": "0-48",
    "emails": "0-49",
    "tasks": "0-27",
}

# The types whose creation date is `createdate`; the rest use
# `hs_createdate`.
CREATEDATE_TYPES = frozenset(
    {
        "contacts",
        "companies",
        "deals",
        "tickets",
        "products",
        "line_items",
    }
)

# Each activity's object type, and the properties its row is made of:
# title, body and status. A note has only a body.
ACTIVITIES = {
    "CALL": ("calls", "hs_call_title", "hs_call_body", "hs_call_status"),
    "EMAIL": (
        "emails",
        "hs_email_subject",
        "hs_email_text",
        "hs_email_status",
    ),
    "NOTE": ("notes", "", "hs_note_body", ""),
    "MEETING": (
        "meetings",
        "hs_meeting_title",
        "hs_meeting_body",
        "hs_meeting_outcome",
    ),
    "TASK": ("tasks", "hs_task_subject", "hs_task_body", "hs_task_status"),
}
