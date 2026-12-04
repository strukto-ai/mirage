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

from mirage.accessor.slack import SlackAccessor
from mirage.commands.cli.builtin.slack import SLACK
from mirage.commands.spec.compile import compile_spec
from mirage.core.slack.config import SlackConfig

VERBS = [
    "send-message",
    "edit-message",
    "delete-message",
    "upload-file",
    "read-messages",
    "open-conversation",
    "list-channels",
    "schedule-message",
    "list-scheduled-messages",
    "delete-scheduled-message",
    "react",
    "reactions",
    "pin-message",
    "unpin-message",
    "list-pins",
    "member-info",
    "list-members",
    "list-files",
    "emoji-list",
    "search",
]


def leaf(name: str):
    return next(c for c in SLACK.spec.subcommands if c.name == name)


def test_tree_shape_matches_the_openclaw_vocabulary():
    assert SLACK.spec.name == "slack"
    assert SLACK.config_model is SlackConfig
    assert SLACK.accessor is SlackAccessor
    assert [v.name for v in SLACK.spec.subcommands] == VERBS


def test_write_classification():
    writers = {
        v.name for v in SLACK.spec.subcommands if SLACK.handlers[v.name].write
    }
    assert writers == {
        "send-message",
        "edit-message",
        "delete-message",
        "upload-file",
        "open-conversation",
        "schedule-message",
        "delete-scheduled-message",
        "react",
        "pin-message",
        "unpin-message",
    }


def test_required_flags():
    required = {
        o.names[-1]
        for o in compile_spec(leaf("send-message")).options
        if o.required
    }
    assert required == {"--channel", "--text"}
    assert {
        o.names[-1]
        for o in compile_spec(leaf("upload-file")).options
        if o.required
    } == {"--channel", "--file"}
    assert not any(
        o.required for o in compile_spec(leaf("emoji-list")).options
    )
