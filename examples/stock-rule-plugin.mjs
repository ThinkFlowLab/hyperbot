import { toolServices } from "../packages/core/dist/index.js";
import { specialistModelsPlugin } from "../packages/subagents/dist/index.js";

const definition = {
  name: "test_stock_rule", version: "1", effect: "read",
  description: "Check a reorder rule against the warehouse's boundary cases.",
  parameters: {
    type: "object", additionalProperties: false, required: ["below", "order"],
    properties: {
      below: { type: "integer", minimum: 0, maximum: 100 },
      order: { type: "integer", minimum: 1, maximum: 100 },
    },
  },
};

export default {
  apiVersion: 1, id: "stock-example", version: "1",
  plugins: [
    specialistModelsPlugin({ research: "stock-reader", review: "stock-reviewer" }),
    {
      id: "stock-tests", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions(scope) {
            return scope.conversationId && !scope.groupId && !scope.triggerSource && !scope.hostExecution
              ? [{ definition, binding: definition.name }] : [];
          },
          async execute(tool, { below, order }) {
            const failures = [[0, 12], [4, 12], [5, 0], [6, 0]]
              .filter(([stock, expected]) => (stock < below ? order : 0) !== expected)
              .map(([stock]) => stock);
            return { content: JSON.stringify({ failures }) };
          },
        });
      },
    },
  ],
};
