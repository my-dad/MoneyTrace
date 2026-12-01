import { DomainError, type OwnerId, type SourceEventId } from "@moneytrace/domain";
import type { Clock } from "../ports/clock";
import type { SourceEventRepository } from "../ports/source-event-repository";

type Deps = { sourceEvents: SourceEventRepository; clock: Clock };

/**
 * "It was money — record it" on a message DeepSeek read as not about money (CR-011). The claim is
 * stored with the message and DeepSeek reads it again with that context. Whatever it reads then
 * waits for the user's tap; it never posts on its own.
 */
export class MarkAsMoney {
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  async execute(input: { ownerId: OwnerId; sourceEventId: SourceEventId }): Promise<{ status: "pending" }> {
    const { sourceEvents, clock } = this.deps;
    const event = await sourceEvents.get(input.ownerId, input.sourceEventId);
    if (event === null) throw new DomainError("resourceNotFound", "no such event");
    const nowMs = clock.nowMs();
    if ((await sourceEvents.markAsMoney(input.ownerId, event.id, nowMs)) !== "applied") {
      throw new DomainError("invalidTransition", "this message isn't waiting as not money");
    }
    const fresh = await sourceEvents.get(input.ownerId, event.id);
    const reopened = fresh === null ? "stale" : await sourceEvents.reopen(input.ownerId, event.id, fresh.version, nowMs);
    if (reopened !== "reopened") throw new DomainError("invalidTransition", "the message has moved on");
    return { status: "pending" };
  }
}
