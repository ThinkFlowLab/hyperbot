"""Use the host's budget port for Agent Core helper model invocations."""

from asyncio import CancelledError
from contextlib import asynccontextmanager
from uuid import uuid4

from openjiuwen.core.foundation.llm import Model
from openjiuwen.harness.persistent_agent.schema.protocol import ModelUsage

from persistent import HostPorts, host_client, measured_cache
from run_steering import SteeringWatch


class HelperBudgetDenied(Exception):
    pass


class MeteredModel(Model):
    def __init__(self, client_config, request_config, budget, admission_options=None):
        super().__init__(client_config, request_config)
        self.budget = budget
        self.denied = False
        self.failed = False
        self.failure_reported = False
        self.summary_prefix = None
        self.admission_options = admission_options or {}

    async def invoke(self, *args, **kwargs):
        self.failure_reported = False
        call_id = f"mc_{uuid4().hex}"
        if self.denied or not await self.budget.call("admit", modelCallId=call_id, **self.admission_options):
            self.denied = True
            raise HelperBudgetDenied()
        try:
            if self.summary_prefix:
                # Model invocation only. No agent loop or tool dispatcher.
                messages, tools, thinking = self.summary_prefix
                # Only replayed prefixes share the main request's reasoning mode.
                # A rolling retry still uses the original fast configuration.
                config = self.model_config
                if thinking in ("enabled", "disabled"):
                    config = config.model_copy(update={"thinking": {"type": thinking}})
                elif getattr(config, "thinking", None):
                    config = type(config)(**config.model_dump(exclude={"thinking"}, exclude_none=True))
                response = await Model(self.model_client_config, config).invoke(messages=messages, tools=tools or None)
                if getattr(response, "tool_calls", None):
                    self.failed = True
            elif (getattr(self.budget, "steerable", False)
                  and self.admission_options.get("auxiliary") in ("reply_opening", "room_routing")):
                # A new owner instruction makes the preliminary decision obsolete.
                async with SteeringWatch(self.budget, 0) as watch:
                    response = await watch.read(super().invoke, *args, **kwargs)
            else:
                response = await super().invoke(*args, **kwargs)
        except CancelledError:
            await self.report(call_id, ModelUsage(status="unknown", reason="helper cancelled"))
            raise
        except Exception:
            self.failed = True
            await self.report(call_id, ModelUsage(status="unknown", reason="model call failed"))
            self.failure_reported = True
            raise
        metadata = response.usage_metadata
        if metadata is None or metadata.input_tokens is None or metadata.output_tokens is None:
            usage = ModelUsage(status="unknown", reason="model returned no usage")
        else:
            usage = ModelUsage(status="known", input_tokens=metadata.input_tokens, output_tokens=metadata.output_tokens)
        await self.report(call_id, usage, metadata)
        return response

    async def report(self, call_id, usage, metadata=None):
        receipt = usage.model_dump(mode="json")
        if usage.status == "known":
            receipt.update(measured_cache(metadata))
        await self.budget.call("report", modelCallId=call_id, usage=receipt)


@asynccontextmanager
async def helper_model(client_config, request_config, grant):
    if grant is None:
        yield Model(client_config, request_config)
    else:
        if grant.modelConnection and grant.modelConnection.executionScoped:
            client_config = client_config.model_copy(update={"use_shared_llm_http_client": False})
        async with host_client(grant) as http:
            yield MeteredModel(client_config, request_config, HostPorts(http, grant.url))
