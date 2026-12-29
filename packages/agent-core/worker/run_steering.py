"""Bridge the host's durable run updates into the Agent Core steering queue."""

import asyncio
from contextlib import aclosing

import httpx

from openjiuwen.core.foundation.llm import (
    OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA,
    AssistantMessage,
    ToolMessage,
)
from openjiuwen.core.single_agent.rail.base import AgentCallbackEvent
from openjiuwen.harness.persistent_agent.execution.session_state import window_messages
from openjiuwen.harness.rails.base import DeepAgentRail
from openjiuwen.harness.prompts.prompt_attachment_manager import PROMPT_ATTACHMENT_HISTORY_METADATA_KEY


RUN_STEERING = "hyperbot_run_steering"
SUPERSEDED = "hyperbot_tool_plan_superseded"


class Superseded(Exception):
    """The owner changed the request during a provider read."""


class SteeringWatch:
    """Scope interruption to provider I/O, preserving Core's task and its context variables."""

    def __init__(self, host, count):
        self.host = host
        self.count = count
        self.changed = False
        self.reading = None

    async def listen(self):
        while True:
            try:
                entries = await self.host.call("steeringPull", afterCount=self.count)
            except (httpx.NetworkError, httpx.TimeoutException, httpx.RemoteProtocolError):
                # The read is idempotent and the host revalidates the lease each time.
                await asyncio.sleep(0.1)
                continue
            if len(entries) > self.count:
                self.changed = True
                if self.reading is not None:
                    self.reading.reschedule(asyncio.get_running_loop().time())
                return

    async def __aenter__(self):
        self.listener = asyncio.create_task(self.listen())
        return self

    async def __aexit__(self, *_):
        # If the notification channel failed, the normal boundary pull still
        # consumes durable updates. Never swallow cancellation of the run itself.
        self.listener.cancel()
        await asyncio.gather(self.listener, return_exceptions=True)

    async def read(self, operation, *args, **kwargs):
        if self.changed:
            raise Superseded
        deadline = asyncio.timeout(None)
        try:
            async with deadline:
                self.reading = deadline
                result = await operation(*args, **kwargs)
        except TimeoutError:
            if not deadline.expired():
                raise
            raise Superseded from None
        finally:
            self.reading = None
        if self.changed:
            raise Superseded
        return result


class SteerableModel:
    """Forward Core's selected model and interrupt only its active reply stream."""

    def __init__(self, model, rail):
        self.model = model
        self.rail = rail

    def __getattr__(self, name):
        return getattr(self.model, name)

    async def stream(self, *args, **kwargs):
        rail = self.rail
        count = len(rail.instructions)
        async with aclosing(self.model.stream(*args, **kwargs)) as provider:
            if count >= 16 or rail.finalizing:
                async for chunk in provider:
                    yield chunk
                return

            async with SteeringWatch(rail.host, count) as watch:
                try:
                    while (chunk := await watch.read(anext, provider, None)) is not None:
                        yield chunk
                except Superseded:
                    rail.interrupted = True


class HostSteeringRail(DeepAgentRail):
    priority = 300

    def __init__(self, host, *, group=False, original=None, binding=None, progress=None):
        super().__init__()
        self.host = host
        self.binding = binding
        self.progress = progress
        self.interrupted = False
        self.finalizing = False
        self.group = group
        self.original = original
        self.instructions = {}
        self.queued = set()
        self.offered = set()

    @staticmethod
    def marker(instruction_id):
        return f"Run update [{instruction_id}]"

    @classmethod
    def matches(cls, message, instruction_id):
        return (message.role == "user"
                and message.metadata.get(OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA) == "steering"
                and isinstance(message.content, str) and cls.marker(instruction_id) in message.content)

    @classmethod
    def contains(cls, messages, instruction_id):
        return any(cls.matches(message, instruction_id) for message in messages)

    async def pull(self, ctx, checkpoint=()):
        entries = await self.host.call("steeringPull")
        self.instructions = {entry["id"]: entry for entry in entries}
        for entry in entries:
            instruction_id = entry["id"]
            if instruction_id not in self.queued:
                self.queued.add(instruction_id)
                if not self.contains(checkpoint, instruction_id):
                    update = f"{self.marker(instruction_id)} from the task owner:"
                    if self.group:
                        # Agent Core can retain a just-generated assistant draft when
                        # draining an update. It was never delivered to the room.
                        update += (
                            " Apply this update before replying. Return only the revised result. Preserve required words exactly. "
                            "If the owner replaces the task, discard the previous subject, constraints and draft "
                            "completely. Do not combine versions, quote the draft or explain the correction. "
                            "Retain only requirements that still apply."
                        )
                    else:
                        update += (
                            " Apply changes in order. Preserve unaffected requirements unless the task was replaced."
                            " Discard obsolete draft results. Recompute dependent values from the updated inputs."
                            " Check independently with available tools or flag unverified results."
                        )
                    ctx.push_steering(f"{update}\n{entry['text']}")

    async def before_invoke(self, ctx):
        ctx.bind_steering_queue(asyncio.Queue())
        await self.pull(ctx, window_messages(ctx.session))

    def drop_unpublished_draft(self, context):
        # Only the pending assistant draft is superseded. Leave the authenticated
        # update and original request together for Core to interpret, in any language.
        if not self.group or not self.original:
            return
        messages = context.get_messages(with_history=False)
        for index in range(len(messages) - 1, 1, -1):
            if not any(not entry["received"] and self.matches(messages[index], key)
                       for key, entry in self.instructions.items()):
                continue
            original, draft = messages[index - 2:index]
            if (isinstance(draft, AssistantMessage) and not draft.tool_calls
                    and original.role == "user" and original.content == self.original):
                context.set_messages(messages[:index - 1] + messages[index:], with_history=False)
            return

    def callback_priority(self, event):
        # Pull after any opening line, and wrap the model chosen by reply pacing.
        if event in (AgentCallbackEvent.BEFORE_INVOKE, AgentCallbackEvent.BEFORE_MODEL_CALL):
            return 40
        return super().callback_priority(event)

    async def before_steering_drain(self, ctx):
        if self.interrupted:
            messages = ctx.context.get_messages(with_history=False)
            if messages and isinstance(messages[-1], AssistantMessage) and not messages[-1].content and not messages[-1].tool_calls:
                ctx.context.set_messages(messages[:-1], with_history=False)

    async def before_model_call(self, ctx):
        self.interrupted = False
        self.finalizing = bool(ctx.extra.get("_finalizing_max_iterations"))
        agent = self.binding.agent_ref().react_agent
        model = agent.get_llm()
        if not isinstance(model, SteerableModel):
            agent.set_llm(SteerableModel(model, self))
        ctx.extra.pop(SUPERSEDED, None)
        # Core keeps prompt attachments through rollover, including recovery
        # from a saved window. Only mark authenticated owner updates.
        if self.instructions:
            self.drop_unpublished_draft(ctx.context)
            for message in ctx.context.get_messages():
                if any(self.matches(message, key) for key in self.instructions):
                    message.metadata[PROMPT_ATTACHMENT_HISTORY_METADATA_KEY] = True
        candidates = [entry["id"] for entry in self.instructions.values()
                      if not entry["received"] and entry["id"] not in self.offered
                      and self.contains(ctx.inputs.messages, entry["id"])]
        if candidates:
            await self.host.call("steeringOffer", ids=candidates)
            self.offered.update(candidates)

    async def after_model_call(self, ctx):
        if ctx.exception is not None or not isinstance(ctx.inputs.response, AssistantMessage):
            return
        if self.interrupted:
            # Core may already have accumulated text or partial tool arguments.
            # Drain the authenticated updates on the next iteration. Only the
            # replacement call can confirm receipt of earlier pending updates.
            response = ctx.inputs.response
            response.content = ""
            response.reasoning_content = None
            response.tool_calls = []
            response.finish_reason = "null"
            if self.progress is not None:
                self.progress.supersede()
            await self.pull(ctx)
            return
        # Inspect the exact provider window. Compaction or a failed model call must not
        # acknowledge an update the provider did not consume.
        seen = [entry["id"] for entry in self.instructions.values()
                if not entry["received"] and self.contains(ctx.inputs.messages, entry["id"])]
        if seen:
            await self.host.call("steeringAck", ids=seen)
        if not ctx.extra.get("_finalizing_max_iterations"):
            await self.pull(ctx)
            if ctx.has_pending_steering():
                ctx.extra[SUPERSEDED] = True

    async def before_tool_call(self, ctx):
        # If the just-completed model call missed an update, let the next
        # iteration consider it before requesting any new tool or approval.
        if ctx.extra.get(SUPERSEDED):
            message = "A newer user instruction arrived. Reconsider this tool call after reading it."
            ctx.extra["_skip_tool"] = True
            ctx.inputs.tool_result = {"error": message}
            ctx.inputs.tool_msg = ToolMessage(content=message, tool_call_id=ctx.inputs.tool_call.id)


def build_host_steering(_params, context):
    host, original, progress = context.extras[RUN_STEERING]
    return HostSteeringRail(host, group=context.ports.group_chat is not None, original=original,
                            binding=context.binding, progress=progress)
