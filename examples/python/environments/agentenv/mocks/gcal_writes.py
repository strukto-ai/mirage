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

from functools import partial
from urllib.parse import quote

from mocks.google_writes import GoogleWrites, Handler, Row, Write, known

EVENTS = r"/calendar/v3/calendars/(?P<calendar>[^/]+)/events"
EVENT = rf"{EVENTS}/(?P<event>[^/]+)"


class CalendarWrites(GoogleWrites):
    """The ``gws`` CLI's writes to Calendar (``GoogleWrites``)."""

    def routes(self) -> list[tuple[str, str, Handler]]:
        """Each write there is a tool for: its method, its path and what
        makes it."""
        return [
            (
                "POST",
                EVENTS,
                partial(self.write, "gcal_create_event", "event"),
            ),
            (
                "PATCH",
                EVENT,
                partial(self.write, "gcal_patch_event", "patch"),
            ),
            (
                "PUT",
                EVENT,
                partial(self.write, "gcal_update_event", "event"),
            ),
            ("DELETE", EVENT, self.delete),
        ]

    async def write(self, tool: str, named: str, write: Write) -> Row:
        """Make or change an event.

        Args:
            tool (str): the tool.
            named (str): the argument the body is.
            write (Write): the write.
        """
        args = {**target(write), named: write.sent()}
        made = await self.call(write.user, tool, args)
        path = write.path
        if "event" not in write.parts:
            path = f"{path}/{quote(made['id'], safe='')}"
        return await self.shown(write.user, path, made)

    async def delete(self, write: Write) -> None:
        """Delete an event.

        Args:
            write (Write): the write.
        """
        await self.call(write.user, "gcal_delete_event", target(write))


def target(write: Write) -> Row:
    """What a write names besides its body: the calendar, the event and who
    is told.

    Args:
        write (Write): the write.
    """
    known(write.query, "sendUpdates", "sendNotifications")
    args = {"calendarId": write.parts["calendar"]}
    if "event" in write.parts:
        args["eventId"] = write.parts["event"]
    if "sendUpdates" in write.query:
        args["sendUpdates"] = write.query["sendUpdates"]
    elif write.query.get("sendNotifications", "").lower() == "true":
        args["sendUpdates"] = "all"
    return args
