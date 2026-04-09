from .registry import CapabilityRegistry
from .web_fetch import WebFetchCapability

registry = CapabilityRegistry(
    handlers=[
        WebFetchCapability(),
    ]
)

__all__ = ["CapabilityRegistry", "registry"]
