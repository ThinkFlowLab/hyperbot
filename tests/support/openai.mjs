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

export function modelReply(response, request, message, { id, model, usage }) {
  const reason = message.tool_calls ? "tool_calls" : "stop";
  if (request.stream) {
    const stream = startModelStream(response, { id, model });
    if (message.content) stream.write({ content: message.content });
    if (message.tool_calls) stream.write({ tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) });
    stream.finish(reason);
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    id, model, created: 1, object: "chat.completion",
    choices: [{ index: 0, message, finish_reason: reason }], usage,
  }));
}

export async function startFakeModel(t, handler) {
  const requests = [];
  let failure;
  const server = createServer(async (request, response) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      requests.push(body);
      await handler(body, response, request);
    } catch (error) {
      failure ??= error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    if (failure) throw failure;
  });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests };
}
