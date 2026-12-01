import type { AccountRow, FollowUpRow, SourceEventRow } from "../../shared/read-model-gateway";
import { COPY } from "../../shared/copy";
import { absorbedIntoTransfer } from "../dashboard/recent-items";

export type ChatOutcome = "reading" | "recorded" | "noChange" | "waiting" | "failed";
export type ChatItem =
  | { kind: "evidence"; id: string; text: string; outcome: ChatOutcome; statusCopy: string; canUndo: boolean; event: SourceEventRow }
  | { kind: "followUp"; id: string; question: string; followUp: FollowUpRow; accounts: AccountRow[] };

/** A typed spend the user undid: its postings are reversed, so nothing counts (CR-011). */
const undone = (event: SourceEventRow): boolean => event.status === "posted" && event.undoneAtMs !== null;
/** Parked as "not money" by the AI, waiting only in case the user says it was (CR-011). */
const notMoney = (event: SourceEventRow): boolean => event.status === "pending" && event.pendingReason === "notMoney";
/** Still read as no money: a parser's rejection, or the AI's parked reading. After "It was money" the note no longer applies. */
const stillNotMoney = (event: SourceEventRow): boolean => event.status === "rejected" || notMoney(event);

/** Only a plain spend: Undo reverses the spend and its pocket draw, nothing else (CR-011). */
const UNDOABLE_KINDS: ReadonlySet<string> = new Set(["purchase", "unclassifiedDebit"]);

/**
 * A plain spend with no fee the user typed and the AI read, posted and not undone, and not taken
 * into a transfer by a later SMS ("Not a transfer" on that SMS comes first): the user can take it
 * back (CR-011). The server checks the same.
 */
export function canUndo(event: SourceEventRow, absorbed: boolean): boolean {
  const { candidate } = event;
  return (
    event.status === "posted" &&
    event.sourceType === "chat" &&
    event.extraction?.source === "ai" &&
    event.undoneAtMs === null &&
    event.matchKind !== "transferCounterpart" &&
    !absorbed &&
    candidate !== null &&
    UNDOABLE_KINDS.has(candidate.kind) &&
    candidate.feeMinor === undefined
  );
}

export function chatOutcome(event: SourceEventRow): ChatOutcome {
  if (undone(event) || notMoney(event)) return "noChange";
  if (event.status === "posted") return "recorded";
  // Nothing went wrong and nothing new was posted: a repeat, a non-financial SMS, or the user's choice.
  if (event.status === "linkedAsDuplicate" || event.status === "rejected" || event.status === "cancelled") return "noChange";
  if (event.status === "pending") return "waiting";
  if (event.status === "deadLetter") return "failed";
  return "reading";
}

export function chatStatusCopy(event: SourceEventRow): string {
  if (stillNotMoney(event) && event.extraction?.notFinancialReason === "otp") return COPY.otpRefused;
  if (stillNotMoney(event) && event.extraction?.notFinancialReason !== undefined) return COPY.notFinancial;
  if (undone(event)) return COPY.undone;
  if (event.status === "posted") return COPY.recorded;
  if (event.status === "linkedAsDuplicate") return COPY.linkedAsDuplicate;
  if (event.status === "rejected") return COPY.rejected;
  if (event.status === "cancelled") return COPY.cancelled;
  if (event.status === "pending") {
    if (event.pendingReason === "aiQuotaExhausted") return COPY.aiQuotaExhausted;
    if (event.pendingReason === "providerOutcomeUnknown") return COPY.providerOutcomeUnknown;
    return COPY.awaitingClarification;
  }
  if (event.status === "deadLetter" && event.deadLetterReason === "beforeOpeningBalance") return COPY.beforeOpeningBalance;
  // The message itself made no sense to the reader; anything else failed on the reading side.
  if (event.status === "deadLetter") return event.deadLetterReason === "stageFailed" ? COPY.stageFailed : COPY.readingFailed;
  return "Reading your evidence";
}

/** A question waiting for the user: open, or snoozed until a time that has passed. The badge and the chat share this. */
export function isAwaitingAnswer(row: FollowUpRow, nowMs: number): boolean {
  return row.state === "open" || (row.state === "snoozed" && row.snoozedUntilMs !== null && row.snoozedUntilMs <= nowMs);
}

export function buildChatTimeline(input: { events: SourceEventRow[]; followUps: FollowUpRow[]; accounts: AccountRow[]; nowMs: number }): ChatItem[] {
  const absorbed = absorbedIntoTransfer(input.events);
  const events: ChatItem[] = input.events.map((event) => ({ kind: "evidence", id: event.id, text: event.retainedText, outcome: chatOutcome(event), statusCopy: chatStatusCopy(event), canUndo: canUndo(event, absorbed.has(event.id)), event }));
  const followUps: ChatItem[] = input.followUps.filter((followUp) => isAwaitingAnswer(followUp, input.nowMs)).map((followUp) => ({ kind: "followUp", id: followUp.id, question: followUp.question, followUp, accounts: input.accounts }));
  return [...events, ...followUps].sort((a, b) => {
    const aAt = a.kind === "evidence" ? a.event.receivedAtMs : a.followUp.createdAtMs;
    const bAt = b.kind === "evidence" ? b.event.receivedAtMs : b.followUp.createdAtMs;
    return aAt - bAt;
  });
}
