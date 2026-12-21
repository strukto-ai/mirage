from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

from mirage.accessor.base import SessionAccessor
from mirage.accessor.responses import ResponseCache
from mirage.cache.index.constants import LISTING_TRUST_WINDOW
from mirage.vfs.jaeger.config import JaegerConfig


@dataclass(slots=True)
class ServiceListing:
    names: list[str]
    operations: dict[str, bytes] = field(default_factory=dict)


class JaegerAccessor(SessionAccessor):
    def __init__(self, config: JaegerConfig) -> None:
        super().__init__(timeout=config.timeout)
        self.config = config
        self.services = ResponseCache[int, ServiceListing](
            LISTING_TRUST_WINDOW
        )
        self.services_started: int | None = None

    def caches(self) -> Iterable[ResponseCache[Any, Any]]:
        return (self.services,)
