import { bootstrapUser } from "./bootstrap-user";
import { recordAdjustment, recordReconciliation, splitTransfer, undoTypedSpend } from "./cash-commands";
import { createAccount } from "./create-account";
import { createPaymentInstrument } from "./create-payment-instrument";
import { requestAccountDeletion } from "./delete-account";
import { correctTransaction, recordCustodyTransfer, resolveFollowUp, snoozeFollowUp, updateSettings } from "./follow-up-commands";
import { recordOpeningBalance } from "./record-opening-balance";
import { answerQuestion, cancelSourceEvent, confirmCandidate, markAsMoney, retrySourceEvent, submitEvidence } from "./source-event-commands";
import { editManualIncome, recordCashIncome, recordVisit, tagMerchant, updateProfile } from "./spending-commands";
import { refreshTips } from "./tips-commands";

/** Every command a client can call, by its contract name. `/api` serves this map. */
export const COMMAND_HANDLERS = {
  bootstrapUser,
  createAccount,
  createPaymentInstrument,
  recordOpeningBalance,
  resolveFollowUp,
  snoozeFollowUp,
  recordCustodyTransfer,
  correctTransaction,
  updateSettings,
  submitEvidence,
  confirmCandidate,
  retrySourceEvent,
  answerQuestion,
  markAsMoney,
  cancelSourceEvent,
  recordReconciliation,
  recordAdjustment,
  splitTransfer,
  undoTypedSpend,
  tagMerchant,
  recordCashIncome,
  editManualIncome,
  updateProfile,
  recordVisit,
  refreshTips,
  requestAccountDeletion,
} as const;

export type CommandName = keyof typeof COMMAND_HANDLERS;
