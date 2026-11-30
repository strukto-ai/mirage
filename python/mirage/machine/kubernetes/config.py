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

from dataclasses import dataclass, field

from mirage.machine.config import (
    MachineConfig,
    require_id,
)


@dataclass(frozen=True, slots=True, kw_only=True)
class KubernetesConfig(MachineConfig):
    """How to reach the user's running pod.

    Args:
        pod (str): name of a running pod. You create it yourself; set
            ``runtimeClassName: isolated-sandbox`` on EKS to run it in a
            Nitro Sandbox.
        namespace (str | None): the pod's namespace; None keeps the
            context's.
        container (str | None): the container in the pod; None keeps the
            pod's default.
        context (str | None): the kubeconfig context; None keeps the
            current one. Refused with ``server``.
        server (str | None): the cluster's API server, an ``https://``
            URL as given (a redirect it answers with is kubectl's to
            follow); with ``token``, kubectl reads no ``~/.kube/config``.
        token (str | None): a bearer token for ``server``, such as a
            ServiceAccount token; kubectl gets it through a pipe, never its
            arguments or a file.
        certificate_authority_data (str | None): the base64 certificate
            authority that signed ``server``'s certificate; None trusts the
            system's roots.
    """

    pod: str
    namespace: str | None = None
    container: str | None = None
    context: str | None = None
    server: str | None = None
    token: str | None = field(default=None, repr=False)
    certificate_authority_data: str | None = None

    def __post_init__(self) -> None:
        require_id("kubernetes", "pod", self.pod)
        if self.pod.startswith("-"):
            raise ValueError(
                "kubernetes pod must not start with '-', which kubectl reads "
                "as an option"
            )
        if (not self.server) != (not self.token):
            raise ValueError("kubernetes needs server and token together")
        if not self.server:
            return
        if not self.server.startswith("https://"):
            raise ValueError("kubernetes server must be an https:// URL")
        if self.context is not None:
            raise ValueError(
                "kubernetes context picks a ~/.kube/config entry, which "
                "server and token replace"
            )
