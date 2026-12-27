import type { ToolDefinition } from "@hyperbot/contracts";

// Adapted tools/list from openJiuwen-ai/computer-use, Apache-2.0.
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
export const computerUseCatalog = [
  {
    "name": "computer_use",
    "description": "Operate desktop apps through accessibility trees, screenshots and input in a persistent Python session. Read the computer-use skill before the first call when available. Run synchronous code with the preloaded computer, e.g. computer.read(view=\"both\"). Respect user stops immediately.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200,
          "description": "A short description of this call's intended operation, in the user's language."
        },
        "code": {
          "type": "string",
          "minLength": 1,
          "maxLength": 65536,
          "description": "Synchronous Python code. Observations, images and action receipts are presented automatically."
        }
      },
      "required": [
        "code"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "computer_use_reset",
    "description": "Reset this connection's Python execution session and stop its capture streams. Clears variables, imports, tasks, handles and observations. Applications, files and completed actions persist. Use for an explicit clean start or session recovery. The host closes the session at the end of the conversation. Idempotent; no parameters.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  }
] as const;

export const computerUseTools: readonly ToolDefinition[] = computerUseCatalog.map(({ name, description, inputSchema }) => ({
  name,
  description,
  parameters: inputSchema,
  version: "1",
  effect: "desktop",
  discovery: "deferred",
}));
