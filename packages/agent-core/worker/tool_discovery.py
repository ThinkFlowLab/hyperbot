"""Discover host-authorized tools with Agent Core's search tool and BM25 index."""

from asyncio import Lock
import json
import re

from openjiuwen.core.foundation.llm import OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA, UserMessage
from openjiuwen.core.foundation.tool import ToolInfo
from openjiuwen.core.single_agent.prompts.builder import PromptSection
from openjiuwen.harness.persistent_agent.execution.capacity import count_request
from openjiuwen.harness.rails.base import DeepAgentRail
from openjiuwen.harness.tools.base_tool import ToolOutput
from openjiuwen.harness.tools.tool_discovery.bm25 import BM25ToolIndex
from openjiuwen.harness.tools.tool_discovery.tool_search import ToolSearchTool

from read_evidence import FINAL_CHECK
from tool_menu import APP_ACTION, CONNECTOR_TOOL, optional_tools, preloaded_names


DISCOVERY_RAIL = "hyperbot_tool_discovery"
SEARCH = ToolSearchTool.TOOL_NAME
MCP_PREFIX = re.compile(r"mcp(?:__[a-zA-Z0-9_-]+?__|_[a-zA-Z0-9-]+_)")
CATALOG_CHAR_LIMIT = 4000
CATALOG_PAGE_SIZE = 15
# ModelUsage.admit caps one execution at 12 calls, even if the run can span
# many more calls across host confirmations. Keep one for an honest answer.
DISCOVERY_ONLY_LIMIT = 11
DISCOVERY_NOTICE = "hyperbot_discovery_limit"
SMALL_WINDOW_GUIDANCE = "Use tool_search for missing actions. Call loaded tools by name. Approval rules apply."
DISCOVERY_GUIDANCE = (
    "Answer directly whenever available evidence or reliable knowledge is sufficient. "
    "When a tool is needed and the action is missing from the current tool list, "
    "use tool_search to load the exact tool for that action. "
    "Use select:name_a,name_b to load multiple names from the deferred tool catalog in one call. "
    "If the next action is still missing, search for it separately by name or focused English keywords. "
    "If a lookup returns no evidence, try a different available action or source. "
    "Call each loaded tool by its original name on the next model turn. Its configured approval rules apply. "
    + FINAL_CHECK
)


class HostToolSearchTool(ToolSearchTool):
    def __init__(self, rail):
        super().__init__(rail.search, language="en", agent_id=rail.run_id)
        self.catalog = rail.catalog
        self.compact = rail.compact

    async def invoke(self, inputs, **kwargs):
        query = (inputs or {}).get("query")
        if isinstance(query, str) and query.startswith("list:"):
            group, _, page = query[5:].partition(":")
            return ToolOutput(success=True, data={"listing": self.catalog.page(group, page)})
        return await super().invoke(inputs, **kwargs)

    def render_for_llm(self, output):
        if not output.success:
            return super().render_for_llm(output)
        data = output.data
        if "listing" in data:
            return data["listing"]
        if not data["results"]:
            return ('No tools matched the query. Use an exact name from the deferred tool catalog, '
                    'browse with "list:all", or retry with keywords for one specific action.')
        # Matching schemas are already sent as native tool declarations on the next turn.
        # In a compact window the duplicate descriptions can displace the very
        # tool call being requested. Keep the native declarations authoritative.
        if self.compact:
            return "Loaded tools: " + ", ".join(item["name"] for item in data["results"])
        matches = "\n".join(f"- {item['name']}: {item['description']}" for item in data["results"])
        return f'{data["count"]} tool(s) matched "{data["query"]}". Use their schemas from the tool list.\n\n{matches}'


class DeferredToolCatalog:
    """Expose the granted names without loading any schemas."""

    def __init__(self, names):
        self.names = sorted(names)
        self.groups: dict[str, list[str]] = {}
        for name in self.names:
            prefix = MCP_PREFIX.match(name)
            group = "other" if prefix is None else prefix[0].rstrip("_")
            self.groups.setdefault(group, []).append(name)

    def render(self, compact=False):
        if not self.names:
            return ""
        if compact:
            listing = "Deferred tools: " + ", ".join(self.names)
            if len(listing) <= CATALOG_CHAR_LIMIT:
                return listing
        lines = [
            f"Deferred tool catalog ({len(self.names)} granted tools). These names are metadata; "
            'load schemas with tool_search on demand. Use "list:all" to browse all names by page.',
        ]
        groups = [(f"{group} ({len(names)}): " + ", ".join(names),
                   f'{group} ({len(names)}); browse with "list:{group}".')
                  for group, names in self.groups.items()]
        # Reserve space for counts first so a long group does not hide smaller groups.
        remaining = CATALOG_CHAR_LIMIT - len(lines[0])
        summaries = sum(len(summary) + 1 for _, summary in groups)
        for full, summary in groups:
            summaries -= len(summary) + 1
            line = full if summaries + len(full) + 1 <= remaining else summary
            remaining -= len(line) + 1
            if remaining < 0:
                # The total in the header and list:all also cover any unnamed groups.
                break
            lines.append(line)
        return "\n".join(lines)

    def page(self, group, page):
        names = self.names if group == "all" else self.groups.get(group, ())
        if not names or (page and (not page.isascii() or not page.isdecimal() or len(page) > 6)):
            return 'Unknown catalog group or page. Use "list:all" to find exact tool names.'
        number = int(page or "1")
        start = (number - 1) * CATALOG_PAGE_SIZE
        if not 0 <= start < len(names):
            return 'Catalog page out of range. Use "list:all" to start at the first page.'
        end = min(start + CATALOG_PAGE_SIZE, len(names))
        lines = [f"Deferred tools {start + 1}–{end} of {len(names)}.",
                 *names[start:end],
                 'Use tool_search with a full name or "select:name_a,name_b" to load schemas.']
        if end < len(names):
            lines.append(f'Next page: "list:{group}:{number + 1}".')
        return "\n".join(lines)


# The original compact prompt and published rail are part of saved approvals.
# For 6–8K, only change the set of schemas shown at model call time.
COMPACT_WINDOW = 6144
SCHEMA_BUDGET_WINDOW = 8192


def compact_prompt(request):
    limit = request.nativeWindowTokens
    return isinstance(limit, int) and limit < COMPACT_WINDOW and bool(pressure_deferred(request, limit))


def menu_capacity(request, capacity):
    limit = request.nativeWindowTokens
    return min(capacity or limit, limit) if isinstance(limit, int) else capacity


def pressure_deferred(request, capacity):
    """Keep automatic schemas searchable on small private routes."""
    capacity = menu_capacity(request, capacity)
    if (not capacity or capacity > SCHEMA_BUDGET_WINDOW or request.hostHistory is not None
            or request.groupHistory or request.handoff or request.triggerSource or request.toolCatalog):
        return set()
    denied = set(request.runHooks.deniedTools) if request.runHooks else set()
    if SEARCH in denied or any(tool.name == SEARCH for tool in request.tools):
        return set()
    auto = {tool.name for tool in request.tools if tool.discovery == "auto"
            and tool.name not in denied and tool.name != "read_tool_result"}
    if len(auto) < 5:
        return set()
    if capacity >= COMPACT_WINDOW:
        # Keep compact menus direct. Large schemas can otherwise displace even
        # the latest exchange before the history compactor gets a chance to run.
        schemas = [{"type": "function", "function": {
            "name": t.name, "description": t.description, "parameters": t.parameters,
        }} for t in request.tools if t.name not in denied and t.discovery != "deferred"]
        if count_request(None, [], schemas) < capacity // 2:
            return set()
    return auto


def discovery_presentation(request, capacity):
    if request.toolCatalog:
        # A host may translate an eager dispatcher into public model tools.
        # Keep it callable on the wire, but do not advertise it via search.
        # Runtime presentation must not change the stored rail fingerprint.
        return {"direct_only": {tool.name for tool in request.tools if tool.discovery == "eager"}}
    pressure = pressure_deferred(request, capacity)
    if not pressure:
        families = optional_tools(request)
        if not families:
            return {}
        return {"families": families, "optional": [t for t in request.tools if t.name in families],
                "preload": preloaded_names(families, has_files=bool(request.inputArtifacts))}
    # Leave the published rail and checkpoint fingerprint intact. Pagination
    # only matters after a partial result. Load its schema by name on demand.
    denied = set(request.runHooks.deniedTools) if request.runHooks else set()
    pager = next((tool for tool in request.tools if tool.name == "read_tool_result"
                  and tool.discovery == "auto" and tool.name not in denied), None)
    presentation = {"compact": True, "pager": pager}
    if menu_capacity(request, capacity) >= COMPACT_WINDOW:
        # On these routes the pressure policy is presentation-only. Existing
        # approvals retain their original discovery rail and tool declarations.
        presentation["optional"] = [t for t in request.tools if t.name in pressure]
    return presentation


def published_discovery(request, capacity):
    pressure = pressure_deferred(request, capacity)
    if pressure and menu_capacity(request, capacity) >= COMPACT_WINDOW:
        # An empty search rail can also resume a pre-discovery checkpoint.
        return discovery_params(request) or {"run_id": request.runId, "tools": []}
    return discovery_params(request, pressure)


def discovery_params(request, pressure=()):
    denied = set(request.runHooks.deniedTools) if request.runHooks else set()
    if any(tool.name == SEARCH for tool in request.tools) or SEARCH in denied:
        return None
    permitted = [tool for tool in request.tools if tool.name not in denied]
    catalog = getattr(request, "toolCatalog", None)
    defer_connectors = sum(bool(CONNECTOR_TOOL.fullmatch(tool.name)) for tool in permitted) > 8
    candidates = [
        {"name": tool.name, "description": tool.description, "parameters": tool.parameters}
        for tool in permitted if (catalog or tool.name in pressure or tool.discovery == "deferred" or
                                  (tool.discovery == "auto" and
                                   (tool.name == "computer_shell" or (defer_connectors and CONNECTOR_TOOL.fullmatch(tool.name)))))
    ]
    if catalog:
        candidates.extend(entry.model_dump() for entry in catalog.entries if entry.name not in denied)
    # Native menu hints are runtime-only. An empty tools list marks the new
    # search rail for a run that did not previously need discovery.
    if not candidates and not optional_tools(request):
        return None
    # Hosted runs can search both the submitted catalog and the granted native tools.
    # Keep pagination available as soon as the first tool returns a partial result.
    eager_names = [tool.name for tool in permitted
                   if tool.discovery == "eager" or (tool.name == "read_tool_result" and tool.discovery == "auto")]
    return {"run_id": request.runId, "tools": candidates,
            **({"catalog": {"id": catalog.id, "version": catalog.version}, "eager_names": eager_names,
                "denied_names": sorted(denied)} if catalog else {})}


def describe_app_read(tool):
    """Explain empty arguments on the model copy only. Never default a missing input."""
    schema = tool.parameters
    if not isinstance(schema, dict) or not {"slug", "arguments"}.issubset(schema.get("required") or ()):
        return tool
    props = schema.get("properties") or {}
    if props.get("arguments") != {"type": "object"}:
        return tool
    args = {"type": "object", "description": "Required JSON object. Use {} when the action has no parameters."}
    return tool.model_copy(update={"parameters": {**schema, "properties": {**props, "arguments": args}}})


class HostToolDiscoveryRail(DeepAgentRail):
    """Expose hits by original name so Agent Core's host confirmation still sees the actual call."""

    priority = 130

    def __init__(self, run_id, tools, checkpoint=None, host=None, catalog=None, eager_names=(), denied_names=(),
                 compact=False, pager=None, direct_only=(), optional=(), preload=(), families=None):
        super().__init__()
        definitions = [ToolInfo.model_validate(tool) for tool in tools]
        definitions.extend(ToolInfo(name=t.name, description=t.description, parameters=t.parameters) for t in optional)
        if pager is not None:
            definitions.append(ToolInfo(name=pager.name, description=pager.description, parameters=pager.parameters))
        # Keep direct tools in names so dynamic Agent Core reindexing cannot
        # put them back into the exact-name and BM25 indexes on later turns.
        self.names = frozenset(tool.name for tool in definitions)
        self.definitions = {tool.name: tool for tool in definitions if tool.name not in direct_only}
        self.deferred_names = self.names.difference(eager_names)
        self.catalog = DeferredToolCatalog(self.deferred_names.difference(preload))
        self.denied_names = frozenset(denied_names)
        self.hosted = catalog is not None
        self.compact = compact
        self.searchable = self.definitions
        self.index = None
        self.catalog_names = {tool["name"] for tool in tools if catalog and "schemaDigest" in tool}
        self.host = host
        self.schemas = {}
        self.run_id = run_id
        self.checkpoint = checkpoint
        self.discovered: dict[str, None] = dict.fromkeys(name for name in preload if name in self.deferred_names)
        self.families = families or {}
        self.app_reads = {f"read_{m[1]}_tool" for name in self.families if (m := APP_ACTION.fullmatch(name))}
        self.discovery_lock = Lock()
        self.search_turns: set[str] = set()

    def init(self, agent):
        tool = HostToolSearchTool(self)
        tool.card.description = (
            "Load granted tools by exact name or focused English action keywords. Use "
            'select:name_a,name_b for multiple exact names. Use "list:all" or "list:<group>" '
            'to browse names without loading schemas. Follow a returned "list:<group>:<page>" '
            "for more names. Call a loaded tool by its original name on the next turn."
        )
        if self.compact:
            tool.card.description = "Load granted tools by keyword or select:name_a,name_b. Browse with list:all."
        if "computer_shell" in self.names:
            tool.card.description += (
                " Search for desktop shell to reuse files on the Bot computer across steps"
                " or to query a specific public API when the webpage reader cannot supply the needed fields."
            )
        self.card = tool.card
        result = agent.ability_manager.add_ability(tool.card, tool)
        if not result.added:
            raise RuntimeError("Could not register Agent Core tool search")
        self.builder = agent.system_prompt_builder
        # Small private windows also pay for the prompt and loaded schemas
        # inside Core's 40% rollover budget. Keep the names and use instructions once.
        note = SMALL_WINDOW_GUIDANCE if self.compact else DISCOVERY_GUIDANCE
        if "computer_shell" in self.names:
            note += " For commands that need the Bot computer's persistent task files, search for desktop shell."
        if self.app_reads:
            note += (" Load the connected app's find_<app>_tools with tool_search. If it returns matches, "
                     "call the finder with query set to the chosen slug. Use the resulting callWith or "
                     "callDirectly tool, never tool_search for app slugs. Stop once the read answers the request.")
        catalog = self.catalog.render(compact=self.compact)
        if catalog:
            note += "\n\n" + catalog
        self.builder.add_section(PromptSection(name=DISCOVERY_RAIL, content={"en": note, "cn": note}))

    def uninit(self, agent):
        if agent.ability_manager.get(SEARCH) is self.card:
            agent.ability_manager.remove_ability(SEARCH)
            self.builder.remove_section(DISCOVERY_RAIL)

    async def load_schemas(self, names):
        requested = sorted(self.catalog_names.intersection(names) - self.schemas.keys())
        for start in range(0, len(requested), 5):
            batch = requested[start:start + 5]
            definitions = await self.host.call("toolSchemas", names=batch)
            self.schemas.update((tool["name"], tool["parameters"]) for tool in definitions if tool["name"] in batch)

    def remember(self, name):
        # A late discovery needs the same automatic companions after a restart.
        # Only the actual hit is checkpointed. Explicitly deferred tools are
        # never companions, even when they share the same workflow.
        self.discovered[name] = None
        family = "desktop" if name in ("computer_use", "computer_shell") else self.families.get(name)
        if family:
            for companion, group in self.families.items():
                if group == family and companion in self.deferred_names:
                    self.discovered[companion] = None

    def keyword_search(self, query, limit):
        if self.index is None:
            self.index = BM25ToolIndex.build(list(self.searchable.values()))
        return self.index.search(query, limit=limit)

    async def search(self, query, limit, _session):
        query = query[:500].strip()
        limit = min(limit, 5)
        if query.startswith("select:"):
            names = dict.fromkeys(name.strip() for name in query.removeprefix("select:").split(","))
            results = [self.searchable[name] for name in names if name in self.searchable][:limit]
        elif query in self.searchable:
            results = [self.searchable[query]]
        elif self.compact:
            # Loading a fuzzy neighbour also reserves its entire schema across
            # rollovers. Honour lists of exact names, otherwise load one hit.
            names = dict.fromkeys(re.findall(r"[A-Za-z0-9_-]+", query))
            results = [self.searchable[name] for name in names if name in self.searchable][:limit]
            if not results:
                results = self.keyword_search(query, limit=1)
        else:
            results = self.keyword_search(query, limit=limit)
        await self.load_schemas(item.name for item in results)
        results = [item for item in results if item.name not in self.catalog_names or item.name in self.schemas]
        # Parallel searches must append names in the same order in memory and on disk.
        async with self.discovery_lock:
            for item in results:
                if item.name not in self.deferred_names or item.name in self.discovered:
                    continue
                if self.checkpoint:
                    window, prefix, _ = self.checkpoint
                    entry = self.run_id
                    if item.name in self.catalog_names:
                        entry = json.dumps({"run_id": self.run_id, "parameters": self.schemas[item.name]},
                                           ensure_ascii=False, separators=(",", ":"))
                    await window.set(prefix + item.name, entry)
                self.remember(item.name)
        definitions = []
        for item in results:
            parameters = self.schemas.get(item.name, item.parameters)
            if isinstance(parameters, type):
                parameters = parameters.model_json_schema()
            definitions.append(item.model_copy(update={"parameters": parameters}).model_dump(mode="json"))
        return definitions

    async def after_model_call(self, ctx):
        if not self.hosted:
            return
        call = ctx.extra.get("_persistent_model_call_id")
        tools = getattr(ctx.inputs.response, "tool_calls", None)
        if call and tools and all(tool.name == SEARCH for tool in tools):
            self.search_turns.add(call)
        else:
            self.search_turns.clear()

    async def before_model_call(self, ctx):
        if len(self.search_turns) >= DISCOVERY_ONLY_LIMIT:
            ctx.inputs.tools = []
            if not any(isinstance(m, UserMessage) and
                       m.metadata.get(OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA) == DISCOVERY_NOTICE
                       for m in ctx.inputs.messages):
                await ctx.context.add_messages(UserMessage(
                    content="No action was executed by tool search. Do not call more tools. "
                            "Answer from verified evidence and explain any unfinished action. "
                            "Do not claim execution or delivery without confirmation.",
                    metadata={OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA: DISCOVERY_NOTICE}))
            return
        if self.checkpoint:
            window, prefix, resume = self.checkpoint
            if resume:
                matches = await window.get_by_prefix(prefix)
                for key, entry in matches.items():
                    name = key[len(prefix):]
                    if name not in self.deferred_names:
                        continue
                    if entry == self.run_id:
                        self.remember(name)
                    elif name in self.catalog_names and isinstance(entry, str) and entry.startswith("{"):
                        record = json.loads(entry)
                        if record.get("run_id") == self.run_id and isinstance(record.get("parameters"), dict):
                            # Preserve the model's prior declaration. The host still authorizes each call.
                            self.schemas[name] = record["parameters"]
                            self.remember(name)
                self.checkpoint = window, prefix, False
        await self.load_schemas(self.discovered)
        if ctx.inputs.tools:
            if self.hosted:
                # Agent Core can mount its own tools, such as session history,
                # outside the host catalog. Index their current visible schemas too.
                searchable = {**self.definitions, **{
                    tool.name: tool for tool in ctx.inputs.tools
                    if tool.name not in self.names and tool.name not in self.denied_names
                }}
                if searchable != self.searchable:
                    self.searchable = searchable
                    self.index = None
            deferred = {tool.name: tool for tool in ctx.inputs.tools if tool.name in self.deferred_names}
            # Keep the existing schema prefix intact as tools are discovered.
            visible = [tool for tool in ctx.inputs.tools if tool.name not in self.deferred_names]
            for name in self.discovered:
                if name in deferred and (name not in self.catalog_names or name in self.schemas):
                    tool = deferred[name]
                    if name in self.app_reads:
                        tool = describe_app_read(tool)
                    visible.append(tool.model_copy(update={"parameters": self.schemas[name]}) if name in self.schemas else tool)
            ctx.inputs.tools = visible
