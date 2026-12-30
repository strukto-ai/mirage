from pydantic import BaseModel, ConfigDict, Field

from mirage.io.constants import CHUNK_SIZE, PIPE_CAPACITY


class IOConfig(BaseModel):
    """Workspace limits for each in-flight byte queue."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    buffer_bytes: int = Field(
        default=PIPE_CAPACITY, strict=True, ge=CHUNK_SIZE, le=2**53 - 1
    )
