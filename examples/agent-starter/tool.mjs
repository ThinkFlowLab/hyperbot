import { toolServices } from "@hyperbot/core";

export const toolName = "lookup_return_window";

export const policyTool = {
  id: "returns-tool", version: "1", contributes: [toolServices.registered],
  activate(host) {
    host.contribute(toolServices.registered, {
      definitions: () => [{
        name: toolName, version: "1", effect: "read",
        description: "Read the standard return window in calendar days.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      }],
      async execute(_name, _args, { signal }) {
        signal.throwIfAborted();
        return { content: "30 calendar days" };
      },
    });
  },
};
