import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LocationInput } from "@hyperbot/contracts";
import type { RuntimeStore } from "@hyperbot/persistence";
import { field, issue, value } from "./http.js";

function parseLocation(body: unknown): LocationInput | undefined {
  const source = value(body, "source");
  const place = field(body, "place", 160);
  if (source === "manual" && place && place.isWellFormed() && !/[\r\n]/.test(place)) return { source, place };
  const latitude = value(body, "latitude");
  const longitude = value(body, "longitude");
  const accuracyMeters = value(body, "accuracyMeters");
  if (source === "browser" && typeof latitude === "number" && Math.abs(latitude) <= 90
    && typeof longitude === "number" && Math.abs(longitude) <= 180
    && typeof accuracyMeters === "number" && Number.isFinite(accuracyMeters) && accuracyMeters >= 0) {
    return { source, latitude, longitude, accuracyMeters };
  }
}

export function registerLocationApi(app: FastifyInstance, store: RuntimeStore) {
  type Route = { Params: { id: string } };
  const allowed = ({ principal, params }: FastifyRequest<Route>) => principal.scopes.includes("bots")
    && store.access.isHuman(principal.userId) && store.ownsBot(params.id, principal.userId);
  const zone = "/v1/bots/:id/time-zone";
  app.get<Route>(zone, async (request, reply) => {
    if (!allowed(request)) return issue(reply, 404, "bot_not_found");
    reply.header("Cache-Control", "no-store");
    return { timeZone: store.timeZone(request.principal.userId, request.principal.appId, request.params.id) };
  });
  app.put<Route>(zone, async (request, reply) => {
    if (!allowed(request)) return issue(reply, 404, "bot_not_found");
    const timeZone = value(request.body, "timeZone");
    if (typeof timeZone !== "string" || !timeZone || timeZone.length > 64 || /^[+-]/.test(timeZone)) {
      return issue(reply, 400, "invalid_time_zone");
    }
    try { new Intl.DateTimeFormat("en", { timeZone }); }
    catch { return issue(reply, 400, "invalid_time_zone"); }
    store.setTimeZone(request.principal.userId, request.principal.appId, request.params.id, timeZone);
    return reply.code(204).send();
  });
  app.delete<Route>(zone, async (request, reply) => {
    if (!allowed(request)) return issue(reply, 404, "bot_not_found");
    store.setTimeZone(request.principal.userId, request.principal.appId, request.params.id, null);
    return reply.code(204).send();
  });
  const path = "/v1/bots/:id/location";
  app.get<Route>(path, async (request, reply) => {
    if (!allowed(request)) return issue(reply, 404, "bot_not_found");
    reply.header("Cache-Control", "no-store");
    return { location: store.location(request.principal.userId, request.principal.appId, request.params.id) };
  });
  app.put<Route>(path, async (request, reply) => {
    if (!allowed(request)) return issue(reply, 404, "bot_not_found");
    const location = parseLocation(request.body);
    if (!location) return issue(reply, 400, "invalid_location");
    store.setLocation(request.principal.userId, request.principal.appId, request.params.id, { ...location,
      precision: location.source === "browser" ? "coordinates" : "place", updatedAt: new Date().toISOString() });
    return reply.code(204).send();
  });
  app.delete<Route>(path, async (request, reply) => {
    if (!allowed(request)) return issue(reply, 404, "bot_not_found");
    store.setLocation(request.principal.userId, request.principal.appId, request.params.id, null);
    return reply.code(204).send();
  });
}
