"""Present granted workflows on broad native menus."""

import re


# Leave small menus alone. A new search declaration and its instructions must
# amortize over several schemas. Count only eligible actions, never denied ones.
MIN_MENU = 16
MIN_OPTIONAL = 5
CONNECTOR_TOOL = re.compile(r"[A-Z][A-Z0-9]+_[A-Z0-9_]+|mcp_[A-Za-z0-9_-]+")
APP_ACTION = re.compile(r"find_([a-z0-9_-]+)_tools")

# Select whole workflows. Do not separate a lookup from its continuation or
# an approval from the delivery tool. Unrecognized extensions stay direct.
FAMILIES = {
    "code": ("sandbox_python", "sandbox_python_file", "sandbox_bash", "local_bash", "local_apply_patch"),
    "files": ("save_text_artifact", "export_local_file", "download_public_file"),
    "office": ("generate_docx", "generate_pdf", "generate_xlsx", "generate_pptx"),
    "agents": ("spawn_agent", "fork_agent", "list_agents", "wait_agent", "send_message", "interrupt_agent"),
    "desktop": ("computer_request_takeover", "computer_export_file"),
    "schedule": ("schedule_follow_up",),
}
FAMILY = {name: family for family, names in FAMILIES.items() for name in names}

# Keep the published discovery rail and its approval fingerprints stable.
# The granted native actions below stay visible even on a short first turn.
DIRECT = frozenset((*FAMILIES["agents"], *FAMILIES["schedule"], "local_bash",
                    "local_apply_patch", "export_local_file", "save_text_artifact"))


def optional_tools(request):
    """Return automatically managed tools in declaration order."""
    if (len(request.tools) < MIN_MENU or request.toolCatalog or request.hostHistory is not None
            or request.triggerSource or request.handoff or request.protectedInstructions):
        return {}
    denied = set(request.runHooks.deniedTools) if request.runHooks else set()
    if "tool_search" in denied or any(t.name == "tool_search" for t in request.tools):
        return {}
    eligible = [t.name for t in request.tools if t.discovery == "auto" and t.name not in denied
                and not CONNECTOR_TOOL.fullmatch(t.name) and t.name != "computer_shell"]
    if len(eligible) < MIN_MENU:
        return {}
    available = set(eligible)
    families = {name: FAMILY[name] for name in eligible if name in FAMILY}
    for name in eligible:
        if match := APP_ACTION.fullmatch(name):
            app = match[1]
            actions = (name, f"read_{app}_tool", f"use_{app}_tool")
            if available.issuperset(actions):
                families.update(dict.fromkeys(actions, "app:" + app))
    if len(families) < MIN_OPTIONAL:
        return {}
    return {name: families[name] for name in eligible if name in families}


def preloaded_names(families, *, has_files=False):
    """Only host grants and attached inputs affect the first tool menu."""
    selected = [name for name in families if name in DIRECT]
    if has_files:
        selected.extend(name for name, family in families.items()
                        if family in ("code", "files") and name not in DIRECT)
    return tuple(selected)
