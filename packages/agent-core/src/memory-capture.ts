import type { BotModel } from "@hyperbot/contracts";
import type { AgentCoreRuntime, MemoryCapture, ModelBudgetGrant } from "@hyperbot/core";

/** Uses an isolated, tool-free Agent Core invocation for classification. */
export class AgentCoreMemoryCapture implements MemoryCapture {
  readonly id = "agent-core-memory-capture";
  readonly version = "1";

  readonly extractGroup?: MemoryCapture["extractGroup"];
  readonly reviewGroup?: MemoryCapture["reviewGroup"];

  readonly synthesizeAbout?: MemoryCapture["synthesizeAbout"];

  constructor(private runtime: Pick<AgentCoreRuntime, "synthesizeAbout" | "extractMemory" | "reviewMemory" | "extractGroupMemory">) {
    this.synthesizeAbout = runtime.synthesizeAbout?.bind(runtime);
    this.review = runtime.reviewMemory?.bind(runtime);
    const group = runtime.extractGroupMemory?.bind(runtime);
    if (group && this.review) {
      this.extractGroup = async (message, signal, model, grant, onTags, evidence) => {
        const statements = message.split("\n");
        return (await group(statements, signal, model, grant, onTags, evidence)).map(index => statements[index]);
      };
      this.reviewGroup = this.review;
    }
  }

  readonly review?: MemoryCapture["review"];

  async extract(message: string, signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant,
    onTags?: (text: string, tags: string[]) => void): Promise<string[]> {
    const statements = message.split("\n");
    return (await this.runtime.extractMemory(statements, signal, model, usageHost, onTags)).map((index) => statements[index]);
  }
}
