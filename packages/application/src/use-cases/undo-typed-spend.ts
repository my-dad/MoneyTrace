import {
  DomainError,
  asIdempotencyKey,
  asTransactionId,
  type OwnerId,
  type SourceEventId,
  type TransactionId,
} from "@moneytrace/domain";
import type { AccountRepository } from "../ports/account-repository";
import type { Clock } from "../ports/clock";
import type { Hasher } from "../ports/hasher";
import type { LedgerReader } from "../ports/ledger-reader";
import type { LedgerWriter } from "../ports/ledger-writer";
import type { SourceEventRepository } from "../ports/source-event-repository";
import { isUndoableTypedSpend } from "../source-event-guards";
import { ReverseAndReplace } from "./reverse-and-replace";

type Deps = {
  sourceEvents: SourceEventRepository;
  reader: LedgerReader;
  writer: LedgerWriter;
  accounts: AccountRepository;
  hasher: Hasher;
  clock: Clock;
};

export type UndoTypedSpendResult = { status: "undone" | "alreadyUndone" };

export const UNDO_RATIONALE = "Undone by the user";

/**
 * "Undo" on a typed cash spend that posted itself (CR-011). The pocket draw it made, if any, and
 * then the spend are reversed with the user as actor; the message stays `posted`, marked undone.
 * Each reversal has a key fixed by the message, so a retry after a crash finishes the undo
 * without reversing anything twice.
 */
export class UndoTypedSpend {
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  async execute(input: { ownerId: OwnerId; sourceEventId: SourceEventId }): Promise<UndoTypedSpendResult> {
    const { ownerId } = input;
    const { sourceEvents, reader, clock } = this.deps;
    const event = await sourceEvents.get(ownerId, input.sourceEventId);
    if (event === null) throw new DomainError("resourceNotFound", "no such message");
    if (event.undoneAtMs !== null) return { status: "alreadyUndone" };
    if (!isUndoableTypedSpend(event)) throw new DomainError("invalidTransition", "only a typed cash spend can be undone");

    const spendId = asTransactionId(`txn-${event.id}`);
    const spend = await reader.getTransaction(ownerId, spendId);
    // Still posted, or reversed by an earlier attempt of this undo; anything else was corrected another way.
    if (spend === null || (spend.state !== "posted" && !(await this.undoneBefore(ownerId, spendId)))) {
      throw new DomainError("invalidTransition", "this spend was already corrected");
    }

    const pocketId = asTransactionId(`${spendId}-pocket`);
    if ((await reader.getTransaction(ownerId, pocketId))?.state === "posted") {
      await this.reverse(ownerId, pocketId, `undo-pocket-${event.id}`);
    }
    await this.reverse(ownerId, spendId, `undo-${event.id}`);

    if ((await sourceEvents.markUndone(ownerId, event.id, clock.nowMs())) === "applied") return { status: "undone" };
    const fresh = await sourceEvents.get(ownerId, event.id);
    if (fresh !== null && fresh.undoneAtMs !== null) return { status: "alreadyUndone" };
    throw new DomainError("invalidTransition", "the message has moved on");
  }

  private async undoneBefore(ownerId: OwnerId, spendId: TransactionId): Promise<boolean> {
    const reversal = await this.deps.reader.getTransaction(ownerId, asTransactionId(`${spendId}:rev`));
    return reversal?.rationale === UNDO_RATIONALE;
  }

  private async reverse(ownerId: OwnerId, transactionId: TransactionId, key: string): Promise<void> {
    const result = await new ReverseAndReplace(this.deps).execute({
      ownerId,
      idempotencyKey: asIdempotencyKey(key),
      originalTransactionId: transactionId,
      replacement: null,
      actor: ownerId,
      rationale: UNDO_RATIONALE,
    });
    if (result.status === "idempotencyConflict") {
      throw new DomainError("idempotencyConflict", "this spend was already undone differently");
    }
  }
}
