import type {
  AIProvider,
  AiContext,
  AiInterpretation,
  ProviderOutcome,
  TipsInput,
} from "@moneytrace/application";
import type { TipsReply } from "@moneytrace/contracts";

/** The fake's advice for every fact: gentle, no numbers, true of anything. */
export const FAKE_TIP_ADVICE = "A small, steady change here adds up over the month.";

const CASH_NOTE = /\b(?:paid|spent)\s+(\d+)\b/i;
const GREETING = /^\s*(?:hello|hi|hey)\b/i;
const WALLET = /\bby\s+(bkash|nagad|rocket|upay)\b/i;

/**
 * For local emulators only; startup refuses it anywhere else. It reads simple cash notes so
 * end-to-end tests run with no network and no key. Its confidence stays below any auto-post level;
 * a note naming no wallet still posts itself as a typed cash spend (CR-011), and "by bKash" waits.
 */
export class FakeAIProvider implements AIProvider {
  readonly id = "fake";
  readonly model = "fake";
  readonly promptVersion = "fake-v1";
  readonly tipsPromptVersion = "fake-tips-v1";
  readonly retrySafety = "none" as const;

  interpretEvidence(input: {
    text: string;
    context: AiContext;
  }): Promise<ProviderOutcome<AiInterpretation>> {
    if (GREETING.test(input.text)) return Promise.resolve({ kind: "success", value: { kind: "notFinancial", reason: "greeting" } });
    const m = input.text.match(CASH_NOTE);
    if (m === null) return Promise.resolve({ kind: "success", value: { kind: "unusable" } });
    const wallet = input.text.match(WALLET)?.[1]?.toLowerCase();
    return Promise.resolve({
      kind: "success",
      value: {
        kind: "transaction",
        confidenceBp: 5000,
        candidate: {
          kind: "purchase",
          amountMinor: Number(m[1]) * 100,
          currency: "BDT",
          occurredAtMs: input.context.nowMs,
          // A cash note: the money left the user's Cash (CR-008), unless it names a wallet.
          provider: wallet ?? "cash",
        },
      },
    });
  }

  writeTips(input: TipsInput): Promise<ProviderOutcome<TipsReply>> {
    return Promise.resolve({ kind: "success", value: { tips: input.facts.map((f) => ({ factId: f.id, advice: FAKE_TIP_ADVICE })) } });
  }
}
