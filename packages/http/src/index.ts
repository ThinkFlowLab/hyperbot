import { vaultServices, approvalPlans, mcpDiagnostics } from "@hyperbot/core";
import { executionServices } from "@hyperbot/execution";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { createApi } from "./api.js";

export { createApi } from "./api.js";

export const httpServices = Object.freeze({ api: pluginService<typeof createApi>("http-api") });

export const httpPlugin: HyperbotPlugin = {
  id: "http-api",
  version: "1",
  provides: [httpServices.api],
  requires: [executionServices.queue],
  optional: [mcpDiagnostics, approvalPlans, vaultServices.admin],
  activate(host) {
    const queueFactory = host.require(executionServices.queue);
    const mcpCalls = host.get(mcpDiagnostics);
    const reviewPlans = host.get(approvalPlans);
    const vaultAdmin = host.get(vaultServices.admin);
    host.provide(httpServices.api, (options) => createApi({ ...options, queueFactory, mcpCalls, reviewPlans, vaultAdmin }));
  },
};
