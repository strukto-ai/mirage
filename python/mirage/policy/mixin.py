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

from abc import ABC, abstractmethod


class SessionScopedMixin(ABC):
    """A policy whose methods speak for some sessions and not others.

    A true mixin: no state, no constructor, one method. A Policy that
    also inherits this overrides a method on behalf of the sessions that
    carry a rule for it (a profile's policy program speaks only for the
    sessions under that profile), and says so through ``wants_for``.
    ``Policies.wants`` is the static answer, true as soon as any policy
    overrides the method; the VFS op gate and every seam that pays ahead
    for a method ask ``Policies.wants_for`` instead, on each call, which
    consults this mixin so one profile's entry point does not charge every
    session. The answer must be exact: a session it says no for is not
    asked at that method at all.
    """

    @abstractmethod
    async def wants_for(self, method: str, session_id: str) -> bool:
        """Whether this policy's ``method`` will speak for one session.

        The answer follows what the host sets on the session (its
        profile, the policies added), never what a line writes. A policy
        that turns on a session's variables (``ARMED=1``) reads them in
        the method itself, from the session its context carries.

        Args:
            method (str): the method name (``pre_command``, ``pre_vfs``,
                ``pre_network``, ...).
            session_id (str): the session, empty when none is bound.
        """


class CommandScopedMixin(ABC):
    """A policy whose ``pre_command`` speaks for some commands and not
    others.

    A true mixin: no state, no constructor, one method. A Policy that
    also inherits this says through ``watches_command`` which commands
    its ``pre_command`` may answer for in a session, whatever their
    words; ``Policies.watches_command`` consults it, so a test the shell
    evaluates inside a loop runs there unread when no policy watches its
    command. A policy without it watches every command, as does a
    subclass that overrides ``pre_command`` without ``watches_command``
    beside it.
    The answer must be exact: a command it says no for gets no answer
    from it.
    """

    @abstractmethod
    def watches_command(self, command: str, session_id: str) -> bool:
        """Whether this policy's ``pre_command`` may answer for a command
        in one session, whatever its words.

        Args:
            command (str): the command name, as the line runs it.
            session_id (str): the session, empty when none is bound.
        """
