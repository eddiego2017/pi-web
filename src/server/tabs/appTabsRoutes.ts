import type { FastifyInstance } from "fastify";
import type { AppTabsUpdatedEvent } from "../../shared/apiTypes.js";
import { AppTabsStore, parseAppTabsReplaceRequest } from "./appTabsStore.js";

export interface AppTabsEventPublisher {
  publishRealtime(event: AppTabsUpdatedEvent): void;
}

export function registerAppTabsRoutes(app: FastifyInstance, tabs: AppTabsStore, eventHub: AppTabsEventPublisher, prefix = ""): void {
  app.get(`${prefix}/tabs`, () => tabs.snapshot());

  // A revision mismatch is an expected race, not an HTTP failure: the response
  // always carries the authoritative snapshot so the losing writer can rebase.
  app.put<{ Body: unknown }>(`${prefix}/tabs`, (request, reply) => {
    let parsed;
    try {
      parsed = parseAppTabsReplaceRequest(request.body);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
    const result = tabs.replace(parsed);
    if (result.accepted) eventHub.publishRealtime({ type: "tabs.updated", revision: result.snapshot.revision });
    return { accepted: result.accepted, ...result.snapshot };
  });
}
