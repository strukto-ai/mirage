import pytest

from mirage.core.slack.client import SlackApiError
from mirage.core.slack.events.hook import SlackEventHook
from mirage.core.slack.events.payload import day_of
from mirage.types import FileChangeKind, PathSpec
from mirage.vfs.slack import SlackVFS
from mirage.vfs.slack.config import SlackConfig
from tests.fixtures.slack_workspace import REPLIES, SlackWorkspace

TS = "1755300600.000100"
LATE = "1755320400.000100"
# "coffee is ready" and "lunch at noon" in general, the fixture's own.
COFFEE = "1762131600.000001"
LUNCH = "1762214460.000001"
INFO = "/api/conversations.info"


def _day_of(ts: str) -> str:
    return f"/s/channels/general__C1/{day_of(ts)}"


def _root() -> PathSpec:
    return PathSpec(virtual="/s", directory="/s", vfs_path="")


def _hook(workspace: SlackWorkspace) -> SlackEventHook:
    return SlackEventHook(workspace.accessor())


async def _map(hook, event_type, payload):
    return await hook.to_events(_root(), event_type, payload)


@pytest.mark.asyncio
async def test_a_message_updates_that_days_transcript(slack_workspace):
    events = await _map(
        _hook(slack_workspace), "message", {"channel": "C1", "ts": TS}
    )
    assert len(events) == 1
    assert events[0].kind is FileChangeKind.UPDATE
    assert events[0].path.virtual == (
        "/s/channels/general__C1/2025-08-15/chat.jsonl"
    )


@pytest.mark.asyncio
async def test_a_late_evening_message_lands_in_the_next_utc_day(
    slack_workspace,
):
    # The trap a consumer reimplementing this would fall into: Slack
    # shows 10pm PDT on the 15th, the mount serves the 16th.
    events = await _map(
        _hook(slack_workspace), "message", {"channel": "C1", "ts": LATE}
    )
    assert events[0].path.virtual == (
        "/s/channels/general__C1/2025-08-16/chat.jsonl"
    )


@pytest.mark.asyncio
async def test_a_deletion_refreshes_the_day_it_happened_on(slack_workspace):
    events = await _map(
        _hook(slack_workspace),
        "message",
        {
            "channel": "C1",
            "subtype": "message_deleted",
            "ts": LATE,
            "deleted_ts": TS,
        },
    )
    assert events[0].path.virtual == (
        "/s/channels/general__C1/2025-08-15/chat.jsonl"
    )


@pytest.mark.asyncio
async def test_a_reply_refreshes_its_parents_day(slack_workspace):
    events = await _map(
        _hook(slack_workspace),
        "message",
        {"channel": "C1", "ts": LATE, "thread_ts": TS},
    )
    day = "/s/channels/general__C1/2025-08-15"
    assert [(e.kind, e.path.virtual) for e in events] == [
        (FileChangeKind.UPDATE, f"{day}/chat.jsonl"),
        (FileChangeKind.UPDATE, f"{day}/threads/{TS}.jsonl"),
    ]


def _item(event: str, ts: str) -> dict:
    # A reaction names its message by ts; a pin carries the message.
    named = {"message": {"ts": ts}} if event.startswith("pin") else {"ts": ts}
    return {"item": {"channel": "C1", **named}}


@pytest.mark.asyncio
@pytest.mark.parametrize("event", ["reaction_added", "pin_removed"])
async def test_a_reaction_in_a_thread_updates_the_threads_file(
    slack_workspace, event
):
    # A reply sits in its parent's day's thread file, whatever day it was
    # sent on, and the event names the reply alone.
    reply = await slack_workspace.post("C1", "pizza", thread_ts=LUNCH)
    hook = _hook(slack_workspace)
    day = "/s/channels/general__C1/2025-11-04"
    for ts in (LUNCH, reply):
        events = await _map(hook, event, _item(event, ts))
        assert [(e.kind, e.path.virtual) for e in events] == [
            (FileChangeKind.UPDATE, f"{_day_of(ts)}/chat.jsonl"),
            (FileChangeKind.UPDATE, f"{day}/threads/{LUNCH}.jsonl"),
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "error"),
    [(503, "service_unavailable"), (200, "internal_error")],
)
async def test_a_thread_lookup_that_fails_is_the_consumers_to_retry(
    slack_workspace, status, error
):
    # Slack did not answer the question, so the event is not mapped at all;
    # it says so with an HTTP error or in an answer that is not ok.
    await slack_workspace.run.answer_next(
        "GET", REPLIES, status, {"ok": False, "error": error}
    )
    with pytest.raises(SlackApiError):
        await _map(
            _hook(slack_workspace),
            "reaction_added",
            _item("reaction_added", LUNCH),
        )


@pytest.mark.asyncio
async def test_an_event_that_names_no_message_maps_to_nothing(slack_workspace):
    events = await _map(_hook(slack_workspace), "reaction_added", {"item": {}})
    assert events == ()


@pytest.mark.asyncio
async def test_a_thread_whose_ts_names_no_day_maps_to_nothing(slack_workspace):
    reply = {"channel": "C1", "ts": TS, "thread_ts": "soon"}
    assert await _map(_hook(slack_workspace), "message", reply) == ()


@pytest.mark.asyncio
async def test_a_refused_thread_lookup_keeps_the_transcript_update(
    slack_workspace,
):
    await slack_workspace.post("C1", "pizza", thread_ts=LUNCH)
    await slack_workspace.run.answer_next(
        "GET", REPLIES, 200, {"ok": False, "error": "missing_scope"}
    )
    events = await _map(
        _hook(slack_workspace),
        "reaction_added",
        _item("reaction_added", LUNCH),
    )
    assert [e.path.virtual.rsplit("/", 1)[1] for e in events] == ["chat.jsonl"]


@pytest.mark.asyncio
async def test_a_reaction_outside_a_thread_updates_no_thread(slack_workspace):
    # One that never had a reply, and one Slack no longer holds.
    for ts in (COFFEE, TS):
        events = await _map(
            _hook(slack_workspace),
            "reaction_added",
            {"item": {"channel": "C1", "ts": ts}},
        )
        assert [e.path.virtual.rsplit("/", 1)[1] for e in events] == [
            "chat.jsonl"
        ]


@pytest.mark.asyncio
async def test_a_dm_is_named_after_the_other_person(slack_workspace):
    # D1 is ana's DM, so its directory takes her name from users.info.
    events = await _map(
        _hook(slack_workspace), "message", {"channel": "D1", "ts": TS}
    )
    assert events[0].path.virtual == "/s/dms/ana__D1/2025-08-15/chat.jsonl"


@pytest.mark.asyncio
async def test_a_channel_name_is_resolved_once(slack_workspace):
    hook = _hook(slack_workspace)
    await _map(hook, "message", {"channel": "C1", "ts": TS})
    await _map(hook, "message", {"channel": "C1", "ts": LATE})
    assert await slack_workspace.count(INFO) == 1


@pytest.mark.asyncio
async def test_a_reaction_updates_the_transcript_it_annotates(
    slack_workspace,
):
    events = await _map(
        _hook(slack_workspace),
        "reaction_added",
        {"item": {"channel": "C1", "ts": TS}},
    )
    assert events[0].kind is FileChangeKind.UPDATE
    assert events[0].path.virtual == (
        "/s/channels/general__C1/2025-08-15/chat.jsonl"
    )


@pytest.mark.asyncio
async def test_a_pin_updates_the_transcript(slack_workspace):
    events = await _map(
        _hook(slack_workspace), "pin_added", _item("pin_added", TS)
    )
    assert events[0].kind is FileChangeKind.UPDATE


@pytest.mark.asyncio
async def test_a_shared_file_re_inventories_that_days_attachments(
    slack_workspace,
):
    # The rendered name comes from file_blob_name over metadata the
    # notification does not carry, so the directory is the honest answer.
    events = await _map(
        _hook(slack_workspace),
        "file_shared",
        {"file_id": "F1", "channel_id": "C1", "event_ts": TS},
    )
    assert events[0].kind is FileChangeKind.UNKNOWN
    assert events[0].path.virtual == "/s/channels/general__C1/2025-08-15/files"


@pytest.mark.asyncio
async def test_a_channel_listing_change_re_inventories_channels(
    slack_workspace,
):
    hook = _hook(slack_workspace)
    for kind in ("channel_created", "channel_archive", "group_rename"):
        events = await _map(
            hook, kind, {"channel": {"id": "C1", "name": "new"}}
        )
        assert events[0].kind is FileChangeKind.UNKNOWN
        assert events[0].path.virtual == "/s/channels"


@pytest.mark.asyncio
async def test_a_rename_drops_the_memoized_directory(slack_workspace):
    hook = _hook(slack_workspace)
    await _map(hook, "message", {"channel": "C1", "ts": TS})
    await _map(
        hook, "channel_rename", {"channel": {"id": "C1", "name": "eng"}}
    )
    await _map(hook, "message", {"channel": "C1", "ts": TS})
    assert await slack_workspace.count(INFO) == 2


@pytest.mark.asyncio
async def test_a_deleted_channel_names_the_id_as_a_string(slack_workspace):
    hook = _hook(slack_workspace)
    await _map(hook, "message", {"channel": "C1", "ts": TS})
    await _map(hook, "channel_deleted", {"channel": "C1"})
    await _map(hook, "message", {"channel": "C1", "ts": TS})
    assert await slack_workspace.count(INFO) == 2


@pytest.mark.asyncio
async def test_an_im_created_re_inventories_dms(slack_workspace):
    events = await _map(
        _hook(slack_workspace), "im_created", {"channel": {"id": "D1"}}
    )
    assert events[0].path.virtual == "/s/dms"


@pytest.mark.asyncio
async def test_a_profile_change_re_inventories_users(slack_workspace):
    hook = _hook(slack_workspace)
    for kind in ("user_change", "team_join"):
        events = await _map(hook, kind, {"user": {"id": "U1"}})
        assert events[0].kind is FileChangeKind.UNKNOWN
        assert events[0].path.virtual == "/s/users"


@pytest.mark.asyncio
async def test_an_unhandled_event_maps_to_nothing(slack_workspace):
    hook = _hook(slack_workspace)
    assert await _map(hook, "member_joined_channel", {"channel": "C1"}) == ()
    assert await slack_workspace.run.requests() == []


@pytest.mark.asyncio
async def test_a_message_without_a_channel_maps_to_nothing(slack_workspace):
    assert await _map(_hook(slack_workspace), "message", {"ts": TS}) == ()
    assert await slack_workspace.run.requests() == []


@pytest.mark.asyncio
async def test_a_non_object_payload_maps_to_nothing(slack_workspace):
    assert await _map(_hook(slack_workspace), "message", "not-an-object") == ()


def test_a_consumer_builds_the_hook_from_the_accessor():
    # A consumer reaches the hook by importing it, not through the
    # VFS: the payload it must build is Slack's own shape, so the
    # call site names the backend either way.
    vfs = SlackVFS(SlackConfig(token="xoxb-t"))
    assert isinstance(SlackEventHook(vfs.accessor), SlackEventHook)
