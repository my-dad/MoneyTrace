import type { ExistingTransaction, MatchResult } from "@moneytrace/domain";
import type { SourceEventRecord } from "../ports/source-event-repository";
import { isManualEntry } from "../source-event-guards";
import type { PipelineDeps, Stage } from "./stages/deps";

type Candidate = NonNullable<SourceEventRecord["candidate"]>;

const SPEND_KINDS: ReadonlySet<Candidate["kind"]> = new Set<Candidate["kind"]>(["purchase", "unclassifiedDebit"]);
/** What a bank SMS or earlier note for the same spend was posted as. */
const SPEND_INTENTS: ReadonlySet<string> = new Set(["purchase", "cardPurchase", "fee"]);
const TWIN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A spend the user typed in chat that DeepSeek read without asking, naming cash or no account
 * and no bank detail (CR-011). Our code, not DeepSeek, then puts it in cash at the time it was sent.
 */
export function isTypedCashSpend(event: SourceEventRecord): boolean {
  const { candidate } = event;
  return (
    event.sourceType === "chat" &&
    !isManualEntry(event) &&
    event.extraction?.source === "ai" &&
    event.clarifications.length === 0 &&
    candidate !== null &&
    SPEND_KINDS.has(candidate.kind) &&
    candidate.currency === "BDT" &&
    (candidate.provider === undefined || candidate.provider === "cash") &&
    // Digits, a reference or a balance come from a bank's message, even an unknown bank's pasted
    // in chat with no name DeepSeek recognised: that waits like any SMS read by DeepSeek.
    candidate.instrumentMask === undefined &&
    candidate.destinationMask === undefined &&
    candidate.reference === undefined &&
    candidate.balanceAfterMinor === undefined
  );
}

/** The typed spend with cash and the send time filled in where the note left them out. */
export function withCashDefaults(candidate: Candidate, receivedAtMs: number): Candidate {
  return { ...candidate, provider: "cash", occurredAtMs: candidate.occurredAtMs ?? receivedAtMs };
}

/**
 * Matching only compares one account, but a typed spend may be the same spend a bank SMS already
 * counted from another source. Any spend of the same amount within a day asks instead of posting.
 */
export async function spentElsewhere(
  deps: PipelineDeps,
  ownerId: Parameters<Stage>[1],
  candidate: Candidate,
  accountId: string,
  receivedAtMs: number,
): Promise<MatchResult> {
  const atMs = candidate.occurredAtMs ?? receivedAtMs;
  const existing = await deps.candidates.findRecent(ownerId, {
    amountMinor: candidate.amountMinor,
    currency: candidate.currency,
    fromMs: atMs - TWIN_WINDOW_MS,
    toMs: atMs + TWIN_WINDOW_MS,
  });
  const twins = existing.filter(
    (e: ExistingTransaction) =>
      e.accountId !== accountId && e.direction === "out" && e.intentType !== undefined && SPEND_INTENTS.has(e.intentType),
  );
  const ids = [...new Set(twins.map((e) => e.transactionId))];
  return ids.length === 0 ? { kind: "none" } : { kind: "ambiguous", transactionIds: ids };
}
