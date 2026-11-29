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

from collections.abc import Callable

from pydantic import ConfigDict, SecretStr, model_validator

from mirage.core.api.config import TimeoutConfig
from mirage.vfs.secrets import reveal_secret


class EmailConfig(TimeoutConfig):
    model_config = ConfigDict(frozen=True, extra="forbid")

    imap_host: str
    """IMAP server hostname."""
    imap_port: int = 993
    """IMAP server port."""
    smtp_host: str
    """SMTP server hostname `himalaya` sends mail through."""
    smtp_port: int = 587
    """SMTP server port. `465` uses implicit TLS; any other port starts in
    plaintext and upgrades with STARTTLS when the server offers it."""
    username: str
    """Login for both IMAP and SMTP, usually the email address."""
    password: SecretStr | None = None
    """Password or app password for `username`. Exactly one of `password`
    and `access_token` is set."""
    access_token: SecretStr | Callable[[], str | SecretStr] | None = None
    """OAuth 2.0 access token for `username`, or a callable that returns
    one, which IMAP and SMTP take through SASL XOAUTH2 in place of
    `password`, as upstream himalaya's `sasl.xoauth2` does: what Outlook
    and Gmail accounts sign in with. A callable is called at each login,
    so a long-lived workspace logs in with a fresh token. Exactly one of
    `password` and `access_token` is set."""
    use_ssl: bool = True
    """Speak TLS from the first byte of the IMAP connection (IMAPS); off
    connects in plaintext. SMTP follows `smtp_port` instead, and on any
    port but 465 sends an `access_token` only after STARTTLS unless this
    is off."""
    max_messages: int = 200
    """How many of a folder's newest messages the mount lists and `grep`
    searches, and the window `himalaya envelope list` and `search` page
    through."""
    save_copy: bool = True
    """After `himalaya` sends a message, append a copy to `sent_folder`,
    as upstream himalaya's `message.send.save-copy`. Off saves a copy
    only when `--save` names a mailbox."""
    sent_folder: str | None = None
    """Mailbox a sent copy goes to. Unset asks the server for the mailbox
    tagged `\\Sent` and falls back to `Sent`."""
    trash_folder: str | None = None
    """Mailbox `himalaya message delete` moves messages to, as upstream's
    `mailbox.alias.trash`. Unset asks the server for the mailbox tagged
    `\\Trash` and falls back to `Trash`."""

    @model_validator(mode="after")
    def _one_credential(self) -> "EmailConfig":
        if (self.password is None) == (self.access_token is None):
            got = "neither" if self.password is None else "both"
            raise ValueError(
                "email auth takes exactly one of password or access_token; "
                f"got {got}"
            )
        return self


def access_token_of(config: EmailConfig) -> str | None:
    """The token an XOAUTH2 login sends, a callable asked now; None for
    an account that logs in with its password.

    Args:
        config (EmailConfig): the account.
    """
    token = config.access_token
    if token is None:
        return None
    return str(reveal_secret(token() if callable(token) else token))
