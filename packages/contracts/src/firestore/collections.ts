import { z } from "zod";
import { avatarSchema, sectorSchema } from "../sectors";
import { MAX_TIPS, TIP_ADVICE_MAX, tipFactSchema } from "../tips";
import {
  basisPoints,
  currencyCode,
  documentId,
  epochMs,
  minorAmount,
  nonNegativeMinorAmount,
  positiveMinorAmount,
} from "../primitives";

const count = z.number().int().nonnegative();
const text = z.string().min(1).max(2000);
const name = z.string().min(1).max(200);
const ids = z.array(documentId);

const accountKind = z.enum(["bank", "cash", "familyCash", "creditLiability"]);
const ledgerAccountKind = z.enum([
  "bank",
  "cash",
  "familyCash",
  "creditLiability",
  "expense",
  "income",
  "equity",
]);
const stage = z.enum(["normalize", "interpret", "match", "decide", "post"]);
/** A provider call belongs to a pipeline stage, or to tips (no source event behind it). */
const callStage = z.enum(["normalize", "interpret", "match", "decide", "post", "tips"]);

const intentType = z.enum([
  "withdrawal",
  "transfer",
  "purchase",
  "cardPurchase",
  "cardRepayment",
  "income",
  "fee",
  "refund",
  "adjustment",
  "openingBalance",
  "cashCustodyTransfer",
  "historicalImport",
]);

const accounts = z
  .object({
    id: documentId,
    kind: accountKind,
    name,
    currency: currencyCode,
    status: z.enum(["active", "closed"]),
    createdAtMs: epochMs,
  })
  .strict();

const paymentInstruments = z
  .object({
    id: documentId,
    kind: z.enum(["debitCard", "creditCard", "mobileWallet", "bankAccount"]),
    /** A parser provider or `other`; it separates the same ending at two banks. */
    provider: z.string().min(1).max(32),
    /** The last 3 or 4 digits only; empty for a mobile wallet. */
    maskedIdentifier: z.string().regex(/^(\d{3,4})?$/),
    linkedAccountId: documentId,
    status: z.enum(["active", "closed"]),
    createdAtMs: epochMs,
  })
  .strict();

export const candidateSchema = z
  .object({
    kind: z.enum([
      "withdrawal",
      "cardTransaction",
      "cardPurchase",
      "cardRepayment",
      "purchase",
      "income",
      "fee",
      "refund",
      "transfer",
      "unclassifiedCredit",
      "unclassifiedDebit",
    ]),
    amountMinor: positiveMinorAmount,
    feeMinor: positiveMinorAmount.optional(),
    /** A plain code, not the supported list: a foreign amount must survive to the decide stage. */
    currency: z.string().regex(/^[A-Z]{3}$/),
    occurredAtMs: epochMs.nullable(),
    dateOnly: z.boolean().optional(),
    provider: z.string().min(1).max(32).optional(),
    instrumentMask: z
      .string()
      .regex(/^\d{3,6}$/)
      .optional(),
    destinationMask: z
      .string()
      .regex(/^\d{3,6}$/)
      .optional(),
    counterparty: z.string().min(1).max(200).optional(),
    category: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
      .max(64)
      .optional(),
    reference: z.string().min(1).max(64).optional(),
    balanceAfterMinor: minorAmount.optional(),
  })
  .strict();

const extractionSchema = z
  .object({
    source: z.enum(["deterministicParser", "ai"]).nullable(),
    parser: z
      .object({ name: z.string().min(1), version: z.string().min(1) })
      .strict()
      .optional(),
    ai: z
      .object({ model: z.string().min(1), promptVersion: z.string().min(1) })
      .strict()
      .optional(),
    confidenceBp: z.number().int().min(0).max(10000),
    notFinancialReason: z.string().min(1).max(64).optional(),
    parsersConflict: z.boolean().optional(),
    retriedAfterUnknown: z.boolean().optional(),
  })
  .strict();

const sourceEvents = z
  .object({
    id: documentId,
    sourceType: z.enum(["sms", "receipt", "chat", "csvImport"]),
    sourceHash: z.string().min(1).max(128),
    idempotencyKey: documentId,
    status: z.enum([
      "received",
      "normalized",
      "interpreted",
      "matched",
      "decided",
      "posted",
      "linkedAsDuplicate",
      "rejected",
      "cancelled",
      "pending",
      "deadLetter",
    ]),
    pendingReason: z
      .enum(["awaitingClarification", "aiQuotaExhausted", "providerOutcomeUnknown", "aiQuestion", "notMoney"])
      .optional(),
    deadLetterReason: z
      .enum(["attemptsExhausted", "providerResultMissing", "stageFailed", "beforeOpeningBalance"])
      .optional(),
    stageAttempt: count,
    claim: z
      .object({ workerId: z.string().min(1).max(128), stage, leaseExpiresAtMs: epochMs })
      .strict()
      .nullable(),
    parkedStage: stage.nullable(),
    version: count,
    receivedAtMs: epochMs,
    terminalAtMs: epochMs.nullable(),
    providerResultsPurged: z.boolean(),
    /** Evidence with identifiers masked, kept for correction and export. */
    retainedText: z.string().max(10000),
    candidate: candidateSchema.nullable(),
    extraction: extractionSchema.nullable(),
    matchedTransactionId: documentId.nullable(),
    matchKind: z
      .enum(["none", "duplicate", "ambiguous", "finalizesAuthorization", "possibleCounterpart", "transferCounterpart"])
      .nullable(),
    resolvedAccountId: documentId.nullable(),
    resolvedDestinationAccountId: documentId.nullable(),
    /** DeepSeek's questions about this evidence and the user's answers, at most 3 (CR-008). */
    clarifications: z
      .array(
        z
          .object({
            question: z.string().min(1).max(300),
            options: z.array(z.string().min(1).max(40)).max(4),
            answer: z.string().min(1).max(500).nullable(),
            askedAtMs: epochMs,
            answeredAtMs: epochMs.nullable(),
          })
          .strict(),
      )
      .max(3)
      .default([]),
    userConfirmed: z.boolean(),
    /** When the user undid a typed cash spend; its postings are reversed (CR-011). Absent before Undo. */
    undoneAtMs: epochMs.nullable().default(null),
  })
  .strict();

const providerCalls = z
  .object({
    id: documentId,
    sourceEventId: documentId,
    stage: callStage,
    providerId: z.string().min(1).max(64),
    retrySafety: z.enum(["idempotentKey", "localPure", "none"]),
    state: z.enum(["started", "succeeded", "failed", "unknown", "purged"]),
    requestKey: z.string().min(1).max(256),
    attemptCount: count,
    userApprovedRetry: z.boolean(),
    retriedAfterUnknown: z.boolean(),
    /** Whether the latest attempt was a user-approved retry; absent on older documents. */
    lastAttemptApproved: z.boolean().optional(),
    quotaReservationId: documentId.optional(),
    result: z.unknown().optional(),
    updatedAtMs: epochMs,
  })
  .strict();

const transactions = z
  .object({
    id: documentId,
    state: z.enum(["pending", "posted", "rejected", "reversed"]),
    intentType,
    occurredAtMs: epochMs,
    currency: currencyCode,
    sourceEventIds: ids,
    actor: z.string().min(1).max(128),
    reference: z.string().min(1).max(64).optional(),
    category: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
      .max(64)
      .optional(),
    rationale: text.optional(),
    /** The merchant the evidence names, tidied (`normalizeMerchant`). */
    merchant: name.optional(),
    /** `normalizeMerchant` key of `merchant`, so one shop's spellings are found together. */
    merchantKey: z.string().regex(/^[a-z0-9]{1,64}$/).optional(),
    correctionOf: documentId.optional(),
    reversedBy: documentId.optional(),
    /** Adjustments keep cause and authorization; custody transfers keep the holder's name. */
    auditDetails: z
      .object({
        cause: text.optional(),
        authorizedBy: name.optional(),
        holderName: name.optional(),
      })
      .strict()
      .optional(),
    committedAtMs: epochMs,
  })
  .strict();

const ledgerEntries = z
  .object({
    /** `<transactionId>:<seq>` */
    id: documentId,
    transactionId: documentId,
    accountId: documentId,
    accountKind: ledgerAccountKind,
    side: z.enum(["debit", "credit"]),
    amountMinor: positiveMinorAmount,
    currency: currencyCode,
    occurredAtMs: epochMs,
  })
  .strict();

const balances = z
  .object({
    accountId: documentId,
    accountKind: ledgerAccountKind,
    currency: currencyCode,
    /** Signed raw. A liability's displayed amount owed is the negation. */
    debitMinusCreditMinor: minorAmount,
    version: count,
    updatedAtMs: epochMs,
  })
  .strict();

const idempotencyRecords = z
  .object({
    key: z.string().min(1).max(256),
    payloadHash: z.string().min(1).max(128),
    transactionId: documentId.optional(),
    sourceEventId: documentId.optional(),
    createdAtMs: epochMs,
  })
  .strict();

const cutoverMarkers = z
  .object({ accountId: documentId, effectiveAtMs: epochMs, transactionId: documentId })
  .strict();

const decisionBase = {
  id: documentId,
  outcome: z.enum(["autoPost", "needsClarification", "failed"]),
  rule: z.string().min(1).max(128),
  configVersion: z.number().int().positive(),
  aiAutoPostThresholdBp: z.number().int().min(0).max(10001),
  confidenceBp: basisPoints,
  evidenceFields: z.array(z.string().min(1).max(128)),
  retriedAfterUnknown: z.boolean(),
  sourceEventIds: ids,
  createdAtMs: epochMs,
};

const decisionRecords = z.discriminatedUnion("source", [
  z
    .object({
      ...decisionBase,
      source: z.literal("deterministicParser"),
      parser: z
        .object({ name: z.string().min(1).max(128), version: z.string().min(1).max(64) })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...decisionBase,
      source: z.literal("ai"),
      ai: z
        .object({ model: z.string().min(1).max(128), promptVersion: z.string().min(1).max(64) })
        .strict(),
    })
    .strict(),
]);

const cashAllocations = z
  .object({
    id: documentId,
    walletAccountId: documentId,
    purpose: text,
    currency: currencyCode,
    allocatedMinor: positiveMinorAmount,
    remainingMinor: nonNegativeMinorAmount,
    status: z.enum(["active", "exhausted", "closed"]),
    history: z
      .array(
        z
          .object({
            atMs: epochMs,
            kind: z.enum(["allocated", "spent", "released"]),
            amountMinor: positiveMinorAmount,
            transactionId: documentId.optional(),
          })
          .strict(),
      )
      .max(200),
    createdAtMs: epochMs,
    updatedAtMs: epochMs,
  })
  .strict();

const reconciliations = z
  .object({
    id: documentId,
    accountId: documentId,
    kind: z.enum(["statement", "cashCount"]),
    currency: currencyCode,
    asOfMs: epochMs,
    statedBalanceMinor: minorAmount,
    expectedBalanceMinor: minorAmount,
    differenceMinor: minorAmount,
    reviewStatus: z.enum(["open", "reviewed", "adjusted", "dismissed"]),
    adjustmentTransactionIds: ids,
    createdAtMs: epochMs,
    updatedAtMs: epochMs,
  })
  .strict();

const followUps = z
  .object({
    id: documentId,
    trigger: z.enum([
      "withdrawalDestination",
      "unreviewedCashActivity",
      "reconciliationDifference",
    ]),
    targetTransactionId: documentId.optional(),
    targetAccountId: documentId.optional(),
    /** The cash count a `reconciliationDifference` question is about. */
    targetReconciliationId: documentId.optional(),
    question: text,
    dueAtMs: epochMs,
    snoozedUntilMs: epochMs.nullable(),
    state: z.enum(["open", "snoozed", "resolved", "dismissed"]),
    resolution: text.optional(),
    createdAtMs: epochMs,
    resolvedAtMs: epochMs.nullable(),
  })
  .strict();

const conversations = z
  .object({
    id: documentId,
    title: name.optional(),
    createdAtMs: epochMs,
    updatedAtMs: epochMs,
    expiresAtMs: epochMs,
  })
  .strict();

const conversationMessages = z
  .object({
    id: documentId,
    conversationId: documentId,
    role: z.enum(["user", "assistant"]),
    text: z.string().max(20000),
    evidenceSourceEventIds: ids,
    approvedOperationIds: ids,
    createdAtMs: epochMs,
    expiresAtMs: epochMs,
  })
  .strict();

const aiUsage = z
  .object({
    id: documentId,
    providerId: z.string().min(1).max(64),
    model: z.string().min(1).max(128).optional(),
    inputTokens: count.optional(),
    outputTokens: count.optional(),
    estimatedMicroUsd: count,
    actualMicroUsd: count.optional(),
    outcome: z.enum(["success", "definiteFailure", "unknown"]),
    errorCode: z.string().min(1).max(64).optional(),
    userApprovedRetry: z.boolean(),
    sourceEventId: documentId,
    stage: callStage,
    attempt: count,
    createdAtMs: epochMs,
  })
  .strict();

const quotaCounters = z
  .object({
    /** `YYYY-MM` or `YYYY-MM-DD`, UTC. Also the document ID. */
    window: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/),
    reservedMicroUsd: count,
    warnedAtMs: epochMs.nullable(),
    updatedAtMs: epochMs,
  })
  .strict();

const temporaryUploads = z
  .object({
    id: documentId,
    storagePath: z.string().min(1).max(512),
    mimeType: z.string().min(1).max(128),
    sizeBytes: count,
    state: z.enum(["uploaded", "processing", "persisted", "deleted", "deletionFailed", "expired"]),
    sourceEventId: documentId.optional(),
    createdAtMs: epochMs,
    expiresAtMs: epochMs,
    deletionAttempts: count,
    deletionVerifiedAtMs: epochMs.nullable(),
  })
  .strict();

const consents = z
  .object({
    id: documentId,
    kind: z.enum(["aiProcessing", "ocrProcessing", "retentionPolicy"]),
    policyVersion: z.number().int().positive(),
    granted: z.boolean(),
    decidedAtMs: epochMs,
  })
  .strict();

/** The user's sector for a merchant; id is the merchant key. Written only by `/api`. */
const merchantSectors = z
  .object({
    id: z.string().regex(/^[a-z0-9]{1,64}$/),
    merchantName: name,
    sector: sectorSchema,
    updatedAtMs: epochMs,
  })
  .strict();

const deletionJobs = z
  .object({
    id: documentId,
    state: z.enum(["requested", "running", "completed", "failed"]),
    attemptCount: count,
    failureCode: z.string().min(1).max(64).optional(),
    requestedAtMs: epochMs,
    updatedAtMs: epochMs,
    completedAtMs: epochMs.nullable(),
  })
  .strict();

const dhakaDayText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The month's tips, one document `current`. Written only by `/api` (refreshTips). */
const tips = z
  .object({
    id: z.literal("current"),
    /** The Dhaka month the facts describe, `YYYY-MM`. */
    month: z.string().regex(/^\d{4}-\d{2}$/),
    status: z.enum(["ready", "factsOnly", "notEnoughData"]),
    /** With notEnoughData: two weeks of spending since the first, or more spends this month. */
    waitingFor: z.enum(["twoWeeks", "moreSpends"]).optional(),
    facts: z.array(tipFactSchema).max(MAX_TIPS),
    /** Advice by fact id; it holds no numbers, so it stays true while its fact is selected. */
    advice: z.record(z.string().max(64), z.string().min(1).max(TIP_ADVICE_MAX)),
    factsHash: z.string().min(1).max(128).nullable(),
    generatedAtMs: epochMs,
    /** The Dhaka day and facts hash of the last AI call. */
    aiDay: dhakaDayText.nullable(),
    aiFactsHash: z.string().min(1).max(128).nullable(),
    /** When the stored advice was made. */
    adviceAtMs: epochMs.nullable(),
    /** An automatic AI call is running until then: another tab waits rather than calling too. */
    aiCallUntilMs: epochMs.nullable().optional(),
    model: z.string().min(1).max(128).optional(),
    promptVersion: z.string().min(1).max(64).optional(),
    /** "New tips" attempts on `forcedDay`. */
    forcedDay: dhakaDayText.nullable(),
    forcedToday: count,
  })
  .strict();

export const OWNER_COLLECTIONS = {
  accounts,
  paymentInstruments,
  sourceEvents,
  providerCalls,
  transactions,
  ledgerEntries,
  balances,
  idempotencyRecords,
  cutoverMarkers,
  decisionRecords,
  cashAllocations,
  reconciliations,
  followUps,
  conversations,
  conversationMessages,
  aiUsage,
  quotaCounters,
  temporaryUploads,
  consents,
  deletionJobs,
  merchantSectors,
  tips,
} as const;

export type OwnerCollectionName = keyof typeof OWNER_COLLECTIONS;

/** The stored `tips/current` document. */
export type TipsDocument = z.output<typeof tips>;

/** The `users/{uid}` document. */
export const userProfileSchema = z
  .object({
    displayName: name.optional(),
    baseCurrency: currencyCode,
    timezone: z.string().min(1).max(64),
    reportingCycle: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("calendarMonth") }).strict(),
      z
        .object({ kind: z.literal("salaryCycle"), startDay: z.number().int().min(1).max(28) })
        .strict(),
    ]),
    notifications: z
      .object({
        digestLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        frequency: z.enum(["daily", "weekly", "off"]),
        minThresholdMinor: nonNegativeMinorAmount,
        quietHours: z
          .object({
            startLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
            endLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
          })
          .strict()
          .optional(),
      })
      .strict(),
    retentionPolicyVersion: z.number().int().positive(),
    createdAtMs: epochMs,
    avatar: avatarSchema.optional(),
    /** When the user first saved their profile; absent means they haven't seen the profile page yet. */
    profileCompletedAtMs: epochMs.optional(),
    /** The user's latest visit, for the welcome-back overview. */
    lastSeenAtMs: epochMs.optional(),
  })
  .strict();

/** Top-level, server-only. Outside `users/`, so it survives account deletion. */
export const deletionLogEntrySchema = z
  .object({ ownerIdHash: z.string().min(1).max(128), deletedAtMs: epochMs })
  .strict();
