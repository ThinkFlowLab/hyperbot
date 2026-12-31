import { once } from "node:events";
import { createServer } from "node:http";

export function startModelStream(response, { id, model }) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  function write(delta, finish_reason = null) {
    response.write(`data: ${JSON.stringify({
      id, model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
  }
  write({ role: "assistant" });
  return {
    write,
    finish(reason = "stop", usage) {
      write({}, reason);
      if (usage) response.write(`data: ${JSON.stringify({ id, model, created: 1, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
      response.end("data: [DONE]\n\n");
    },
  };
}

export function modelReply(response, request, message, { id, model, usage, finishReason }) {
  const reason = finishReason ?? (message.tool_calls ? "tool_calls" : "stop");
  if (request.stream) {
    const stream = startModelStream(response, { id, model });
    if (message.content) stream.write({ content: message.content });
    if (message.tool_calls) stream.write({ tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) });
    stream.finish(reason, usage);
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    id, model, created: 1, object: "chat.completion",
    choices: [{ index: 0, message, finish_reason: reason }], usage,
  }));
}

export async function serveFixture(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

export function replyToModelCatalog(request, response, models = []) {
  if (request.method !== "GET" || request.url !== "/v1/models") return false;
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models }));
  return true;
}

export async function startFakeModel(t, handler, { models = [] } = {}) {
  const requests = [];
  let failure;
  const origin = await serveFixture(t, async (request, response) => {
    try {
      if (replyToModelCatalog(request, response, models)) return;
      let body;
      if (request.method !== "GET") {
        let chunks;
        try {
          chunks = await Array.fromAsync(request);
        } catch (error) {
          if (error?.code === "ECONNRESET" && (request.destroyed || request.aborted)) return;
          throw error;
        }
        body = JSON.parse(Buffer.concat(chunks));
      }
      if (body !== undefined) requests.push(body);
      await handler(body, response, request);
    } catch (error) {
      failure ??= error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  t.after(() => { if (failure) throw failure; });
  return { origin, url: origin + "/v1", requests };
}
