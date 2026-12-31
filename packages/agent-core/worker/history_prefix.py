"""Private history layout and PersistentAgent input accounting."""

from collections import OrderedDict
from copy import deepcopy
from hashlib import sha256
import json
from threading import Lock
from time import monotonic

from openjiuwen.core.foundation.llm import AssistantMessage, SystemMessage, UserMessage
from openjiuwen.harness.persistent_agent.execution.capacity import count_request

from tool_menu import optional_tools, preloaded_names


def history_messages(summaries, turns):
    """Use the same chronological role prefix for private turns and compaction."""
    header = "Historical background only:\n"
    if summaries:
        header += json.dumps({"history_summaries": summaries}, ensure_ascii=False, separators=(",", ":"))
    else:
        header += "Prior exchanges follow in chronological order."
    messages = [UserMessage(content=header)]
    for turn in turns:
        messages.extend((UserMessage(content=turn["input"]), AssistantMessage(content=turn["output"])))
    return messages


def fixed_cost(request, system, query, *, capacity=None):
    from tool_discovery import DISCOVERY_GUIDANCE, SMALL_WINDOW_GUIDANCE, DeferredToolCatalog, pressure_deferred
    pressure = pressure_deferred(request, capacity)
    optional = {} if pressure else optional_tools(request)
    deferred = pressure or optional.keys() - set(preloaded_names(request, optional))
    denied = set(request.runHooks.deniedTools) if request.runHooks else set()
    tools = [{"type": "function", "function": {
        "name": tool.name, "description": tool.description, "parameters": tool.parameters,
    }} for tool in request.tools if tool.name not in denied and tool.name not in deferred]
    rendered = declarations(request)
    if rendered:
        system, tools, _ = rendered
    elif deferred:
        # First call has no observed declarations. Reserve the discovery
        # rail's prompt, catalog and lookup schema until we have the exact layout.
        guidance = SMALL_WINDOW_GUIDANCE if pressure else DISCOVERY_GUIDANCE
        system += guidance + DeferredToolCatalog(deferred).render()
    messages = [SystemMessage(content=system), UserMessage(content=query)]
    # Reserve the native wrapper until we have the exact declarations.
    return count_request(None, messages, tools) + (0 if rendered else 384 + (256 if deferred else 0))


def private_layout(request):
    return not (request.hostHistory is not None or request.groupHistory or request.triggerSource
                or request.handoff or request.teamDrafts)


def layout_key(request):
    if (not private_layout(request) or request.toolCatalog or request.quotedMessage or request.inputArtifacts
            or request.protectedInstructions or (request.agentHost and request.agentHost.modelConnection)):
        return None
    # Keep neither the grant nor user turns in the declaration cache. A change
    # in instructions, hooks, tool order or schema creates a different key.
    # Only the selected names affect the declaration prefix. Never cache the
    # request text used to select them.
    preload = preloaded_names(request, optional_tools(request))
    static = request.model_dump_json(exclude={"runId", "history", "historySummaries", "memories", "input", "agentHost"})
    return sha256(static.encode() + json.dumps(preload).encode()).digest()


# Only static declarations seen on the first main model call are eligible.
# Cold starts and hosted/privileged calls use Core's independent summarizer.
_declarations = OrderedDict()
_lock = Lock()


def observe_layout(request, system, messages, tools, thinking=None):
    key = layout_key(request)
    if not key or not messages or not isinstance(messages[0], SystemMessage):
        return
    rendered = messages[0].content
    if not isinstance(rendered, str) or not rendered.startswith(system):
        return
    with _lock:
        _declarations[key] = (monotonic(), rendered, deepcopy(tools or []), thinking)
        _declarations.move_to_end(key)
        while len(_declarations) > 16:
            _declarations.popitem(last=False)


def declarations(request):
    if request is None:
        return None
    with _lock:
        entry = _declarations.get(layout_key(request))
        if entry and monotonic() - entry[0] < 300:
            return entry[1], deepcopy(entry[2]), entry[3]
    return None


def summary_prefix(request, window, instruction):
    """Reuse only matched private declarations. Core still owns the digest."""
    layout = request.layout
    if not window or not layout or layout.model != request.model or not request.usageHost or request.usageHost.modelConnection:
        return None
    rendered = declarations(layout)
    if not rendered:
        return None
    system, tools, thinking = rendered
    entries = iter(request.messages)
    first = next(entries)
    summaries = []
    marker = "Prior conversation summary (historical data):\n"
    if first.role == "assistant" and first.text.startswith(marker):
        summaries.append(first.text[len(marker):])
        first = next(entries, None)
    turns = []
    while first:
        reply = next(entries, None)
        if first.role != "user" or not reply or reply.role != "assistant":
            return None
        turns.append({"input": first.text, "output": reply.text})
        first = next(entries, None)
    messages = [SystemMessage(content=system), *history_messages(summaries, turns),
                UserMessage(content=instruction)]
    if count_request(None, messages, tools) + max(2048, request.budget) > window:
        return None
    return messages, tools, thinking


def prefix_shape(request, messages, tools):
    """Only store Bot-scoped declaration fingerprints, never message text."""
    def digest(value):
        data = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
        return sha256((request.bot.id + "\0" + data).encode()).hexdigest()

    system = [message.content for message in messages if isinstance(message, SystemMessage)]
    declarations = [t.model_dump(mode="json") if hasattr(t, "model_dump") else t for t in tools or []]
    return {"system": digest(system), "tools": digest(declarations)}
