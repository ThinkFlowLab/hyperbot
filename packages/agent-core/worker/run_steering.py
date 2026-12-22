"""Bridge the host's durable run updates into the Agent Core steering queue."""

import asyncio
import re

from openjiuwen.core.foundation.llm import (
    OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA,
    AssistantMessage,
    ToolMessage,
)
from openjiuwen.harness.persistent_agent.execution.session_state import window_messages
from openjiuwen.harness.rails.base import DeepAgentRail
from openjiuwen.harness.prompts.prompt_attachment_manager import PROMPT_ATTACHMENT_HISTORY_METADATA_KEY


RUN_STEERING = "hyperbot_run_steering"
SUPERSEDED = "hyperbot_tool_plan_superseded"


_REPLACE_TASK = re.compile(
    r"^(?:更正[，,：:。\s]*)?(?:(?:之前|前面|原来|刚才)的?(?:内容|任务|要求)(?:都|全部)?不要了|"
    r"(?:忽略|取消|放弃)(?:之前|前面|原来|刚才)的?(?:内容|任务|要求)|"
    r"(?:forget|discard|ignore|cancel) (?:the |my )?(?:previous|earlier|original) (?:task|request|draft))"
    r"[。！.!，,：:\s]+(?:改为|改成|现在|请|instead\b|now\b|write\b).+", re.I | re.S,
)


class HostSteeringRail(DeepAgentRail):
    priority = 300

    def __init__(self, host, *, group=False, original=None):
        super().__init__()
        self.host = host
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
                    ctx.push_steering(f"{update}\n{entry['text']}")

    async def before_invoke(self, ctx):
        ctx.bind_steering_queue(asyncio.Queue())
        await self.pull(ctx, window_messages(ctx.session))

    def drop_replaced_draft(self, context):
        # Remove only this invocation's uncommitted plain-text exchange. The
        # durable conversation, prior turns and tool/approval history stay intact.
        if not self.group or not self.original:
            return
        for key, entry in self.instructions.items():
            if entry["received"] or not _REPLACE_TASK.match(entry["text"].strip()):
                continue
            messages = context.get_messages(with_history=False)
            for index in range(len(messages) - 1, 0, -1):
                if not self.matches(messages[index], key):
                    continue
                start = index - 1
                draft = messages[start]
                if isinstance(draft, AssistantMessage) and not draft.tool_calls:
                    start -= 1
                if start >= 0 and messages[start].role == "user" and messages[start].content == self.original:
                    context.set_messages(messages[:start] + messages[index:], with_history=False)
                    self.original = None
                return

    async def before_model_call(self, ctx):
        ctx.extra.pop(SUPERSEDED, None)
        # Core keeps prompt attachments through rollover, including recovery
        # from a saved window. Only mark authenticated owner updates.
        if self.instructions:
            self.drop_replaced_draft(ctx.context)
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
    host, original = context.extras[RUN_STEERING]
    return HostSteeringRail(host, group=context.ports.group_chat is not None, original=original)
