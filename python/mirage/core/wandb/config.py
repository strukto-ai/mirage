from typing import Annotated

from pydantic import ConfigDict, Field, SecretStr, field_validator

from mirage.core.api.config import TimeoutConfig

Name = Annotated[str, Field(pattern=r"^[^/\\\x00]+$", min_length=1)]


class WandbConfig(TimeoutConfig):
    model_config = ConfigDict(frozen=True, extra="forbid")
    entities: list[Name] = Field(min_length=1)
    """W&B entities (users or teams) the mount shows as top-level
    directories; no other entity is reachable."""
    api_key: SecretStr = SecretStr("")
    """W&B API key, sent as HTTP Basic auth. Empty sends no credentials."""
    base_url: str = "https://api.wandb.ai"
    """W&B API root. Queries go to its `/graphql`, and only downloads from
    the same origin carry the key."""
    page_size: int = Field(default=100, ge=1, le=1000)
    """Items per GraphQL page, and steps per window when reading
    `history.jsonl`."""
    max_pages: int = Field(default=10000, ge=1)
    """Maximum pages per listing. History reads cover at most
    `page_size * max_pages` steps. A full read checks the last step
    before fetching rows. A short `head` preview fetches the last step
    and first rows together, then follows gaps within the step budget."""

    @field_validator("entities")
    @classmethod
    def _entities_are_folders(cls, value: list[str]) -> list[str]:
        if any(name in (".", "..") for name in value):
            raise ValueError("entity must be a filesystem name")
        return value
