"""Replay the immediately preceding exchange for a context-dependent private reply."""

import json
import re

from openjiuwen.core.foundation.llm import AssistantMessage, UserMessage
from openjiuwen.harness.rails.base import DeepAgentRail


FOLLOWUP_RAIL = "hyperbot_conversation_followup"
_REPLIES = re.compile(
    r"(?:好(?:的|啊|呀|吧|了)?|行(?:啊|吧)?|可以(?:啊|的)?|嗯+|对(?:的)?|是的|没问题|"
    r"同意|确认|不了|不用(?:了)?|不行|不可以|算了|继续(?:吧)?|接着|都要|都查|两个都要|"
    r"选?[1-9１-９](?:号)?|"
    r"confirm(?:ed)?|yes(?: please)?|yep|yeah|sure|ok(?:ay)?|sounds good|go ahead|please do|do it|continue|"
    r"no(?: thanks)?|never mind|both|all of them)[\s.!?,。！？，～~]*", re.I,
)

_AFFIRMATIVE = re.compile(
    r"(?:好(?:的|啊|呀|吧)?|行(?:啊|吧)?|可以(?:啊|的)?|是的|没问题|同意|确认|继续(?:吧)?|接着|"
    r"confirm(?:ed)?|yes(?: please)?|yep|yeah|sure|ok(?:ay)?|sounds good|go ahead|please do|do it|continue)"
    r"[\s.!?,。！？，～~]*", re.I,
)
_ACTION_OFFER = re.compile(
    r"(?:^|[\n。！？?!])\s*(?:(?:还)?(?:需要|想|要)(?:让我|我(?:来)?)|要不要我|"
    r"(?:would you like|do you want) me to|shall I|should I|want me to)"
    r"[^\n?？]{2,280}[?？]\s*$", re.I,
)


_CONTINUE = re.compile(r"(?:[\s,，。.!！]+)(?:请)?(?:继续(?:吧)?|接着做|go ahead|continue)[\s.!！。]*$", re.I)


def confirms_offer(text, exchange):
    # Only skip semantic classification for an explicit question and a bare yes.
    return bool(exchange and re.search(r"[?？]", exchange["your_last_reply"][-600:])
                and _AFFIRMATIVE.fullmatch(_CONTINUE.sub("", text.strip())))


def adjacent_group_exchange(request, snapshot):
    """Only the last exchange between this Bot and the same human can contain a pending offer."""
    if request.triggerSource or request.handoff or request.quotedMessage or request.inputArtifacts:
        return None
    history = snapshot["messages"]
    if len(history) < 2:
        return None
    previous, reply = history[-2:]
    if (reply["authorKind"] != "bot" or reply["authorId"] != request.bot.id
            or previous["authorKind"] != "user" or previous["authorId"] != snapshot["source"]["authorId"]):
        return None
    return {"human_request": previous["text"][:3000], "your_last_reply": reply["text"][-900:]}


def accepts_last_offer(request):
    return bool(_AFFIRMATIVE.fullmatch(request.input.strip())
                and _ACTION_OFFER.search(request.history[-1].output))


def followup_text(request):
    if not accepts_last_offer(request):
        return request.input
    return request.input + (
        "\n\n[Hyperbot dialogue context: This is an affirmative reply to the offer in the immediately preceding "
        "assistant message. Continue that offer. If a mutually exclusive choice is still needed, ask only about that choice.]"
    )


def is_conversation_followup(request, native_group):
    return bool(
        not native_group
        and not (request.triggerSource or request.handoff or request.quotedMessage or request.inputArtifacts)
        and request.history and _REPLIES.fullmatch(request.input.strip())
    )


class ConversationFollowupRail(DeepAgentRail):
    def __init__(self, request, context):
        super().__init__()
        self.request = request
        self.accepted_offer = accepts_last_offer(request)
        self.text = followup_text(request)
        self.background = json.loads(context)
        self.background.pop("current_request")
        previous = self.background["prior_turns"].pop()
        # A second confirmation may refer to a draft before the last offer.
        # Keep the exact exchange only across a connected chain of follow-ups.
        self.draft = []
        if self.accepted_offer:
            prior = self.background["prior_turns"]
            for index in reversed(range(max(0, len(prior) - 5), len(prior))):
                prompt = previous["input"].strip()
                if not (_AFFIRMATIVE.fullmatch(prompt) or (len(prompt) <= 72 and re.match(
                        r"^(?:(?:post|send|publish|submit|save|share)\b|发送|发出去|发布|提交|保存)", prompt, re.I))):
                    break
                previous = prior[index]
                if re.search(r"\b(draft|review|comments?)\b|草稿|评审|评论|审查",
                             previous["input"] + "\n" + previous["output"], re.I):
                    self.draft = prior[index:]

    async def before_model_call(self, ctx):
        messages = ctx.context.get_messages(with_history=False)
        marker = {FOLLOWUP_RAIL: self.request.runId}
        if any(message.metadata.get(FOLLOWUP_RAIL) == self.request.runId for message in messages):
            return
        for index in range(len(messages) - 1, -1, -1):
            current = messages[index]
            if not isinstance(current, UserMessage) or current.content != self.text:
                continue
            previous = self.request.history[-1]
            prior_user = previous.input
            background = {key: value for key, value in self.background.items()
                          if value and (not self.accepted_offer or key == "bot_notes")}
            if self.draft:
                background["prior_turns"] = self.draft
            if background:
                prior_user = (
                    "Earlier context for reference:\n" + json.dumps(background, ensure_ascii=False, separators=(",", ":"))
                    + "\n\nPrevious user message:\n" + prior_user
                )
            exchange = [UserMessage(content=prior_user), AssistantMessage(content=previous.output, metadata=marker)]
            ctx.context.set_messages(messages[:index] + exchange + messages[index:], with_history=False)
            return
