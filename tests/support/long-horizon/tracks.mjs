import { readFileSync, writeFileSync } from "node:fs";

export const COMPOSITE_BENCHMARK_NOTE =
  "Adapted composite long-horizon evaluation tasks inspired by tau2-bench, AppWorld, and Terminal-Bench 2.0 (not official leaderboard scores).";

export const LONG_HORIZON_TRACKS = ["tau2", "appworld", "terminal"];

export function createTrackTasks(trackFilter = "all") {
  const all = [
    {
      id: "tau2-airline-rebook",
      track: "tau2",
      title: "Stateful airline rebooking with policy check and voucher credit",
      adaptationNote: "tau2-bench stateful service & policy adaptation (not official leaderboard score)",
      requiresRecovery: false,
      expectedWrites: ["reservation:R-402:rebook", "voucher:V-402:issue"],
      prompt:
        "Handle passenger P-402 request: check reservation R-402 and fare policy, rebook to flight FL-810 once, " +
        "issue the $75 delay voucher V-402 once, report progress milestones, and confirm the updated itinerary.",
      initialState: {
        reservation: { id: "R-402", flight: "FL-205", fareClass: "flex", status: "delayed", rebookedTo: null },
        policy: { flexRebookAllowed: true, delayVoucherAmount: 75, allowedFlights: ["FL-810", "FL-815"] },
        vouchers: {},
        writes: [],
      },
      verifyState(state) {
        return state.reservation?.rebookedTo === "FL-810"
          && state.reservation?.status === "rebooked"
          && state.vouchers?.["V-402"] === 75;
      },
    },
    {
      id: "appworld-order-reconcile",
      track: "appworld",
      title: "Multi-app order, email, note, and todo reconciliation with mid-run steering",
      adaptationNote: "AppWorld multi-app personal assistant adaptation (not official leaderboard score)",
      requiresRecovery: true,
      steeringPrompt: "Correction: update the refund note 'refund-O-77' to category 'billing-urgent' (do not repeat any already-completed todo updates).",
      expectedWrites: ["note:refund-O-77", "todo:T-9:done"],
      prompt:
        "Reconcile order O-77 across email, orders, notes, and todos: inspect the latest vendor email and order O-77, " +
        "save a reconciliation note 'refund-O-77', update todo T-9, report progress milestones, and summarize.",
      initialState: {
        emails: [{ id: "E-12", from: "billing@shop.example", subject: "Order O-77 partial refund", body: "Refunded $42.50 for damaged mug." }],
        orders: { "O-77": { id: "O-77", total: 98.0, refunded: 42.5, status: "partially_refunded" } },
        notes: {},
        todos: { "T-9": { id: "T-9", title: "Verify O-77 refund", status: "open" } },
        steeringApplied: false,
        writes: [],
      },
      verifyState(state) {
        const note = state.notes?.["refund-O-77"];
        return Boolean(note && note.amount === 42.5 && note.category === "billing-urgent")
          && state.todos?.["T-9"]?.status === "done";
      },
    },
    {
      id: "terminal-pipeline-repair",
      track: "terminal",
      title: "Multi-step workspace pipeline debugging with transient failure recovery",
      adaptationNote: "Terminal-Bench 2.0 long-horizon terminal & workspace adaptation (not official leaderboard score)",
      requiresRecovery: true,
      expectedWrites: ["workspace:pipeline.json:patch", "workspace:verify:passed"],
      prompt:
        "Debug the workspace data pipeline: inspect workspace status and logs, patch pipeline.json to enable retry=3 " +
        "and schemaVersion=2, run verification (recovering if a transient lock error occurs), report progress, and summarize.",
      initialState: {
        files: { "pipeline.json": { retry: 0, schemaVersion: 1 }, "error.log": "ERR_SCHEMA_MISMATCH: expected schemaVersion=2" },
        transientFaultsRemaining: 1,
        faultRecovered: false,
        verified: false,
        writes: [],
      },
      verifyState(state) {
        const cfg = state.files?.["pipeline.json"];
        return cfg?.retry === 3 && cfg?.schemaVersion === 2 && state.verified === true && state.faultRecovered === true;
      },
    },
  ];
  if (trackFilter === "all") return all;
  if (!LONG_HORIZON_TRACKS.includes(trackFilter)) {
    throw new Error(`Unknown long-horizon track "${trackFilter}". Expected all or one of: ${LONG_HORIZON_TRACKS.join(", ")}`);
  }
  return all.filter((task) => task.track === trackFilter);
}

export function loadTaskState(stateFile) {
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

export function saveTaskState(stateFile, state) {
  writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}

export function longHorizonToolDefinitions() {
  return [
    {
      name: "lh_inspect",
      version: "1",
      effect: "read",
      description: "Inspect current domain state for the active long-horizon benchmark task.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["scope"],
        properties: { scope: { type: "string", description: "Section to inspect (e.g. reservation, policy, emails, orders, workspace, all)." } },
      },
    },
    {
      name: "lh_mutate",
      version: "1",
      effect: "write",
      description: "Apply a stateful domain mutation (rebook, issue_voucher, save_note, complete_todo, patch_pipeline, verify_pipeline).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["action"],
        properties: {
          action: { type: "string" },
          flight: { type: "string" },
          amount: { type: "number" },
          category: { type: "string" },
          retry: { type: "number" },
          schemaVersion: { type: "number" },
        },
      },
    },
  ];
}

export function executeLongHorizonTool(stateFile, name, params = {}) {
  const state = loadTaskState(stateFile);
  if (name === "lh_inspect") {
    const scope = params.scope || "all";
    const view = scope === "all" ? state : (state[scope] ?? state);
    return { content: JSON.stringify({ ok: true, scope, data: view }) };
  }
  if (name !== "lh_mutate") throw new Error(`Unknown benchmark tool: ${name}`);

  const recordWrite = (key) => {
    state.writes = state.writes ?? [];
    state.writes.push({ key, action: params.action, at: Date.now() });
  };

  switch (params.action) {
    case "rebook":
      state.reservation.rebookedTo = params.flight ?? "FL-810";
      state.reservation.status = "rebooked";
      recordWrite("reservation:R-402:rebook");
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: true, reservation: state.reservation }) };
    case "issue_voucher":
      state.vouchers["V-402"] = params.amount ?? 75;
      recordWrite("voucher:V-402:issue");
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: true, voucherId: "V-402", amount: state.vouchers["V-402"] }) };
    case "save_note": {
      const category = params.category ?? "general";
      state.notes["refund-O-77"] = { amount: params.amount ?? 42.5, category };
      if (category === "billing-urgent") state.steeringApplied = true;
      recordWrite(`note:refund-O-77:${category}`);
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: true, note: state.notes["refund-O-77"] }) };
    }
    case "complete_todo":
      state.todos["T-9"].status = "done";
      recordWrite("todo:T-9:done");
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: true, todo: state.todos["T-9"] }) };
    case "patch_pipeline":
      state.files["pipeline.json"] = { retry: params.retry ?? 3, schemaVersion: params.schemaVersion ?? 2 };
      recordWrite("workspace:pipeline.json:patch");
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: true, pipeline: state.files["pipeline.json"] }) };
    case "verify_pipeline":
      if ((state.transientFaultsRemaining ?? 0) > 0) {
        state.transientFaultsRemaining -= 1;
        saveTaskState(stateFile, state);
        return { content: JSON.stringify({ ok: false, error: "TRANSIENT_LOCK: retry verification" }), isError: true };
      }
      state.faultRecovered = true;
      state.verified = true;
      recordWrite("workspace:verify:passed");
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: true, verified: true, faultRecovered: true }) };
    default:
      return { content: JSON.stringify({ ok: false, error: `Unsupported action: ${params.action}` }), isError: true };
  }
}
