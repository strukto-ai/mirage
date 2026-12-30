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

from importlib import import_module
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from simworld.connectors import S3, HuggingFace
    from simworld.constants import RUN_TOKEN_ENV, RUN_TOKENS
    from simworld.process import Sim, command, home, serve, start
    from simworld.run import Account, Run, run_token
    from simworld.service import ResponseHandle, Service, State
    from simworld.services import (
        GCS,
        GWS,
        HF,
        HTTP,
        Airtable,
        Box,
        Confluence,
        Databricks,
        Dify,
        Discord,
        Drive9,
        Dropbox,
        GitHub,
        HFHub,
        HubSpot,
        Jira,
        Linear,
        Mail,
        Mem0,
        Nextcloud,
        Notion,
        OneDrive,
        OneNote,
        Outlook,
        QuickBooks,
        S3Storage,
        Salesforce,
        ServiceConfig,
        ServiceInput,
        Slack,
        Stripe,
        Tavily,
        Teams,
        Trello,
    )
    from simworld.task import World
    from simworld.world import (
        Accounts,
        Connector,
        Data,
        Dataset,
        LocalFiles,
        Seed,
        ServiceData,
    )

_EXPORTS = {
    "Account": "run",
    "Accounts": "world",
    "Airtable": "services",
    "Box": "services",
    "Connector": "world",
    "Data": "world",
    "Confluence": "services",
    "Databricks": "services",
    "Dataset": "world",
    "Dify": "services",
    "Discord": "services",
    "Drive9": "services",
    "Dropbox": "services",
    "GCS": "services",
    "GWS": "services",
    "GitHub": "services",
    "HF": "services",
    "HFHub": "services",
    "HTTP": "services",
    "HubSpot": "services",
    "HuggingFace": "connectors",
    "Jira": "services",
    "Linear": "services",
    "LocalFiles": "world",
    "Mail": "services",
    "Mem0": "services",
    "Nextcloud": "services",
    "Notion": "services",
    "OneDrive": "services",
    "OneNote": "services",
    "Outlook": "services",
    "QuickBooks": "services",
    "RUN_TOKENS": "constants",
    "RUN_TOKEN_ENV": "constants",
    "ResponseHandle": "service",
    "Run": "run",
    "S3": "connectors",
    "Seed": "world",
    "Service": "service",
    "ServiceConfig": "services",
    "ServiceData": "world",
    "ServiceInput": "services",
    "Sim": "process",
    "S3Storage": "services",
    "Salesforce": "services",
    "Slack": "services",
    "State": "service",
    "Stripe": "services",
    "Tavily": "services",
    "Teams": "services",
    "Trello": "services",
    "World": "task",
    "command": "process",
    "home": "process",
    "run_token": "run",
    "serve": "process",
    "start": "process",
}

__all__ = [
    "Account",
    "Accounts",
    "Airtable",
    "Box",
    "Connector",
    "Data",
    "Confluence",
    "Databricks",
    "Dataset",
    "Dify",
    "Discord",
    "Drive9",
    "Dropbox",
    "GCS",
    "GWS",
    "GitHub",
    "HF",
    "HFHub",
    "HTTP",
    "HubSpot",
    "HuggingFace",
    "Jira",
    "Linear",
    "LocalFiles",
    "Mail",
    "Mem0",
    "Nextcloud",
    "Notion",
    "OneDrive",
    "OneNote",
    "Outlook",
    "QuickBooks",
    "RUN_TOKENS",
    "RUN_TOKEN_ENV",
    "ResponseHandle",
    "Run",
    "S3",
    "Seed",
    "Service",
    "ServiceConfig",
    "ServiceData",
    "ServiceInput",
    "Sim",
    "S3Storage",
    "Salesforce",
    "Slack",
    "State",
    "Stripe",
    "Tavily",
    "Teams",
    "Trello",
    "World",
    "command",
    "home",
    "run_token",
    "serve",
    "start",
]


def __getattr__(name: str) -> Any:
    module = _EXPORTS.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(import_module(f".{module}", __name__), name)
    globals()[name] = value
    return value
