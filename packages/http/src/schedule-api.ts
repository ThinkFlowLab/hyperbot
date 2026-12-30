import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ScheduleCadence, Schedule } from "@hyperbot/contracts";
import { field, issue, requestKey, value } from "./http.js";
import { validWallClock } from "@hyperbot/persistence/schedules";
import type { RuntimeStore } from "@hyperbot/persistence";
import { featureUnavailable } from "./features.js";
import { parseAutomationDestination } from "./automation-destination.js";

function isCadence(input: unknown): input is ScheduleCadence {
  return input === "once" || input === "daily" || input === "weekly" || input === "weekdays";
}

const scheduleEditFields = new Set([
  "readApps", "name", "instruction", "startAtLocal", "timeZone", "cadence", "conversationId", "groupId", "handoffBotId",
]);

function parseEditableDestination(body: object, botId: string): { conversationId?: string; groupId?: string; handoffBotId?: string } | undefined {
  const keys = ["conversationId", "groupId", "handoffBotId"] as const;
  for (const key of keys) {
    const raw = value(body, key);
    if (raw !== undefined && raw !== null && !field(body, key, 64)) return undefined;
  }
  const conversationId = field(body, "conversationId", 64);
  const groupId = field(body, "groupId", 64);
  const handoffBotId = field(body, "handoffBotId", 64);
  if ((conversationId && groupId) || (handoffBotId && (!groupId || handoffBotId === botId))) return undefined;
  return { conversationId, groupId, handoffBotId };
}

export function registerScheduleApi(app: FastifyInstance, store: RuntimeStore, wake: () => void, clock: () => number) {
  const { schedules } = store;

  function owned(id: string, { principal }: FastifyRequest) {
    const record = schedules.get(id);
    return record?.userId === principal.userId && principal.scopes.includes("bots")
      && (!record.groupId || principal.scopes.includes("groups")) ? record : undefined;
  }

  function checkable(id: string, request: FastifyRequest) {
    const rule = owned(id, request);
    return rule && rule.appId === request.principal.appId && store.access.isHuman(rule.userId)
      && store.canConfigureAutomation(request.principal, rule.botId, rule) ? rule : undefined;
  }

  function describe(schedule: Schedule, request: FastifyRequest) {
    const monitor = schedules.monitor;
    if (!monitor) return schedule;
    const configured = monitor.status(schedule.id);
    if (!monitor.sources && !configured) return schedule;
    const rule = checkable(schedule.id, request);
    if (!rule) return schedule;
    const available = [...(monitor.sources?.allowed(rule).keys() ?? [])];
    return { ...schedule, check: { available, configured } };
  }

  app.post<{ Params: { id: string } }>("/v1/schedules/:id/check/test", async (request, reply) => {
    const rule = checkable(request.params.id, request);
    const reads = value(request.body, "reads");
    if (!rule) return issue(reply, 404, "schedule_not_found");
    if (!Array.isArray(reads)) return issue(reply, 400, "invalid_schedule_check");
    try { return schedules.monitor.preview(rule, reads); }
    catch { return issue(reply, 400, "invalid_schedule_check"); }
  });
  app.put<{ Params: { id: string } }>("/v1/schedules/:id/check", async (request, reply) => {
    const rule = checkable(request.params.id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    if (value(request.body, "approved") !== true) return issue(reply, 403, "check_approval_required");
    const reads = value(request.body, "reads");
    if (reads !== null && !Array.isArray(reads)) return issue(reply, 400, "invalid_schedule_check");
    try { schedules.monitor.configure(rule, reads); }
    catch { return issue(reply, 400, "invalid_schedule_check"); }
    return describe(schedules.view(rule), request);
  });

  app.get<{ Querystring: { includeLatest?: string } }>("/v1/schedules", async (request, reply) => {
    const { principal, query } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const rules = schedules.list(principal.userId, principal.scopes.includes("groups")).map(rule => describe(rule, request));
    return query.includeLatest === "1" ? store.withLatestAutomation("schedule", rules, principal) : rules;
  });
  async function create({ body, principal, headers }: Pick<FastifyRequest, "body" | "principal" | "headers">, reply: FastifyReply) {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const name = field(body, "name", 100);
    const botId = field(body, "botId", 64);
    const instruction = field(body, "instruction", 8_000);
    const startAtLocal = field(body, "startAtLocal", 16);
    const timeZone = field(body, "timeZone", 64);
    const cadence = value(body, "cadence");
    const target = botId && parseAutomationDestination(body, botId);
    if (!name || !botId || !instruction || !startAtLocal || !timeZone || !isCadence(cadence)
      || !validWallClock(startAtLocal, timeZone) || !target) {
      return issue(reply, 400, "invalid_schedule");
    }
    const disabled = store.features.destination(target.groupId, target.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (!store.canConfigureAutomation(principal, botId, target)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    const readApps = value(body, "readApps");
    const accounts = readApps === undefined ? [] : schedules.apps.validate({ ...principal, ...target, groupId: target.groupId ?? null, botId }, readApps);
    if (!accounts || (accounts.length && !principal.scopes.includes("connections"))) return issue(reply, 403, "schedule_app_unavailable");
    const spec = { accounts, name, botId, instruction, startAtLocal, timeZone, cadence, ...target };
    const accepted = schedules.register(spec, principal, clock(), key);
    if (!accepted) return issue(reply, 400, "schedule_must_be_in_future");
    if (accepted === "conflict") return issue(reply, 409, "idempotency_conflict");
    return reply.code(accepted.created ? 201 : 200).send(accepted.schedule);
  }
  app.post("/v1/schedules", create);
  app.patch<{ Params: { id: string } }>("/v1/schedules/:id", async (request, reply) => {
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    const key = request.headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const { body, principal } = request;
    if (!body || typeof body !== "object" || Array.isArray(body)) return issue(reply, 400, "invalid_schedule");
    const keys = Object.keys(body);
    if (!keys.length || keys.some((entry) => !scheduleEditFields.has(entry))) return issue(reply, 400, "invalid_schedule");
    const name = Object.hasOwn(body, "name") ? field(body, "name", 100) : rule.name;
    const instruction = Object.hasOwn(body, "instruction") ? field(body, "instruction", 8_000) : rule.instruction;
    const startAtLocal = Object.hasOwn(body, "startAtLocal") ? field(body, "startAtLocal", 16) : rule.startAtLocal;
    const timeZone = Object.hasOwn(body, "timeZone") ? field(body, "timeZone", 64) : rule.timeZone;
    const rawCadence = Object.hasOwn(body, "cadence") ? value(body, "cadence") : rule.cadence;
    const hasDestination = Object.hasOwn(body, "conversationId") || Object.hasOwn(body, "groupId") || Object.hasOwn(body, "handoffBotId");
    const target = hasDestination ? parseEditableDestination(body, rule.botId) : {
      conversationId: rule.conversationId ?? undefined,
      groupId: rule.groupId ?? undefined,
      handoffBotId: rule.handoffBotId ?? undefined,
    };
    if (!name || !instruction || !startAtLocal || !timeZone || !isCadence(rawCadence)
      || !validWallClock(startAtLocal, timeZone) || !target) {
      return issue(reply, 400, "invalid_schedule");
    }
    const disabled = store.features.destination(target.groupId, target.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (!store.canConfigureAutomation(principal, rule.botId, target)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    const requested = value(body, "readApps");
    const current = schedules.apps.selected(id);
    if ((requested !== undefined || current.length) && (principal.appId !== rule.appId || !principal.scopes.includes("connections"))) {
      return issue(reply, 403, "schedule_app_unavailable");
    }
    if (current.length && requested === undefined && target.conversationId !== (rule.conversationId ?? undefined)) {
      return issue(reply, 400, "schedule_apps_confirmation_required");
    }
    const accounts = requested === undefined ? undefined : schedules.apps.validate({
      ...principal, botId: rule.botId, conversationId: target.conversationId, groupId: target.groupId ?? null,
    }, requested);
    if (requested !== undefined && !accounts) return issue(reply, 403, "schedule_app_unavailable");
    const updated = schedules.update(id, {
      accounts,
      name, instruction, startAtLocal, timeZone, cadence: rawCadence, ...target,
    }, principal, clock(), key);
    if (!updated) return issue(reply, 404, "schedule_not_found");
    if (updated === "future") return issue(reply, 400, "schedule_must_be_in_future");
    if (updated === "conflict") return issue(reply, 409, "idempotency_conflict");
    return updated;
  });
  app.delete<{ Params: { id: string } }>("/v1/schedules/:id", async (request, reply) => {
    if (!request.principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = request.headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) {
      if (key !== undefined && schedules.wasDeleted(id, request.principal, key)) return reply.code(204).send();
      return issue(reply, 404, "schedule_not_found");
    }
    schedules.delete(id, request.principal, key);
    return reply.code(204).send();
  });
  app.put<{ Params: { id: string } }>("/v1/schedules/:id/state", async (request, reply) => {
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    const enabled = value(request.body, "enabled");
    if (typeof enabled !== "boolean") return issue(reply, 400, "invalid_schedule_state");
    const disabled = enabled && store.features.destination(rule.groupId, rule.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (enabled && !store.canConfigureAutomation(rule, rule.botId, rule)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    return store.setScheduleEnabled(id, enabled, clock());
  });
  app.get<{ Params: { id: string } }>("/v1/schedules/:id/history", async (request, reply) => {
    const { id } = request.params;
    if (!owned(id, request)) return issue(reply, 404, "schedule_not_found");
    return store.scheduleHistory(id, request.principal);
  });
  app.post<{ Params: { id: string } }>("/v1/schedules/:id/run", async (request, reply) => {
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    const key = request.headers["idempotency-key"];
    if (!requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const disabled = store.features.destination(rule.groupId, rule.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    const occurrence = store.runScheduleNow(id, key, clock());
    if (!occurrence) return issue(reply, 404, "automation_destination_unavailable");
    wake();
    return reply.code(202).send(occurrence);
  });
  return create;
}
