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

import importlib
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

from mirage import MountBackend, MountMode, Workspace
from mirage.cache.file.config import CacheConfig, RedisCacheConfig
from mirage.cache.index import IndexConfig, RedisIndexConfig
from mirage.commands.cli.mcp import MCPToolsError
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.specs import (
    cli_spec_for,
    register_cli_spec,
    unregister_cli_spec,
)
from mirage.commands.cli.types import CLI, StructuredSource
from mirage.commands.spec.types import CommandSpec
from mirage.config import (
    DiskStoreBlock,
    RedisStoreBlock,
    S3StoreBlock,
    WorkspaceConfig,
    _build_machines,
    build_tool_entries,
    discover_tools,
    load_config,
    machine_tools,
    resolve_secrets,
)
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.types import GraphQLSource
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.types import OpenAPISource
from mirage.execution.ram import RAMExecutionStore
from mirage.execution.redis import RedisExecutionStore
from mirage.io.constants import MAX_MEMORY
from mirage.io.network import network_rule, run_with_network
from mirage.policy.profile import (
    PathsBlock,
    ProfileMount,
    ProfilePolicy,
    SessionProfile,
    VarsBlock,
    command_tree,
)
from mirage.runtime.table import split_machines
from mirage.runtime.types import ScriptSource
from mirage.secrets.config import EnvVar, SecretRef, SecretSource
from mirage.secrets.errors import SecretsError
from mirage.shell.console.redis import RedisConsoleStore
from mirage.types import ReadPolicy, ReadSpec, WritePolicy
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS
from mirage.workspace.mount.namespace import RAMNamespaceStore
from mirage.workspace.mount.namespace.disk import DiskNamespaceStore
from mirage.workspace.mount.namespace.redis import RedisNamespaceStore
from mirage.workspace.mount.namespace.store import RecordNamespaceStore
from mirage.workspace.store import (
    DiskWorkspaceStateStore,
    RAMWorkspaceStateStore,
    RedisWorkspaceStateStore,
)
from tests.fixtures.graphql_server import served_graphql
from tests.fixtures.mcp_server import TOKEN, served_mcp
from tests.fixtures.mcp_stdio import LocalMachine, stdio_server
from tests.fixtures.openapi_server import SPEC as OPENAPI_SPEC
from tests.fixtures.openapi_server import served_openapi

FIXTURES = Path(__file__).parent / "fixtures"


def test_load_minimal_yaml():
    cfg = load_config(FIXTURES / "minimal.yaml")
    assert isinstance(cfg, WorkspaceConfig)
    assert set(cfg.mounts) == {"/"}
    assert cfg.mounts["/"].vfs == "ram"
    assert cfg.mounts["/"].mode == MountMode.WRITE
    assert cfg.cache is None


@pytest.mark.asyncio
async def test_load_full_yaml_with_env_interpolation():
    env = {
        "TEST_BUCKET": "my-test-bucket",
        "TEST_AWS_KEY": "AKIAEXAMPLE",
        "TEST_AWS_SECRET": "secret",
    }
    cfg = load_config(FIXTURES / "full.yaml", env=env)
    assert cfg.mode == MountMode.WRITE
    assert cfg.read is None
    assert isinstance(cfg.cache, CacheConfig)
    assert cfg.cache.limit == "256MB"
    assert cfg.mounts["/s3"].config["bucket"] == "my-test-bucket"
    assert cfg.mounts["/s3"].config["aws_access_key_id"] == "AKIAEXAMPLE"
    assert cfg.mounts["/"].backend is MountBackend.FUSE
    assert cfg.mounts["/"].mountpoint == "/tmp/mirage-fuse-full"
    assert cfg.kernel_mounts() == {
        "/": (MountBackend.FUSE, "/tmp/mirage-fuse-full")
    }
    assert "kernel_mounts" not in cfg.to_workspace_kwargs()


def test_an_nfs_backend_is_a_kernel_mount():
    cfg = load_config(
        {
            "mounts": {
                "/project": {
                    "vfs": "disk",
                    "mode": "read",
                    "config": {"root": "/srv/project"},
                    "backend": "nfs",
                    "mountpoint": "/tmp/mirage-project",
                }
            }
        }
    )
    assert cfg.mounts["/project"].backend is MountBackend.NFS
    assert cfg.kernel_mounts() == {
        "/project": (MountBackend.NFS, "/tmp/mirage-project")
    }


def test_missing_env_var_raises_with_full_list():
    with pytest.raises(ValueError, match="missing environment variables"):
        load_config(FIXTURES / "full.yaml", env={})


def test_redis_cache_discriminated_union():
    cfg = load_config(FIXTURES / "redis_cache.yaml")
    assert isinstance(cfg.cache, RedisCacheConfig)
    assert cfg.cache.url == "redis://localhost:6379/3"
    assert cfg.cache.key_prefix == "test_cache:"


@pytest.mark.asyncio
async def test_to_workspace_kwargs_yields_constructible_workspace():
    cfg = load_config(FIXTURES / "minimal.yaml")
    kwargs = cfg.to_workspace_kwargs()
    assert "/" in kwargs["mounts"]
    mount = kwargs["mounts"]["/"]
    assert isinstance(mount.vfs, RAMVFS)
    assert mount.mode == MountMode.WRITE
    ws = Workspace(**kwargs)
    assert ws is not None


@pytest.mark.parametrize(
    ("block", "expected"),
    [
        ({}, MAX_MEMORY),
        ({"max_memory": "8MB"}, 8 << 20),
        ({"max_memory": None}, None),
    ],
)
def test_max_memory_reaches_the_workspace(block, expected):
    cfg = WorkspaceConfig.model_validate(
        {"mounts": {"/": {"vfs": "ram"}}, **block}
    )
    ws = Workspace(**cfg.to_workspace_kwargs())
    memory = ws.registry.memory
    assert (None if memory is None else memory.limit) == expected


def test_max_memory_must_be_a_size():
    with pytest.raises(ValueError, match="max_memory must be a size"):
        WorkspaceConfig.model_validate(
            {"mounts": {"/": {"vfs": "ram"}}, "max_memory": "lots"}
        )


@pytest.mark.parametrize(
    ("block", "expected"),
    [
        ({}, True),
        ({"network": False}, False),
        (
            {
                "network": {
                    "allowed_domains": ["*.github.com", "10.0.0.0/8"],
                    "denied_domains": ["*:22"],
                }
            },
            {
                "allowed_domains": ["*.github.com", "10.0.0.0/8"],
                "denied_domains": ["*:22"],
            },
        ),
    ],
)
def test_network_reaches_the_workspace(block, expected):
    cfg = WorkspaceConfig.model_validate(
        {"mounts": {"/": {"vfs": "ram"}}, **block}
    )
    ws = Workspace(**cfg.to_workspace_kwargs())
    assert ws.network == expected
    assert (ws.registry.network is None) == (expected is True)


@pytest.mark.parametrize(
    ("network", "message"),
    [
        ("off", "network is true, false or"),
        ({"deny": ["10.0.0.0/8"]}, "network is true, false or"),
        ({"allow": ["10.0.0.0/8"]}, "network is true, false or"),
        ({}, "network is true, false or"),
        ({"allowed_domains": ["10.0.0.0/33"]}, "is not an address, a range"),
        ({"denied_domains": ["example.com:0"]}, "is not an address, a range"),
    ],
)
def test_network_must_be_a_setting(network, message):
    with pytest.raises(ValueError, match=message):
        WorkspaceConfig.model_validate(
            {"mounts": {"/": {"vfs": "ram"}}, "network": network}
        )


def test_system_time_reaches_the_workspace(tmp_path):
    # Unquoted, as YAML 1.2 reads it: text, not a timestamp.
    path = tmp_path / "ws.yaml"
    path.write_text(
        "mounts:\n  /:\n    vfs: ram\nsystem_time: 2026-03-02T09:00:00Z\n"
    )
    cfg = load_config(path)
    assert cfg.system_time == "2026-03-02T09:00:00Z"
    ws = Workspace(**cfg.to_workspace_kwargs())
    assert ws.system_time == "2026-03-02T09:00:00Z"


def test_system_time_must_be_an_instant():
    with pytest.raises(ValueError, match="is not an ISO 8601 instant"):
        WorkspaceConfig.model_validate(
            {"mounts": {"/": {"vfs": "ram"}}, "system_time": "2026-03-02"}
        )


@pytest.mark.asyncio
async def test_to_workspace_kwargs_emits_redis_cache_config():
    cfg = load_config(FIXTURES / "redis_cache.yaml")
    kwargs = cfg.to_workspace_kwargs()
    assert isinstance(kwargs["cache"], RedisCacheConfig)
    assert kwargs["cache"].url == "redis://localhost:6379/3"


def _on_redis(workspace_id: str) -> Workspace:
    """A workspace whose YAML puts its cache and index on Redis, naming no
    prefix.

    Args:
        workspace_id (str): the workspace's id.
    """
    cfg = load_config(
        {
            "workspace_id": workspace_id,
            "cache": {"type": "redis"},
            "index": {"type": "redis"},
            "mounts": {"/m": {"vfs": "ram"}},
        }
    )
    return Workspace(**cfg.to_workspace_kwargs())


# A redis cache or index block that names no prefix keeps its keys to its
# workspace, so two workspaces on one server never read each other's files.
def test_a_redis_block_without_a_prefix_is_its_workspaces_own():
    for workspace_id in ("w1", "w2"):
        ws = _on_redis(workspace_id)
        assert ws._cache._data_prefix == f"mirage:cache:{workspace_id}:data:"
        index = ws.mount("/m/").index_store
        assert index._key_prefix == f"mirage:index:{workspace_id}:"


@pytest.mark.parametrize(
    "block, hint",
    [
        ({"cache": {"type": "redis"}}, "RedisCacheConfig requires"),
        ({"index": {"type": "redis"}}, "RedisIndexConfig requires"),
        ({"store": {"type": "redis"}}, "A redis store requires"),
        (
            {"store": {"type": "ram", "execution": {"type": "redis"}}},
            "A redis store requires",
        ),
    ],
    ids=["cache", "index", "store", "store-group"],
)
def test_a_redis_block_without_the_extra_names_it(monkeypatch, block, hint):
    monkeypatch.setitem(sys.modules, "redis", None)
    cfg = load_config({**block, "mounts": {"/m": {"vfs": "ram"}}})
    with pytest.raises(
        ImportError,
        match=f"^{hint} the 'redis' extra. "
        r"Install with: pip install mirage-ai\[redis\]$",
    ):
        Workspace(**cfg.to_workspace_kwargs())


def test_a_ram_config_loads_no_redis():
    subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys\n"
            "from mirage import Workspace\n"
            "from mirage.config import load_config\n"
            "cfg = load_config({'mounts': {'/': {'vfs': 'ram'}}})\n"
            "Workspace(**cfg.to_workspace_kwargs())\n"
            "assert 'redis' not in sys.modules\n",
        ],
        check=True,
    )


@pytest.mark.asyncio
async def test_to_workspace_kwargs_emits_ram_cache_config():
    cfg = load_config(
        {
            "cache": {"type": "ram", "limit": "128MB"},
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    kwargs = cfg.to_workspace_kwargs()
    assert isinstance(kwargs["cache"], CacheConfig)
    assert not isinstance(kwargs["cache"], RedisCacheConfig)
    assert kwargs["cache"].limit == "128MB"


@pytest.mark.asyncio
async def test_store_redis_block_builds_redis_provider():
    cfg = load_config(
        {
            "store": {
                "type": "redis",
                "url": "redis://localhost:6379/4",
                "key_prefix": "test_store:",
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    assert cfg.store is not None
    assert cfg.store.key_prefix == "test_store:"
    kwargs = cfg.to_workspace_kwargs()
    assert isinstance(kwargs["store"], RedisWorkspaceStateStore)
    assert isinstance(kwargs["store"].namespace("ws1"), RedisNamespaceStore)


@pytest.mark.asyncio
async def test_store_ram_block_builds_ram_provider():
    cfg = load_config(
        {
            "store": {"type": "ram"},
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    kwargs = cfg.to_workspace_kwargs()
    assert isinstance(kwargs["store"], RAMWorkspaceStateStore)
    assert kwargs["owns_store"] is True
    assert isinstance(kwargs["store"].namespace("ws1"), RAMNamespaceStore)


@pytest.mark.asyncio
async def test_store_disk_block_builds_disk_provider(tmp_path):
    cfg = load_config(
        {
            "store": {
                "type": "disk",
                "root": str(tmp_path),
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    assert cfg.store is not None
    assert cfg.store.root == str(tmp_path)
    kwargs = cfg.to_workspace_kwargs()
    assert isinstance(kwargs["store"], DiskWorkspaceStateStore)
    assert kwargs["owns_store"] is True
    assert isinstance(kwargs["store"].namespace("ws1"), DiskNamespaceStore)


@pytest.mark.asyncio
async def test_store_disk_group_override(tmp_path):
    cfg = load_config(
        {
            "store": {
                "type": "ram",
                "sessions": {
                    "type": "disk",
                    "root": str(tmp_path),
                },
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    assert isinstance(cfg.store.sessions, DiskStoreBlock)
    store = cfg.to_workspace_kwargs()["store"]
    assert isinstance(store, RAMWorkspaceStateStore)
    assert isinstance(store.sessions("ws1"), RecordNamespaceStore)


@pytest.mark.asyncio
async def test_store_group_override_redirects_one_plane(tmp_path):
    cfg = load_config(
        {
            "store": {
                "type": "ram",
                "logs": {"type": "disk", "root": str(tmp_path)},
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    store = cfg.to_workspace_kwargs()["store"]
    assert isinstance(store, RAMWorkspaceStateStore)
    assert isinstance(store.namespace("ws1"), RAMNamespaceStore)
    assert type(store.observer("ws1")).__name__ == "DiskObserverStore"


def test_history_is_never_on_redis():
    with pytest.raises(ValueError, match="store.logs` cannot be redis"):
        load_config(
            {
                "store": {"type": "ram", "logs": {"type": "redis"}},
                "mounts": {"/": {"vfs": "ram"}},
            }
        )


@pytest.mark.asyncio
async def test_a_redis_store_keeps_history_on_disk_under_its_root(tmp_path):
    cfg = load_config(
        {
            "store": {"type": "redis", "root": str(tmp_path)},
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    store = cfg.to_workspace_kwargs()["store"]
    await store.observer("ws1").append("/d/s.jsonl", b"{}\n")
    other = load_config(
        {
            "store": {
                "type": "redis",
                "root": str(tmp_path),
                "key_prefix": "b:",
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    ).to_workspace_kwargs()["store"]
    await other.observer("ws1").append("/d/s.jsonl", b"[]\n")
    written = sorted(
        p.read_bytes()
        for p in tmp_path.glob("redis/*/workspaces/ws1/history/d/s.jsonl")
    )
    assert written == [b"[]\n", b"{}\n"]
    await store.close()
    await other.close()


@pytest.mark.asyncio
async def test_store_s3_sessions_group_builds_s3_provider():
    cfg = load_config(
        {
            "store": {
                "type": "ram",
                "sessions": {
                    "type": "s3",
                    "bucket": "state-bucket",
                    "region": "us-east-1",
                    "key_prefix": "mirage/",
                },
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    assert isinstance(cfg.store.sessions, S3StoreBlock)
    store = cfg.to_workspace_kwargs()["store"]
    assert isinstance(store, RAMWorkspaceStateStore)
    assert isinstance(store.namespace("ws1"), RAMNamespaceStore)
    assert isinstance(store.sessions("ws1"), RecordNamespaceStore)


@pytest.mark.asyncio
async def test_workspace_id_passes_through():
    cfg = load_config(
        {
            "workspace_id": "agent-ws-7",
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    assert cfg.to_workspace_kwargs()["workspace_id"] == "agent-ws-7"


def test_store_block_rejects_unknown_field():
    with pytest.raises(Exception):
        load_config(
            {
                "store": {"type": "ram", "ttl": 600},
                "mounts": {"/": {"vfs": "ram"}},
            }
        )


def test_dict_source_works_too():
    cfg = load_config({"mounts": {"/": {"vfs": "ram"}}})
    assert "/" in cfg.mounts


def test_unknown_mount_field_rejected():
    with pytest.raises(Exception):
        load_config(
            {
                "mounts": {"/": {"vfs": "ram", "bogus_field": 1}},
            }
        )


@pytest.mark.asyncio
async def test_workspace_built_from_config_executes_command():
    cfg = load_config(FIXTURES / "minimal.yaml")
    kwargs = cfg.to_workspace_kwargs()
    ws = Workspace(**kwargs)
    result = await ws.shell("echo hello")
    assert result.exit_code == 0
    assert (result.stdout or b"").startswith(b"hello")


def test_round_trip_dict_source_matches_yaml(tmp_path):
    yaml_text = "mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n"
    p = tmp_path / "x.yaml"
    p.write_text(yaml_text, encoding="utf-8")
    from_yaml = load_config(p)
    from_dict = load_config({"mounts": {"/": {"vfs": "ram", "mode": "WRITE"}}})
    assert from_yaml.model_dump() == from_dict.model_dump()


@pytest.mark.asyncio
async def test_vfs_built_via_registry_has_correct_type():
    cfg = load_config(
        {
            "mounts": {
                "/s3": {
                    "vfs": "s3",
                    "mode": "READ",
                    "config": {
                        "bucket": "b",
                        "region": "us-east-1",
                        "aws_access_key_id": "k",
                        "aws_secret_access_key": "s",
                    },
                },
            },
        }
    )
    kwargs = cfg.to_workspace_kwargs()
    mount = kwargs["mounts"]["/s3"]
    assert isinstance(mount.vfs, S3VFS)
    assert mount.mode == MountMode.READ


@pytest.mark.asyncio
async def test_script_paths_resolve_against_config_dir(tmp_path):
    (tmp_path / "route.py").write_text("print('{}')")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
route_policy: {script: route.py, runtime: monty}
""")
    cfg = load_config(cfg_file)
    kwargs = cfg.to_workspace_kwargs()
    assert kwargs["route_policy"] == ProfilePolicy(
        script=ScriptSource("print('{}')"), runtime="monty"
    )


def test_a_runtime_takes_max_memory_as_a_size_or_bytes():
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "machines": {
                "monty": {
                    "provider": "in_process",
                    "runtime": "monty",
                    "max_memory": 1048576,
                }
            },
        }
    )
    monty = cfg.to_workspace_kwargs()["machines"]["monty"]
    assert monty.config.max_memory == 1048576
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "machines": {
                "monty": {
                    "provider": "in_process",
                    "runtime": "monty",
                    "max_memory": "lots",
                }
            },
        }
    )
    with pytest.raises(ValueError, match="max_memory must be a size"):
        cfg.to_workspace_kwargs()


def e2b_config(api_key, provider="e2b", **extra):
    return load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "machines": {
                "box": {
                    "provider": provider,
                    "sandbox_id": "sbx-1",
                    "api_key": api_key,
                }
            },
            **extra,
        },
        env={},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["e2b", "daytona"])
async def test_a_machine_credential_reads_a_pointer(monkeypatch, provider):
    monkeypatch.setenv("E2B_TEST_KEY", "key_from_env")
    cfg = await resolve_secrets(
        e2b_config({"from": "env", "key": "E2B_TEST_KEY"}, provider)
    )
    kwargs = cfg.to_workspace_kwargs()
    box = kwargs["machines"]["box"]
    assert box.provider == provider
    assert box.config.api_key == "key_from_env"
    assert box.config.sandbox_id == "sbx-1"
    assert box.config.captures is None


@pytest.mark.asyncio
async def test_a_machine_pointer_builds_the_source_it_names(tmp_path):
    # Only the machine names the instance, so it is built for it alone.
    (tmp_path / ".env").write_text("E2B_API_KEY=e2b_from_dotenv\n")
    secrets = {"team": {"source": "dotenv", "config": {"path": "unused"}}}
    cfg = await resolve_secrets(
        e2b_config(
            {
                "from": "team",
                "ref": str(tmp_path / ".env"),
                "key": "E2B_API_KEY",
            },
            secrets=secrets,
        )
    )
    e2b = cfg.to_workspace_kwargs()["machines"]["box"]
    assert e2b.config.api_key == "e2b_from_dotenv"


@pytest.mark.asyncio
async def test_a_machine_pointer_missing_its_field_names_the_machine(
    monkeypatch,
):
    monkeypatch.delenv("E2B_TEST_KEY", raising=False)
    with pytest.raises(SecretsError, match=r"machines\.box\.api_key"):
        await resolve_secrets(
            e2b_config({"from": "env", "key": "E2B_TEST_KEY"})
        )


@pytest.mark.asyncio
async def test_the_ssh_machine_private_key_reads_a_pointer(monkeypatch):
    monkeypatch.setenv("SSH_TEST_KEY", "key-from-env")
    cfg = await resolve_secrets(
        load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "machines": {
                    "gpu": {
                        "provider": "ssh",
                        "host": "box",
                        "private_key": {"from": "env", "key": "SSH_TEST_KEY"},
                    }
                },
            },
            env={},
        )
    )
    ssh = cfg.to_workspace_kwargs()["machines"]["gpu"]
    assert str(ssh.machine) == "ssh:gpu"
    assert ssh.config.private_key == "key-from-env"


def e2b_mount_type(mount_type):
    return load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "machines": {
                "box": {
                    "provider": "e2b",
                    "sandbox_id": "sbx-1",
                    "mount_type": mount_type,
                }
            },
        },
        env={},
    )


@pytest.mark.asyncio
async def test_a_machine_refusal_never_quotes_a_value_read_from_a_secret(
    monkeypatch,
):
    monkeypatch.setenv("E2B_TEST_MOUNT", "sekret-mount")
    cfg = await resolve_secrets(
        e2b_mount_type({"from": "env", "key": "E2B_TEST_MOUNT"})
    )
    with pytest.raises(ValueError, match="mount_type must be one of") as info:
        cfg.to_workspace_kwargs()
    assert "sekret" not in str(info.value)
    assert "***" in str(info.value)
    assert info.value.__cause__ is None
    assert info.value.__suppress_context__


@pytest.mark.asyncio
async def test_a_machine_refusal_still_quotes_a_literal():
    cfg = await resolve_secrets(e2b_mount_type("sshh"))
    with pytest.raises(ValueError, match="not 'sshh'"):
        cfg.to_workspace_kwargs()


@pytest.mark.asyncio
async def test_js_script_path_stamps_the_language(tmp_path):
    (tmp_path / "pager.js").write_text("null")
    (tmp_path / "pager.mjs").write_text("null")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  pager: {source: {script: pager.js}, machine: in_process, runtime: quickjs}
  modpager: {source: {script: pager.mjs}, machine: in_process, runtime: quickjs}
""")
    cfg = load_config(cfg_file)
    kwargs = cfg.to_workspace_kwargs()
    pager = kwargs["tools"]["pager"]["spec"]
    assert pager.script == ScriptSource("null", language="js")
    modpager = kwargs["tools"]["modpager"]["spec"]
    assert modpager.script == ScriptSource("null", language="js", module=True)


PROTECTED = {
    "decision": "deny",
    "reason": "production data is protected",
    "paths": ["/repo/prod/*"],
}


def test_permissions_document_maps_to_workspace_kwargs(tmp_path):
    # `mounts:` is infrastructure and `profiles:` is every permission
    # the deployment states, including the per-mount ones; there is no
    # workspace `permissions:` block and no `permissions:` on a mount.
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /repo:
    vfs: ram
  /scratch:
    vfs: ram
    mode: rwx
profile: reviewer
profiles:
  default:
    cwd: /scratch
    env: {PAGER: cat}
    mounts:
      /repo: r
      /scratch: rwx
    commands:
      rm:
        decision: deny
        reason: production data is protected
        paths: ["/repo/prod/*"]
      mv:
        decision: deny
        reason: production data is protected
        paths: ["/repo/prod/*"]
      python3: deny
    paths:
      hide: ["/scratch/finance"]
  reviewer:
    mounts:
      /repo:
        mode: r
        paths:
          hide: ["/repo/*.pem", "/repo/.env"]
    paths:
      hide: ["/repo/docs/internal"]
    vars:
      hide: ["AWS_*", SLACK_TOKEN]
""")
    cfg = load_config(cfg_file)
    kwargs = cfg.to_workspace_kwargs()
    assert "permissions" not in kwargs
    assert kwargs["profile"] == "reviewer"
    assert kwargs["profiles"]["default"] == SessionProfile(
        cwd="/scratch",
        env={"PAGER": "cat"},
        mounts={
            "/repo": ProfileMount(mode=MountMode.READ),
            "/scratch": ProfileMount(mode=MountMode.EXEC),
        },
        commands=command_tree(
            {
                "rm": PROTECTED,
                "mv": PROTECTED,
                "python3": "deny",
            }
        ),
        paths=PathsBlock(hide=("/scratch/finance",)),
    )
    assert kwargs["profiles"]["reviewer"] == SessionProfile(
        mounts={
            "/repo": ProfileMount(
                mode=MountMode.READ,
                paths=PathsBlock(hide=("/repo/*.pem", "/repo/.env")),
            )
        },
        paths=PathsBlock(hide=("/repo/docs/internal",)),
        vars=VarsBlock(hide=("AWS_*", "SLACK_TOKEN")),
    )


def test_permissions_document_end_to_end_from_yaml(tmp_path):
    import asyncio

    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /repo:
    vfs: ram
    mode: rwx
profiles:
  default:
    mounts:
      /repo:
        paths:
          hide: ["/repo/.env"]
    commands:
      rm:
        decision: deny
        reason: no deletes in the repo
        paths: ["/repo"]
  reviewer:
    cwd: /repo
    mounts: {/repo: r}
""")
    ws = Workspace(**load_config(cfg_file).to_workspace_kwargs())

    async def run():
        await ws.shell("printf S=1 > /repo/.env; printf x > /repo/f")
        hidden = await ws.shell("cat /repo/.env")
        refused = await ws.shell("rm /repo/f")
        ws.create_session("r", profile="reviewer")
        where = await ws.shell("pwd", session_id="r")
        readonly = await ws.shell("printf y > /repo/g", session_id="r")
        return hidden, refused, await where.stdout_str(), readonly

    hidden, refused, where, readonly = asyncio.run(run())
    assert hidden.exit_code != 0
    assert refused.exit_code == 1
    assert (
        refused.stderr == b"rm: cannot remove '/repo/f': Permission denied\n"
    )
    assert refused.decision is not None
    assert refused.decision.reason == "no deletes in the repo"
    assert where == "/repo\n"
    assert readonly.exit_code != 0


def test_unknown_profile_fields_fail_loud(tmp_path):
    with pytest.raises(ValueError):
        load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "profiles": {"a": {"hidden_paths": {"paths": ["/x"]}}},
            }
        )
    # A mount states infrastructure only, and there is no workspace
    # permissions block: both used to be a second place to write a rule.
    for bad in (
        {"permissions": {"commands": {"*": "deny", "ls": "allow"}}},
        {"profiles": {"a": {"extends": "default"}}},
    ):
        with pytest.raises(ValueError):
            load_config({"mounts": {"/data": {"vfs": "ram"}}, **bad})
    with pytest.raises(ValueError):
        load_config(
            {
                "mounts": {
                    "/data": {
                        "vfs": "ram",
                        "permissions": {"paths": {"hide": ["/data/x"]}},
                    }
                },
            }
        )


def test_a_named_default_profile_must_exist(tmp_path):
    with pytest.raises(ValueError, match="unknown profile 'gone'"):
        load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "profile": "gone",
                "profiles": {"a": {"cwd": "/data"}},
            }
        )


@pytest.mark.asyncio
async def test_tools_section_parses_and_maps_to_kwargs():
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "tools": {
                "sl": {
                    "source": {"cli": "slack"},
                    "machine": "in_process",
                    "config": {"token": "x"},
                },
                "bare": {"source": {"cli": "gws"}, "machine": "in_process"},
            },
        }
    )
    kwargs = cfg.to_workspace_kwargs()
    tools = kwargs["tools"]
    assert set(tools) == {"sl", "bare"}
    for name, spec, config in (
        ("sl", "slack", {"token": "x"}),
        ("bare", "gws", {}),
    ):
        assert tools[name]["spec"] is cli_spec_for(spec)
        assert tools[name]["config"] == config
        interfaces = tools[name]["interfaces"]
        assert interfaces.alias == name and interfaces.shell
        assert interfaces.code_mode and not interfaces.mcp


def test_prepared_tools_keep_the_cli_checked_during_configuration():
    spec = CommandSpec(name="reporter")
    original = CLI(spec=spec, script=ScriptSource("print(1)"))
    program = CLI(spec=spec, machine="box", program="/opt/reporter")
    tool = {"source": {"cli": "reporter"}}
    config = load_config(
        {
            "mounts": {},
            "tools": {
                "bare": tool,
                "shared": {
                    **tool,
                    "interfaces": {"cli": "reports", "mcp": True},
                },
            },
        }
    )
    register_cli_spec(original)
    try:
        kwargs = config.to_workspace_kwargs()
    finally:
        unregister_cli_spec("reporter")
    register_cli_spec(program)
    try:
        with pytest.raises(
            ValueError, match="runs on 'box', not 'in_process'"
        ):
            config.to_workspace_kwargs()
        with Workspace(**kwargs) as ws:
            bare = ws.clis()["bare"]
            assert bare.cli is original and bare.code_mode
            shared = ws.clis()["reports"]
            assert shared.cli is original and shared.mcp and shared.code_mode
    finally:
        unregister_cli_spec("reporter")


@pytest.mark.asyncio
async def test_code_mode_and_mcp_are_independent_per_cli_install():
    git = {"source": {"cli": "git"}}
    cfg = load_config(
        {
            "mounts": {"/": {"vfs": "ram"}},
            "tools": {
                "git": {
                    **git,
                    "interfaces": {"code_mode": False, "mcp": True},
                },
                "other": git,
                "private": {**git, "interfaces": {"cli": False, "mcp": True}},
                "repository": {
                    **git,
                    "interfaces": {"cli": "repo", "code_mode": False},
                },
            },
        }
    )
    ws = Workspace(**cfg.to_workspace_kwargs())
    try:
        session = await ws.session("agent")
        functions = session.tool_functions("code")
        tools = session.tools.mcp
        for name in ("git", "other", "private", "repo"):
            status = f"mcp__{name}__status"
            assert (status in tools) == (name in {"git", "private"})
            assert (status in functions) == (name in {"other", "private"})
        assert (await session.shell("git --help")).exit_code == 0
        assert (await session.shell("repo --help")).exit_code == 0
        assert (await session.shell("private --help")).exit_code == 127
    finally:
        await ws.close()


@pytest.mark.parametrize("flag", ["code_mode", "mcp"])
def test_cli_visibility_requires_a_boolean(flag):
    with pytest.raises(ValueError, match=flag):
        load_config(
            {
                "mounts": {"/": {"vfs": "ram"}},
                "tools": {
                    "git": {
                        "source": {"cli": "git"},
                        "machine": "in_process",
                        "interfaces": {flag: "false"},
                    }
                },
            }
        )


def test_sandbox_program_requires_explicit_code_mode():
    tool = {"source": {"program": "/opt/bin/reports"}, "machine": "box"}
    config = load_config(
        {
            "mounts": {},
            "machines": {"box": {"provider": "docker", "container": "test"}},
            "tools": {
                "reports": tool,
                "enabled": {**tool, "interfaces": {"code_mode": True}},
            },
        }
    )
    entries = config.to_workspace_kwargs()["tools"]
    for name in ("reports", "enabled"):
        cli = entries[name]["spec"]
        settings = entries[name]["config"]
        assert (cli.program, cli.machine, settings) == (
            "/opt/bin/reports",
            "box",
            {},
        )
        assert entries[name]["interfaces"].code_mode is (name == "enabled")


@pytest.mark.parametrize(
    "block",
    [
        {"source": {"program": "reports"}},
        {"source": {"program": "reports"}, "machine": "missing"},
        {
            "source": {"program": "reports"},
            "machine": "box",
            "runtime": "monty",
        },
        {
            "source": {"program": "reports"},
            "machine": "box",
            "config": {"arg": 1},
        },
        {"source": {"cli": "mcp"}},
        {"source": {"mcp": {"from": "env", "key": "SECRET"}}},
        {"source": {"mcp": "http://example.test"}, "config": {"url": "x"}},
        {"source": {"mcp": "http://example.test"}, "config": {"flags": True}},
        {"source": {"mcp": "http://example.test"}, "config": {"headers": "x"}},
        {"source": {"openapi": "api.yaml"}, "config": {"spec": "x"}},
        {"source": {"cli": "git"}, "interfaces": {"cli": "bad name"}},
        {"source": {"unknown": "x"}},
        {"source": {"mcp": {"command": "server"}}},
        {"source": {"mcp": {"command": "server"}}, "machine": "missing"},
        {"source": {"mcp": {"command": "server"}}, "machine": "host"},
        {
            "source": {"mcp": {"command": "server"}},
            "machine": "box",
            "runtime": "monty",
        },
        {
            "source": {"mcp": {"command": "server"}},
            "machine": "box",
            "config": {"auth": {"type": "bearer", "token": "t"}},
        },
        {"source": {"mcp": {"command": " "}}, "machine": "box"},
        {
            "source": {"mcp": {"command": "server", "env": {}}},
            "machine": "box",
        },
        {
            "source": {"mcp": {"command": "server", "args": "-v"}},
            "machine": "box",
        },
        {
            "source": {"mcp": {"command": "server", "cwd": 1}},
            "machine": "box",
        },
        {
            "source": {"mcp": {"command": "server"}},
            "machine": "box",
            "config": {"env": "TOKEN=t"},
        },
    ],
)
def test_bad_tool_is_rejected_before_discovery(block):
    with pytest.raises(ValueError):
        load_config(
            {
                "mounts": {},
                "machines": {
                    "box": {"provider": "docker", "container": "test"}
                },
                "tools": {"tool": block},
            }
        )


@pytest.mark.asyncio
async def test_an_mcp_command_waits_for_the_workspace_s_machines(tmp_path):
    config = load_config(
        {
            "mounts": {},
            "machines": {"box": {"provider": "docker", "container": "box"}},
            "tools": {
                "local": {
                    "source": {"mcp": stdio_server(tmp_path)},
                    "machine": "box",
                }
            },
        }
    )
    assert await discover_tools(config) == {}
    assert config.to_workspace_kwargs()["tools"] == {}
    assert machine_tools(config) == {"local": config.tools["local"]}


@pytest.mark.asyncio
async def test_an_mcp_command_is_listed_on_the_machine_it_names(tmp_path):
    server = stdio_server(tmp_path)
    machine = LocalMachine()
    entries = await build_tool_entries(
        {"local": {"source": {"mcp": server}, "machine": "box"}},
        machines={"box": machine},
        secrets={},
        network=False,
    )
    source = entries["local"]["spec"]
    settings = entries["local"]["config"]
    assert [tool.name for tool in source.tools] == ["shout"]
    assert settings == {**server, "machine": "box"}
    assert len(machine.commands) == 1


@pytest.mark.asyncio
async def test_an_mcp_command_takes_its_cwd_and_its_env_from_config(tmp_path):
    server = stdio_server(tmp_path)
    entries = await build_tool_entries(
        {
            "local": {
                "source": {"mcp": {**server, "cwd": str(tmp_path)}},
                "machine": "box",
                "config": {"env": {"TOKEN": "t"}},
            }
        },
        machines={"box": LocalMachine()},
        secrets={},
        network=False,
    )
    assert entries["local"]["config"] == {
        **server,
        "cwd": str(tmp_path),
        "env": {"TOKEN": "t"},
        "machine": "box",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["mcp", "openapi"])
async def test_tool_source_requires_a_public_connection_field(kind):
    pointer = {"from": "strukto", "ref": "items", "key": "sealed"}
    config = load_config(
        {"mounts": {}, "tools": {"items": {"source": {kind: pointer}}}}
    )
    with pytest.raises(ValueError, match="public"):
        await resolve_secrets(config)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["graphql", "openapi"])
@pytest.mark.parametrize("field", ["base_url", "baseUrl"])
async def test_endpoint_rejects_secret_pointers_before_resolution(
    kind: str, field: str
) -> None:
    source = (
        {"graphql": "query Me { viewer { id } }"}
        if kind == "graphql"
        else {"openapi": "https://example.test/spec"}
    )
    config = load_config(
        {
            "mounts": {},
            "tools": {
                "items": {
                    "source": source,
                    "config": {
                        field: {"from": "env", "key": "SECRET_ENDPOINT"}
                    },
                }
            },
        }
    )
    with pytest.raises(ValueError, match="tool source must be public"):
        await resolve_secrets(config)


@pytest.mark.asyncio
async def test_live_tools_use_named_machines_and_literal_values(tmp_path):
    file = tmp_path / "pager.py"
    file.write_text("print('page')")
    tools = {
        "reports": {
            "source": {"program": "/opt/report"},
            "machine": "box",
            "interfaces": {"cli": "sales"},
        },
        "pager": {
            "source": {"script": str(file)},
            "config": {"title": "${HOST_SECRET}"},
        },
    }
    for raw in ({}, tools, {"tool": {"source": {"cli": "git"}, "other": 1}}):
        with pytest.raises(ValueError):
            await build_tool_entries(
                raw, machines={}, secrets={}, network=True
            )
    machines, _ = split_machines(
        {"box": {"provider": "docker", "container": "box"}}
    )
    entries = await build_tool_entries(
        tools, machines=machines, secrets={}, network=True
    )
    assert entries["reports"]["spec"].program == "/opt/report"
    interfaces = entries["reports"]["interfaces"]
    assert interfaces.alias == "sales"
    assert interfaces.shell and not interfaces.code_mode and not interfaces.mcp
    script = entries["pager"]["spec"]
    settings = entries["pager"]["config"]
    assert script.script.source == "print('page')"
    assert settings == {"title": "${HOST_SECRET}"}


def test_tools_script_entry_refuses_a_secrets_pointer():
    """A script's config is opaque: nothing declares which key is a
    credential, so the snapshot captures it verbatim, and a pointer
    resolved into it would be written out as the value it fetched. A
    script reads a credential from a managed env var instead."""
    with pytest.raises(ValueError, match="opaque"):
        load_config(
            {
                "mounts": {},
                "tools": {
                    "pager": {
                        "source": {"script": "pager.py"},
                        "machine": "in_process",
                        "config": {
                            "token": {"from": "env", "key": "PAGER_TOKEN"}
                        },
                    }
                },
            }
        )
    # A literal in a script's config is the script's own business.
    cfg = load_config(
        {
            "mounts": {},
            "tools": {
                "pager": {
                    "source": {"script": "pager.py"},
                    "machine": "in_process",
                    "config": {"verbose": True},
                }
            },
        }
    )
    assert cfg.tools is not None and cfg.tools["pager"].config == {
        "verbose": True
    }


@pytest.mark.asyncio
async def test_tools_script_entry_synthesizes_a_spec(tmp_path):
    (tmp_path / "pager.py").write_text("print('page')")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  pager:
    source: {script: pager.py}
    machine: in_process
    config:
      page_size: 20
""")
    cfg = load_config(cfg_file)
    kwargs = cfg.to_workspace_kwargs()
    entry = kwargs["tools"]["pager"]
    spec = entry["spec"]
    config = entry["config"]
    assert spec.spec.name == "pager"
    assert spec.script == ScriptSource("print('page')")
    assert spec.machine == "in_process"
    assert spec.runtime is None
    assert config == {"page_size": 20}


@pytest.mark.asyncio
async def test_tools_js_script_stamps_the_language(tmp_path):
    (tmp_path / "pager.mjs").write_text("console.log('page')")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  pager:
    source: {script: pager.mjs}
    machine: in_process
""")
    cfg = load_config(cfg_file)
    kwargs = cfg.to_workspace_kwargs()
    spec = kwargs["tools"]["pager"]["spec"]
    # .mjs also stamps module: the path is gone once the source is
    # embedded, so the engine could not otherwise know to run it as an
    # ES module and `import` would fail.
    assert spec.script == ScriptSource(
        "console.log('page')", language="js", module=True
    )


@pytest.mark.asyncio
async def test_tools_plain_js_script_is_not_a_module(tmp_path):
    (tmp_path / "pager.js").write_text("console.log('page')")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  pager:
    source: {script: pager.js}
    machine: in_process
""")
    spec = load_config(cfg_file).to_workspace_kwargs()["tools"]["pager"][
        "spec"
    ]
    assert spec.script.language == "js"
    assert spec.script.module is False


@pytest.mark.asyncio
async def test_tools_path_form_reference_rebases_on_the_config_dir(
    tmp_path, monkeypatch
):
    # `cli: ./tool.py:TREE` means "next to the config file", the same
    # build-context rule script: follows; without rebasing it resolves
    # against the process cwd and only works by luck.
    (tmp_path / "tool.py").write_text(
        "from mirage import CLI, CLIHandler, CommandSpec, IOResult\n"
        "TREE = CLI(\n"
        "    spec=CommandSpec(name='tool',\n"
        "        subcommands=(CommandSpec(name='run'),)),\n"
        "    handlers={'run': CLIHandler(\n"
        "        fn=lambda config, paths, texts, ctx: (b'loaded\\n', IOResult())\n"
        "    )},\n"
        ")\n"
    )
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  tool:
    source: {cli: ./tool.py:TREE}
    machine: in_process
""")
    monkeypatch.chdir(tmp_path.parent)
    cfg = load_config(cfg_file)
    kwargs = cfg.to_workspace_kwargs()
    spec = kwargs["tools"]["tool"]["spec"]
    assert isinstance(spec, CLI)
    assert spec.spec.name == "tool"
    ws = Workspace(**kwargs)
    try:
        result = await ws.shell("tool run")
        assert result.exit_code == 0
        assert await result.stdout_str() == "loaded\n"
        assert await result.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mounts_path_form_vfs_rebases_on_the_config_dir(
    tmp_path, monkeypatch
):
    # `vfs: ./wiki.py:WikiVFS` reads the same way `cli:` does,
    # so it follows the same build-context rule.
    (tmp_path / "wiki.py").write_text("""\
from mirage.vfs.ram.ram import RAMVFS


class WikiVFS(RAMVFS):
    pass
""")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /wiki:
    vfs: ./wiki.py:WikiVFS
""")
    monkeypatch.chdir(tmp_path.parent)
    cfg = load_config(cfg_file)
    assert cfg.mounts["/wiki"].vfs == f"{tmp_path / 'wiki.py'}:WikiVFS"
    mount = cfg.to_workspace_kwargs()["mounts"]["/wiki"]
    assert type(mount.vfs).__name__ == "WikiVFS"


@pytest.mark.asyncio
async def test_mounts_module_dotpath_vfs_is_left_alone(tmp_path):
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /wiki:
    vfs: mypkg.backends:WikiVFS
""")
    cfg = load_config(cfg_file)
    assert cfg.mounts["/wiki"].vfs == "mypkg.backends:WikiVFS"


BOX_RUNTIME = """\
from mirage import LineExecutorMixin, RunResult, Runtime


class EchoBox(Runtime, LineExecutorMixin):
    name = "echobox"
    captures = ("nvidia-smi", )

    async def run_line(self, engine, paths, texts, ctx, output, errors):
        await output(f"box:{ctx.flags['c']}\\n".encode())
        return RunResult(exit_code=0)


NOT_A_RUNTIME = {"name": "nope"}
"""


def test_machines_runtime_reference_rebases_and_builds(tmp_path, monkeypatch):
    # A machine's `runtime: ./box.py:EchoBox` reads the way `vfs:` and
    # `cli:` do: rebased onto the config dir, then constructed with the
    # entry's captures, so a deployment ships a runtime as a file with no
    # host program calling register_runtime.
    (tmp_path / "box.py").write_text(BOX_RUNTIME)
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
machines:
  gpu:
    provider: in_process
    runtime: ./box.py:EchoBox
    captures: [nvidia-smi, rocm-smi]
  bare: {provider: in_process, runtime: ./box.py:EchoBox}
""")
    monkeypatch.chdir(tmp_path.parent)
    cfg = load_config(cfg_file)
    assert cfg.machines is not None
    assert cfg.machines["gpu"]["runtime"] == f"{tmp_path / 'box.py'}:EchoBox"
    machines = cfg.to_workspace_kwargs()["machines"]
    box, bare = machines["gpu"], machines["bare"]
    assert type(box).__name__ == "EchoBox"
    assert box.name == "gpu"
    assert box.captures == ("nvidia-smi", "rocm-smi")
    assert type(bare).__name__ == "EchoBox"
    assert bare.captures == ("nvidia-smi",)


def test_machines_runtime_reference_must_name_a_runtime_subclass(tmp_path):
    (tmp_path / "box.py").write_text(BOX_RUNTIME)
    ref = f"{tmp_path / 'box.py'}:NOT_A_RUNTIME"
    entry = {"provider": "in_process", "runtime": ref}
    with pytest.raises(ValueError, match="is not a Runtime subclass"):
        _build_machines({"box": entry}, {})
    missing = {**entry, "runtime": f"{tmp_path / 'missing.py'}:EchoBox"}
    with pytest.raises(ValueError, match="cannot load script"):
        _build_machines({"box": missing}, {})


def test_machines_runtime_reference_refuses_an_unknown_entry_key(tmp_path):
    # A referenced class takes the entry's other keys as its config, so a
    # typo fails the way it does for a builtin runtime instead of leaving
    # it on its class defaults.
    (tmp_path / "box.py").write_text(BOX_RUNTIME)
    ref = f"{tmp_path / 'box.py'}:EchoBox"
    entry = {"provider": "in_process", "runtime": ref, "captuers": ["x"]}
    with pytest.raises(TypeError, match="unexpected keyword argument"):
        _build_machines({"box": entry}, {})


@pytest.mark.asyncio
async def test_mounts_registry_name_is_left_alone(tmp_path):
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
""")
    cfg = load_config(cfg_file)
    assert cfg.mounts["/data"].vfs == "ram"


@pytest.mark.asyncio
async def test_tools_module_dotpath_reference_is_left_alone(
    tmp_path, monkeypatch
):
    # importlib resolves a dotpath, not the filesystem, so rebasing it
    # would break the import.
    package = tmp_path / "mypkg"
    package.mkdir()
    (package / "__init__.py").write_text("")
    (package / "clis.py").write_text(
        "from mirage import CLI, CLIHandler, CommandSpec, IOResult\n"
        "TREE = CLI(\n"
        "    spec=CommandSpec(name='tool',\n"
        "        subcommands=(CommandSpec(name='run'),)),\n"
        "    handlers={'run': CLIHandler(\n"
        "        fn=lambda config, paths, texts, ctx: (b'loaded\\n', IOResult())\n"
        "    )},\n"
        ")\n"
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  tool:
    source: {cli: mypkg.clis:TREE}
    machine: in_process
""")
    cfg = load_config(cfg_file)
    spec = cfg.to_workspace_kwargs()["tools"]["tool"]["spec"]
    assert spec is importlib.import_module("mypkg.clis").TREE


@pytest.mark.asyncio
async def test_tools_reference_file_runs_once(tmp_path):
    # The config loads the file to check its machine; the workspace must
    # take that CLI, not load the file again, or a file that registers
    # its own spec fails as already registered.
    (tmp_path / "tool.py").write_text(
        "from mirage import CLI, CLIHandler, CommandSpec, IOResult\n"
        "from mirage.commands.cli.specs import register_cli_spec\n"
        "TREE = CLI(\n"
        "    spec=CommandSpec(name='selfreg',\n"
        "        subcommands=(CommandSpec(name='run'),)),\n"
        "    handlers={'run': CLIHandler(\n"
        "        fn=lambda config, paths, texts, ctx: (b'once\\n', IOResult())\n"
        "    )},\n"
        ")\n"
        "register_cli_spec(TREE)\n"
    )
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  tool:
    source: {cli: ./tool.py:TREE}
    machine: in_process
""")
    try:
        ws = Workspace(**load_config(cfg_file).to_workspace_kwargs())
        try:
            result = await ws.shell("tool run")
            assert await result.stdout_str() == "once\n"
        finally:
            await ws.close()
    finally:
        unregister_cli_spec("selfreg")


@pytest.mark.asyncio
async def test_tools_registered_name_resolves_to_the_checked_cli(tmp_path):
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  sl:
    source: {cli: slack}
    machine: in_process
""")
    cfg = load_config(cfg_file)
    assert cfg.to_workspace_kwargs()["tools"]["sl"]["spec"] is cli_spec_for(
        "slack"
    )


@pytest.mark.asyncio
async def test_tools_script_file_must_exist(tmp_path):
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
tools:
  pager:
    source: {script: pager.py}
    machine: in_process
""")
    cfg = load_config(cfg_file)
    with pytest.raises(FileNotFoundError):
        cfg.to_workspace_kwargs()


def test_tools_functions_file_becomes_the_cli_its_functions_make(tmp_path):
    source = (
        "def quote(weight: float) -> float:\n"
        '    """Price a shipment."""\n'
        "    return weight * 5\n"
    )
    (tmp_path / "orders.py").write_text(source)
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "tools": {
                "orders": {
                    "source": {"functions": str(tmp_path / "orders.py")},
                    "machine": "in_process",
                }
            },
        }
    )
    entry = cfg.to_workspace_kwargs()["tools"]["orders"]
    built = entry["spec"]
    config = entry["config"]
    assert isinstance(built, CLI)
    assert [node.name for node in built.spec.subcommands] == ["quote"]
    assert built.functions is not None
    assert built.functions.source == source
    assert config == {}


def test_tools_functions_path_rebases_on_the_config_dir(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    (project / "orders.py").write_text(
        'def quote(weight: float) -> float:\n    """Price."""\n    return 1\n'
    )
    (project / "workspace.yaml").write_text(
        "mounts:\n"
        "  /data:\n"
        "    vfs: ram\n"
        "tools:\n"
        "  orders:\n"
        "    source: {functions: ./orders.py}\n"
        "    machine: in_process\n"
    )
    monkeypatch.chdir(tmp_path)
    cfg = load_config(project / "workspace.yaml")
    built = cfg.to_workspace_kwargs()["tools"]["orders"]["spec"]
    assert [node.name for node in built.spec.subcommands] == ["quote"]


def test_tools_functions_must_reference_a_python_file(tmp_path):
    for value in ("orders.js", "def f():\n    pass\n"):
        cfg = load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "tools": {
                    "orders": {
                        "source": {"functions": value},
                        "machine": "in_process",
                    }
                },
            }
        )
        with pytest.raises(ValueError, match="must reference a .py file"):
            cfg.to_workspace_kwargs()
    missing = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "tools": {
                "orders": {
                    "source": {"functions": str(tmp_path / "none.py")},
                    "machine": "in_process",
                }
            },
        }
    )
    with pytest.raises(FileNotFoundError):
        missing.to_workspace_kwargs()


def test_tools_entry_takes_exactly_one_of_cli_or_script():
    mounts = {"/data": {"vfs": "ram"}}
    with pytest.raises(
        ValueError, match="exactly one nonempty tool reference"
    ):
        load_config(
            {
                "mounts": mounts,
                "tools": {
                    "sl": {
                        "source": {"cli": "slack", "script": "pager.py"},
                        "machine": "in_process",
                    }
                },
            }
        )
    with pytest.raises(
        ValueError, match="exactly one nonempty tool reference"
    ):
        load_config(
            {
                "mounts": mounts,
                "tools": {
                    "sl": {
                        "source": {},
                        "machine": "in_process",
                        "config": {"token": "x"},
                    }
                },
            }
        )


def test_a_tool_cli_entry_refuses_a_cli_on_another_machine():
    register_cli_spec(
        CLI(
            spec=CommandSpec(name="hostpager"),
            script=ScriptSource("print(1)"),
            machine="host",
        )
    )
    try:
        cfg = load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "tools": {
                    "p": {
                        "source": {"cli": "hostpager"},
                        "machine": "in_process",
                    }
                },
            }
        )
        with pytest.raises(
            ValueError, match="runs on 'host', not 'in_process'"
        ):
            cfg.to_workspace_kwargs()
    finally:
        unregister_cli_spec("hostpager")


def test_a_tool_cli_entry_runs_in_process_only():
    mounts = {"/data": {"vfs": "ram"}}
    load_config(
        {
            "mounts": mounts,
            "tools": {
                "sl": {"source": {"cli": "slack"}, "machine": "in_process"}
            },
        }
    )
    with pytest.raises(ValueError, match="runs on in_process only"):
        load_config(
            {
                "mounts": mounts,
                "tools": {
                    "sl": {"source": {"cli": "slack"}, "machine": "host"}
                },
            }
        )
    with pytest.raises(ValueError, match="it takes script"):
        load_config(
            {
                "mounts": mounts,
                "tools": {
                    "sl": {
                        "source": {"cli": "slack"},
                        "runtime": "monty",
                        "machine": "in_process",
                    }
                },
            }
        )


def test_tool_defaults_to_in_process():
    for source in ({"cli": "slack"}, {"script": "pager.py"}):
        cfg = load_config({"mounts": {}, "tools": {"sl": {"source": source}}})
        assert cfg.tools and cfg.tools["sl"].machine == "in_process"
        with pytest.raises(ValueError, match="tools.sl.machine"):
            load_config(
                {
                    "mounts": {},
                    "tools": {"sl": {"source": source, "machine": None}},
                }
            )


def test_a_tool_script_entry_refuses_a_machine_it_cannot_run_on(tmp_path):
    (tmp_path / "pager.py").write_text("print(1)")
    mounts = {"/data": {"vfs": "ram"}}
    script = str(tmp_path / "pager.py")
    with pytest.raises(ValueError, match="a script runs on in_process"):
        load_config(
            {
                "mounts": mounts,
                "tools": {
                    "p": {"source": {"script": script}, "machine": "py"}
                },
            }
        )
    with pytest.raises(ValueError, match="a host runs its own programs"):
        load_config(
            {
                "mounts": mounts,
                "tools": {
                    "p": {
                        "source": {"script": script},
                        "machine": "host",
                        "runtime": "wasi",
                    }
                },
            }
        )


def test_tools_block_refuses_unknown_keys():
    with pytest.raises(ValueError, match="mode"):
        load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "tools": {
                    "sl": {
                        "source": {"cli": "slack"},
                        "mode": "write",
                        "machine": "in_process",
                    }
                },
            }
        )


# The accepted half of the shared contract, one file per subject:
# every config block that is not a permission verb, then a verb each.
ACCEPTED_FIXTURES = ("blocks", "commands")


def _shared_fixture_cases(name: str) -> list[dict]:
    # integ/fixtures/config/*.json are the contract: the TypeScript suite
    # (packages/node/src/config.test.ts) reads the same files, so a
    # config that loads in one language and not the other fails a test
    # until both loaders agree.
    fixture = (
        Path(__file__).parents[3]
        / "integ"
        / "fixtures"
        / "config"
        / f"{name}.json"
    )
    cases = json.loads(fixture.read_text())["cases"]
    assert cases, f"the {name} fixture must not be empty"
    return cases


@pytest.mark.parametrize(
    "case", _shared_fixture_cases("yaml"), ids=lambda case: case["name"]
)
def test_shared_yaml_scalars(case, tmp_path):
    path = tmp_path / "workspace.yaml"
    path.write_text(case["yaml"], encoding="utf-8")
    if "config" not in case:
        with pytest.raises(ValueError):
            load_config(path)
    else:
        assert (
            load_config(path).model_dump()
            == load_config(case["config"]).model_dump()
        )


@pytest.mark.asyncio
async def test_store_execution_group_puts_job_lists_and_consoles_on_redis():
    cfg = load_config(
        {
            "store": {
                "type": "ram",
                "execution": {
                    "type": "redis",
                    "url": "redis://localhost:6379/5",
                    "key_prefix": "test_execution:",
                },
            },
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    assert isinstance(cfg.store.execution, RedisStoreBlock)
    store = cfg.to_workspace_kwargs()["store"]
    assert isinstance(store, RAMWorkspaceStateStore)
    assert isinstance(store.namespace("ws1"), RAMNamespaceStore)
    execution = store.execution("ws1")
    assert isinstance(execution, RedisExecutionStore)
    first, second = execution.console("a"), execution.console("b")
    assert isinstance(first, RedisConsoleStore)
    assert first.key_prefix == "test_execution:ws1:execution:console:a:"
    assert first.key_prefix != second.key_prefix
    await store.close()


@pytest.mark.asyncio
async def test_a_disk_store_keeps_execution_in_memory(tmp_path):
    cfg = load_config(
        {
            "store": {"type": "disk", "root": str(tmp_path)},
            "mounts": {"/": {"vfs": "ram"}},
        }
    )
    store = cfg.to_workspace_kwargs()["store"]
    assert isinstance(store.execution("ws1"), RAMExecutionStore)


@pytest.mark.parametrize("backend", ["disk", "s3"])
def test_store_execution_group_refuses_a_backend_that_cannot_stream(backend):
    with pytest.raises(ValueError, match="store.execution"):
        load_config(
            {
                "store": {"type": "ram", "execution": {"type": backend}},
                "mounts": {"/": {"vfs": "ram"}},
            }
        )


def test_the_console_block_is_gone():
    with pytest.raises(ValueError):
        load_config(
            {
                "console": {"type": "redis"},
                "mounts": {"/": {"vfs": "ram"}},
            }
        )


def test_shared_rejection_fixture_is_refused():
    for case in _shared_fixture_cases("rejected"):
        with pytest.raises(ValueError) as info:
            load_config(case["config"])
        # Where a case names the phrase, both loaders must say it.
        if "error" in case:
            assert case["error"] in str(info.value), case["name"]


@pytest.mark.parametrize("fixture", ACCEPTED_FIXTURES)
def test_shared_acceptance_fixture_is_accepted(fixture: str):
    # Every key of every block, so a field added to a model here and
    # never mirrored into the TypeScript key tables fails there.
    for case in _shared_fixture_cases(fixture):
        load_config(case["config"])


def test_profile_policy_path_rebases_on_the_config_dir(tmp_path, monkeypatch):
    # `script: roles/x.py` means "next to the config file", the same
    # build-context rule the cli path form follows; without rebasing it
    # resolves against the process cwd and only works by luck.
    (tmp_path / "roles").mkdir()
    (tmp_path / "roles" / "x.py").write_text("print('')\n")
    (tmp_path / "roles" / "y.py").write_text("pass\n")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
profiles:
  release:
    policy:
      pre_command:
        - {script: roles/x.py, runtime: monty}
        - {script: roles/y.py, runtime: {name: wasi, config: {home: /w}}}
""")
    monkeypatch.chdir(tmp_path.parent)
    cfg = load_config(cfg_file)
    release = cfg.to_workspace_kwargs()["profiles"]["release"]
    assert release.policy is not None
    first, second = release.policy["pre_command"]
    assert isinstance(first.script, ScriptSource)
    assert first.script.source == "print('')\n"
    assert first.runtime == "monty"
    assert isinstance(second.script, ScriptSource)
    assert second.script.source == "pass\n"
    assert second.runtime == {"name": "wasi", "config": {"home": "/w"}}


def test_profile_policy_with_no_runtime_runs_on_monty(tmp_path):
    (tmp_path / "roles").mkdir()
    (tmp_path / "roles" / "x.py").write_text("None\n")
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
profiles:
  release: {policy: {pre_command: [{script: roles/x.py}]}}
""")
    cfg = load_config(cfg_file)
    release = cfg.to_workspace_kwargs()["profiles"]["release"]
    assert release.policy is not None
    assert release.policy["pre_command"][0].runtime == "monty"


def test_env_block_literal_and_managed_entries(tmp_path):
    cfg_file = tmp_path / "ws.yaml"
    cfg_file.write_text("""\
mounts:
  /data:
    vfs: ram
env:
  GREETING: hello ${WHO}
  EDITOR:
    value: vim
    readonly: true
    export: false
  TOKEN:
    from: aws-sm
    ref: prod/tokens
    key: api
    fetch: eager
  HOME_DIR:
    from: env
""")
    cfg = load_config(cfg_file, env={"WHO": "world"})
    assert cfg.env is not None
    assert cfg.env["GREETING"] == "hello world"
    editor = cfg.env["EDITOR"]
    assert isinstance(editor, EnvVar)
    assert editor.value == "vim"
    assert editor.readonly is True
    assert editor.export is False
    token = cfg.env["TOKEN"]
    assert isinstance(token, EnvVar)
    assert token.provider == "aws-sm"
    assert token.ref == "prod/tokens"
    assert token.key == "api"
    assert token.fetch == "eager"
    home = cfg.env["HOME_DIR"]
    assert isinstance(home, EnvVar)
    assert home.provider == "env"
    assert home.ref == ""
    assert home.key is None
    assert home.fetch == "lazy"
    assert cfg.to_workspace_kwargs()["env"] is cfg.env


def test_env_block_absent_by_default():
    cfg = load_config({"mounts": {"/": {"vfs": "ram"}}})
    assert cfg.env is None
    assert "env" not in cfg.to_workspace_kwargs()


def test_env_entry_refusals_surface_as_config_errors():
    base = {"mounts": {"/": {"vfs": "ram"}}}
    with pytest.raises(ValueError, match="not both"):
        load_config({**base, "env": {"X": {"value": "v", "from": "env"}}})
    with pytest.raises(ValueError, match="always exported"):
        load_config({**base, "env": {"X": {"from": "env", "export": False}}})
    with pytest.raises(ValueError, match="managed entries"):
        load_config({**base, "env": {"X": {"value": "v", "key": "k"}}})


def test_secrets_block_declares_instances():
    cfg = load_config(
        {
            "mounts": {"/": {"vfs": "ram"}},
            "secrets": {
                "sm": {
                    "source": "aws-sm",
                    "config": {
                        "region": "us-east-2",
                        "aws_access_key_id": {"from": "env", "key": "KEY_ID"},
                    },
                }
            },
        }
    )
    block = cfg.secrets["sm"]
    assert block.source == "aws-sm"
    assert block.config["region"] == "us-east-2"
    assert isinstance(block.config["aws_access_key_id"], SecretRef)
    assert block.config["aws_access_key_id"].key == "KEY_ID"
    assert cfg.to_workspace_kwargs()["secrets"] is cfg.secrets


def test_secrets_block_absent_by_default():
    cfg = load_config({"mounts": {"/": {"vfs": "ram"}}})
    assert cfg.secrets is None
    assert "secrets" not in cfg.to_workspace_kwargs()


def test_secrets_block_refusals_surface_as_config_errors():
    base = {"mounts": {"/": {"vfs": "ram"}}}
    with pytest.raises(ValueError, match="needs no config of its own"):
        load_config(
            {
                **base,
                "secrets": {
                    "sm": {
                        "source": "aws-sm",
                        "config": {"region": {"from": "aws-sm", "key": "r"}},
                    }
                },
            }
        )
    with pytest.raises(ValueError):
        load_config({**base, "secrets": {"sm": {"kind": "aws-sm"}}})


def test_a_mount_block_read_and_ttl_reach_the_mount():
    """Asserted on the kwargs, not on the parsed block.

    The block parses the keys and the loop builds the spec
    independently, so reading ``cfg.mounts["/a"].ttl`` back would pass
    while the `Mount` the Workspace is handed still carried the
    default.
    """
    cfg = load_config(
        {
            "mounts": {
                "/a": {"vfs": "ram", "read": "bounded", "ttl": 45},
                "/b": {"vfs": "ram"},
            }
        }
    )
    mounts = cfg.to_workspace_kwargs()["mounts"]
    assert mounts["/a"].read == ReadSpec(policy=ReadPolicy.BOUNDED, ttl=45)
    assert mounts["/b"].read == ReadSpec()


def test_the_workspace_read_default_is_what_an_undeclared_mount_takes():
    """Declared with `fresh`, not `bounded`.

    `read: bounded` resolves to exactly `ReadSpec()`, so asserting that
    cannot tell "carried the declared default" from "dropped it and took
    the dataclass default": gutting the key to `resolve_read_spec(None,
    None)` leaves such a test green.
    """
    s3 = {"vfs": "s3", "config": {"bucket": "b"}}
    cfg = load_config(
        {
            "read": "fresh",
            "mounts": {"/a": s3, "/b": {**s3, "read": "bounded", "ttl": 30}},
        }
    )
    kwargs = cfg.to_workspace_kwargs()
    assert kwargs["read"].policy is ReadPolicy.FRESH
    assert kwargs["mounts"]["/a"].read.policy is ReadPolicy.FRESH
    assert kwargs["mounts"]["/b"].read == ReadSpec(
        policy=ReadPolicy.BOUNDED, ttl=30
    )


def test_a_workspace_level_read_is_judged_at_every_mount_it_lands_on():
    """The default is a real policy, so it faces the same verdict.

    A top-level `read: fresh` that silently became `bounded` would mount
    a RAM backend happily; the refusal is what proves the key arrived.
    """
    cfg = load_config({"read": "fresh", "mounts": {"/a": {"vfs": "ram"}}})
    with pytest.raises(ValueError, match="needs a resource that caches reads"):
        Workspace(**cfg.to_workspace_kwargs())


def test_the_two_dependent_read_keys_are_refused_at_the_config_loader():
    """`bounded` and `ttl:` each imply the other.

    By the time a ReadSpec exists the bound has already defaulted, so
    `bounded` written without one is indistinguishable from `read:`
    left out -- which is why the rule lives here and not in the
    mount-time verdict.
    """
    with pytest.raises(ValueError, match="ttl pins the read bound"):
        load_config({"mounts": {"/a": {"vfs": "ram", "ttl": 45}}})
    with pytest.raises(ValueError, match="needs a bound"):
        load_config({"mounts": {"/a": {"vfs": "ram", "read": "bounded"}}})


def test_a_bound_that_is_not_whole_seconds_is_refused_at_the_config_loader():
    """pydantic coerces where this key cannot afford it.

    `ttl: "30"` arrived as 30 and `ttl: true` as 1 -- a mount silently
    bounded at one second -- while the TypeScript loader refused both
    documents outright. Same bytes, two answers, which is exactly what
    `integ/fixtures/config/rejected.json` exists to catch.
    """
    for junk in ("30", True, 1.5, 60.5):
        with pytest.raises(ValueError, match="whole seconds"):
            load_config(
                {
                    "mounts": {
                        "/a": {"vfs": "ram", "read": "bounded", "ttl": junk}
                    }
                }
            )


def test_an_integral_float_bound_is_a_bound():
    """JavaScript has one number type.

    `ttl: 60.0` reaches the TypeScript loader as plain `60`, and no
    predicate there can tell the two spellings apart, so refusing the
    float here would load a document on one host and fail it on the
    other. A fractional one is still a typo on both.
    """
    cfg = load_config(
        {"mounts": {"/a": {"vfs": "ram", "read": "bounded", "ttl": 60.0}}}
    )
    assert cfg.mounts["/a"].ttl == 60
    assert isinstance(cfg.mounts["/a"].ttl, int)


def test_an_unusable_bound_is_refused_at_the_config_loader_not_later():
    """The same entry point TypeScript refuses it at.

    `resolve_read_spec` catches this too, but only once
    `to_workspace_kwargs` runs; the shared fixture loads the config and
    nothing more, so a bound that can never expire has to be refused
    here.
    """
    for bad in (0, -1):
        with pytest.raises(ValueError, match="at least 1 second"):
            load_config(
                {
                    "mounts": {
                        "/a": {"vfs": "ram", "read": "bounded", "ttl": bad}
                    }
                }
            )


def test_a_missing_policy_is_named_before_an_unusable_bound():
    # TypeScript's `validateReadBlock` names the dependent key first and
    # the bound second; one document wrong in both ways has to come back
    # the same way on both hosts.
    with pytest.raises(ValueError, match="ttl pins the read bound"):
        load_config({"mounts": {"/a": {"vfs": "ram", "ttl": 0}}})


def test_a_junk_read_policy_is_refused_at_the_config_loader():
    with pytest.raises(ValueError, match="fresh, bounded, pinned"):
        load_config({"mounts": {"/a": {"vfs": "ram", "read": "banana"}}})
    with pytest.raises(ValueError, match="fresh, bounded, pinned"):
        load_config({"read": "banana", "mounts": {"/a": {"vfs": "ram"}}})


def test_an_uppercase_read_policy_is_accepted():
    cfg = load_config({"read": "FRESH", "mounts": {"/a": {"vfs": "ram"}}})
    assert cfg.read is ReadPolicy.FRESH


def test_a_mount_declaring_fresh_on_ram_is_refused_when_the_workspace_builds():
    """The config loader parses; the mount entry point judges.

    Keeping the verdict at mount time is what makes one rule cover
    YAML, ``add_mount`` and a snapshot restore alike.
    """
    cfg = load_config({"mounts": {"/a": {"vfs": "ram", "read": "fresh"}}})
    kwargs = cfg.to_workspace_kwargs()
    with pytest.raises(ValueError, match="needs a resource that caches reads"):
        Workspace(**kwargs)


@pytest.mark.asyncio
async def test_global_and_profile_command_limits_from_config():
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram", "mode": "WRITE"}},
            "command_limits": {"head": {"max_lines": 2}},
            "profiles": {
                "research": {"command_limits": {"head": {"max_lines": 4}}}
            },
        }
    )
    ws = Workspace(**cfg.to_workspace_kwargs())
    try:
        ws.create_session("research", profile="research")
        for session_id, expected in [
            (None, "1\n2\n"),
            ("research", "1\n2\n3\n"),
        ]:
            result = await ws.shell(
                "seq 1 5 | head -n 3", session_id=session_id
            )
            assert await result.stdout_str() == expected
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "block",
    [
        {"command_limits": {"head": {"max_line": 2}}},
        {"command_limits": {"@line": {"timeout_seconds": -1}}},
        {"command_limits": {"@line": {"timeout_seconds": float("inf")}}},
        {
            "profiles": {
                "research": {"command_limits": {"head": {"max_line": 2}}}
            }
        },
    ],
)
def test_bad_command_limit_fields_fail_at_config_entry_point(block):
    with pytest.raises(ValueError):
        load_config({"mounts": {"/data": {"vfs": "ram"}}, **block})


REDIS_URL = "redis://127.0.0.1:1/0"


# The workspace index is Redis at 73, so a mount that took any of it
# would show; the code entry point from `Mount(index=...)` on is tested in
# tests/workspace.
@pytest.mark.parametrize(
    "block, built",
    [
        ({"type": "ram", "ttl": 37}, IndexConfig(ttl=37)),
        (
            {"type": "redis", "ttl": 41, "url": REDIS_URL, "key_prefix": "t:"},
            RedisIndexConfig(ttl=41, url=REDIS_URL, key_prefix="t:"),
        ),
        ({"type": "ram"}, IndexConfig(ttl=600)),
        (None, None),
    ],
    ids=["ram", "redis", "replaces-whole", "null"],
)
def test_a_mount_index_block_becomes_its_mount_index(block, built):
    cfg = load_config(
        {
            "index": {"type": "redis", "ttl": 73, "key_prefix": "w:"},
            "mounts": {
                "/a": {"vfs": "ram", "index": block},
                "/b": {"vfs": "ram"},
            },
        }
    )
    kwargs = cfg.to_workspace_kwargs()
    index = kwargs["mounts"]["/a"].index
    assert (type(index), index) == (type(built), built)
    assert kwargs["mounts"]["/b"].index is None


# Non-default neighbours fail an entry point that rebuilds the mount around the
# key.
@pytest.mark.parametrize(
    "workspace, block, expected",
    [
        (None, None, WritePolicy.UNCONDITIONAL),
        ("conditional", None, WritePolicy.CONDITIONAL),
        ("conditional", "unconditional", WritePolicy.UNCONDITIONAL),
        (None, "conditional", WritePolicy.CONDITIONAL),
    ],
    ids=["neither", "workspace", "block-overrides", "block"],
)
def test_a_write_policy_reaches_its_mount(workspace, block, expected):
    a = {
        "vfs": "s3",
        "config": {"bucket": "b"},
        "mode": "write",
        "read": "fresh",
        "ttl": 45,
        "index": {"type": "ram", "ttl": 37},
    }
    if block is not None:
        a["write"] = block
    doc: dict = {
        "mounts": {"/a": a, "/b": {"vfs": "ram", "write": "unconditional"}}
    }
    if workspace is not None:
        doc["write"] = workspace
    mounts = load_config(doc).to_workspace_kwargs()["mounts"]
    assert mounts["/a"].write is expected
    assert mounts["/a"].mode is MountMode.WRITE
    assert mounts["/a"].read == ReadSpec(policy=ReadPolicy.FRESH, ttl=45)
    assert mounts["/a"].index == IndexConfig(ttl=37)
    assert mounts["/b"].write is WritePolicy.UNCONDITIONAL


@pytest.mark.asyncio
async def test_io_buffer_config_reaches_workspace():
    cfg = load_config({"mounts": {}, "io": {"buffer_bytes": 262144}})
    ws = Workspace(**cfg.to_workspace_kwargs())
    try:
        assert ws.io.buffer_bytes == 262144
        assert ws.registry.io is ws.io
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "block",
    [
        None,
        [],
        {"buffer_bytes": True},
        {"buffer_bytes": "65536"},
        {"buffer_bytes": 16383},
        {"buffer_bytes": 2**53},
        {"bufferBytes": 262144},
    ],
)
def test_io_buffer_config_rejects_invalid_blocks(block):
    with pytest.raises(ValueError):
        load_config({"mounts": {}, "io": block})


@pytest.mark.parametrize(("capacity", "limit"), [("100MB", 100 << 20), (0, 0)])
def test_a_ram_mount_takes_its_capacity_in_config(capacity, limit):
    cfg = load_config(
        {"mounts": {"/a": {"vfs": "ram", "config": {"capacity": capacity}}}}
    )
    vfs = cfg.to_workspace_kwargs()["mounts"]["/a"].vfs
    assert isinstance(vfs, RAMVFS)
    assert vfs.usage is not None and vfs.usage.limit == limit


@pytest.mark.parametrize("capacity", ["-5", "1.5MB", "5T", True, "1_000"])
def test_a_ram_config_refuses_a_capacity_that_is_not_a_size(capacity):
    cfg = load_config(
        {"mounts": {"/a": {"vfs": "ram", "config": {"capacity": capacity}}}}
    )
    with pytest.raises(ValueError, match="capacity must be a size like 100MB"):
        cfg.to_workspace_kwargs()


def test_an_mcp_entry_needs_its_cli_built_first():
    cfg = load_config(
        {
            "mounts": {},
            "tools": {"fx": {"source": {"mcp": "http://x/mcp"}}},
        }
    )
    with pytest.raises(ValueError, match="discover_tools"):
        cfg.to_workspace_kwargs()


@pytest.mark.asyncio
async def test_an_mcp_entry_builds_from_its_server_with_an_env_token(
    monkeypatch,
):
    monkeypatch.setenv("FX_TOKEN", TOKEN)
    token = {"from": "env", "key": "FX_TOKEN"}
    async with served_mcp() as fake:
        cfg = await resolve_secrets(
            load_config(
                {
                    "mounts": {},
                    "tools": {
                        "fx": {
                            "source": {"mcp": fake.url},
                            "config": {
                                "auth": {"type": "bearer", "token": token}
                            },
                            "interfaces": {"cli": True, "mcp": False},
                        }
                    },
                }
            )
        )
        kwargs = cfg.to_workspace_kwargs(discovered=await discover_tools(cfg))
        assert isinstance(kwargs["tools"]["fx"]["spec"], MCPSource)
        ws = Workspace(**kwargs)
        try:
            assert not ws.clis()["fx"].mcp
            assert "list_items" not in ws.tools.mcp
            result = await ws.shell("fx list-items")
        finally:
            await ws.close()
    assert (result.exit_code, result.stdout) == (0, b"apple\nbanana\n")


@pytest.mark.asyncio
async def test_mcp_source_discovers_native_tools_without_a_shell_command(
    monkeypatch,
):
    monkeypatch.setenv("FX_TOKEN", TOKEN)
    async with served_mcp() as fake:
        token = {"from": "env", "key": "FX_TOKEN"}
        server = {
            "source": {"mcp": fake.url},
            "config": {"auth": {"type": "bearer", "token": token}},
        }
        cfg = load_config({"mounts": {}, "tools": {"fruit": server}})
        with pytest.raises(ValueError, match="discover_tools"):
            cfg.to_workspace_kwargs()
        cfg = await resolve_secrets(cfg)
        kwargs = cfg.to_workspace_kwargs(discovered=await discover_tools(cfg))
        ws = Workspace(**kwargs)
        try:
            session = await ws.session("agent")
            assert "fruit" not in ws.clis()
            assert (await session.shell("fruit list-items")).exit_code == 127
            assert "list_items" in session.tool_functions("code")
            tool = session.tools.mcp["list_items"]
            assert (await tool.execute({})).text == "apple\nbanana"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_mcp_source_can_add_a_cli_and_limit_each_source():
    async with served_mcp() as fake:
        cfg = load_config(
            {
                "mounts": {},
                "tools": {
                    "fruit": {
                        "source": {"mcp": fake.url},
                        "config": {"auth": fake.bearer_config()["auth"]},
                        "interfaces": {"code_mode": False},
                    },
                    "store": {
                        "source": {"mcp": fake.url},
                        "config": {"auth": fake.bearer_config()["auth"]},
                        "interfaces": {"cli": "fx", "mcp": False},
                    },
                },
            }
        )
        kwargs = cfg.to_workspace_kwargs(discovered=await discover_tools(cfg))
        ws = Workspace(**kwargs)
        try:
            session = await ws.session("agent")
            assert set(ws.clis()) == {"fx"}
            source = ws.clis()["fx"].cli.source
            assert isinstance(source, MCPSource) and source.server == "store"
            assert (
                await session.shell("fx list-items")
            ).stdout == b"apple\nbanana\n"
            native = "mcp__fruit__list_items"
            alias = "mcp__store__list_items"
            tools = session.tools.mcp
            functions = session.tool_functions("code")
            assert native in tools and alias not in tools
            assert alias in functions and native not in functions
        finally:
            await ws.close()


@pytest.mark.parametrize(
    "key", ["flags", "code_mode", "mcp", "auth", "codeMode"]
)
def test_mcp_source_rejects_invalid_options_before_discovery(key):
    part = "config" if key in ("auth", "flags") else "interfaces"
    server = {"source": {"mcp": "http://x/mcp"}, part: {key: "false"}}
    with pytest.raises(ValueError, match=key):
        load_config({"mounts": {}, "tools": {"fx": server}})


def test_mcp_source_rejects_a_cli_name_already_in_use():
    with pytest.raises(ValueError, match="duplicate registration name"):
        load_config(
            {
                "mounts": {},
                "tools": {
                    "git": {"source": {"cli": "git"}},
                    "fx": {
                        "source": {"mcp": "http://x/mcp"},
                        "interfaces": {"cli": "git"},
                    },
                },
            }
        )


@pytest.mark.asyncio
async def test_live_discovery_uses_workspace_secrets_and_network(monkeypatch):
    monkeypatch.setenv("FX_TOKEN", TOKEN)
    secrets = {"team": SecretSource(source="env")}
    async with served_mcp() as fake:
        token = {"from": "team", "key": "FX_TOKEN"}
        tools = {
            "fx": {
                "source": {"mcp": fake.url},
                "config": {"auth": {"type": "bearer", "token": token}},
            }
        }

        async def discover(network):
            return await build_tool_entries(
                tools, machines={}, secrets=secrets, network=network
            )

        with pytest.raises(MCPToolsError):
            await discover(False)
        with pytest.raises(MCPToolsError):
            await run_with_network(network_rule(False), discover(True))
        assert fake.requests == []
        entries = await discover(True)
        assert entries["fx"]["spec"].tools
        assert tools["fx"]["config"]["auth"]["token"] == token


@pytest.mark.asyncio
async def test_mcp_source_obeys_the_workspace_network_during_discovery():
    async with served_mcp() as fake:
        cfg = load_config(
            {
                "mounts": {},
                "network": False,
                "tools": {"fx": {"source": {"mcp": fake.url}}},
            }
        )
        with pytest.raises(MCPToolsError, match=r"^tools\.fx: "):
            await discover_tools(cfg)
        assert fake.requests == []


@pytest.mark.asyncio
async def test_an_mcp_entry_is_listed_only_where_its_network_lets_it():
    async with served_mcp() as fake:
        cfg = load_config(
            {
                "mounts": {},
                "network": False,
                "tools": {
                    "fx": {
                        "source": {"mcp": fake.url},
                        "interfaces": {"cli": True},
                    }
                },
            }
        )
        with pytest.raises(MCPToolsError):
            await discover_tools(cfg)
    assert fake.requests == []


@pytest.mark.parametrize("key", ["/data/keep", "/data/*/sub"])
def test_a_profile_mounts_key_inside_a_mount_is_refused_at_the_loader(key):
    with pytest.raises(
        ValueError,
        match=re.escape(f"profile agent: mounts key {key} is not a mount"),
    ):
        load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "profiles": {
                    "agent": {"mounts": {key: {"commands": {"rm": "deny"}}}}
                },
            }
        )


def test_a_profile_mounts_key_on_the_program_view_counts_as_a_mount():
    doc = {
        "mounts": {"/usr": {"vfs": "ram"}},
        "profiles": {"agent": {"mounts": {"/usr/bin": {"mode": "read"}}}},
    }
    load_config(doc)
    doc["profiles"] = {
        "agent": {"mounts": {"/usr/bin/private": {"mode": "read"}}}
    }
    with pytest.raises(
        ValueError,
        match=re.escape(
            "profile agent: mounts key /usr/bin/private is not a mount"
        ),
    ):
        load_config(doc)


@pytest.mark.parametrize(
    "key", ["/usr/bin/private", "/dev/x", "/.bash_history/private"]
)
def test_a_profile_mounts_key_inside_a_view_mount_is_refused(key):
    with pytest.raises(
        ValueError,
        match=re.escape(f"profile agent: mounts key {key} is not a mount"),
    ):
        load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "profiles": {"agent": {"mounts": {key: {"mode": "read"}}}},
            }
        )


def test_a_profile_mounts_key_that_is_a_mount_or_under_none_loads():
    load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}, "/data/keep": {"vfs": "ram"}},
            "profiles": {
                "agent": {
                    "mounts": {
                        "/data/keep": {"mode": "read"},
                        "/later/x": {"mode": "read"},
                    }
                }
            },
        }
    )


FIND = "query Find($filter: IssueFilter) { issues(filter: $filter) { nodes { id } } }"


@pytest.mark.asyncio
async def test_graphql_reads_its_endpoint_or_a_document_typed_by_it() -> None:
    async with served_graphql() as fake:
        url = f"{fake.url}/graphql"
        cfg = load_config(
            {
                "mounts": {},
                "tools": {
                    "work": {
                        "source": {"graphql": url},
                        "config": {"operations": ["version"]},
                    },
                    "finds": {
                        "source": {"graphql": FIND},
                        "config": {"base_url": url},
                    },
                },
            }
        )
        with pytest.raises(ValueError, match="needs discovery"):
            cfg.to_workspace_kwargs()
        kwargs = cfg.to_workspace_kwargs(await discover_tools(cfg))
        assert kwargs["tools"]["work"]["config"]["base_url"] == url
        ws = Workspace(**kwargs)
        try:
            version = await ws.shell("work version")
            bad = await ws.shell("""finds find --filter '{"state":"GONE"}'""")
            found = await ws.shell(
                """finds find --filter '{"state":"DONE"}'"""
            )
        finally:
            await ws.close()
    assert await version.stdout_str() == '{"version":"7"}\n'
    assert bad.exit_code == 1
    assert await found.stdout_str() == '{"issues":{"nodes":[{"id":"i2"}]}}\n'


async def _closed(source: str, config: dict[str, str]) -> StructuredSource:
    """A GraphQL tool's source in a workspace with no network."""
    tool = {"source": {"graphql": source}, "config": config}
    cfg = load_config(
        {"mounts": {}, "network": False, "tools": {"work": tool}}
    )
    return (await discover_tools(cfg))["work"]


@pytest.mark.asyncio
async def test_graphql_reads_its_schema_only_where_its_network_lets_it() -> (
    None
):
    async with served_graphql() as fake:
        url = f"{fake.url}/graphql"
        with pytest.raises(
            GraphQLSpecError, match=r"^tools\.work: cannot read the schema"
        ):
            await _closed(url, {})
        source = await _closed(FIND, {"base_url": url})
    assert isinstance(source, GraphQLSource)
    assert source.document == FIND
    assert source.operations[0].input_schema["properties"] == {"filter": {}}
    assert fake.requests == []


def _openapi_block(config):
    config = dict(config)
    spec = config.pop("spec")
    return {
        "mounts": {},
        "tools": {"items": {"source": {"openapi": spec}, "config": config}},
    }


def test_an_openapi_entry_needs_discovery() -> None:
    cfg = load_config(
        _openapi_block({"spec": "http://x/o.json", "base_url": "http://x"})
    )
    with pytest.raises(ValueError, match="discover_tools"):
        cfg.to_workspace_kwargs()


@pytest.mark.asyncio
async def test_an_openapi_entry_builds_from_its_url():
    async with served_openapi() as fake:
        cfg = load_config(
            _openapi_block({"spec": fake.spec_url, "base_url": fake.url})
        )
        kwargs = cfg.to_workspace_kwargs(discovered=await discover_tools(cfg))
        assert isinstance(kwargs["tools"]["items"]["spec"], OpenAPISource)
        ws = Workspace(**kwargs)
        try:
            result = await ws.shell("items list-items --limit 1")
        finally:
            await ws.close()
    assert result.exit_code == 0
    assert json.loads(result.stdout)["query"] == "limit=1"


@pytest.mark.asyncio
async def test_an_entry_with_too_many_operations_is_named_with_its_tags(
    tmp_path,
):
    spec = tmp_path / "big.json"
    paths = {f"/p{i}": {"get": {"tags": ["all"]}} for i in range(1025)}
    spec.write_text(json.dumps({"openapi": "3.1.0", "paths": paths}))
    cfg = load_config(
        _openapi_block({"spec": str(spec), "base_url": "http://x"})
    )
    with pytest.raises(OpenAPISpecError) as caught:
        await discover_tools(cfg)
    assert str(caught.value) == (
        "tools.items: more than 1024 operations selected; narrow them with "
        "tags or operations. Tags: all (1025)"
    )


@pytest.mark.asyncio
async def test_an_openapi_entry_reads_a_spec_path(tmp_path):
    spec = tmp_path / "items.json"
    titled = {**OPENAPI_SPEC, "info": {"title": "Ítems — ü", "version": "1"}}
    spec.write_bytes(json.dumps(titled, ensure_ascii=False).encode())
    async with served_openapi() as fake:
        cfg = load_config(
            _openapi_block({"spec": str(spec), "base_url": fake.url})
        )
        ws = Workspace(
            **cfg.to_workspace_kwargs(discovered=await discover_tools(cfg))
        )
        try:
            result = await ws.shell("items list-items")
            helped = await ws.shell("items --help")
        finally:
            await ws.close()
    assert result.exit_code == 0
    assert "Ítems — ü" in helped.stdout.decode()
    assert fake.spec_auth == []


@pytest.mark.asyncio
async def test_an_openapi_spec_path_that_cannot_be_read_is_refused(tmp_path):
    cfg = load_config(
        _openapi_block(
            {"spec": str(tmp_path / "gone.json"), "base_url": "https://x.io"}
        )
    )
    with pytest.raises(
        OpenAPISpecError, match=r"^tools\.items: cannot read the spec: "
    ):
        await discover_tools(cfg)


@pytest.mark.asyncio
async def test_an_openapi_spec_is_read_only_where_its_network_lets_it():
    async with served_openapi() as fake:
        block = _openapi_block({"spec": fake.spec_url, "base_url": fake.url})
        cfg = load_config({**block, "network": False})
        with pytest.raises(
            OpenAPISpecError, match=r"^tools\.items: cannot read the spec"
        ):
            await discover_tools(cfg)
    assert fake.spec_auth == []
