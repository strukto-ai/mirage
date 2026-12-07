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

MOCK_PORT = 8090
# The one key Mirage's HubSpot mock takes.
HUBSPOT_TOKEN = "pat-integ"
# The envs that share one mock of Google Workspace, which ``gdrive`` runs.
GOOGLE = ("gdrive", "gdocs", "gsheets")
# A person's key there, as its ``MIRAGE_RUN_TOKEN_PATTERN``.
GOOGLE_KEY = r"^(?<run>default):\S+@\S+$"
# The CLI of a service that has another name than its env.
CLIS = {"gdrive": "gws"}
# What the benchmark's own servers still hold of Google Workspace.
NOT_OURS = ("gmail", "calendar", "people")
# The services a workspace can also mount.
MOUNTED = ("linear", "airtable", "gdrive")


def key(service: str, user: str) -> str:
    """``user``'s key at a service's mock: their email, where the mock
    knows its people.

    Args:
        service (str): the service, by its env's name.
        user (str): the user's email.
    """
    if service in GOOGLE:
        return f"default:{user}"
    return HUBSPOT_TOKEN if service == "hubspot" else user


def account(service: str, user: str) -> dict:
    """The config of ``user``'s account at the mock an env named
    ``service`` serves, for its CLI and its mount.

    Args:
        service (str): ``linear``, ``airtable``, ``hubspot`` or ``gdrive``.
        user (str): the user's email.
    """
    url = f"http://{service}:{MOCK_PORT}"
    token = key(service, user)
    configs = {
        "linear": {"api_key": token, "base_url": f"{url}/graphql"},
        "airtable": {"token": token, "base_url": f"{url}/v0"},
        "hubspot": {"token": token, "base_url": url},
        "gdrive": {
            "client_id": "mirage",
            "refresh_token": token,
            "api_base": url,
        },
    }
    return configs[service]
