import { runHookServices } from "@hyperbot/core";
import { policyTool, toolName } from "./tool.mjs";

const returnsAgent = {
  id: "returns-agent", version: "1", contributes: [runHookServices.policies],
  activate(host) {
    host.contribute(runHookServices.policies, (scope, offered) => {
      if (!scope.appId || scope.groupId || scope.triggerSource || scope.hostExecution || !offered.includes(toolName)) return;
      return {
        guidance: [`For return questions, call ${toolName} and quote the exact window. If unavailable, say so.`],
        deniedTools: ["save_text_artifact"],
      };
    });
  },
};

export default { apiVersion: 1, id: "returns-example", version: "1", plugins: [policyTool, returnsAgent] };
