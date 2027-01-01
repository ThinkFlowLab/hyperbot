"""The Computer shell is discoverable independently of the size of the app catalog."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from openjiuwen.harness.tools.tool_discovery.bm25 import ToolInfo
from pydantic import BaseModel

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages/agent-core/worker"))
from worker_protocol import ToolCatalogEntry, ToolDefinition
from tool_discovery import HostToolDiscoveryRail, discovery_params, discovery_presentation, pressure_deferred, published_discovery


class ShellDiscovery(unittest.IsolatedAsyncioTestCase):
    def params(self, names, denied=(), modes=None, catalog=None):
        tools = [ToolDefinition(name=name, description=name.replace("_", " "), effect="read", version="1",
                                discovery=(modes or {}).get(name, "auto"),
                                parameters={"type": "object", "properties": {}}) for name in names]
        return discovery_params(SimpleNamespace(runId="test", tools=tools, runHooks=SimpleNamespace(deniedTools=denied),
                                                toolCatalog=catalog))

    async def test_only_shell_is_deferred_in_small_catalog(self):
        names = ["sandbox_python", "sandbox_bash", "GMAIL_READ", "computer_shell"]
        rail = HostToolDiscoveryRail(**self.params(names))
        self.assertEqual(rail.names, {"computer_shell"})
        state = {}
        session = SimpleNamespace(get_state=state.get, update_state=state.update)
        rail.builder = SimpleNamespace(add_section=lambda _: None)

        def model_context():
            return SimpleNamespace(session=session, inputs=SimpleNamespace(tools=[SimpleNamespace(name=n) for n in names]))

        first = model_context()
        await rail.before_model_call(first)
        self.assertEqual([tool.name for tool in first.inputs.tools], names[:-1])
        hits = await rail.search("computer shell", 1, session)
        self.assertEqual([tool["name"] for tool in hits], ["computer_shell"])
        after = model_context()
        await rail.before_model_call(after)
        self.assertEqual([tool.name for tool in after.inputs.tools], names)

    async def test_pager_is_searchable_under_pressure_without_changing_published_tools(self):
        names = [f"lookup_{i}" for i in range(5)]
        pager = "read_tool_result"
        tools = [ToolDefinition(name=name, description=name, effect="read", version="1", discovery="auto",
                                parameters={"type": "object"}) for name in [*names, pager]]
        req = SimpleNamespace(runId="test", tools=tools, nativeWindowTokens=5200, hostHistory=None,
                              groupHistory=[], handoff=None, triggerSource=None, toolCatalog=None,
                              runHooks=SimpleNamespace(deniedTools=[]))
        params = discovery_params(req, pressure_deferred(req, None))
        self.assertEqual([tool["name"] for tool in params["tools"]], names)
        rail = HostToolDiscoveryRail(**params, **discovery_presentation(req, None))
        self.assertIn(pager, rail.catalog.render(compact=True))

        async def visible():
            ctx = SimpleNamespace(inputs=SimpleNamespace(tools=list(tools)))
            await rail.before_model_call(ctx)
            return [tool.name for tool in ctx.inputs.tools]

        self.assertNotIn(pager, await visible())
        self.assertEqual([t["name"] for t in await rail.search(pager, 1, None)], [pager])
        self.assertEqual(await visible(), [pager])
        req.runHooks.deniedTools = [pager]
        denied = HostToolDiscoveryRail(**params, **discovery_presentation(req, None))
        self.assertEqual(await denied.search("select:" + pager, 1, None), [])
        req.runHooks.deniedTools = []
        req.tools = [*tools[:-1], tools[-1].model_copy(update={"discovery": "eager"})]
        self.assertIsNone(discovery_presentation(req, None)["pager"])
        req.nativeWindowTokens = 8192
        self.assertEqual(discovery_presentation(req, None), {})

    def test_explicit_mode_overrides_default_policy(self):
        names = ["computer_shell", "lookup_report", "denied_report"]
        params = self.params(names, ["denied_report"], {names[0]: "eager", names[1]: "deferred", names[2]: "deferred"})
        self.assertEqual([tool["name"] for tool in params["tools"]], ["lookup_report"])

    def test_mixed_catalog_counts_only_granted_connectors(self):
        apps = ["GITHUB_LIST_ISSUES", "GMAIL_READ"]
        mcp = [f"mcp_board_read_{i}" for i in range(9)]
        self.assertIsNone(self.params(mcp[:8]))
        self.assertIsNone(self.params(apps + mcp[:7], [apps[0]]))
        self.assertIsNone(self.params(["local_read", *mcp[:8]]))
        self.assertEqual(HostToolDiscoveryRail(**self.params(mcp)).names, set(mcp))
        mixed = self.params(apps + mcp, [apps[1]], {mcp[0]: "eager"})
        self.assertEqual(HostToolDiscoveryRail(**mixed).names, {apps[0], *mcp[1:]})

    def test_denied_tools_do_not_enter_index(self):
        self.assertIsNone(self.params(["computer_shell", "sandbox_python"], ["computer_shell"]))
        apps = [f"APP_READ_{i}" for i in range(10)]
        rail = HostToolDiscoveryRail(**self.params([*apps, "computer_shell"], ["computer_shell", apps[0]]))
        self.assertEqual(rail.names, set(apps[1:]))

    async def test_host_can_search_the_full_catalog_and_granted_native_tools(self):
        submitted = [f"host_tool_{i}" for i in range(60)]
        native = ["read_tool_result", "web_search", "fetch_webpage"]
        intrinsic = ["search_session_history", "tool_search"]
        catalog = SimpleNamespace(id="tools", version="1", entries=[
            ToolCatalogEntry(name=name, description=name, version="1", effect="read", schemaDigest="a" * 64)
            for name in submitted
        ])
        schema = {"type": "object", "properties": {"query": {"type": "string"}}}

        async def load(action, *, names):
            self.assertEqual(action, "toolSchemas")
            self.assertTrue(set(names) <= set(submitted))
            return [{"name": name, "parameters": schema} for name in names]

        rail = HostToolDiscoveryRail(**self.params(native, [submitted[0]], catalog=catalog),
                                     host=SimpleNamespace(call=load))
        state = {}
        session = SimpleNamespace(get_state=state.get, update_state=state.update)
        rail.builder = SimpleNamespace(add_section=lambda _: None)

        class HistoryQuery(BaseModel):
            query: str

        def model_context():
            return SimpleNamespace(session=session, inputs=SimpleNamespace(tools=[
                ToolInfo(name=name, description=name, parameters=HistoryQuery if name == "search_session_history" else {"type": "object"})
                for name in [*native, *intrinsic, *submitted[1:]]
            ]))

        first = model_context()
        await rail.before_model_call(first)
        self.assertEqual([tool.name for tool in first.inputs.tools], ["read_tool_result", *intrinsic])
        for name in [*native, *intrinsic, *submitted[1:]]:
            hits = await rail.search(f"select:{name}", 1, session)
            self.assertEqual([tool["name"] for tool in hits], [name])
        self.assertEqual(await rail.search(f"select:{submitted[0]}", 1, session), [])
        later = model_context()
        await rail.before_model_call(later)
        self.assertEqual({tool.name for tool in later.inputs.tools}, set(native + intrinsic + submitted[1:]))
        self.assertEqual(later.inputs.tools[-1].parameters, schema)



    async def test_search_guard_counts_model_turns_and_resets_on_mixed_batches(self):
        catalog = SimpleNamespace(id="tools", version="1", entries=[])
        rail = HostToolDiscoveryRail(**self.params(["clock"], catalog=catalog))
        async def batch(call_id, *names):
            calls = [SimpleNamespace(name=name) for name in names]
            await rail.after_model_call(SimpleNamespace(
                extra={"_persistent_model_call_id": call_id},
                inputs=SimpleNamespace(response=SimpleNamespace(tool_calls=calls))))

        for _ in range(12):
            await batch("same", "tool_search", "tool_search")
        self.assertEqual(rail.search_turns, {"same"})
        await batch("mixed", "tool_search", "clock")
        self.assertFalse(rail.search_turns)
        for i in range(10):
            await batch(str(i), "tool_search")
        visible = [ToolInfo(name="tool_search", description="search", parameters={"type": "object"})]
        ctx = SimpleNamespace(inputs=SimpleNamespace(tools=visible))
        await rail.before_model_call(ctx)
        self.assertEqual(ctx.inputs.tools, visible)

    async def test_host_eager_dispatcher_is_not_advertised_by_search(self):
        dispatcher = "private_dispatcher"
        catalog = SimpleNamespace(id="tools", version="1", entries=[])
        tools = [ToolDefinition(name=name, description=name.replace("_", " "), effect="read",
                                version="1", discovery=mode, parameters={"type": "object"})
                 for name, mode in [(dispatcher, "eager"), ("read_tool_result", "auto"), ("clock", "deferred")]]
        request = SimpleNamespace(runId="test", toolCatalog=catalog, tools=tools, runHooks=None,
                                  nativeWindowTokens=None)
        rail = HostToolDiscoveryRail(**discovery_params(request), **discovery_presentation(request, None))
        for intrinsic in ([], ["search_session_history"], []):
            ctx = SimpleNamespace(inputs=SimpleNamespace(tools=[
                ToolInfo(name=name, description=name, parameters={"type": "object"})
                for name in [dispatcher, "read_tool_result", "clock", *intrinsic]
            ]))
            await rail.before_model_call(ctx)
            self.assertIn(dispatcher, [tool.name for tool in ctx.inputs.tools])
            self.assertNotIn(dispatcher, rail.catalog.page("all", ""))
            for query in ("select:" + dispatcher, dispatcher, "private dispatcher"):
                hits = await rail.search(query, 5, None)
                self.assertNotIn(dispatcher, [hit["name"] for hit in hits])
            hits = await rail.search("select:private_dispatcher,clock,read_tool_result", 5, None)
            self.assertEqual([hit["name"] for hit in hits], ["clock", "read_tool_result"])
            self.assertEqual(list(rail.discovered), ["clock"])

    async def test_eager_attachment_reader_stays_visible_with_hosted_catalog(self):
        native = ["read_hyperbot_artifact", "web_search", "fetch_webpage", "read_tool_result"]
        catalog = SimpleNamespace(id="tools", version="1", entries=[
            ToolCatalogEntry(name="host_report", description="Host report", version="1", effect="read",
                             schemaDigest="b" * 64)
        ])
        params = self.params(native, modes={"read_hyperbot_artifact": "eager"}, catalog=catalog)
        rail = HostToolDiscoveryRail(**params)
        state = {}
        session = SimpleNamespace(get_state=state.get, update_state=state.update)
        rail.builder = SimpleNamespace(add_section=lambda _: None)
        first = SimpleNamespace(session=session, inputs=SimpleNamespace(tools=[
            ToolInfo(name=name, description=name, parameters={"type": "object"}) for name in native
        ]))
        await rail.before_model_call(first)
        self.assertEqual([tool.name for tool in first.inputs.tools],
                         ["read_hyperbot_artifact", "read_tool_result"])


class NativeMenu(unittest.IsolatedAsyncioTestCase):
    def request(self, text="Hello"):
        from worker_protocol import ExecutionRequest

        names = ("ask_user get_utc_time read_tool_result read_artifact web_search fetch_webpage "
                 "save_text_artifact download_public_file generate_pptx sandbox_python local_bash "
                 "spawn_agent wait_agent list_agents read_skill read_session_turn search_sessions "
                 "find_mail_tools read_mail_tool use_mail_tool schedule_follow_up local_report").split()
        return ExecutionRequest(protocol=1, runId="menu", input=text, history=[], memories=[],
                                bot=dict(id="id", name="Bot", instructions="Help."),
                                tools=[dict(name=n, description=n.replace("_", " "), parameters={"type": "object"},
                                            version="1", effect="read") for n in names])

    def rail(self, request, checkpoint=None):
        params = published_discovery(request, None)
        return HostToolDiscoveryRail(**params, **discovery_presentation(request, None), checkpoint=checkpoint)

    async def visible(self, request, rail):
        denied = set(request.runHooks.deniedTools) if request.runHooks else set()
        ctx = SimpleNamespace(inputs=SimpleNamespace(tools=[t for t in request.tools if t.name not in denied]))
        await rail.before_model_call(ctx)
        return [t.name for t in ctx.inputs.tools]

    async def test_8k_pressure_defers_large_schemas_but_preserves_authorization(self):
        request = self.request()
        request.nativeWindowTokens = 8192
        self.assertFalse(pressure_deferred(request, None))
        request.runHooks = SimpleNamespace(deniedTools=["web_search"])
        for tool in request.tools:
            if tool.name == "ask_user":
                tool.discovery = "eager"
            elif tool.name in ("sandbox_python", "local_bash"):
                tool.description = "large tool schema " * 650
        self.assertFalse(pressure_deferred(request, 4096) & {"ask_user", "web_search"})
        self.assertIn("sandbox_python", pressure_deferred(request, None))
        params = published_discovery(request, None)
        rail = HostToolDiscoveryRail(**params, **discovery_presentation(request, None))
        first = await self.visible(request, rail)
        self.assertIn("ask_user", first)
        self.assertNotIn("sandbox_python", first)
        self.assertEqual(await rail.search("select:web_search", 1, None), [])
        self.assertEqual([hit["name"] for hit in await rail.search("select:sandbox_python", 1, None)], ["sandbox_python"])
        self.assertIn("sandbox_python", await self.visible(request, rail))
        request.nativeWindowTokens = 16384
        self.assertFalse(pressure_deferred(request, None))
        self.assertEqual(published_discovery(request, None), params)

    async def test_grants_and_attachments_alone_select_the_menu(self):
        from history_prefix import layout_key

        plain = self.request()
        core = await self.visible(plain, self.rail(plain))
        self.assertIn("web_search", core)
        self.assertTrue({"search_sessions", "read_session_turn"}.issubset(core))
        self.assertIn("local_report", core)
        self.assertTrue({"local_bash", "save_text_artifact", "schedule_follow_up",
                         "spawn_agent", "wait_agent", "list_agents"}.issubset(core))
        self.assertEqual(layout_key(plain), layout_key(self.request("Hi there")))
        for text in ("请调用 sandbox_python", "Check @Mail.", "不要调用 generate_pptx",
                     "use local_bash", "use read_mail_tool", "do not open @mail"):
            req = self.request(text)
            self.assertEqual(await self.visible(req, self.rail(req)), core)
            self.assertEqual(layout_key(plain), layout_key(req))
        attached = self.request("hello")
        attached.inputArtifacts = [SimpleNamespace(id="file")]
        tools = await self.visible(attached, self.rail(attached))
        self.assertEqual(tools[:len(core)], core)
        self.assertTrue({"sandbox_python", "download_public_file"}.issubset(tools))
        self.assertIsNone(layout_key(attached))
        again = self.request("再来一次")
        again.history = [SimpleNamespace(input="Check @Mail", output="run python")]
        tools = await self.visible(again, self.rail(again))
        self.assertNotIn("read_mail_tool", tools)
        self.assertNotIn("sandbox_python", tools)
        for text in ("请调用 list_agents", "use schedule_follow_up", "remind me tomorrow", "明天再来", "agentless desktop", "Check Mail", "a@mail.example"):
            req = self.request(text)
            self.assertEqual(await self.visible(req, self.rail(req)), core, text)
        rail = self.rail(again)
        await rail.search("select:find_mail_tools", 1, None)
        self.assertIn("read_mail_tool", await self.visible(again, rail))

    async def test_missing_history_and_named_connector_respect_the_grant(self):
        req = self.request("重新查询刚才相同的邮箱收据代号")
        for app in ("gmail", "outlook"):
            for name in (f"find_{app}_tools", f"use_{app}_tool", f"read_{app}_tool"):
                req.tools.append(req.tools[0].model_copy(update={"name": name}))
        names = ["GITHUB_NATIVE_LIST_REPOSITORIES", *[f"mcp_board_read_{i}" for i in range(10)]]
        for name in names:
            req.tools.append(req.tools[0].model_copy(update={"name": name}))
        visible = await self.visible(req, self.rail(req))
        self.assertNotIn("read_gmail_tool", visible)
        self.assertNotIn("read_outlook_tool", visible)
        req.input = "Use @gmail and @outlook"
        visible = await self.visible(req, self.rail(req))
        self.assertNotIn("read_gmail_tool", visible)
        self.assertNotIn("read_outlook_tool", visible)
        self.assertTrue(set(names).isdisjoint(visible))
        req.input = "Use @gmail and " + ", ".join(names[:3])
        req.runHooks = SimpleNamespace(deniedTools=[names[1]])
        rail = self.rail(req)
        visible = await self.visible(req, rail)
        self.assertNotIn("read_outlook_tool", visible)
        self.assertTrue(set(names).isdisjoint(visible))
        self.assertNotIn(names[1], rail.catalog.names)
        await rail.search("select:" + ",".join(names[:3]), 3, None)
        self.assertEqual(set(names).intersection(await self.visible(req, rail)), {names[0], names[2]})

    def test_pre_menu_approval_only_matches_the_original_grant(self):
        from unittest.mock import patch
        import worker
        from persistent import prior_publications

        runtime = worker.JiuwenRuntime("deepseek-v4-flash", "http://127.0.0.1:1234/v1", "fixture")
        grant = SimpleNamespace(groupId=None, modelConnection=None)
        req = self.request()
        with patch("persistent.published_discovery", return_value=None):
            old = runtime.native_spec(req, "fixture", grant).fingerprint()
        current = runtime.native_spec(req, "fixture", grant)
        self.assertNotEqual(old, current.fingerprint())
        self.assertIn(old, {spec.fingerprint() for spec in prior_publications(current)})
        req.tools[0].discovery = "deferred"
        explicit = runtime.native_spec(req, "fixture", grant)
        self.assertNotIn(old, {spec.fingerprint() for spec in prior_publications(explicit)})

    async def test_fallback_is_lazy_and_resume_is_scoped_to_run(self):
        from unittest.mock import AsyncMock

        req = self.request()
        window = SimpleNamespace(set=AsyncMock(), get_by_prefix=AsyncMock(return_value={
            "prefix:generate_pptx": req.runId, "prefix:find_mail_tools": "another-run"}))
        rail = self.rail(req, (window, "prefix:", False))
        self.assertIsNone(rail.index)
        await rail.search("select:generate_pptx", 1, None)
        window.set.assert_awaited_once_with("prefix:generate_pptx", req.runId)
        self.assertIsNone(rail.index)
        resumed = self.rail(req, (window, "prefix:", True))
        self.assertEqual(await self.visible(req, resumed), await self.visible(req, rail))
        self.assertNotIn("find_mail_tools", resumed.discovered)
        self.assertTrue(await resumed.search("sandbox python", 1, None))
        self.assertIsNotNone(resumed.index)

    async def test_late_desktop_discovery_exposes_granted_companions_even_on_resume(self):
        from unittest.mock import AsyncMock

        req = self.request("Compile the work queue.")
        names = ["computer_use", "computer_request_takeover", "computer_export_file"]
        for name in names:
            req.tools.append(req.tools[0].model_copy(update={
                "name": name, "discovery": "deferred" if name == "computer_use" else "auto"}))
        window = SimpleNamespace(set=AsyncMock(), get_by_prefix=AsyncMock(return_value={
            "prefix:computer_use": req.runId}))
        rail = self.rail(req, (window, "prefix:", False))
        core = await self.visible(req, rail)
        self.assertTrue(set(names).isdisjoint(core))
        await rail.search("select:computer_use", 1, None)
        self.assertEqual(await self.visible(req, rail), core + names)
        restored = self.rail(req, (window, "prefix:", True))
        self.assertEqual(await self.visible(req, restored), core + names)
        req.runHooks = SimpleNamespace(deniedTools=["computer_export_file"])
        req.tools[-2].discovery = "deferred"
        restricted = self.rail(req, (window, "prefix:", True))
        self.assertEqual(await self.visible(req, restricted), core + ["computer_use"])

    async def test_modes_denials_and_reserved_search_take_precedence(self):
        req = self.request("Use Python and spawn_agent with list_agents")
        req.runHooks = SimpleNamespace(deniedTools=["spawn_agent"])
        for t in req.tools:
            if t.name == "sandbox_python":
                t.discovery = "deferred"
            if t.name == "generate_pptx":
                t.discovery = "eager"
        rail = self.rail(req)
        visible = await self.visible(req, rail)
        self.assertIn("generate_pptx", visible)
        self.assertNotIn("sandbox_python", visible)
        self.assertNotIn("spawn_agent", visible)
        self.assertNotIn("spawn_agent", rail.catalog.names)
        self.assertEqual(await rail.search("select:spawn_agent", 1, None), [])
        req.runHooks.deniedTools.append("tool_search")
        self.assertIsNone(discovery_params(req))
        for changes in (dict(hostHistory=[]), dict(triggerSource="schedule"), dict(tools=self.request().tools[:10])):
            self.assertIsNone(discovery_params(self.request().model_copy(update=changes)))


if __name__ == "__main__":
    unittest.main()
