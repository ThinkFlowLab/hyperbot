"""Optional transport bridge for openJiuwen's process-owned OpenAI client."""
import os

import httpx


def sharing_enabled(core_version: str) -> bool:
    return core_version == "0.1.23" and os.environ.get("HYPERBOT_SHARE_MODEL_TRANSPORT") == "1"


class _CatalogTransport(httpx.AsyncBaseTransport):
    """Borrow one pool for one catalog endpoint, never the client's session."""

    def __init__(self, transport: httpx.AsyncBaseTransport, endpoint: httpx.URL):
        self.transport = transport
        self.endpoint = endpoint

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if request.method != "GET" or request.url != self.endpoint:
            raise ValueError("Unexpected catalog request")
        return await self.transport.handle_async_request(request)

    async def aclose(self):
        # The provider owns the transport, including any in-flight inference.
        pass


def catalog_transport(base: str, key: str, model: str, endpoint: httpx.URL, core_version: str):
    """Return None to retain HTTPX's default trust, proxy and lifetime policy."""
    if not sharing_enabled(core_version):
        return None
    if any(os.environ.get(name) for name in (
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
        "SSL_CERT_FILE", "SSL_CERT_DIR",
    )):
        return None
    origin = httpx.URL(base)
    if (origin.scheme != "https" or origin.userinfo or origin.query or origin.fragment
            or origin.path.rstrip("/").endswith("/chat/completions")
            or str(endpoint) != str(origin).rstrip("/") + "/models"):
        return None

    # 0.1.23 exposes the connection identity and cleanup, but no public pool
    # accessor. Keep private lookups here. Never retry a dispatched request.
    try:
        from openjiuwen.core.foundation.llm import ModelClientConfig, ModelRequestConfig
        from openjiuwen.core.foundation.llm.model_clients.openai_model_client import OpenAIModelClient

        settings = ModelClientConfig(client_id="hyperbot-catalog", client_provider="OpenAI",
                                     api_key=key, api_base=base, verify_ssl=True, stream_idle_timeout=None)
        provider = OpenAIModelClient(ModelRequestConfig(model_name=model), settings)
        if not provider._use_shared_client():
            return None
        sdk = provider._create_async_openai_client()
        if sdk.api_key != key or str(sdk.base_url) != str(origin).rstrip("/") + "/":
            return None
        client = sdk._client
        if not isinstance(client, httpx.AsyncClient) or client.is_closed:
            return None
        transport = client._transport_for_url(endpoint)
        if isinstance(transport, httpx.AsyncHTTPTransport):
            return _CatalogTransport(transport, endpoint)
    except (AttributeError, ImportError, TypeError, ValueError, OSError, RuntimeError):
        return None
    return None
