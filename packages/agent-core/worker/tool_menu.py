"""Local first-turn hints for broad native tool menus. Never grant a tool here."""

import re


# Leave small menus alone. A new search declaration and its instructions must
# amortize over several schemas. Count only eligible actions, never denied ones.
MIN_MENU = 16
MIN_OPTIONAL = 5
CONNECTOR_TOOL = re.compile(r"[A-Z][A-Z0-9]+_[A-Z0-9_]+|mcp_[A-Za-z0-9_-]+")
APP_ACTION = re.compile(r"find_([a-z0-9_-]+)_tools")
FOLLOW_UP = re.compile(r"again|continue|same|instead|repeat|that one|再|继续|刚才|改成|换成|上面|相同")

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
HINTS = {
    "code": r"python|bash|shell|sandbox|terminal|workspace|scratch|local file|script|coding|module|patch|calculat|compute|run code|沙箱|工作区|本地文件|代码|脚本|编程|计算|终端|命令",
    "files": r"download|upload|attach|file|export|save|artifact|report|source|https?://|下载|上传|附件|文件|导出|保存|报告",
    "office": r"\b(docx?|pptx?|xlsx?|pdf|word|excel)\b|powerpoint|slide|presentation|spreadsheet|document|演示|幻灯|表格|文档",
    "agents": r"agent|delegate|specialist|reviewer|parallel|fork|代理|智能体|委派|并行|分工|复核",
    "desktop": r"desktop|computer|browser|take.?over|桌面|电脑|接管|浏览器",
    "schedule": r"schedule|remind|follow.up|recurring|tomorrow|daily|weekly|定时|提醒|稍后|明天|每天|每周|跟进",
}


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


def preloaded_names(request, families):
    if not families:
        return ()
    text = request.input.casefold()
    # Follow-ups often omit the application or file type. Use recent requests,
    # never tool output or retrieved content, and keep the scan bounded.
    if FOLLOW_UP.search(text):
        text += " " + " ".join(turn.input[:1024].casefold() for turn in request.history[-2:])
    text += " " + request.bot.instructions.casefold()
    active = {key for key, pattern in HINTS.items() if re.search(pattern, text, re.ASCII)}
    words = set(re.findall(r"[a-z0-9_-]+", text))
    for name, family in families.items():
        if name in words or (family.startswith("app:") and family[4:] in words):
            active.add(family)
    if not active.intersection({"app:gmail", "app:outlook"}) and re.search(
            r"\b(e-?mail|inbox)\b|邮件|邮箱|收件箱", text, re.ASCII):
        active.update(("app:gmail", "app:outlook"))
    if request.inputArtifacts or "office" in active:
        active.add("code")
    if "code" in active or "desktop" in active:
        active.add("files")
    selected = [name for name, family in families.items() if family in active]
    # An explicitly requested automatic app or MCP action already has a
    # stable schema. The rail intersects these names with its granted index.
    exact = set(re.findall(r"[A-Za-z0-9_-]+", request.input))
    selected.extend(t.name for t in request.tools if t.discovery == "auto"
                    and t.name in exact and CONNECTOR_TOOL.fullmatch(t.name))
    return tuple(selected)
