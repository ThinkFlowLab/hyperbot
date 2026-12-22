"""Model capacity shared by host history and the native Agent Core window."""

from openjiuwen.core.context_engine.context.context_utils import (
    ContextUtils, DEFAULT_CONTEXT_MAX_TOKENS, MODEL_DEFAULT_CONTEXT_WINDOW_TOKENS,
)


def effective_window(capacity, output):
    # Core rolls over at 4/5 of its configured window. Lower that boundary
    # only when the route reserves more than the default fifth for generation.
    if capacity and type(output) is int and capacity // 5 < output < capacity:
        return (capacity - output) * 5 // 4
    return capacity


def model_window(name: str, advertised: int | None = None) -> int | None:
    # Current provider aliases may precede the installed Agent Core catalog.
    route = {"deepseek-flash": "deepseek-v4-flash", "deepseek-pro": "deepseek-v4-pro"}.get(name, name)
    window = ContextUtils.resolve_context_max(route, fallback_context_window_tokens=advertised)
    # An unidentified route must not inherit the generic 200k estimate as a guarantee.
    if not advertised and window == DEFAULT_CONTEXT_MAX_TOKENS and route not in MODEL_DEFAULT_CONTEXT_WINDOW_TOKENS:
        return None
    return window
