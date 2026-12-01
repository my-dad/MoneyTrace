import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OWNER_COLLECTIONS } from "@moneytrace/contracts";
import { describe, expect, it } from "vitest";

const SQL = readFileSync(
  fileURLToPath(new URL("../../../../supabase/migrations/20261201000000_not_money_cleanup.sql", import.meta.url)),
  "utf8",
);

const AI = { source: "ai", ai: { model: "deepseek-chat", promptVersion: "interpret-v2" }, confidenceBp: 0 };

/** A message the AI called "not money" before CR-011: parked waiting for the user at the decide stage. */
const oldNotMoney = (id: string) => ({
  id,
  sourceType: "chat",
  sourceHash: `h-${id}`,
  idempotencyKey: `k-${id}`,
  status: "pending",
  pendingReason: "awaitingClarification",
  stageAttempt: 1,
  claim: null,
  parkedStage: "decide",
  version: 4,
  receivedAtMs: 1,
  terminalAtMs: null,
  providerResultsPurged: false,
  retainedText: "hello",
  candidate: null,
  extraction: { ...AI, notFinancialReason: "greeting" },
  matchedTransactionId: null,
  matchKind: null,
  resolvedAccountId: null,
  resolvedDestinationAccountId: null,
  userConfirmed: false,
  clarifications: [],
});

const question = { question: "Which?", options: [], answer: "Cash", askedAtMs: 1, answeredAtMs: 2 };

describe("one-off cleanup: old 'not money' messages stop waiting (CR-011)", () => {
  it("moves only AI not-money messages left waiting to notMoney, and leaves everything else alone", async () => {
    const { pgliteStore } = await import("../../test/support/pglite");
    const { store, client } = await pgliteStore();
    const path = (id: string) => `users/alice/sourceEvents/${id}`;
    const docs: Record<string, Record<string, unknown>> = {
      old: oldNotMoney("old"),
      oneQuestion: { ...oldNotMoney("oneQuestion"), clarifications: [question] },
      atLimit: { ...oldNotMoney("atLimit"), clarifications: [question, question, question] },
      parserReading: { ...oldNotMoney("parserReading"), extraction: { source: "deterministicParser", parser: { name: "p", version: "1" }, confidenceBp: 0, notFinancialReason: "promotional" } },
      hasReading: { ...oldNotMoney("hasReading"), extraction: AI, candidate: { kind: "purchase", amountMinor: 50_000, currency: "BDT", occurredAtMs: 1 } },
      otherReason: { ...oldNotMoney("otherReason"), pendingReason: "aiQuotaExhausted" },
      claimed: { ...oldNotMoney("claimed"), claim: { stage: "decide", workerId: "w", claimedAtMs: 1, leaseExpiresAtMs: 2, version: 4 } },
      rejected: { ...oldNotMoney("rejected"), status: "rejected", pendingReason: undefined, parkedStage: null, terminalAtMs: 3 },
    };
    for (const [id, data] of Object.entries(docs)) {
      await store.doc(path(id)).set(JSON.parse(JSON.stringify(data)) as Record<string, unknown>);
    }

    await client.query(SQL, []);

    const read = async (id: string) => (await store.doc(path(id)).get()).data() as Record<string, unknown>;
    for (const id of ["old", "oneQuestion"]) {
      const after = await read(id);
      expect(after, id).toMatchObject({ status: "pending", pendingReason: "notMoney", parkedStage: "interpret", version: 5 });
      expect(after.extraction, id).toMatchObject({ notFinancialReason: "greeting" });
      expect(OWNER_COLLECTIONS.sourceEvents.safeParse(after).success, id).toBe(true);
    }
    for (const id of ["atLimit", "parserReading", "hasReading", "otherReason", "claimed", "rejected"]) {
      expect(await read(id), id).toEqual(JSON.parse(JSON.stringify(docs[id])));
    }
  });

  it("is safe to run twice", async () => {
    const { pgliteStore } = await import("../../test/support/pglite");
    const { store, client } = await pgliteStore();
    await store.doc("users/alice/sourceEvents/old").set(oldNotMoney("old"));
    await client.query(SQL, []);
    await client.query(SQL, []);
    expect((await store.doc("users/alice/sourceEvents/old").get()).data()).toMatchObject({ pendingReason: "notMoney", version: 5 });
  });
});
