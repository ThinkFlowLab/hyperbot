import assert from "node:assert/strict";

// This acceptance scenario has no human in the loop. Never answer or approve
// a request on its behalf, and never print question text, IDs or tool arguments.
export async function waitForMemoryTurn(client, id, stage, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let state = "unobserved";
  let run;
  try {
    run = await client.waitForRun(id, event => {
      if (event.type !== "run.state_changed") return;
      state = event.state;
      if (state === "waiting_user") throw new Error("Unexpected interaction");
    }, signal);
  } catch (error) {
    if (state === "waiting_user") {
      const actions = await client.listActions(id, AbortSignal.timeout(2000)).catch(() => []);
      const action = actions.find(a => a.status === "pending");
      const tool = ["ask_user", "propose_bot"].includes(action?.toolName) ? action.toolName : action?.kind;
      assert.fail(`Memory ${stage} blocked in waiting_user (${tool ?? "unknown action"})`);
    }
    if (signal.aborted) assert.fail(`Memory ${stage} timed out after ${timeoutMs} ms (state=${state})`);
    throw error;
  }
  assert.equal(run.state, "succeeded", `Memory ${stage} ended in ${run.state} (${run.error ?? "no error code"})`);
  return run;
}
