import type { ExecutionRequest, HostHistoryMessage, Turn } from "../../packages/contracts/dist/index.js";

declare function acceptHistory(history: ExecutionRequest["hostHistory"]): void;
declare const turn: Turn;
declare const message: HostHistoryMessage;

acceptHistory(undefined);
acceptHistory([]);
acceptHistory([turn]);
acceptHistory([message, { role: "assistant", text: "Done" }]);

// @ts-expect-error The Worker accepts only one history format per request.
acceptHistory([turn, message]);
// @ts-expect-error The order of the two formats must not affect validation.
acceptHistory([message, turn]);
