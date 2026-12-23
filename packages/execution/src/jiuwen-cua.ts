import type { ToolDefinition } from "@hyperbot/contracts";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";

export const desktopMcp = pluginService<readonly ToolDefinition[]>("computer-use-mcp");

type McpTool = { name: string; description: string; inputSchema: ToolDefinition["parameters"] };

export function jiuwenCuaPlugin(catalog: readonly McpTool[]): HyperbotPlugin {
  return {
    id: "jiuwen-cua", version: "1", provides: [desktopMcp],
    activate(host) {
      host.provide(desktopMcp, catalog.map(({ name, description, inputSchema }): ToolDefinition => ({
        name, description, parameters: inputSchema, version: "1", effect: "desktop", discovery: "eager",
      })));
    },
  };
}
