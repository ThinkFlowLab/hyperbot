import { groupAddressPlan } from "@hyperbot/contracts";
import { groupServices, type MessageRouter } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { roomAddresses } from "./room-address.js";

const router: MessageRouter = {
  addresses: roomAddresses,
  route({ text, memberBots, mentionedBotIds, memberBotIds, senderIsHuman, quotedBotId, recentBotId }) {
    if (mentionedBotIds.length || !senderIsHuman) return mentionedBotIds;
    const { ids, references, unresolved } = groupAddressPlan(text, memberBots, "user");
    if (unresolved || ids.length) return ids;
    if (references.size > 8) return [...references];
    const responder = [quotedBotId, recentBotId, memberBotIds[0]]
      .find((id): id is string => id !== undefined && memberBotIds.includes(id));
    return responder ? [responder] : [];
  },
};

export const defaultGroupRouterPlugin: HyperbotPlugin = {
  id: "default-group-router", version: "1", provides: [groupServices.router],
  activate(host) { host.provide(groupServices.router, router); },
};
