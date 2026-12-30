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

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import ClassVar

from simworld.constants import TENANT_RE
from simworld.world import Data, Seed, ServiceData


@dataclass(frozen=True)
class ServiceConfig:
    """Initial data for one simulated account. Safe to reuse across worlds.

    Args:
        data (Seed): inline data, a folder or a dataset.
        account (str | None): account identifier, required in a list.
    """

    service: ClassVar[str] = ""
    data: Seed = field(default_factory=Data)
    account: str | None = field(default=None, kw_only=True)

    def __post_init__(self) -> None:
        if not self.service:
            raise TypeError("use a service class such as Slack or Trello")
        if self.account is not None and not TENANT_RE.fullmatch(self.account):
            raise ValueError(f"invalid account name: {self.account!r}")


ServiceInput = ServiceData | ServiceConfig | Sequence[ServiceConfig]


def service_data(name: str, value: ServiceInput) -> ServiceData:
    """Turn one or more service configurations into the engine's seed shape.

    Args:
        name (str): service selected in the world.
        value (ServiceInput): raw seed or service configurations.
    """
    if isinstance(value, ServiceConfig):
        if value.service != name:
            raise ValueError(f"expected {name}, got {value.service}")
        if value.account is None:
            return value.data
        value = [value]
    if isinstance(value, str) or not isinstance(value, Sequence):
        return value
    if not value:
        raise ValueError(f"{name} needs at least one account")
    accounts: dict[str, Seed] = {}
    for config in value:
        if not isinstance(config, ServiceConfig) or config.service != name:
            raise ValueError(f"expected a list of {name} configurations")
        if config.account is None:
            raise ValueError(f"each {name} in a list needs an account")
        if config.account in accounts:
            raise ValueError(f"duplicate {name} account: {config.account}")
        accounts[config.account] = config.data
    return {"accounts": accounts}


class Airtable(ServiceConfig):
    service = "airtable"


class Box(ServiceConfig):
    service = "box"


class Confluence(ServiceConfig):
    service = "confluence"


class Databricks(ServiceConfig):
    service = "databricks"


class Dify(ServiceConfig):
    service = "dify"


class Discord(ServiceConfig):
    service = "discord"


class Drive9(ServiceConfig):
    service = "drive9"


class Dropbox(ServiceConfig):
    service = "dropbox"


class GCS(ServiceConfig):
    service = "gcs"


class GitHub(ServiceConfig):
    service = "github"


class GWS(ServiceConfig):
    service = "gws"


class HF(ServiceConfig):
    service = "hf"


class HFHub(ServiceConfig):
    service = "hf-hub"


class HTTP(ServiceConfig):
    service = "http"


class HubSpot(ServiceConfig):
    service = "hubspot"


class Jira(ServiceConfig):
    service = "jira"


class Linear(ServiceConfig):
    service = "linear"


class Mail(ServiceConfig):
    service = "mail"


class Mem0(ServiceConfig):
    service = "mem0"


class Nextcloud(ServiceConfig):
    service = "nextcloud"


class Notion(ServiceConfig):
    service = "notion"


class OneDrive(ServiceConfig):
    service = "onedrive"


class OneNote(ServiceConfig):
    service = "onenote"


class Outlook(ServiceConfig):
    service = "outlook"


class QuickBooks(ServiceConfig):
    service = "quickbooks"


class S3Storage(ServiceConfig):
    service = "s3"


class Salesforce(ServiceConfig):
    service = "salesforce"


class Slack(ServiceConfig):
    service = "slack"


class Stripe(ServiceConfig):
    service = "stripe"


class Tavily(ServiceConfig):
    service = "tavily"


class Teams(ServiceConfig):
    service = "teams"


class Trello(ServiceConfig):
    service = "trello"
