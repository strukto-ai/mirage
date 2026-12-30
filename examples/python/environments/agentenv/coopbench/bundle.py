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

import argparse
import shutil
import subprocess
from pathlib import Path

from variants import SUFFIX, write_eval_variants, write_variants

EXAMPLE = Path(__file__).resolve().parent.parent
CODEX = Path(__file__).resolve().parent / "codex"
MULTI = "coopbench-star-pm-v2"
VFS = "mirage-vfs"
AGENT = "codex-mirage"
OURS = {
    "coopbench-star-pm-v1-linear-server": "linear",
    "coopbench-star-pm-v2-airtable-server": "airtable",
    "coopbench-star-pm-v2-hubspot-server": "hubspot",
    "coopbench-star-pm-v2-gdrive-server": "gdrive",
    "coopbench-star-pm-v2-gdocs-server": "gdocs",
    "coopbench-star-pm-v2-gsheets-server": "gsheets",
    "coopbench-star-pm-v1-slack-server": "slack",
    "coopbench-star-pm-v1-gmail-server": "gmail",
    "coopbench-star-pm-v1-gcalendar-server": "gcalendar",
    "coopbench-star-pm-v1-contacts-server": "contacts",
    "coopbench-star-pm-v2-quickbooks-server": "quickbooks",
}
SERVICES = (
    '["linear", "airtable", "hubspot", "gdrive", "slack", "gmail", "gcal"]'
)
SSH_PORT = 2222
# The name the agent knows the vfs env's SSH host key by, whatever address
# it reaches it at (mirage-ssh's HostKeyAlias).
HOST_ALIAS = "mirage-vfs"
REF_ARG = "ARG MIRAGE_REF=main"
BESIDE = '"mirage-quickbooks",'
# The benchmark's own delivery of a share into Gmail, from its Drive
# server, which the Drive env's emails run (mocks/notice.py imports it as
# ``mocks.benchmark``), and what the Gmail, Calendar and Contacts envs share
# with it (mocks/company.py).
DRIVE_SERVER = "coopbench-star-pm-v2-gdrive-server"
MAIL_MODULES = (
    "gsuite/mail.py",
    "gsuite/accounts.py",
    "gsuite/contacts.py",
    "gsuite/identity.py",
    "gsuite/notifications.py",
    "BaseService/base_time.py",
    "BaseService/workspace_link.py",
    "BaseService/base_database.py",
)


def fresh(path: Path) -> Path:
    """An empty folder at ``path``.

    Args:
        path (Path): where.
    """
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)
    return path


def pinned(dockerfile: Path, ref: str) -> None:
    """Build ``dockerfile``'s Mirage at ``ref``.

    Args:
        dockerfile (Path): a Dockerfile with ``ARG MIRAGE_REF=main``.
        ref (str): a Mirage branch or commit on GitHub.
    """
    text = dockerfile.read_text()
    if text.count(REF_ARG) != 1:
        raise ValueError(f"{dockerfile} no longer says {REF_ARG}")
    dockerfile.write_text(text.replace(REF_ARG, f"ARG MIRAGE_REF={ref}"))


def env(bundle: Path, name: str, environment: str, dockerfile: str) -> Path:
    """This example as the bundle's env ``name``, serving as
    ``environment``.

    Args:
        bundle (Path): the bundle.
        name (str): the env's folder under ``envs``.
        environment (str): its ``environment_name``.
        dockerfile (str): its Dockerfile, in the folder.
    """
    target = fresh(bundle / "envs" / name)
    for f in EXAMPLE.glob("*.py"):
        shutil.copy(f, target / f.name)
    for f in ("pyproject.toml", "uv.lock", "Dockerfile", ".dockerignore"):
        shutil.copy(EXAMPLE / f, target / f)
    shutil.copytree(
        EXAMPLE / "mocks",
        target / "mocks",
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    (target / "env.toml").write_text(
        f'environment_name = "{environment}"\n'
        f'image = {{ dockerfile = "{dockerfile}" }}\n'
    )
    return target


def keypair(key: Path) -> Path:
    """An ed25519 key at ``key``, made once, and its public half beside
    it, which is returned.

    Args:
        key (Path): where the private key lives.
    """
    if not key.exists():
        subprocess.run(
            ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)],
            check=True,
        )
    public = key.with_suffix(".pub")
    if not public.exists():
        derived = subprocess.run(
            ["ssh-keygen", "-y", "-f", str(key)],
            check=True,
            capture_output=True,
            text=True,
        )
        public.write_text(derived.stdout)
    return public


def agent(bundle: Path) -> Path:
    """The benchmark's Codex as the bundle's agent ``codex-mirage``, its
    tools in the acting user's workspace over the vfs env's SSH server,
    with a key pair of its own, made once.

    Args:
        bundle (Path): the bundle.
    """
    target = bundle / "agents" / AGENT
    target.mkdir(parents=True, exist_ok=True)
    for f in CODEX.iterdir():
        shutil.copy2(f, target / f.name)
    key = target / "agent_key"
    keypair(key)
    return key


def host_key(vfs: Path, agent_dir: Path) -> None:
    """Give the vfs env an SSH host key, and the agent the line that
    trusts it and no other.

    Args:
        vfs (Path): the vfs env's folder.
        agent_dir (Path): the agent's folder.
    """
    kind, body = keypair(vfs / "host_key").read_text().split()[:2]
    (agent_dir / "known_hosts").write_text(f"{HOST_ALIAS} {kind} {body}\n")


def mail(bundle: Path, mock: Path) -> None:
    """Copy the benchmark's delivery of a share into Gmail from its Drive
    server into a mock's env, as ``mocks.benchmark``.

    Args:
        bundle (Path): the bundle.
        mock (Path): the env's folder.
    """
    source = bundle / "envs" / DRIVE_SERVER
    package = mock / "mocks" / "benchmark"
    for module in MAIL_MODULES:
        if not (source / module).is_file():
            raise ValueError(f"{source} no longer has {module}")
        (package / module).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(source / module, package / module)
    for folder in (package, package / "gsuite", package / "BaseService"):
        (folder / "__init__.py").touch()


def multi(bundle: Path) -> None:
    """Name the mocks' envs in the multi env in place of the benchmark's
    servers they answer as, and the vfs env after its own.

    Args:
        bundle (Path): the bundle.
    """
    path = bundle / "envs" / MULTI / "env.toml"
    text = path.read_text()
    for theirs, service in OURS.items():
        ours = f'"mirage-{service}"'
        if f'"{theirs}"' not in text and ours not in text:
            raise ValueError(f"{path} names neither {theirs} nor {ours}")
        text = text.replace(f'"{theirs}"', ours)
    if f'"{VFS}"' not in text:
        if BESIDE not in text:
            raise ValueError(f"{path} no longer names {BESIDE}")
        text = text.replace(BESIDE, f'{BESIDE}\n  "{VFS}",')
    path.write_text(text)


def lay(bundle: Path, ref: str, mocks_ref: str | None = None) -> list[str]:
    """Lay this example into a copy of Cooperation Bench's bundle: the
    vfs env with its daemon's SSH server, one env per service on
    Mirage's mocks, the multi env naming them, the ``codex-mirage``
    agent, and each published task's and eval's variant. The images
    build Mirage at ``ref``.

    Args:
        bundle (Path): the bundle, changed in place.
        ref (str): a Mirage branch or commit on GitHub.
        mocks_ref (str | None): the one the mocks are of, ``ref`` when None.
    """
    key = agent(bundle)
    vfs = env(bundle, VFS, "vfs", "Dockerfile")
    pinned(vfs / "Dockerfile", ref)
    shutil.copy(key.with_suffix(".pub"), vfs / "authorized_keys")
    host_key(vfs, key.parent)
    dockerfile = vfs / "Dockerfile"
    head, cmd = dockerfile.read_text().rsplit("CMD ", 1)
    dockerfile.write_text(
        f"{head}COPY authorized_keys /app/authorized_keys\n"
        "COPY --chmod=0600 host_key /app/host_key\n"
        f"ENV VFS_SERVICES='{SERVICES}' \\\n"
        f"    VFS_SSH_PORT={SSH_PORT} \\\n"
        "    VFS_SSH_AUTHORIZED_KEYS=/app/authorized_keys \\\n"
        "    VFS_SSH_HOST_KEY=/app/host_key\n"
        f"CMD {cmd}"
    )
    for service in OURS.values():
        mock = env(bundle, f"mirage-{service}", service, "mocks/Dockerfile")
        pinned(mock / "mocks" / "Dockerfile", mocks_ref or ref)
        if service in ("gdrive", "gmail", "gcalendar", "contacts"):
            mail(bundle, mock)
    multi(bundle)
    tasks = write_variants(bundle / "tasks")
    write_eval_variants(bundle / "evals", tasks)
    return tasks


def head() -> str:
    """This checkout's commit."""
    found = subprocess.run(
        ["git", "-C", str(EXAMPLE), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    )
    return found.stdout.strip()


def main() -> None:
    """Lay this example into the bundle the command line names."""
    parser = argparse.ArgumentParser(description=lay.__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument(
        "--ref",
        help="the Mirage branch or commit the images build, on GitHub "
        "(default: this checkout's commit)",
    )
    parser.add_argument(
        "--mocks-ref",
        help="the one the mocks are of (default: the images' own)",
    )
    args = parser.parse_args()
    ref = args.ref or head()
    tasks = lay(args.bundle, ref, args.mocks_ref)
    print(
        f"{len(tasks)} task variants, each run as <task>{SUFFIX}, "
        f"and each eval's as <eval>{SUFFIX}"
    )


if __name__ == "__main__":
    main()
