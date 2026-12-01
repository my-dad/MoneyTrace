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
 * "Undo" on a spend the user typed in chat and DeepSeek read (CR-011), whether it posted by itself
 * or after the user's tap. The pocket draw it made, if any, and then the spend are reversed with
 * the user as actor; the message stays `posted`, marked undone.
 *
 * Either may have been corrected since (a merchant re-sort, an edit): each is followed along its
 * correction chain (`txn-<id>` → `:repl` → `:repl:repl` …) to the version still posted, and that
 * is reversed. The key is fixed by the message and that version, so a retry, or a retry after a
 * correction slipped in between, finishes the undo without reversing anything twice.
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
    if (!isUndoableTypedSpend(event)) throw new DomainError("invalidTransition", "this message can't be undone");

    const spendId = asTransactionId(`txn-${event.id}`);
    if ((await reader.getTransaction(ownerId, spendId)) === null) {
      throw new DomainError("invalidTransition", "this message's spend is missing");
    }
    // Both live versions are found before anything is reversed, so a refusal changes nothing.
    const spend = await this.liveVersion(ownerId, spendId);
    const pocket = await this.liveVersion(ownerId, asTransactionId(`${spendId}-pocket`));
    if (pocket !== null) await this.reverse(ownerId, pocket.id, `undo-pocket-${event.id}${pocket.suffix}`);
    if (spend !== null) await this.reverse(ownerId, spend.id, `undo-${event.id}${spend.suffix}`);

    if ((await sourceEvents.markUndone(ownerId, event.id, clock.nowMs())) === "applied") return { status: "undone" };
    const fresh = await sourceEvents.get(ownerId, event.id);
    if (fresh !== null && fresh.undoneAtMs !== null) return { status: "alreadyUndone" };
    throw new DomainError("invalidTransition", "the message has moved on");
  }

  /**
   * The version of `rootId` still posted, following its correction chain (`:repl`, `:repl:repl` …),
   * and the suffix that fixes the undo's key; null when a version was removed with no replacement
   * (by this undo or by the user), so it counts nothing. A live version our pipeline made (a pairing
   * into the user's own transfer) is not this spend any more: "Not a transfer" on the other message
   * comes first, and the undo is refused.
   */
  private async liveVersion(ownerId: OwnerId, rootId: TransactionId): Promise<{ id: TransactionId; suffix: string } | null> {
    const { reader } = this.deps;
    let suffix = "";
    for (;;) {
      const id = asTransactionId(`${rootId}${suffix}`);
      const tx = await reader.getTransaction(ownerId, id);
      if (tx === null) return null;
      if (tx.state === "posted") {
        if (suffix !== "" && tx.actor === "pipeline") {
          throw new DomainError("invalidTransition", "this spend was paired into a transfer");
        }
        return { id, suffix };
      }
      if (tx.state !== "reversed") return null;
      suffix += ":repl";
    }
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
