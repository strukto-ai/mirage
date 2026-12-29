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

from constants import CLI_SECONDS

MOCK_PORT = 8090
# Where a mock behind a proxy listens, on its env's own loopback: callers
# outside the env reach it at MOCK_PORT.
PROXIED_PORT = 8091
# The one key Mirage's HubSpot mock takes.
HUBSPOT_TOKEN = "pat-integ"
# The envs that share one mock of Google Workspace, which ``gdrive`` runs.
GOOGLE = ("gdrive", "gdocs", "gsheets")
# A person's key there, as its ``SIMWORLD_RUN_TOKEN_PATTERN``.
GOOGLE_KEY = r"^(?<run>default):\S+@\S+$"
# The CLI of a service that has another name than its env.
CLIS = {"gdrive": "gws"}
# What the benchmark's own servers still hold of Google Workspace.
NOT_OURS = ("gmail", "calendar", "people")
# The services a workspace can also mount.
MOUNTED = ("airtable", "gdrive", "slack")
# The most files and folders one command walks on a mount, where Mirage's own
# 1,000 would cut a search short: Slack keeps a folder per channel and day.
WALK_LIMITS = {"slack": 10_000}
# The reads a mounted service's CLI gives up, as its files hold the same:
# table.json is ``airtable table get``. A read that filters at the service
# (search, an Airtable formula, a Sheets range) stays, as does one no file
# holds (a record's comments, a file's sharing).
AIRTABLE_FILES = {"decision": "deny", "reason": "read it under /airtable"}
GDRIVE_FILES = {"decision": "deny", "reason": "read it under /gdrive"}
SLACK_FILES = {"decision": "deny", "reason": "read it under /slack"}
# No file holds a bot or someone who left.
SLACK_PEOPLE = {
    "decision": "deny",
    "reason": "read it under /slack, or use `slack api users.list`",
}
# What no tool of the benchmark's does, so no one in the company can.
SLACK_UNSERVED = {
    "decision": "deny",
    "reason": "this company's Slack does not support it",
}
# A workspace sends no request of its own, so it can't send a file's bytes.
SLACK_UPLOADS = {
    "decision": "deny",
    "reason": "use `gateway slack-upload-file`",
}
MOUNTED_READS = {
    "airtable": {
        "base": {"list": AIRTABLE_FILES, "get": AIRTABLE_FILES},
        "table": {"get": AIRTABLE_FILES},
    },
    "gdrive": {"docs": {"documents": {"get": GDRIVE_FILES}}},
    "slack": {
        "api": {
            "conversations.history": SLACK_FILES,
            "conversations.replies": SLACK_FILES,
            "files.getUploadURLExternal": SLACK_UPLOADS,
            "files.completeUploadExternal": SLACK_UPLOADS,
            **dict.fromkeys(
                (
                    "chat.update",
                    "chat.delete",
                    "chat.deleteScheduledMessage",
                    "pins.add",
                    "pins.remove",
                    "pins.list",
                ),
                SLACK_UNSERVED,
            ),
        },
    },
}
# The benchmark's own tools whose answers a mount holds in full.
MOUNTED_TOOLS = {
    "slack": dict.fromkeys(
        (
            "slack_conversations_history",
            "slack_conversations_replies",
            "slack_read_channel",
            "slack_read_file",
            "slack_read_thread",
        ),
        SLACK_FILES,
    )
    | dict.fromkeys(
        ("slack_read_user_profile", "slack_search_users"), SLACK_PEOPLE
    ),
}
# The benchmark's tools each service on Mirage's mock serves at the gateway,
# which the service's own CLI and mount stand in for in a workspace,
# but for ``GATEWAY_KEPT``. One the gateway lists for no agent is not here:
# Mirage takes no rule for a command it doesn't have.
GATEWAY_TOOLS = {
    "linear": (
        "linear_list_teams",
        "linear_list_users",
        "linear_list_projects",
        "linear_list_issue_labels",
        "linear_list_issue_statuses",
        "linear_list_issues",
        "linear_get_issue",
        "linear_list_comments",
        "linear_create_comment",
        "linear_update_comment",
        "linear_create_issue",
        "linear_update_issue",
        "linear_list_documents",
        "linear_get_attachments",
    ),
    "airtable": (
        "list_bases",
        "search_bases",
        "list_tables_for_base",
        "get_table_schema",
        "list_records_for_table",
        "search_records",
        "create_records_for_table",
        "update_records_for_table",
        "list_record_comments",
        "create_record_comment",
    ),
    "hubspot": (
        "search_crm_objects",
        "get_crm_objects",
        "manage_crm_objects",
        "search_properties",
        "search_owners",
        "get_user_details",
    ),
    "gdrive": (
        "gdrive_search",
        "gdrive_list_folder",
        "gdrive_list_recent_files",
        "gdrive_get_file_metadata",
        "gdrive_get_file_path",
        "gdrive_read_file",
        "gdrive_list_sheets",
        "gdrive_read_sheet_range",
        "gdrive_create_file",
        "gdrive_create_folder",
        "gdrive_update_file_content",
        "gdrive_copy_file",
        "gdrive_update_file_metadata",
        "gdrive_move_file",
        "gdrive_trash_file",
        "gdrive_delete_file",
        "gdrive_share_file",
        "gdocs_search_documents",
        "gdocs_get_document",
        "gdocs_get_document_text",
        "gdocs_create_document",
        "gdocs_batch_update",
        "gdocs_delete_document",
        "gsheets_search_spreadsheets",
        "gsheets_get_spreadsheet",
        "gsheets_values_get",
        "gsheets_values_batch_get",
        "gsheets_values_update",
        "gsheets_values_append",
        "gsheets_values_clear",
        "gsheets_values_batch_clear",
        "gsheets_create_spreadsheet",
        "gsheets_batch_update",
    ),
    "slack": (
        "slack_add_reaction",
        "slack_channels_list",
        "slack_conversations_add_message",
        "slack_conversations_history",
        "slack_conversations_replies",
        "slack_conversations_search_messages",
        "slack_create_conversation",
        "slack_get_conversation",
        "slack_get_job_result",
        "slack_get_job_status",
        "slack_get_message_metadata",
        "slack_get_reactions",
        "slack_list_channel_members",
        "slack_list_drafts",
        "slack_list_files",
        "slack_list_scheduled_messages",
        "slack_read_channel",
        "slack_read_file",
        "slack_read_thread",
        "slack_read_user_profile",
        "slack_remove_reaction",
        "slack_schedule_message",
        "slack_search_channels",
        "slack_search_emojis",
        "slack_search_public",
        "slack_search_public_and_private",
        "slack_search_users",
        "slack_send_message",
        "slack_submit_conversations_history",
        "slack_submit_search",
        "slack_upload_file",
    ),
}
# Those that do something no CLI or mount does: upload a file, search HubSpot
# for a word, give its account's ID, give a Linear issue's estimate, dates and
# state history, thread a comment, or open a Slack channel or share a file
# there.
GATEWAY_KEPT = (
    "gdrive_create_file",
    "gdrive_update_file_content",
    "search_crm_objects",
    "get_user_details",
    "linear_get_issue",
    "linear_create_comment",
    "slack_create_conversation",
    "slack_get_message_metadata",
    "slack_list_drafts",
    "slack_upload_file",
)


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
    """The config of ``user``'s account at a service's mock, for its CLI
    and its mount.

    Args:
        service (str): the service, as ``VFS_SERVICES`` names it.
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
        "slack": {
            "token": f"xoxp-{token}",
            "base_url": f"{url}/api",
            "timeout": CLI_SECONDS,
        },
    }
    return configs[service]
