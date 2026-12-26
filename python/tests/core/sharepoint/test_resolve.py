import re

import pytest
from aioresponses import CallbackResult, aioresponses

from mirage.core.sharepoint.client import SharePointClient, SharePointConfig
from mirage.core.sharepoint.resolve import resolve, site_entries
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key

_SITE_ID = "tenant.sharepoint.com,site-guid,web-guid"
_DRIVE_ID = "b!driveXYZ"
_SITES_RE = re.compile(r".*/sites\??.*")


def _client() -> SharePointClient:
    return SharePointClient(SharePointConfig(access_token="tok"))


@pytest.mark.asyncio
async def test_resolve_root():
    path = PathSpec(
        vfs_path=mount_key("/sp/", "/sp"), virtual="/sp/", directory="/sp/"
    )
    result = await resolve(_client(), path)
    assert result.level == "root"


@pytest.mark.asyncio
async def test_resolve_site():
    client = _client()
    client.site_cache["Engineering"] = _SITE_ID
    path = PathSpec(
        vfs_path=mount_key("/sp/Engineering", "/sp"),
        virtual="/sp/Engineering",
        directory="/sp/Engineering",
    )
    result = await resolve(client, path)
    assert result.level == "site"
    assert result.site_id == _SITE_ID


@pytest.mark.asyncio
async def test_resolve_drive():
    client = _client()
    client.site_cache["Engineering"] = _SITE_ID
    client.drive_cache[(_SITE_ID, "Documents")] = _DRIVE_ID
    path = PathSpec(
        vfs_path=mount_key("/sp/Engineering/Documents", "/sp"),
        virtual="/sp/Engineering/Documents",
        directory="/sp/Engineering/Documents",
    )
    result = await resolve(client, path)
    assert result.level == "drive"
    assert result.drive_id == _DRIVE_ID


@pytest.mark.asyncio
async def test_resolve_item():
    client = _client()
    client.site_cache["Engineering"] = _SITE_ID
    client.drive_cache[(_SITE_ID, "Documents")] = _DRIVE_ID
    path = PathSpec(
        vfs_path=mount_key("/sp/Engineering/Documents/sub/file.txt", "/sp"),
        virtual="/sp/Engineering/Documents/sub/file.txt",
        directory="/sp/Engineering/Documents/sub/file.txt",
    )
    result = await resolve(client, path)
    assert result.level == "item"
    assert result.drive_id == _DRIVE_ID
    assert result.item_path == "sub/file.txt"


@pytest.mark.asyncio
async def test_resolve_unknown_site():
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={
                "value": [
                    {
                        "id": "other-id",
                        "displayName": "Other",
                        "name": "other",
                    },
                ]
            },
        )
        path = PathSpec(
            vfs_path=mount_key("/sp/NoSuchSite", "/sp"),
            virtual="/sp/NoSuchSite",
            directory="/sp/NoSuchSite",
        )
        result = await resolve(_client(), path)
    assert result.level == "site"
    assert result.site_id is None


# A drop while Graph answered may be for the very change the reply
# predates: the lookup still gets its answer, and the reply is not kept.
@pytest.mark.asyncio
async def test_a_reply_after_the_mount_dropped_its_caches_is_not_kept():
    client = _client()

    def forget_in_flight(url, **kwargs):
        client.forget()
        return CallbackResult(
            payload={"value": [{"id": _SITE_ID, "displayName": "Engineering"}]}
        )

    path = PathSpec(
        vfs_path=mount_key("/sp/Engineering", "/sp"),
        virtual="/sp/Engineering",
        directory="/sp/Engineering",
    )
    with aioresponses() as m:
        m.get(_SITES_RE, callback=forget_in_flight)
        result = await resolve(client, path)
    assert (result.level, result.site_id) == ("site", _SITE_ID)
    assert client.site_cache == {}


@pytest.mark.asyncio
async def test_site_entries_caches_only_the_listed_name():
    client = _client()
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={
                "value": [
                    {
                        "id": _SITE_ID,
                        "displayName": "Engineering",
                        "name": "eng",
                    }
                ]
            },
        )
        entries = await site_entries(client)
    assert entries == [("Engineering", _SITE_ID)]
    assert client.site_cache["Engineering"] == _SITE_ID
    assert "eng" not in client.site_cache


@pytest.mark.asyncio
@pytest.mark.parametrize("internal", ["engineering", "eng"])
@pytest.mark.parametrize("warm", [False, True])
@pytest.mark.parametrize("scope", ["none", "site", "drive"])
async def test_unscoped_paths_refuse_internal_site_aliases(
    internal, warm, scope
):
    config = {"access_token": "tok"}
    if scope == "site":
        config["site"] = internal
    elif scope == "drive":
        config["drive"] = "Documents"
    client = SharePointClient(SharePointConfig(**config))
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={
                "value": [
                    {
                        "id": _SITE_ID,
                        "displayName": "Engineering",
                        "name": internal,
                    }
                ]
            },
            repeat=True,
        )
        if warm:
            await site_entries(client)
        result = await resolve(
            client, _spec(f"/sp/{internal}/Documents/secret.txt")
        )
    assert (result.level, result.site_id) == ("site", None)


@pytest.mark.asyncio
async def test_an_internal_name_cannot_replace_another_listed_site():
    client = _client()
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={
                "value": [
                    {
                        "id": "other-site",
                        "displayName": "engineering",
                        "name": "other",
                    },
                    {
                        "id": _SITE_ID,
                        "displayName": "Engineering",
                        "name": "engineering",
                    },
                ]
            },
        )
        result = await resolve(client, _spec("/sp/engineering"))
    assert result.site_id == "other-site"


@pytest.mark.asyncio
@pytest.mark.parametrize("key_prefix", [None, "team/reports"])
async def test_scoped_mount_accepts_its_configured_internal_site_name(
    key_prefix,
):
    client = SharePointClient(
        SharePointConfig(
            access_token="tok",
            site="engineering",
            drive="Documents",
            key_prefix=key_prefix,
        )
    )
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={
                "value": [
                    {
                        "id": _SITE_ID,
                        "displayName": "Engineering",
                        "name": "engineering",
                    }
                ]
            },
        )
        m.get(
            re.compile(r".*/sites/.*/drives.*"),
            payload={"value": [{"id": _DRIVE_ID, "name": "Documents"}]},
        )
        first = await resolve(client, _spec("/sp/a.txt"))
        second = await resolve(client, _spec("/sp/b.txt"))
    assert first.item_path == (
        f"{key_prefix}/a.txt" if key_prefix else "a.txt"
    )
    assert (second.drive_id, second.item_path) == (
        _DRIVE_ID,
        f"{key_prefix}/b.txt" if key_prefix else "b.txt",
    )


@pytest.mark.asyncio
async def test_site_without_display_name_is_addressed_by_its_listed_internal_name():
    client = _client()
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={"value": [{"id": _SITE_ID, "name": "engineering"}]},
        )
        assert await site_entries(client) == [("engineering", _SITE_ID)]
        result = await resolve(client, _spec("/sp/engineering"))
    assert result.site_id == _SITE_ID


_TEAM = {
    "id": _SITE_ID,
    "displayName": "Engineering",
    "webUrl": "https://tenant.sharepoint.com/sites/eng",
}
_OTHER = {
    "id": "other-id",
    "displayName": "Other",
    "webUrl": "https://other.sharepoint.com/sites/o",
}


@pytest.mark.asyncio
async def test_site_entries_skips_a_site_nothing_could_address():
    with aioresponses() as m:
        m.get(
            _SITES_RE,
            payload={
                "value": [_TEAM, {"displayName": "No id"}, {"id": "nameless"}]
            },
        )
        entries = await site_entries(_client())
    assert entries == [("Engineering", _SITE_ID)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "tenant_host,names",
    [
        (None, ["Engineering", "Other"]),
        ("tenant.sharepoint.com", ["Engineering"]),
        ("TENANT.sharepoint.com", ["Engineering"]),
    ],
)
async def test_site_entries_keep_the_tenant_host(tenant_host, names):
    client = SharePointClient(
        SharePointConfig(access_token="tok", tenant_host=tenant_host)
    )
    with aioresponses() as m:
        m.get(_SITES_RE, payload={"value": [_TEAM, _OTHER]})
        entries = await site_entries(client)
    assert [name for name, _ in entries] == names


def _scoped_client() -> SharePointClient:
    return SharePointClient(
        SharePointConfig(
            access_token="tok", site="Engineering", drive="Documents"
        )
    )


def _prefix_scoped_client() -> SharePointClient:
    return SharePointClient(
        SharePointConfig(
            access_token="tok",
            site="Engineering",
            drive="Documents",
            key_prefix="/team/reports/",
        )
    )


def _seed_scoped(client: SharePointClient) -> None:
    client.site_cache["Engineering"] = _SITE_ID
    client.drive_cache[(_SITE_ID, "Documents")] = _DRIVE_ID


def _spec(virtual: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(virtual, "/sp"), virtual=virtual, directory=virtual
    )


@pytest.mark.asyncio
async def test_scoped_resolve_root_is_drive_level():
    client = _scoped_client()
    _seed_scoped(client)
    result = await resolve(client, _spec("/sp/"))
    assert result.level == "drive"
    assert result.drive_id == _DRIVE_ID
    assert result.item_path is None


@pytest.mark.asyncio
async def test_scoped_resolve_path_is_drive_relative_item():
    client = _scoped_client()
    _seed_scoped(client)
    result = await resolve(client, _spec("/sp/sub/a.txt"))
    assert result.level == "item"
    assert result.drive_id == _DRIVE_ID
    assert result.item_path == "sub/a.txt"


@pytest.mark.asyncio
async def test_prefix_scoped_resolve_root_is_prefix_item():
    client = _prefix_scoped_client()
    _seed_scoped(client)
    result = await resolve(client, _spec("/sp/"))
    assert result.level == "item"
    assert result.drive_id == _DRIVE_ID
    assert result.item_path == "team/reports"


@pytest.mark.asyncio
async def test_prefix_scoped_resolve_path_is_prefix_relative_item():
    client = _prefix_scoped_client()
    _seed_scoped(client)
    result = await resolve(client, _spec("/sp/sub/a.txt"))
    assert result.level == "item"
    assert result.drive_id == _DRIVE_ID
    assert result.item_path == "team/reports/sub/a.txt"


def test_prefix_scoped_config_rejects_parent_segments():
    with pytest.raises(ValueError, match="must not contain"):
        SharePointConfig(
            access_token="tok",
            site="Engineering",
            drive="Documents",
            key_prefix="team/../private",
        )


@pytest.mark.asyncio
async def test_scoped_resolve_unknown_drive():
    client = _scoped_client()
    client.site_cache["Engineering"] = _SITE_ID
    drives_url = re.compile(r".*/sites/.*/drives.*")
    with aioresponses() as m:
        m.get(drives_url, payload={"value": [{"id": "x", "name": "Other"}]})
        result = await resolve(client, _spec("/sp/a.txt"))
    assert result.level == "drive"
    assert result.drive_id is None
