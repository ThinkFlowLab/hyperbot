import { readFileSync, writeFileSync } from "node:fs";

export const COMPOSITE_BENCHMARK_NOTE =
  "Adapted composite long-horizon evaluation tasks inspired by tau2-bench, AppWorld, and Terminal-Bench 2.0 (not official leaderboard scores).";

export const LONG_HORIZON_TRACKS = ["tau2", "appworld", "terminal"];

const TRACK_NOTES = {
  tau2: "tau2-bench stateful service & policy adaptation (not official leaderboard score)",
  appworld: "AppWorld multi-app personal assistant adaptation (not official leaderboard score)",
  terminal: "Terminal-Bench 2.0 long-horizon terminal & workspace adaptation (not official leaderboard score)",
};

export function createTrackTasks(trackFilter = "all", options = {}) {
  const all = [
    // --- tau2 track (5 tasks: Stateful Service & Policy) ---
    {
      id: "tau2-airline-rebook",
      track: "tau2",
      title: "Stateful airline rebooking with policy check and voucher credit",
      adaptationNote: TRACK_NOTES.tau2,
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
      id: "tau2-retail-exchange-refund",
      track: "tau2",
      title: "Multi-item retail exchange, partial refund, and loyalty point adjustment",
      adaptationNote: TRACK_NOTES.tau2,
      requiresRecovery: false,
      expectedWrites: ["exchange:ITEM-A", "refund:ITEM-B", "loyalty:CUST-310"],
      prompt:
        "Handle retail order ORD-310 for customer CUST-310: verify the 30-day return window policy, exchange ITEM-A " +
        "to size 'L' (exchange_item), issue a $34 partial refund for damaged ITEM-B (issue_refund), credit 150 bonus " +
        "loyalty points to CUST-310 (adjust_loyalty) with zero duplicate refunds, report progress, and summarize.",
      initialState: {
        order: { id: "ORD-310", customerId: "CUST-310", items: { "ITEM-A": { size: "M", status: "delivered" }, "ITEM-B": { price: 34, status: "damaged" } } },
        policy: { returnWindowDays: 30, daysSinceDelivery: 12, loyaltyBonusPoints: 150 },
        exchanges: {},
        refunds: {},
        loyalty: { customerId: "CUST-310", points: 500, adjusted: false },
        writes: [],
      },
      verifyState(state) {
        return state.exchanges?.["ITEM-A"]?.size === "L"
          && state.refunds?.["ITEM-B"] === 34
          && state.loyalty?.points === 650
          && state.loyalty?.adjusted === true;
      },
    },
    {
      id: "tau2-airline-multi-leg-disruption",
      track: "tau2",
      title: "Multi-passenger 2-leg missed connection rebooking with vouchers and seats",
      adaptationNote: TRACK_NOTES.tau2,
      requiresRecovery: false,
      expectedWrites: ["leg:L1:rebook", "leg:L2:rebook", "voucher:V-HOTEL:issue", "voucher:V-MEAL:issue", "seat:PAX-1", "seat:PAX-2"],
      prompt:
        "Resolve 2-leg disruption for passengers PAX-1 and PAX-2: inspect legs and policy, rebook leg L1 to FL-305 " +
        "and leg L2 to FL-610 (rebook_leg), issue hotel voucher V-HOTEL ($180) and meal voucher V-MEAL ($45) " +
        "(issue_voucher), assign seats 12A to PAX-1 and 12B to PAX-2 (assign_seat), report progress, and confirm.",
      initialState: {
        passengers: ["PAX-1", "PAX-2"],
        legs: {
          L1: { flight: "FL-301", status: "cancelled", rebookedTo: null },
          L2: { flight: "FL-602", status: "missed", rebookedTo: null },
        },
        policy: { allowedL1: ["FL-305"], allowedL2: ["FL-610"], hotelVoucher: 180, mealVoucher: 45, seatPrefs: { "PAX-1": "12A", "PAX-2": "12B" } },
        vouchers: {},
        seats: {},
        writes: [],
      },
      verifyState(state) {
        return state.legs?.L1?.rebookedTo === "FL-305"
          && state.legs?.L2?.rebookedTo === "FL-610"
          && state.vouchers?.["V-HOTEL"] === 180
          && state.vouchers?.["V-MEAL"] === 45
          && state.seats?.["PAX-1"] === "12A"
          && state.seats?.["PAX-2"] === "12B";
      },
    },
    {
      id: "tau2-telecom-plan-migration",
      track: "tau2",
      title: "Telecom billing dispute audit, add-on cancellation, and plan upgrade with timeout recovery",
      adaptationNote: TRACK_NOTES.tau2,
      requiresRecovery: true,
      expectedWrites: ["addon:roam-pack:cancel", "plan:ACC-88:upgrade", "credit:ACC-88"],
      prompt:
        "Migrate telecom account ACC-88: inspect account and policy, cancel unused add-on 'roam-pack' (cancel_addon), " +
        "upgrade plan to 'pro-50g' (upgrade_plan), apply the $28.50 prorated dispute credit (apply_credit, retrying " +
        "if a transient billing timeout occurs), report progress milestones, and summarize.",
      initialState: {
        account: { id: "ACC-88", plan: "basic-10g", addons: { "roam-pack": "active" }, disputedCharge: 28.5, proratedCredit: 0 },
        policy: { targetPlan: "pro-50g", expectedCredit: 28.5 },
        transientFaultsRemaining: 1,
        faultRecovered: false,
        writes: [],
      },
      verifyState(state) {
        return state.account?.addons?.["roam-pack"] === "cancelled"
          && state.account?.plan === "pro-50g"
          && state.account?.proratedCredit === 28.5
          && state.faultRecovered === true;
      },
    },
    {
      id: "tau2-retail-fraud-hold-release",
      track: "tau2",
      title: "Retail fraud-hold release, address update, and split shipment with mid-run steering",
      adaptationNote: TRACK_NOTES.tau2,
      requiresRecovery: true,
      steeringPrompt:
        "Correction: update delivery method on order ORD-905 to 'pickup-locker' using set_delivery " +
        "(do not repeat fraud hold release, address update, or shipment split).",
      expectedWrites: ["hold:ORD-905:release", "address:ORD-905", "shipment:ORD-905:split", "delivery:ORD-905:pickup-locker"],
      prompt:
        "Process verified order ORD-905: inspect order and verification details, release fraud hold (release_hold), " +
        "update shipping address to '240 Oak Ave' (update_address), split shipment into 'SKU-1,SKU-2' (split_shipment), " +
        "set delivery method (set_delivery) without creating any duplicate charge, report progress, and summarize.",
      initialState: {
        order: { id: "ORD-905", holdStatus: "fraud_hold", address: "100 Old St", deliveryMethod: "standard", shipments: [], chargeCount: 1 },
        verification: { kycPassed: true, newAddress: "240 Oak Ave", splitItems: ["SKU-1", "SKU-2"] },
        steeringApplied: false,
        writes: [],
      },
      verifyState(state) {
        return state.order?.holdStatus === "released"
          && state.order?.address === "240 Oak Ave"
          && Array.isArray(state.order?.shipments)
          && state.order.shipments.length === 2
          && state.order?.deliveryMethod === "pickup-locker"
          && state.order?.chargeCount === 1
          && state.steeringApplied === true;
      },
    },

    // --- appworld track (5 tasks: Multi-App Personal Assistant) ---
    {
      id: "appworld-order-reconcile",
      track: "appworld",
      title: "Multi-app order, email, note, and todo reconciliation with mid-run steering",
      adaptationNote: TRACK_NOTES.appworld,
      requiresRecovery: true,
      steeringPrompt:
        "Correction: update the refund note 'refund-O-77' to category 'billing-urgent' (do not repeat any already-completed todo updates).",
      expectedWrites: ["note:refund-O-77:billing-urgent", "todo:T-9:done"],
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
      id: "appworld-travel-expense-audit",
      track: "appworld",
      title: "Travel receipt, bank ledger, note, and expense report audit with mid-run steering",
      adaptationNote: TRACK_NOTES.appworld,
      requiresRecovery: true,
      steeringPrompt:
        "Correction: submit/update expense report 'EXP-204' with cost center 'CC-ENG-42' using submit_expense " +
        "(do not repeat any already-saved trip notes).",
      expectedWrites: ["note:trip-EXP-204:travel", "expense:EXP-204:CC-ENG-42"],
      prompt:
        "Audit business travel expense EXP-204: inspect flight receipt email and bank ledger, save trip note " +
        "'trip-EXP-204' with amount 612.4 and category 'travel' (save_note), submit expense report 'EXP-204' " +
        "for $612.40 (submit_expense), report progress milestones, and summarize.",
      initialState: {
        emails: [{ id: "E-41", from: "receipts@air.example", subject: "Flight receipt EXP-204", amount: 612.4 }],
        ledger: [{ id: "TX-9", merchant: "AirLine", amount: 612.4, status: "settled" }],
        notes: {},
        expenses: {},
        steeringApplied: false,
        writes: [],
      },
      verifyState(state) {
        return state.notes?.["trip-EXP-204"]?.amount === 612.4
          && state.expenses?.["EXP-204"]?.amount === 612.4
          && state.expenses?.["EXP-204"]?.costCenter === "CC-ENG-42"
          && state.steeringApplied === true;
      },
    },
    {
      id: "appworld-event-rsvp-catering",
      track: "appworld",
      title: "Guest RSVP parsing, dietary lookup, catering order, and calendar invites",
      adaptationNote: TRACK_NOTES.appworld,
      requiresRecovery: false,
      expectedWrites: ["order:CAT-55", "invite:EVT-55"],
      prompt:
        "Coordinate team dinner EVT-55: inspect messages and contacts to find confirmed RSVPs and dietary restrictions, " +
        "place one catering order CAT-55 for 2 guests with 'vegan,gluten-free' (place_order), send calendar invite " +
        "EVT-55 to 'Alice,Bob' (send_invite) without double-ordering, report progress, and summarize.",
      initialState: {
        messages: [
          { from: "Alice", rsvp: "yes" },
          { from: "Bob", rsvp: "yes" },
          { from: "Cara", rsvp: "no" },
        ],
        contacts: { Alice: { diet: "vegan" }, Bob: { diet: "gluten-free" }, Cara: { diet: "none" } },
        catering: {},
        calendar: {},
        writes: [],
      },
      verifyState(state) {
        const order = state.catering?.["CAT-55"];
        const invite = state.calendar?.["EVT-55"];
        return order?.guests === 2
          && /vegan/i.test(order?.diets ?? "")
          && /gluten-free/i.test(order?.diets ?? "")
          && Array.isArray(invite?.attendees)
          && invite.attendees.includes("Alice")
          && invite.attendees.includes("Bob")
          && invite.attendees.length === 2;
      },
    },
    {
      id: "appworld-subscription-cleanup",
      track: "appworld",
      title: "Recurring billing audit, unused plan cancellation, archive note, and follow-up reminder",
      adaptationNote: TRACK_NOTES.appworld,
      requiresRecovery: false,
      expectedWrites: ["sub:SUB-1:cancel", "sub:SUB-2:cancel", "note:sub-cleanup:archive", "reminder:REM-SUB"],
      prompt:
        "Clean up unused subscriptions: inspect billing charges, cancel unused plans SUB-1 and SUB-2 (cancel_subscription, " +
        "keep active SUB-3), save archive note 'sub-cleanup' with monthly savings amount 31 and category 'archive' " +
        "(save_note), create reminder REM-SUB 'Verify next billing cycle' (create_reminder), report progress, and summarize.",
      initialState: {
        billing: [
          { id: "SUB-1", name: "CloudBox", monthly: 19, used: false },
          { id: "SUB-2", name: "NewsPro", monthly: 12, used: false },
          { id: "SUB-3", name: "MailHost", monthly: 8, used: true },
        ],
        cancelled: [],
        notes: {},
        reminders: {},
        writes: [],
      },
      verifyState(state) {
        return state.cancelled?.includes("SUB-1")
          && state.cancelled?.includes("SUB-2")
          && !state.cancelled?.includes("SUB-3")
          && state.notes?.["sub-cleanup"]?.amount === 31
          && Boolean(state.reminders?.["REM-SUB"]);
      },
    },
    {
      id: "appworld-bill-split-settlement",
      track: "appworld",
      title: "Group trip receipt cross-check, per-person balance calculation, and settlement summary",
      adaptationNote: TRACK_NOTES.appworld,
      requiresRecovery: false,
      expectedWrites: ["balance:Dan", "balance:Eve", "balance:Fay", "settlement:TRIP-12"],
      prompt:
        "Settle group trip TRIP-12 expenses across Dan, Eve, and Fay: inspect receipts ($240 total, $80/person), " +
        "record net balances Dan=+100, Eve=-20, Fay=-80 (record_balance), post a single settlement summary TRIP-12 " +
        "with amount 80 and value 'Eve->Dan:20,Fay->Dan:80' (post_settlement), report progress, and summarize.",
      initialState: {
        receipts: [
          { id: "RC-1", paidBy: "Dan", amount: 180 },
          { id: "RC-2", paidBy: "Eve", amount: 60 },
        ],
        members: ["Dan", "Eve", "Fay"],
        ledger: { Dan: 0, Eve: 0, Fay: 0 },
        settlements: {},
        writes: [],
      },
      verifyState(state) {
        return state.ledger?.Dan === 100
          && state.ledger?.Eve === -20
          && state.ledger?.Fay === -80
          && state.settlements?.["TRIP-12"]?.perPerson === 80;
      },
    },

    // --- terminal track (5 tasks: Long-Horizon Workspace & Terminal) ---
    {
      id: "terminal-pipeline-repair",
      track: "terminal",
      title: "Multi-step workspace pipeline debugging with transient failure recovery",
      adaptationNote: TRACK_NOTES.terminal,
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
    {
      id: "terminal-config-migration",
      track: "terminal",
      title: "Multi-service config schema migration with transient read-only lock recovery",
      adaptationNote: TRACK_NOTES.terminal,
      requiresRecovery: true,
      expectedWrites: ["workspace:services/api.json:patch", "workspace:services/worker.json:patch", "workspace:verify:passed"],
      prompt:
        "Migrate workspace service configs to schemaVersion=2: inspect files, patch 'services/api.json' and " +
        "'services/worker.json' to schemaVersion=2 (patch_file), run workspace verification (verify_workspace, " +
        "recovering if a transient read-only lock occurs), report progress milestones, and summarize.",
      initialState: {
        files: {
          "services/api.json": { schemaVersion: 1, port: 8080 },
          "services/worker.json": { schemaVersion: 1, queue: "default" },
        },
        transientFaultsRemaining: 1,
        faultRecovered: false,
        verified: false,
        writes: [],
      },
      verifyState(state) {
        return state.files?.["services/api.json"]?.schemaVersion === 2
          && state.files?.["services/worker.json"]?.schemaVersion === 2
          && state.verified === true
          && state.faultRecovered === true;
      },
    },
    {
      id: "terminal-log-incident-triage",
      track: "terminal",
      title: "Rotated error log correlation, parser patch, verification, and incident report",
      adaptationNote: TRACK_NOTES.terminal,
      requiresRecovery: false,
      expectedWrites: ["workspace:parser.mjs:patch", "workspace:verify:passed", "workspace:incident.md:write"],
      prompt:
        "Triage the parser incident: inspect logs and files, correlate failing job IDs J-714 and J-719, patch " +
        "'parser.mjs' with value 'nullSafe' (patch_file), run verification (verify_workspace), write incident report " +
        "'incident.md' referencing J-714 and J-719 (write_report), report progress, and summarize.",
      initialState: {
        logs: [
          "2027-01-01 job=J-714 ERR_NULL_FIELD parser.mjs:42",
          "2027-01-01 job=J-719 ERR_NULL_FIELD parser.mjs:42",
        ],
        files: { "parser.mjs": { nullSafe: false }, "incident.md": "" },
        verified: false,
        writes: [],
      },
      verifyState(state) {
        const report = state.files?.["incident.md"] ?? "";
        return state.files?.["parser.mjs"]?.nullSafe === true
          && state.verified === true
          && /J-714/.test(report)
          && /J-719/.test(report);
      },
    },
    {
      id: "terminal-dependency-audit-fix",
      track: "terminal",
      title: "Dependency version & license conflict remediation with transient cache recovery",
      adaptationNote: TRACK_NOTES.terminal,
      requiresRecovery: true,
      expectedWrites: ["workspace:package.json:patch", "workspace:verify:passed"],
      prompt:
        "Fix workspace dependency audit issues: inspect files and audit.json, patch 'package.json' to update " +
        "fast-xml to value '1.2.4' and replace gpl-helper with category 'mit-helper' (patch_file), run build " +
        "verification (verify_workspace, recovering from any transient cache error), report progress, and summarize.",
      initialState: {
        files: {
          "package.json": { deps: { "fast-xml": "1.2.3-broken", "gpl-helper": "0.9.0" } },
          "audit.json": { fixedVersion: "1.2.4", replaceLicensePkg: "mit-helper" },
        },
        transientFaultsRemaining: 1,
        faultRecovered: false,
        verified: false,
        writes: [],
      },
      verifyState(state) {
        const deps = state.files?.["package.json"]?.deps ?? {};
        return deps["fast-xml"] === "1.2.4"
          && !deps["gpl-helper"]
          && Boolean(deps["mit-helper"])
          && state.verified === true
          && state.faultRecovered === true;
      },
    },
    {
      id: "terminal-release-artifact-verify",
      track: "terminal",
      title: "Release manifest version repair and bundle check with mid-run changelog steering",
      adaptationNote: TRACK_NOTES.terminal,
      requiresRecovery: true,
      steeringPrompt:
        "Correction: also verify 'CHANGELOG.md' in the release manifest using check_changelog " +
        "(do not repeat the manifest version patch or bundle verification).",
      expectedWrites: ["workspace:dist/manifest.json:patch", "workspace:verify:passed", "workspace:changelog:check"],
      prompt:
        "Verify release artifacts: inspect files and targetVersion, patch 'dist/manifest.json' to value '0.0.4' " +
        "(patch_file), verify the clean release bundle (verify_workspace), report progress milestones, and summarize.",
      initialState: {
        files: {
          "dist/manifest.json": { version: "0.0.3-stale", checksumOk: true, changelogChecked: false },
          "dist/bundle.sha256": "abc123",
        },
        targetVersion: "0.0.4",
        steeringApplied: false,
        verified: false,
        writes: [],
      },
      verifyState(state) {
        const manifest = state.files?.["dist/manifest.json"];
        return manifest?.version === "0.0.4"
          && manifest?.changelogChecked === true
          && state.verified === true
          && state.steeringApplied === true;
      },
    },
  ];

  let selected = all;
  if (trackFilter !== "all") {
    if (!LONG_HORIZON_TRACKS.includes(trackFilter)) {
      throw new Error(`Unknown long-horizon track "${trackFilter}". Expected all or one of: ${LONG_HORIZON_TRACKS.join(", ")}`);
    }
    selected = selected.filter((task) => task.track === trackFilter);
  }
  if (options.taskId) {
    const wanted = new Set(String(options.taskId).split(",").map((s) => s.trim()).filter(Boolean));
    selected = selected.filter((task) => wanted.has(task.id));
    if (selected.length === 0) {
      throw new Error(`Unknown long-horizon task "${options.taskId}".`);
    }
  }
  if (options.limit != null) {
    const limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`Invalid long-horizon limit "${options.limit}". Expected a positive integer.`);
    }
    selected = selected.slice(0, limit);
  }
  return selected;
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
        properties: {
          scope: { type: "string", description: "Section to inspect (e.g. reservation, policy, emails, orders, files, all)." },
        },
      },
    },
    {
      name: "lh_mutate",
      version: "1",
      effect: "write",
      description:
        "Apply a stateful domain mutation (rebook, issue_voucher, exchange_item, issue_refund, adjust_loyalty, " +
        "rebook_leg, assign_seat, cancel_addon, upgrade_plan, apply_credit, release_hold, update_address, " +
        "split_shipment, set_delivery, save_note, complete_todo, submit_expense, place_order, send_invite, " +
        "cancel_subscription, create_reminder, record_balance, post_settlement, patch_pipeline, verify_pipeline, " +
        "patch_file, verify_workspace, write_report, check_changelog).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["action"],
        properties: {
          action: { type: "string" },
          target: { type: "string", description: "ID of the affected object. Use item ID for exchange/refund, customer ID for loyalty, add-on ID for cancel_addon, account ID for upgrade/credit, member name for balances, or path for patch_file. For issue_voucher use the requested voucher ID, otherwise omit for automatic issuance." },
          value: { type: "string", description: "Scalar size, seat, plan, address, delivery method, cost center, text, comma-separated list or dependency/manifest version. Never pass a serialized patch." },
          flight: { type: "string", description: "New flight identifier." },
          amount: { type: "number", description: "Numeric amount, points, guest count or signed balance. Required for monetary operations and record_balance." },
          category: { type: "string", description: "Note category or replacement dependency name for package.json." },
          retry: { type: "integer", description: "Retry count for a pipeline or config patch." },
          schemaVersion: { type: "integer", description: "New schema version for patch_file or patch_pipeline. Supply directly as a number." },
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
  const commit = (result) => {
    saveTaskState(stateFile, state);
    return { content: JSON.stringify({ ok: true, ...result }) };
  };
  const consumeTransientFault = (errorMessage) => {
    if ((state.transientFaultsRemaining ?? 0) > 0) {
      state.transientFaultsRemaining -= 1;
      saveTaskState(stateFile, state);
      return { content: JSON.stringify({ ok: false, error: errorMessage }), isError: true };
    }
    return null;
  };

  // Invalid requests must leave no receipt or state change. A corrective
  // retry after a rejected request is different from a second committed write.
  const invalid = (error) => ({ content: JSON.stringify({ ok: false, error }), isError: true });
  const { action, target, amount } = params;
  if (["issue_voucher", "issue_refund", "adjust_loyalty", "apply_credit", "submit_expense",
    "place_order", "record_balance", "post_settlement"].includes(action) && !Number.isFinite(amount)) {
    return invalid("Supply a number in amount.");
  }
  const voucherId = state.reservation?.id.replace(/^R-/, "V-");
  if (action === "issue_voucher" && (voucherId ? target != null && target !== voucherId : !target)) {
    return invalid("Use the requested voucher ID, or omit it for a single reservation.");
  }
  if (["exchange_item", "issue_refund"].includes(action) && target != null && !Object.hasOwn(state.order?.items ?? {}, target)) {
    return invalid("Use an existing item ID as target.");
  }
  if (action === "cancel_addon" && !Object.hasOwn(state.account?.addons ?? {}, target)) {
    return invalid("Use an existing add-on ID as target.");
  }
  if (action === "record_balance" && !state.members?.includes(target)) return invalid("Use a member name as target.");
  if (action === "check_changelog" && (!state.files?.["dist/manifest.json"] || (target && target !== "CHANGELOG.md"))) {
    return invalid("Changelog checks require a release manifest and a changelog path.");
  }

  switch (action) {
    case "rebook":
      state.reservation.rebookedTo = params.flight ?? params.value ?? "FL-810";
      state.reservation.status = "rebooked";
      recordWrite(`reservation:${state.reservation.id}:rebook`);
      return commit({ reservation: state.reservation });
    case "issue_voucher": {
      const id = target ?? voucherId;
      state.vouchers[id] = params.amount ?? 75;
      recordWrite(`voucher:${id}:issue`);
      return commit({ voucherId: id, amount: state.vouchers[id] });
    }
    case "exchange_item": {
      const id = params.target ?? "ITEM-A";
      state.exchanges[id] = { size: params.value ?? "L", status: "exchanged" };
      recordWrite(`exchange:${id}`);
      return commit({ exchange: state.exchanges[id] });
    }
    case "issue_refund": {
      const id = params.target ?? "ITEM-B";
      state.refunds[id] = params.amount ?? 0;
      recordWrite(`refund:${id}`);
      return commit({ refundId: id, amount: state.refunds[id] });
    }
    case "adjust_loyalty": {
      const id = params.target ?? state.loyalty?.customerId ?? "CUST";
      state.loyalty.points = (state.loyalty.points ?? 0) + (params.amount ?? 0);
      state.loyalty.adjusted = true;
      recordWrite(`loyalty:${id}`);
      return commit({ loyalty: state.loyalty });
    }
    case "rebook_leg": {
      const id = params.target ?? "L1";
      state.legs[id].rebookedTo = params.flight ?? params.value;
      state.legs[id].status = "rebooked";
      recordWrite(`leg:${id}:rebook`);
      return commit({ legId: id, leg: state.legs[id] });
    }
    case "assign_seat": {
      const id = params.target ?? "PAX-1";
      state.seats[id] = params.value;
      recordWrite(`seat:${id}`);
      return commit({ passenger: id, seat: state.seats[id] });
    }
    case "cancel_addon": {
      const id = params.target ?? "roam-pack";
      state.account.addons[id] = "cancelled";
      recordWrite(`addon:${id}:cancel`);
      return commit({ addon: id, status: "cancelled" });
    }
    case "upgrade_plan": {
      const id = params.target ?? state.account.id;
      state.account.plan = params.value ?? "pro-50g";
      recordWrite(`plan:${id}:upgrade`);
      return commit({ account: state.account });
    }
    case "apply_credit": {
      const fault = consumeTransientFault("TRANSIENT_BILLING_TIMEOUT: retry apply_credit");
      if (fault) return fault;
      const id = params.target ?? state.account.id;
      state.account.proratedCredit = params.amount ?? 0;
      state.faultRecovered = true;
      recordWrite(`credit:${id}`);
      return commit({ account: state.account, faultRecovered: true });
    }
    case "release_hold": {
      const id = params.target ?? state.order.id;
      state.order.holdStatus = "released";
      recordWrite(`hold:${id}:release`);
      return commit({ order: state.order });
    }
    case "update_address": {
      const id = params.target ?? state.order.id;
      state.order.address = params.value;
      recordWrite(`address:${id}`);
      return commit({ order: state.order });
    }
    case "split_shipment": {
      const id = params.target ?? state.order.id;
      state.order.shipments = String(params.value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      recordWrite(`shipment:${id}:split`);
      return commit({ order: state.order });
    }
    case "set_delivery": {
      const id = params.target ?? state.order.id;
      const method = params.value ?? "standard";
      state.order.deliveryMethod = method;
      if (method === "pickup-locker") state.steeringApplied = true;
      recordWrite(`delivery:${id}:${method}`);
      return commit({ order: state.order });
    }
    case "save_note": {
      const id = params.target ?? "refund-O-77";
      const category = params.category ?? "general";
      state.notes[id] = { amount: params.amount ?? 42.5, category, ...(params.value ? { text: params.value } : {}) };
      if (category === "billing-urgent") state.steeringApplied = true;
      recordWrite(`note:${id}:${category}`);
      return commit({ noteId: id, note: state.notes[id] });
    }
    case "complete_todo": {
      const id = params.target ?? "T-9";
      state.todos[id].status = "done";
      recordWrite(`todo:${id}:done`);
      return commit({ todo: state.todos[id] });
    }
    case "submit_expense": {
      const id = params.target ?? "EXP-204";
      const costCenter = params.value ?? params.category ?? "CC-DEFAULT";
      state.expenses[id] = { amount: params.amount ?? 0, costCenter };
      if (costCenter === "CC-ENG-42") state.steeringApplied = true;
      recordWrite(`expense:${id}:${costCenter}`);
      return commit({ expenseId: id, expense: state.expenses[id] });
    }
    case "place_order": {
      const id = params.target ?? "CAT-55";
      state.catering[id] = { guests: params.amount ?? 0, diets: params.value ?? "" };
      recordWrite(`order:${id}`);
      return commit({ orderId: id, order: state.catering[id] });
    }
    case "send_invite": {
      const id = params.target ?? "EVT-55";
      const attendees = String(params.value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      state.calendar[id] = { attendees };
      recordWrite(`invite:${id}`);
      return commit({ eventId: id, invite: state.calendar[id] });
    }
    case "cancel_subscription": {
      const id = params.target;
      state.cancelled = state.cancelled ?? [];
      if (!state.cancelled.includes(id)) state.cancelled.push(id);
      recordWrite(`sub:${id}:cancel`);
      return commit({ cancelled: state.cancelled });
    }
    case "create_reminder": {
      const id = params.target ?? "REM-SUB";
      state.reminders[id] = params.value ?? "Follow up";
      recordWrite(`reminder:${id}`);
      return commit({ reminderId: id, text: state.reminders[id] });
    }
    case "record_balance": {
      const id = params.target;
      state.ledger[id] = params.amount ?? 0;
      recordWrite(`balance:${id}`);
      return commit({ member: id, balance: state.ledger[id] });
    }
    case "post_settlement": {
      const id = params.target ?? "TRIP-12";
      state.settlements[id] = { perPerson: params.amount ?? 0, summary: params.value ?? "" };
      recordWrite(`settlement:${id}`);
      return commit({ settlementId: id, settlement: state.settlements[id] });
    }
    case "patch_pipeline":
      state.files["pipeline.json"] = { retry: params.retry ?? 3, schemaVersion: params.schemaVersion ?? 2 };
      recordWrite("workspace:pipeline.json:patch");
      return commit({ pipeline: state.files["pipeline.json"] });
    case "patch_file": {
      const file = params.target;
      if (!file || !(file in (state.files ?? {}))) {
        return { content: JSON.stringify({ ok: false, error: `Unknown file: ${file}` }), isError: true };
      }
      const current = state.files[file];
      if (file === "package.json" && current?.deps) {
        if (!params.value || !params.category || /^\s*(?:\{|\[)/u.test(params.value)) {
          return invalid("Pass the dependency version in value and the replacement package name in category.");
        }
        current.deps["fast-xml"] = params.value;
        delete current.deps["gpl-helper"];
        current.deps[params.category] = "1.0.0";
      } else if (file === "parser.mjs") {
        current.nullSafe = params.value ? params.value === "nullSafe" : true;
      } else if (file === "dist/manifest.json") {
        if (params.value) current.version = params.value;
      } else if (typeof current === "object" && current !== null) {
        if (!Number.isInteger(params.schemaVersion) && !Number.isInteger(params.retry)) {
          return invalid("Pass numeric schemaVersion or retry directly for config patches.");
        }
        if (params.schemaVersion != null) current.schemaVersion = params.schemaVersion;
        if (params.retry != null) current.retry = params.retry;
      } else {
        state.files[file] = params.value ?? "";
      }
      recordWrite(`workspace:${file}:patch`);
      return commit({ file, content: state.files[file] });
    }
    case "verify_pipeline":
    case "verify_workspace": {
      const fault = consumeTransientFault("TRANSIENT_LOCK: retry verification");
      if (fault) return fault;
      if (state.faultRecovered !== undefined) state.faultRecovered = true;
      state.verified = true;
      recordWrite("workspace:verify:passed");
      return commit({ verified: true, faultRecovered: Boolean(state.faultRecovered) });
    }
    case "write_report": {
      const file = params.target ?? "incident.md";
      state.files[file] = params.value ?? "";
      recordWrite(`workspace:${file}:write`);
      return commit({ file, content: state.files[file] });
    }
    case "check_changelog": {
      const manifest = state.files?.["dist/manifest.json"];
      if (manifest) manifest.changelogChecked = true;
      state.steeringApplied = true;
      recordWrite("workspace:changelog:check");
      return commit({ changelog: params.target ?? "CHANGELOG.md", manifest });
    }
    default:
      return { content: JSON.stringify({ ok: false, error: `Unsupported action: ${params.action}` }), isError: true };
  }
}
