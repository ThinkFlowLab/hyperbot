"""Map Hyperbot tool effects onto PersistentAgent PA-11 retention.

PersistentAgent refuses ContextEngine offloaders (MessageSummaryOffloader and friends)
because they break cacheable prefixes and window timing. Host MCP / paging tools are still
outside Agent Core's built-in read-only allowlist, so their ToolMessages were treated as
unconfirmed writes and became must-keep evidence at rollover. When those blobs exceeded 40%
of the model window, PA-11 paused with context_unfit instead of archiving them.

Hyperbot already labels tools with effect=read|write|.... Treat effect=read host tools
(and always-on helpers such as read_tool_result) as read-only for retention so rollover can
drop them from the new window after the old window is archived.
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from types import MappingProxyType

from openjiuwen.harness.persistent_agent.execution import window_management
from openjiuwen.harness.persistent_agent.tools import effect_policy

# Hyperbot helpers that never mutate workspace or host state for PA-11 purposes.
_ALWAYS_READ_ONLY = frozenset({"read_tool_result", "tool_search"})
_effects = ContextVar("hyperbot_tool_effects", default=MappingProxyType({}))
_patched = False


def _is_read_only_tool_name(tool_name: str | None) -> bool:
    if not isinstance(tool_name, str) or not tool_name:
        return False
    effects = _effects.get()
    if tool_name in effects:
        return effects[tool_name] == "read"
    return tool_name in effect_policy.READ_ONLY_TOOL_ALLOWLIST or tool_name in _ALWAYS_READ_ONLY


def ensure_patched() -> None:
    """Install the retention classifier into Agent Core's imported call sites."""
    global _patched
    if _patched:
        return
    effect_policy.is_read_only_tool_name = _is_read_only_tool_name
    window_management.is_read_only_tool_name = _is_read_only_tool_name
    _patched = True


@contextmanager
def tool_effect_scope(request):
    """Bind the host declarations for one PersistentAgent execution or resume."""
    ensure_patched()
    catalog = getattr(request, "toolCatalog", None)
    entries = catalog.entries if catalog else ()
    effects = {}
    for tool in (*entries, *request.tools):
        # A conflicting declaration must never make a write disposable.
        if tool.name not in effects or tool.effect != "read":
            effects[tool.name] = tool.effect
    token = _effects.set(MappingProxyType(effects))
    try:
        yield
    finally:
        _effects.reset(token)


def is_hyperbot_read_only_tool_name(tool_name: str | None) -> bool:
    ensure_patched()
    return _is_read_only_tool_name(tool_name)
