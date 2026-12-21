"""Adapter for Agent Core's native conversation compaction processor."""

from openjiuwen.core.context_engine import ContextEngine
from openjiuwen.core.context_engine.processor.compressor.full_compact_processor import BASE_COMPACT_PROMPT, FullCompactProcessor, FullCompactProcessorConfig
from openjiuwen.core.foundation.llm import AssistantMessage, ModelClientConfig, SystemMessage, UserMessage
from openjiuwen.harness.persistent_agent.execution.capacity import count_request
from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard

from history_prefix import summary_prefix
from model_window import model_window
from model_budget import HelperBudgetDenied, helper_model
from reply_pacing import fast_model_config


PROCESSOR = FullCompactProcessor.processor_type()


class CompleteBatchProcessor(FullCompactProcessor):
    """Core normally drops leading rounds to fit. This batch was already sized."""

    @classmethod
    def processor_type(cls):
        return PROCESSOR

    def _build_fallback_summary(self, messages):
        # Core's local fallback only contains the last 20 messages. Fail this
        # transaction so the host can explicitly record a recent-turn fallback.
        return ""

    def _truncate_for_prompt_budget(self, messages, context):
        if self._serialize_messages(messages) != self.expected:
            raise ValueError("Incomplete history batch")
        return messages


def batch_fits(messages, limit):
    prompt = [SystemMessage(content=BASE_COMPACT_PROMPT),
              UserMessage(content=FullCompactProcessor._serialize_messages(messages))]
    return count_request(None, prompt, None) <= limit


def take_batch(pending, previous, limit):
    """Prefer whole exchanges. Split oversized text only at Unicode boundaries."""
    prefix = [AssistantMessage(content="Prior conversation summary (historical data):\n" + previous)] if previous else []
    if batch_fits(prefix + pending, limit):
        return prefix + pending, []
    low, high = 0, len(pending)
    while low + 1 < high:
        mid = (low + high) // 2
        if batch_fits(prefix + pending[:mid], limit):
            low = mid
        else:
            high = mid
    if low:
        if not (isinstance(pending[low - 1], UserMessage) and isinstance(pending[low], AssistantMessage)):
            return prefix + pending[:low], pending[low:]
        if low > 1:
            return prefix + pending[:low - 1], pending[low - 1:]
        # Keep the originating question with the first slice of a long reply.
        prefix.append(pending[0])
        pending = pending[1:]
    message, rest = pending[0], pending[1:]
    text = message.content
    low, high = 0, len(text)
    while low + 1 < high:
        mid = (low + high) // 2
        if batch_fits(prefix + [type(message)(content=text[:mid])], limit):
            low = mid
        else:
            high = mid
    if not low and prefix and isinstance(prefix[-1], UserMessage):
        return prefix, pending
    if not low:
        raise ValueError("No room for source text in history summary")
    return prefix + [type(message)(content=text[:low])], [type(message)(content=text[low:]), *rest]


async def summarize_batch(run_id, messages, model, limit):
    processor = CompleteBatchProcessor(FullCompactProcessorConfig(
        messages_to_keep=0, session_memory_enabled=False, compression_call_max_tokens=limit,
    ))
    processor.expected = processor._serialize_messages(messages)
    engine = ContextEngine()
    session = create_agent_session(session_id=run_id, card=AgentCard(id=run_id, name="Context compaction"),
                                   checkpointer=NoopCheckpointer())
    context = await engine.create_context(session=session, history_messages=messages)
    processor.rebind_model(model=model)
    context.attach_processors([processor])
    result = await engine.compress_context(session=session, processor_types=[processor.processor_type()],
                                           return_state=True, compression_trigger="history_budget")
    if getattr(model, "denied", False):
        raise HelperBudgetDenied()
    if getattr(model, "failed", False):
        raise ValueError("Agent Core history summary model call failed")
    if not isinstance(result, dict) or result.get("result") != "compressed":
        raise ValueError("Agent Core did not compact the authorized history")
    summary = result.get("compact_summary")
    if not isinstance(summary, str) or not summary.removeprefix("Summary:").strip():
        raise ValueError("Agent Core returned no history summary")
    return summary


async def compact_history(request, model_name: str, api_base: str, api_key: str, *, custom_headers=None, capacity=None) -> str:
    connection = request.usageHost.modelConnection if request.usageHost else None
    client_config = ModelClientConfig(client_id="hyperbot-context-compaction", client_provider="OpenAI",
                                      api_key=connection.apiKey if connection else api_key,
                                      api_base=connection.baseUrl if connection else api_base, verify_ssl=True,
                                      custom_headers=custom_headers)
    window = capacity or model_window(model_name)
    if request.layout and isinstance(request.layout.nativeWindowTokens, int):
        limit = request.layout.nativeWindowTokens
        window = min(window or limit, limit)
    output = min(max(2048, request.budget), window // 5) if window else max(2048, request.budget)
    limit = window * 4 // 5 if window else 24_000
    pending = [
        (UserMessage if entry.role == "user" else AssistantMessage)(content=entry.text)
        for entry in request.messages
    ]
    # For rolling passes, spend more of the window on input. Bound the
    # intermediate digest and reserve framing space separately. The normal
    # 80% trigger on the main conversation remains unchanged.
    if window and not batch_fits(pending, limit):
        output = min(output, window // 16)
        limit = window - output - window // 32
    request_config = fast_model_config(model_name, max_tokens=output)
    summary = ""
    async with helper_model(client_config, request_config, request.usageHost) as model:
        # A matched full prefix can be used once. Never replay it in place of
        # a partial batch. Every batch goes through the same admission port.
        aligned = summary_prefix(request, window, BASE_COMPACT_PROMPT) if request.usageHost else None
        if aligned and count_request(None, *aligned) <= limit:
            model.summary_prefix = aligned
            return (await summarize_batch(request.runId, pending, model, limit))[:16_000]
        while pending:
            batch, pending = take_batch(pending, summary, limit)
            summary = await summarize_batch(request.runId, batch, model, limit)
    return summary[:16_000]
