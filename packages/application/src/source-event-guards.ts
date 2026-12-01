import { OWNER_COLLECTIONS } from "@moneytrace/contracts";
import {
  DomainError,
  STAGE_INPUT_STATUS,
  isTerminal,
  type PipelineStage,
} from "@moneytrace/domain";
import type {
  ClaimResult,
  Parking,
  SourceEventInput,
  SourceEventRecord,
  StageClaim,
  StageCommit,
  StageOutput,
  UserDecision,
} from "./ports/source-event-repository";
import { PIPELINE_TIMEOUTS } from "./pipeline/timeouts";

/** Idempotency record IDs for source events; the ledger uses `ledger:<key>` in the same collection. */
export const sourceKeyRecordId = (idempotencyKey: string): string => `source:${idempotencyKey}`;
export const sourceHashRecordId = (sourceHash: string): string => `hash:${sourceHash}`;

/** Deterministic output ID, so a duplicate worker overwrites its own output rather than adding one. */
export function stageOutputId(sourceEventId: string, stage: PipelineStage, kind: string): string {
  return `${sourceEventId}:${stage}:${kind}`;
}

export const isLeaseExpired = (leaseExpiresAtMs: number, nowMs: number): boolean =>
  leaseExpiresAtMs <= nowMs;

/** The parser name that marks evidence the user entered in a form; it is never parsed or matched. */
export const MANUAL_ENTRY_PARSER = { name: "manualEntry", version: "1" } as const;

export function newSourceEvent(input: SourceEventInput): SourceEventRecord {
  const { preset } = input;
  return {
    id: input.sourceEventId,
    sourceType: input.sourceType,
    sourceHash: input.sourceHash,
    idempotencyKey: input.idempotencyKey,
    status: "received",
    stageAttempt: 0,
    claim: null,
    parkedStage: null,
    version: 0,
    receivedAtMs: input.receivedAtMs,
    terminalAtMs: null,
    providerResultsPurged: false,
    retainedText: input.retainedText ?? "",
    candidate: preset?.candidate ?? null,
    extraction: preset === undefined ? null : { source: "deterministicParser", parser: { ...MANUAL_ENTRY_PARSER }, confidenceBp: 10_000 },
    matchedTransactionId: null,
    matchKind: null,
    resolvedAccountId: preset?.resolvedAccountId ?? null,
    resolvedDestinationAccountId: null,
    userConfirmed: preset !== undefined,
    clarifications: [],
    undoneAtMs: null,
  };
}

/** Whether the event is something the user entered in a form, not evidence to read. */
export const isManualEntry = (event: Pick<SourceEventRecord, "extraction">): boolean =>
  event.extraction?.parser?.name === MANUAL_ENTRY_PARSER.name;

export type ClaimDecision =
  | { ok: true; event: SourceEventRecord; claim: StageClaim }
  | { ok: false; result: Extract<ClaimResult, { status: "notClaimable" }> };

const invalid = (message: string): DomainError => new DomainError("invalidIntent", message);

export function assertWorkerId(workerId: string): void {
  if (workerId.length < 1 || workerId.length > 128) throw invalid("invalid worker id");
}

const DOC_ID = /^[A-Za-z0-9_:.-]{1,128}$/;

/** The same limits as the stored schema, so a bad input fails identically in every adapter. */
export function assertCreateInput(input: SourceEventInput): void {
  const safe = (v: string): boolean => DOC_ID.test(v) && v !== "." && v !== "..";
  if (!safe(input.idempotencyKey)) throw invalid("invalid idempotency key");
  if (!safe(input.sourceHash)) throw invalid("invalid source hash");
}

export function decideClaim(
  event: SourceEventRecord | null,
  stage: PipelineStage,
  workerId: string,
  nowMs: number,
): ClaimDecision {
  assertWorkerId(workerId);
  if (event === null) return { ok: false, result: { status: "notClaimable", reason: "notFound" } };
  if (event.status !== STAGE_INPUT_STATUS[stage]) {
    return { ok: false, result: { status: "notClaimable", reason: "wrongStatus" } };
  }
  // Any held claim blocks, expired or not: only `reopen` clears one, and it bumps stageAttempt,
  // so the attempt bound cannot be bypassed by redelivered triggers taking over a crashed stage.
  if (event.claim !== null) {
    return { ok: false, result: { status: "notClaimable", reason: "liveClaim" } };
  }
  const leaseExpiresAtMs = nowMs + PIPELINE_TIMEOUTS.leaseMs;
  const version = event.version + 1;
  return {
    ok: true,
    event: { ...event, claim: { workerId, stage, leaseExpiresAtMs }, version },
    claim: {
      sourceEventId: event.id,
      stage,
      workerId,
      version,
      stageAttempt: event.stageAttempt,
      leaseExpiresAtMs,
    },
  };
}

/** The claim is current only if the stored version, worker and stage are still the claimed ones. */
export function holdsClaim(event: SourceEventRecord | null, claim: StageClaim): boolean {
  return (
    event !== null &&
    event.version === claim.version &&
    event.claim !== null &&
    event.claim.workerId === claim.workerId &&
    event.claim.stage === claim.stage
  );
}

/** The event without its claim and reasons, which every transition rewrites. */
function withoutClaimAndReasons(e: SourceEventRecord): SourceEventRecord {
  return {
    id: e.id,
    sourceType: e.sourceType,
    sourceHash: e.sourceHash,
    idempotencyKey: e.idempotencyKey,
    status: e.status,
    stageAttempt: e.stageAttempt,
    claim: null,
    parkedStage: e.parkedStage,
    version: e.version,
    receivedAtMs: e.receivedAtMs,
    terminalAtMs: e.terminalAtMs,
    providerResultsPurged: e.providerResultsPurged,
    retainedText: e.retainedText,
    candidate: e.candidate,
    extraction: e.extraction,
    matchedTransactionId: e.matchedTransactionId,
    matchKind: e.matchKind,
    resolvedAccountId: e.resolvedAccountId,
    resolvedDestinationAccountId: e.resolvedDestinationAccountId,
    userConfirmed: e.userConfirmed,
    clarifications: e.clarifications,
    undoneAtMs: e.undoneAtMs,
  };
}

/** A commit into `pending` or `deadLetter` parks the stage, so a later reopen knows where to resume. */
export function applyCommit(
  event: SourceEventRecord,
  commit: StageCommit,
  nowMs: number,
): SourceEventRecord {
  const parks = commit.nextStatus === "pending" || commit.nextStatus === "deadLetter";
  return {
    ...withoutClaimAndReasons(event),
    ...commit.eventPatch,
    status: commit.nextStatus,
    ...(commit.pendingReason !== undefined ? { pendingReason: commit.pendingReason } : {}),
    ...(commit.deadLetterReason !== undefined ? { deadLetterReason: commit.deadLetterReason } : {}),
    // stageAttempt is per stage: kept while parked, reset when the event advances.
    stageAttempt: parks ? event.stageAttempt : 0,
    parkedStage: parks ? (event.claim?.stage ?? null) : null,
    version: event.version + 1,
    terminalAtMs: isTerminal(commit.nextStatus) ? nowMs : null,
  };
}

/** Stage outputs are evidence-side records only; the ledger is written solely by LedgerWriter. */
const OUTPUT_COLLECTIONS: ReadonlySet<string> = new Set([
  "followUps",
  "decisionRecords",
  "conversationMessages",
  "aiUsage",
]);

const isSafeDocId = (id: string): boolean =>
  DOC_ID.test(id) && id !== "." && id !== ".." && !/^__.*__$/.test(id);

/** Outputs are validated here, once, for every adapter. Returns the parsed documents. */
export function validateOutputs(
  outputs: readonly StageOutput[],
  sourceEventId: string,
  stage: PipelineStage,
): { collection: StageOutput["collection"]; docId: string; data: Record<string, unknown> }[] {
  const seen = new Set<string>();
  const prefix = `${sourceEventId}:${stage}:`;
  return outputs.map((o) => {
    if (!OUTPUT_COLLECTIONS.has(o.collection)) {
      throw invalid("a stage output may not target that collection");
    }
    if (!isSafeDocId(o.docId)) throw new DomainError("invalidId", "invalid stage output doc ID");
    if (!o.docId.startsWith(prefix) || o.docId.length === prefix.length) {
      throw invalid("a stage output doc ID must start with its event and stage");
    }
    const id = `${o.collection}/${o.docId}`;
    if (seen.has(id)) throw invalid("duplicate stage output document");
    seen.add(id);
    const data = OWNER_COLLECTIONS[o.collection].parse(o.data) as Record<string, unknown>;
    return { collection: o.collection, docId: o.docId, data };
  });
}

/** Checks a commit's shape before any read: reasons must match the next status. */
export function assertCommitReasons(commit: StageCommit): void {
  if (commit.nextStatus !== "pending" && commit.pendingReason !== undefined) {
    throw new DomainError("invalidIntent", "pendingReason requires status pending");
  }
  if (commit.nextStatus !== "deadLetter" && commit.deadLetterReason !== undefined) {
    throw new DomainError("invalidIntent", "deadLetterReason requires status deadLetter");
  }
  if (commit.nextStatus === "pending" && commit.pendingReason === undefined) {
    throw new DomainError("invalidIntent", "status pending requires a pendingReason");
  }
  if (commit.nextStatus === "deadLetter" && commit.deadLetterReason === undefined) {
    throw new DomainError("invalidIntent", "status deadLetter requires a deadLetterReason");
  }
}

/** Reopen or park is refused while a claim is live: the worker may still commit. */
const hasLiveClaim = (e: SourceEventRecord, nowMs: number): boolean =>
  e.claim !== null && !isLeaseExpired(e.claim.leaseExpiresAtMs, nowMs);

export function decideReopen(
  event: SourceEventRecord | null,
  expectedVersion: number,
  nowMs: number,
): SourceEventRecord | null {
  if (event === null || event.version !== expectedVersion || hasLiveClaim(event, nowMs)) {
    return null;
  }
  if (isTerminal(event.status)) return null;
  const stage: PipelineStage | null = event.claim?.stage ?? event.parkedStage;
  if (stage === null) return null;
  return {
    ...withoutClaimAndReasons(event),
    status: STAGE_INPUT_STATUS[stage],
    stageAttempt: event.stageAttempt + 1,
    parkedStage: null,
    version: event.version + 1,
    terminalAtMs: null,
  };
}

function keepsTransferPairing(event: SourceEventRecord, decision: UserDecision): boolean {
  return (
    event.matchKind === "transferCounterpart" &&
    event.candidate !== null &&
    decision.candidate.amountMinor === event.candidate.amountMinor &&
    decision.candidate.currency === event.candidate.currency &&
    (decision.resolvedAccountId === undefined || decision.resolvedAccountId === event.resolvedAccountId)
  );
}

/** Only a parked-for-the-user event accepts an answer, and the answer never changes its status. */
export function decideUserDecision(
  event: SourceEventRecord | null,
  decision: UserDecision,
): SourceEventRecord | null {
  if (event === null || event.status !== "pending" || event.claim !== null) return null;
  return {
    ...event,
    candidate: decision.candidate,
    userConfirmed: decision.userConfirmed,
    // A possible match the user saw is now judged ("none"). If no match was ever shown, matching
    // reruns with the user's answer (null), so a supplied date or account can't hide a duplicate.
    // A transfer pairing found before the user tapped Record stands, unless they changed the amount
    // or the source it was found on.
    ...(decision.pairAsTransfer === true || keepsTransferPairing(event, decision)
      ? { matchKind: "transferCounterpart" as const, matchedTransactionId: event.matchedTransactionId }
      : { matchKind: event.matchKind === null || event.matchKind === "none" ? null : ("none" as const), matchedTransactionId: null }),
    ...(decision.resolvedAccountId !== undefined
      ? { resolvedAccountId: decision.resolvedAccountId }
      : {}),
    ...(decision.resolvedDestinationAccountId !== undefined
      ? { resolvedDestinationAccountId: decision.resolvedDestinationAccountId }
      : {}),
    version: event.version + 1,
  };
}

/** A parked event ends by the user's decision. Anything running or already ended is refused. */
export function decideFinishParked(
  event: SourceEventRecord | null,
  status: "rejected" | "linkedAsDuplicate" | "cancelled",
  nowMs: number,
): SourceEventRecord | null {
  if (event === null || event.claim !== null) return null;
  if (event.status !== "pending" && event.status !== "deadLetter") return null;
  return {
    ...withoutClaimAndReasons(event),
    status,
    parkedStage: null,
    version: event.version + 1,
    terminalAtMs: nowMs,
  };
}

export function decidePark(
  event: SourceEventRecord | null,
  expectedVersion: number,
  parking: Parking,
  nowMs: number,
): SourceEventRecord | null {
  if (event === null || event.version !== expectedVersion || hasLiveClaim(event, nowMs)) {
    return null;
  }
  const stage: PipelineStage | null = event.claim?.stage ?? null;
  if (stage === null) return null;
  return {
    ...withoutClaimAndReasons(event),
    status: parking.status,
    ...(parking.status === "pending"
      ? { pendingReason: parking.reason }
      : { deadLetterReason: parking.reason }),
    parkedStage: stage,
    version: event.version + 1,
    terminalAtMs: null,
  };
}

/** "Skip" is stored as this answer; the next read uses DeepSeek's reading so far instead of asking it again. */
export const SKIPPED_ANSWER = "(skipped)";
export const MAX_AI_QUESTIONS = 3;

/** Only an event waiting on DeepSeek's latest, unanswered question accepts an answer. */
export function decideAnswer(event: SourceEventRecord | null, answer: string, nowMs: number): SourceEventRecord | null {
  if (event === null || event.status !== "pending" || event.pendingReason !== "aiQuestion" || event.claim !== null) return null;
  const last = event.clarifications.at(-1);
  if (last === undefined || last.answer !== null) return null;
  return {
    ...event,
    clarifications: [...event.clarifications.slice(0, -1), { ...last, answer, answeredAtMs: nowMs }],
    version: event.version + 1,
  };
}

/** The user's "It was money": stored as an answered clarification so DeepSeek reads it with that context (CR-011). */
export const MONEY_CLAIM = { question: "Did this move money?", answer: "Yes, it was money" } as const;

export const hasMoneyClaim = (event: Pick<SourceEventRecord, "clarifications">): boolean =>
  event.clarifications.some((c) => c.question === MONEY_CLAIM.question && c.answer === MONEY_CLAIM.answer);

/** Only an event DeepSeek parked as not money, not yet claimed, can be marked; it then reopens at interpret. */
export function decideMarkAsMoney(event: SourceEventRecord | null, nowMs: number): SourceEventRecord | null {
  if (event === null || event.status !== "pending" || event.pendingReason !== "notMoney" || event.claim !== null) return null;
  if (hasMoneyClaim(event) || event.clarifications.length >= MAX_AI_QUESTIONS) return null;
  return {
    ...event,
    clarifications: [
      ...event.clarifications,
      { question: MONEY_CLAIM.question, options: [], answer: MONEY_CLAIM.answer, askedAtMs: nowMs, answeredAtMs: nowMs },
    ],
    parkedStage: "interpret",
    version: event.version + 1,
  };
}

/**
 * "Not a transfer": the event stops being the other half of `transferId` (now reversed) and keeps
 * pointing at it so a replay can find its partner. A repeat on an already split event is a no-op.
 */
export function decideTransferSplit(
  event: SourceEventRecord | null,
  transferId: string,
): SourceEventRecord | null {
  if (event === null || event.status !== "posted" || event.matchedTransactionId !== transferId) return null;
  if (event.matchKind === "none") return event;
  if (event.matchKind !== "transferCounterpart") return null;
  return { ...event, matchKind: "none", resolvedDestinationAccountId: null, version: event.version + 1 };
}

/** Only a plain spend is undone: its spend and pocket draw are all it posted (CR-011). */
const UNDOABLE_KINDS: ReadonlySet<string> = new Set(["purchase", "unclassifiedDebit"]);

/**
 * Whether "Undo" applies: a plain spend with no fee that the user typed in chat and DeepSeek read,
 * now posted, whether it posted by itself or after the user's tap (CR-011). Bank SMS, cash income
 * added by hand, a withdrawal or other move, a note with a fee and a half of a paired transfer are
 * refused.
 */
export function isUndoableTypedSpend(event: SourceEventRecord): boolean {
  const { candidate } = event;
  return (
    event.status === "posted" &&
    event.sourceType === "chat" &&
    !isManualEntry(event) &&
    event.extraction?.source === "ai" &&
    event.matchKind !== "transferCounterpart" &&
    candidate !== null &&
    UNDOABLE_KINDS.has(candidate.kind) &&
    candidate.feeMinor === undefined
  );
}

/** Marks a typed spend undone once; its postings are reversed first by the caller. It stays `posted`. */
export function decideUndo(event: SourceEventRecord | null, nowMs: number): SourceEventRecord | null {
  if (event === null || event.claim !== null || event.undoneAtMs !== null || !isUndoableTypedSpend(event)) return null;
  return { ...event, undoneAtMs: nowMs, version: event.version + 1 };
}
