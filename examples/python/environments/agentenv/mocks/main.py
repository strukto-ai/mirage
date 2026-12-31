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

import os

from mocks.airtable import Airtable
from mocks.contacts_tools import ContactsTools
from mocks.gcal_tools import CalendarTools
from mocks.gdocs import GDocs
from mocks.gdrive import GDrive
from mocks.gmail_tools import GmailTools
from mocks.gsheets import GSheets
from mocks.hubspot import HubSpot
from mocks.linear import Linear
from mocks.quickbooks import QuickBooks
from mocks.slack_tools import SlackTools

SERVICES = {
    env.name: env
    for env in (
        Airtable,
        CalendarTools,
        ContactsTools,
        GDocs,
        GDrive,
        GmailTools,
        GSheets,
        HubSpot,
        Linear,
        QuickBooks,
        SlackTools,
    )
}


def main() -> None:
    # agent-env gives each container the name its env.toml gives the env.
    service = SERVICES[os.environ["ENVIRONMENT_NAME"]]
    with service.running() as mock:
        service(mock).serve()


if __name__ == "__main__":
    main()
