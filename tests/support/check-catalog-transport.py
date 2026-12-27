"""Local HTTPS fixture for the default Worker catalog and Agent Core provider."""
import asyncio
import os
from pathlib import Path
import ssl
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "agent-core" / "worker"))
import httpx
import worker
from catalog_transport import catalog_transport
from openjiuwen.core.foundation.llm import Model, ModelClientConfig, ModelRequestConfig
from openjiuwen.core.foundation.llm.model_clients.openai_model_client import OpenAIModelClient

base, root = sys.argv[1:]
original_context = ssl.create_default_context


def fixture_context(*args, **kwargs):
    context = original_context(*args, **kwargs)
    context.load_verify_locations(cafile=root)
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
    return context


async def check():
    endpoint = httpx.URL(base + "/models")

    def pool(url=base, target=endpoint, version=worker.AGENT_CORE_VERSION):
        return catalog_transport(url, "first", "fixture", target, version)

    assert pool() is None
    os.environ["HYPERBOT_SHARE_MODEL_TRANSPORT"] = "1"
    assert pool(version="unverified") is None
    assert pool(url=base + "/other") is None
    assert pool(url=base + "?token=ignored") is None
    assert pool(target=httpx.URL(base + "/chat/completions")) is None
    assert pool(url="http://example.test", target=httpx.URL("http://example.test/models")) is None
    for name in ("HTTPS_PROXY", "http_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"):
        with patch.dict(os.environ, {name: "fixture"}):
            assert pool() is None
    with patch.object(OpenAIModelClient, "_create_async_openai_client", side_effect=AttributeError):
        assert pool() is None

    with patch.object(OpenAIModelClient, "_use_shared_client", return_value=False):
        assert pool() is None
    borrowed = pool()
    assert borrowed is not None
    for request in (httpx.Request("GET", base + "/other"), httpx.Request("POST", endpoint)):
        try:
            await borrowed.handle_async_request(request)
        except ValueError:
            pass
        else:
            raise AssertionError("borrowed pool accepted an unrelated request")
    runtime = worker.JiuwenRuntime("fixture", base, "first")
    await asyncio.gather(*(runtime.model_catalog() for _ in range(5)))
    assert runtime.model_windows["fixture"][0] == 32768
    model = Model(ModelClientConfig(client_id="fixture", client_provider="OpenAI", api_key="first",
                                    api_base=base, verify_ssl=True, stream_idle_timeout=None),
                  ModelRequestConfig(model_name="fixture"))
    result = await model.invoke([{"role": "user", "content": "test"}])
    assert result.content == "ok"
    runtime.model_catalog_cache = None
    await runtime.model_catalog()
    other = worker.JiuwenRuntime("fixture", base, "second")
    await other.model_catalog()
    assert other.model_windows["fixture"][0] == 32768
    # Without opt-in, even identical coordinates get independent discovery.
    del os.environ["HYPERBOT_SHARE_MODEL_TRANSPORT"]
    runtime.model_catalog_cache = None
    await runtime.model_catalog()
    assert runtime.model_windows["fixture"][0] == 32768


async def main():
    try:
        # Only the loopback test server is contacted. Add its temporary root
        # without disabling certificate validation or hostname checks.
        with patch.dict(os.environ, {}, clear=True), patch.object(ssl, "create_default_context", fixture_context):
            await check()
    finally:
        await OpenAIModelClient.aclose()


asyncio.run(main())
