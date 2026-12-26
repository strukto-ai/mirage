import asyncio
import json
from unittest.mock import AsyncMock

import aiohttp
import pytest

from mirage import Workspace
from mirage.commands.cli.builtin.linear import LINEAR
from mirage.commands.cli.builtin.linear.issue import relation
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.types import CommandSpec
from mirage.core.linear import transport
from mirage.core.linear.errors import LinearAPIError
from mirage.core.linear.queries import RELATION_CREATE_MUTATION
from mirage.errors.types import CommandTimeoutError
from mirage.io.types import materialize
from mirage.policy import Deny, Policy
from tests.fixtures.linear_account import LinearAccount

A = {"id": "iss_a", "identifier": "ENG-1", "title": "First"}
B = {"id": "iss_b", "identifier": "ENG-2", "title": "Second"}
ROW = {"id": "r1", "type": "blocks", "issue": A, "relatedIssue": B}


def page(rows, more=False, cursor=None, incoming=False):
    return {
        "issue": {
            "inverseRelations" if incoming else "relations": {
                "nodes": rows,
                "pageInfo": {"hasNextPage": more, "endCursor": cursor},
            }
        }
    }


async def rendered(result):
    return (await materialize(result[0])).decode()


async def _relate(linear: LinearAccount, source: str, kind: str, target: str):
    """A relation another client made, from ``source`` to ``target``."""
    made = await linear.ask(
        RELATION_CREATE_MUTATION,
        input={"issueId": source, "relatedIssueId": target, "type": kind},
    )
    return made["issueRelationCreate"]["issueRelation"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind,source,target",
    [
        ("BLOCKS", "ISSUE1", "ISSUE2"),
        ("blocked-by", "ISSUE2", "ISSUE1"),
        ("related", "ISSUE1", "ISSUE2"),
        ("duplicate", "ISSUE1", "ISSUE2"),
    ],
)
async def test_add_resolves_both_operands_and_preserves_direction(
    linear_account, client, kind, source, target
):
    stored = "blocks" if kind.lower() == "blocked-by" else kind.lower()
    result = await rendered(
        await relation.add(
            client,
            [],
            ["eng-1", kind, "https://linear.app/acme/issue/ENG-2/title"],
            Context(),
        )
    )
    assert result == f"✓ Created relation ENG-1 {kind.lower()} ENG-2\n"
    assert await linear_account.asked() == [
        ("GetIssueId", {"issueId": "ENG-1"}),
        ("GetIssueId", {"issueId": "ENG-2"}),
        (
            "CreateIssueRelation",
            {
                "input": {
                    "issueId": source,
                    "relatedIssueId": target,
                    "type": stored,
                }
            },
        ),
    ]


@pytest.mark.parametrize(
    "reference,expected",
    [
        ("123A-42", "123A-42"),
        ("eng-1", "ENG-1"),
        ("https://linear.app:443/acme/issue/ENG-1", "ENG-1"),
        ("http://linear.app:80/acme/issue/ENG-1", "ENG-1"),
        ("https://linear.app/acme/x/../issue/ENG-1", "ENG-1"),
        ("https://linear.app/acme/x/%2e%2e/issue/ENG-1", "ENG-1"),
        ("www.linear.app/acme/issue/eng-1/title#comment-deadbeef", "ENG-1"),
        ("https://linear.app/acme/issue/ENG%2D1/title", "ENG-1"),
        (
            "123e4567-e89b-12d3-a456-426614174000",
            "123e4567-e89b-12d3-a456-426614174000",
        ),
        ("iss_plat1", "iss_plat1"),
    ],
)
def test_reference_forms(reference, expected):
    assert relation.prepare_reference(reference) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "texts",
    [
        ["ENG-1", "similar", "ENG-2"],
        ["ENG-1", "blocks", "ENG-0"],
        ["ENG-1", "blocks", "https://linear.app../acme/issue/ENG-2"],
        ["ENG-1", "blocks", "https://linear.app/acme/issue/%FF"],
        ["ENG-1", "blocks", "https://evil.test/acme/issue/ENG-2"],
        ["ENG-1", "blocks", "https://linear.app:123/acme/issue/ENG-2"],
        ["ENG-1", "blocks", "https://linear.app/acme/issue/ENG-2#bad"],
        ["ENG-1", "blocks"],
        ["ENG-1", "blocks", "ENG-2", "extra"],
    ],
)
async def test_invalid_operands_send_no_requests(
    linear_account, client, texts
):
    with pytest.raises(ValueError):
        await relation.add(client, [], texts, Context())
    assert await linear_account.asked() == []


@pytest.mark.asyncio
async def test_list_reads_both_connections_and_marks_incoming_duplicates(
    linear_account, client
):
    await _relate(linear_account, "ISSUE1", "blocks", "ISSUE2")
    await _relate(linear_account, "ISSUE2", "duplicate", "ISSUE1")
    result = await rendered(
        await relation.list_relations(client, [], ["ENG-1"], Context())
    )
    assert result == (
        "Relations for ENG-1: Fix the naïve cache ✨\n\n"
        "Outgoing:\n  ENG-1 blocks ENG-2: Second issue\n\n"
        "Incoming:\n  ENG-1 duplicate ENG-2: Second issue\n"
    )


@pytest.mark.asyncio
async def test_list_hides_incoming_and_outgoing_relations_outside_scope(
    linear_account,
):
    await _relate(linear_account, "ISSUE1", "blocks", "ISSUE2")
    await _relate(linear_account, "ISSUE1", "blocks", "ISSUE9")
    await _relate(linear_account, "ISSUE9", "duplicate", "ISSUE1")
    scoped = linear_account.client(team_ids=["TEAM1"])
    try:
        result = await rendered(
            await relation.list_relations(scoped, [], ["ENG-1"], Context())
        )
        assert result == (
            "Relations for ENG-1: Fix the naïve cache ✨\n\n"
            "Outgoing:\n  ENG-1 blocks ENG-2: Second issue\n"
        )
    finally:
        await scoped.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("texts", [[], ["bad"], ["ENG-1", "extra"]])
async def test_list_requires_one_issue(linear_account, client, texts):
    with pytest.raises(UsageError) as exc:
        await relation.list_relations(client, [], texts, Context())
    assert exc.value.exit_code == 2
    assert await linear_account.asked() == []


# Paging past a first page takes more relations than a small world holds,
# so these two answer each page as Linear would, cursor by cursor.
@pytest.mark.asyncio
async def test_list_follows_each_connections_cursor(
    monkeypatch,
    client,
):
    duplicate = {
        **ROW,
        "id": "r2",
        "type": "duplicate",
        "issue": B,
        "relatedIssue": A,
    }
    request = AsyncMock(
        side_effect=[
            {"issue": A},
            page([ROW], True, "out"),
            page([]),
            page([duplicate], True, "in", True),
            page([], incoming=True),
        ]
    )
    monkeypatch.setattr(transport, "graphql_request", request)
    result = await rendered(
        await relation.list_relations(client, [], ["ENG-1"], Context())
    )
    assert result == (
        "Relations for ENG-1: First\n\n"
        "Outgoing:\n  ENG-1 blocks ENG-2: Second\n\n"
        "Incoming:\n  ENG-1 duplicate ENG-2: Second\n"
    )
    assert [
        call.args[2].get("after") for call in request.await_args_list[1:]
    ] == [None, "out", None, "in"]


@pytest.mark.asyncio
async def test_delete_finds_its_relation_on_a_later_page(monkeypatch, client):
    request = AsyncMock(
        side_effect=[
            {"issue": B},
            {"issue": A},
            page([], True, "later"),
            page([ROW]),
            {"issueRelationDelete": {"success": True}},
        ]
    )
    monkeypatch.setattr(transport, "graphql_request", request)
    result = await rendered(
        await relation.delete_relation(
            client,
            [],
            ["ENG-2", "blocked-by", "ENG-1"],
            Context(flags={"yes": True}),
        )
    )
    assert result == "✓ Deleted relation ENG-2 blocked-by ENG-1\n"
    assert request.await_args.args[2] == {"id": "r1"}
    assert request.await_args_list[2].args[2]["issueId"] == "iss_a"


@pytest.mark.asyncio
async def test_delete_finds_the_exact_direction(linear_account, client):
    made = await _relate(linear_account, "ISSUE1", "blocks", "ISSUE2")
    await linear_account.run.record_requests()
    result = await rendered(
        await relation.delete_relation(
            client,
            [],
            ["ENG-2", "blocked-by", "ENG-1"],
            Context(flags={"yes": True}),
        )
    )
    assert result == "✓ Deleted relation ENG-2 blocked-by ENG-1\n"
    asked = await linear_account.asked()
    assert asked[-1] == ("DeleteIssueRelation", {"id": made["id"]})
    assert asked[2][1]["issueId"] == "ISSUE1"


@pytest.mark.asyncio
@pytest.mark.parametrize("exists", [True, False])
async def test_delete_lookup_precedes_noninteractive_confirmation(
    linear_account, client, exists
):
    if exists:
        await _relate(linear_account, "ISSUE1", "blocks", "ISSUE2")
        await linear_account.run.record_requests()
    with pytest.raises(
        UsageError, match="--yes" if exists else "Relation not found"
    ) as exc:
        await relation.delete_relation(
            client, [], ["ENG-1", "blocks", "ENG-2"], Context()
        )
    assert exc.value.exit_code == (2 if exists else 3)
    assert len(await linear_account.asked()) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,code",
    [
        (LinearAPIError("Entity not found: Issue"), 3),
        (LinearAPIError("Unauthorized", status=401), 4),
        (LinearAPIError("Denied", status=403), 4),
        (LinearAPIError("Unavailable", status=503), 5),
    ],
)
async def test_relation_request_exit_codes(monkeypatch, client, failure, code):
    request = AsyncMock(side_effect=[{"issue": A}, failure])
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(UsageError) as exc:
        await relation.add(client, [], ["ENG-1", "blocks", "ENG-2"], Context())
    assert exc.value.exit_code == code
    if code == 3:
        assert "Issue not found: ENG-2" in str(exc.value)
    assert request.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "handler,texts,prior,status,code",
    [
        (relation.add, ["ENG-1", "blocks", "ENG-2"], 0, 401, 4),
        (relation.delete_relation, ["ENG-1", "blocks", "ENG-2"], 1, 503, 5),
        (relation.list_relations, ["ENG-1"], 0, 403, 4),
        (relation.list_relations, ["ENG-1"], 2, 503, 5),
    ],
)
async def test_relation_scope_failures_stop_before_dispatch(
    monkeypatch, linear_account, handler, texts, prior, status, code
):
    scoped = linear_account.client(team_ids=["TEAM1"])
    answers = [{"issue": {"team": {"id": "TEAM1"}}}, {"issue": A}]
    failure = LinearAPIError("scope lookup failed", status=status)
    request = AsyncMock(side_effect=[*answers[:prior], failure])
    monkeypatch.setattr(transport, "graphql_request", request)
    monkeypatch.setattr("mirage.core.linear.paginate.graphql_request", request)
    with pytest.raises(UsageError, match="scope lookup failed") as exc:
        await handler(scoped, [], texts, Context())
    assert exc.value.exit_code == code
    assert request.await_count == prior + 1


# How the client reads a reply a faithful Linear never sends, or a reply
# lost on the way: each is answered in place of the service.
@pytest.mark.asyncio
@pytest.mark.parametrize("cursor", [None, "", "same"])
async def test_relation_pagination_refuses_nonadvancing_cursors(
    monkeypatch, cursor
):
    request = AsyncMock(return_value=page([], True, cursor))
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(LinearAPIError, match="pagination"):
        await transport.list_issue_relations(None, "iss_a")
    assert request.await_count == (2 if cursor == "same" else 1)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload", [{"success": False}, {}, {"success": "yes"}]
)
@pytest.mark.parametrize("operation", ["create", "delete"])
async def test_failed_mutations_are_not_retried(
    monkeypatch, payload, operation
):
    request = AsyncMock(
        return_value={
            "issueRelationCreate"
            if operation == "create"
            else "issueRelationDelete": payload
        }
    )
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(LinearAPIError):
        if operation == "create":
            await transport.issue_relation_create(None, {})
        else:
            await transport.issue_relation_delete(None, "r1")
    assert request.await_count == 1


@pytest.mark.asyncio
async def test_an_unknown_issue_never_mutates(linear_account, client):
    with pytest.raises(UsageError, match="expected struct IssueId") as exc:
        await relation.add(
            client, [], ["ENG-404", "blocks", "ENG-2"], Context()
        )
    assert exc.value.exit_code == 1
    assert [name for name, _ in await linear_account.asked()] == ["GetIssueId"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "responses,shape",
    [
        ([], "ListedIssue"),
        ([{"issue": A}, page([], True, "later")], "OutgoingRelationsPage"),
        ([{"issue": A}, page([])], "IncomingRelationsPage"),
    ],
)
async def test_null_issue_is_a_shape_error(
    monkeypatch, client, responses, shape
):
    request = AsyncMock(side_effect=[*responses, {"issue": None}])
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(UsageError, match=f"expected struct {shape}") as exc:
        await relation.list_relations(client, [], ["ENG-1"], Context())
    assert exc.value.exit_code == 1
    assert request.await_count == len(responses) + 1


@pytest.mark.asyncio
async def test_null_delete_page_never_mutates(monkeypatch, client):
    request = AsyncMock(
        side_effect=[{"issue": B}, {"issue": A}, {"issue": None}]
    )
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(UsageError, match="expected struct FindIssue") as exc:
        await relation.delete_relation(
            client,
            [],
            ["ENG-2", "blocked-by", "ENG-1"],
            Context(flags={"yes": True}),
        )
    assert exc.value.exit_code == 1
    assert request.await_count == 3


@pytest.mark.asyncio
async def test_unrelated_missing_file_propagates(monkeypatch, client):
    failure = FileNotFoundError("unrelated")
    monkeypatch.setattr(
        transport, "graphql_request", AsyncMock(side_effect=failure)
    )
    with pytest.raises(FileNotFoundError) as exc:
        await relation.list_relations(client, [], ["ENG-1"], Context())
    assert exc.value is failure


# Linear always answers a found issue with its id; these hand the client
# an id that is empty or names something else.
@pytest.mark.asyncio
@pytest.mark.parametrize("issue", [{"id": ""}, {"id": "x"}])
async def test_bad_issue_resolution_never_mutates(monkeypatch, issue, client):
    request = AsyncMock(return_value={"issue": issue})
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises((FileNotFoundError, LinearAPIError)):
        await relation.add(client, [], ["ENG-1", "blocks", "ENG-2"], Context())
    assert request.await_count == 1


def test_relation_handlers_preserve_policy_write_classification():
    assert LINEAR.handlers["issue relation add"].write
    assert LINEAR.handlers["issue relation delete"].write
    assert not LINEAR.handlers["issue relation list"].write


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "created", [None, {**ROW, "type": "related"}, {**ROW, "issue": B}]
)
async def test_unconfirmed_created_relation_reports_unknown_outcome_once(
    monkeypatch, created
):
    request = AsyncMock(
        return_value={
            "issueRelationCreate": {"success": True, "issueRelation": created}
        }
    )
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(LinearAPIError, match="outcome is unknown"):
        await transport.issue_relation_create(
            None,
            {"issueId": A["id"], "relatedIssueId": B["id"], "type": "blocks"},
        )
    assert request.await_count == 1


@pytest.mark.asyncio
async def test_actual_shell_policy_refuses_relation_write_before_requests(
    linear_account,
):
    class NoWrites(Policy):
        async def pre_command(self, ctx):
            return Deny("read only") if ctx.write else None

    workspace = Workspace({}, policies=[NoWrites()])
    try:
        workspace.register_cli("linear", LINEAR, linear_account.config())
        result = await workspace.shell(
            "linear issue relation add ENG-1 duplicate ENG-2"
        )
        assert result.exit_code != 0
        assert result.decision.reason == "read only"
    finally:
        await workspace.close()
    assert await linear_account.asked() == []


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["create", "delete"])
@pytest.mark.parametrize(
    "failure",
    [
        aiohttp.ClientConnectionError("reply lost"),
        TimeoutError("reply timed out"),
        json.JSONDecodeError("truncated reply", "", 0),
        LinearAPIError("upstream unavailable", status=503),
    ],
)
async def test_uncertain_request_failure_preserves_cause_without_retry(
    monkeypatch, operation, failure
):
    request = AsyncMock(side_effect=failure)
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(LinearAPIError, match="outcome is unknown") as caught:
        if operation == "create":
            await transport.issue_relation_create(None, {})
        else:
            await transport.issue_relation_delete(None, "r1")
    assert caught.value.__cause__ is failure
    assert request.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["create", "delete"])
@pytest.mark.parametrize(
    "failure",
    [
        LinearAPIError("access denied", status=403),
        LinearAPIError(
            "invalid relation", errors=[{"message": "invalid relation"}]
        ),
    ],
)
async def test_confirmed_service_refusal_is_preserved(
    monkeypatch, operation, failure
):
    request = AsyncMock(side_effect=failure)
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(LinearAPIError) as caught:
        if operation == "create":
            await transport.issue_relation_create(None, {})
        else:
            await transport.issue_relation_delete(None, "r1")
    assert caught.value is failure
    assert request.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["create", "delete"])
@pytest.mark.parametrize(
    "failure", [asyncio.CancelledError(), CommandTimeoutError("linear", 1)]
)
async def test_caller_cancellation_and_budget_timeout_propagate(
    monkeypatch, operation, failure
):
    request = AsyncMock(side_effect=failure)
    monkeypatch.setattr(transport, "graphql_request", request)
    with pytest.raises(type(failure)) as caught:
        if operation == "create":
            await transport.issue_relation_create(None, {})
        else:
            await transport.issue_relation_delete(None, "r1")
    assert caught.value is failure
    assert request.await_count == 1


@pytest.mark.asyncio
async def test_delete_binds_confirmation_to_resolved_spec(
    linear_account, client
):
    await _relate(linear_account, "ISSUE1", "blocks", "ISSUE2")
    await linear_account.run.record_requests()
    with pytest.raises(KeyError, match="not declared"):
        await relation.delete_relation(
            client,
            [],
            ["ENG-1", "blocks", "ENG-2"],
            Context(flags={"yes": True}, spec=CommandSpec(name="delete")),
        )
    assert len(await linear_account.asked()) == 3
