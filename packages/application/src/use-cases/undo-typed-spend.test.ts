import { DEFAULT_CONFIDENCE_CONFIG } from "@moneytrace/contracts";
import { Money, asAccountId, asIdempotencyKey, asOwnerId, asSourceEventId, asTransactionId, type SourceEventId } from "@moneytrace/domain";
import { beforeEach, describe, expect, it } from "vitest";
import corpus from "../../../../fixtures/sms/corpus.json";
import { AIGateway, DEFAULT_AI_ESTIMATE_MICRO_USD } from "../pipeline/ai-gateway";
import { AdvanceSourceEvent } from "../pipeline/advance-source-event";
import { LedgerCandidateReader } from "../pipeline/candidate-reader";
import { decideUndo } from "../source-event-guards";
import { createProviderWorld } from "../testing/fake-provider";
import { TestHasher } from "../testing/fakes";
import { InMemoryAccountRepository, InMemoryLedger } from "../testing/in-memory-ledger";
import { InMemoryMerchantSectors } from "../testing/in-memory-merchant-sectors";
import { InMemoryPaymentInstruments } from "../testing/in-memory-payment-instruments";
import { ScriptedAiProvider } from "../testing/scripted-ai-provider";
import { SYSTEM_CASH_ACCOUNT_ID } from "./bootstrap-user";
import { ConfirmCandidate } from "./confirm-candidate";
import { IntakeEvidence } from "./intake-evidence";
import { PostTransaction } from "./post-transaction";
import { RecordCashIncome } from "./record-cash-income";
import { RecordOpeningBalance } from "./record-opening-balance";
import { ReverseAndReplace } from "./reverse-and-replace";
import { SplitTransfer } from "./split-transfer";
import { TagMerchant } from "./tag-merchant";
import { UndoTypedSpend } from "./undo-typed-spend";

const alice = asOwnerId("alice");
const bob = asOwnerId("bob");
const NOW = Date.parse("2026-04-01T06:00:00Z");
const POCKET = SYSTEM_CASH_ACCOUNT_ID;
const EXPENSE = "nominal:expense:uncategorized:BDT";
const code = (c: string): Error => expect.objectContaining({ code: c }) as Error;
const smsOf = (needle: string): string => {
  const e = corpus.find((c) => c.text.includes(needle));
  if (e === undefined) throw new Error(needle);
  return e.text;
};
const WITHDRAWAL_SMS = smsOf("EXAMPLE ATM DHAKA");
const CARD_PURCHASE_SMS = smsOf("EXAMPLE PHARMA");
/** A bKash deposit 10 minutes after a typed spend of the same amount: our own transfer (CR-008). */
const BKASH_DEPOSIT = smsOf("received deposit from iBanking").replace("21/03/2026 16:20", "01/04/2026 12:10");

let w: ReturnType<typeof createProviderWorld>;
let ledger: InMemoryLedger;
let accounts: InMemoryAccountRepository;
let ai: ScriptedAiProvider;
let intake: IntakeEvidence;
let advance: AdvanceSourceEvent;
let undo: UndoTypedSpend;
let tagMerchant: TagMerchant;
let keys = 0;

const balance = (account: string) => ledger.getBalance(alice, asAccountId(account));
const allEntries = () => ledger.listEntriesInRange(alice, 0, Number.MAX_SAFE_INTEGER);
const tx = (id: string) => ledger.getTransaction(alice, asTransactionId(id));
const undoOf = (id: SourceEventId, owner = alice) => undo.execute({ ownerId: owner, sourceEventId: id });

async function settle(id: SourceEventId) {
  for (let i = 0; i < 12; i++) {
    const before = await w.sourceEvents.get(alice, id);
    const r = await advance.execute({ ownerId: alice, sourceEventId: id, workerId: "w" });
    const after = await w.sourceEvents.get(alice, id);
    if (r.status === "nothingToDo" || r.status === "leftForRecovery" || before?.version === after?.version) return after;
  }
  throw new Error("pipeline did not settle");
}

async function run(text: string) {
  keys += 1;
  const { sourceEventId } = await intake.execute({ ownerId: alice, idempotencyKey: `key-${String(keys)}`, text });
  const id = asSourceEventId(sourceEventId);
  return { id, event: await settle(id) };
}

/** A cash note typed in chat and read by DeepSeek, which posts itself (CR-011). */
async function typedSpend(minor: number, provider?: string, counterparty?: string) {
  ai.scriptValue({
    kind: "transaction",
    confidenceBp: 9000,
    candidate: {
      kind: "purchase",
      amountMinor: minor,
      currency: "BDT",
      occurredAtMs: null,
      ...(provider === undefined ? {} : { provider }),
      ...(counterparty === undefined ? {} : { counterparty }),
    },
  });
  return run(`spent ${String(minor)} on tea, note ${String(keys)}`);
}

beforeEach(async () => {
  w = createProviderWorld();
  w.clock.advance(NOW - w.clock.nowMs());
  ledger = new InMemoryLedger();
  accounts = new InMemoryAccountRepository();
  const instruments = new InMemoryPaymentInstruments();
  ai = new ScriptedAiProvider();
  const { clock, sourceEvents, logger } = w;
  const hasher = new TestHasher();
  const merchantSectors = new InMemoryMerchantSectors();
  intake = new IntakeEvidence({ sourceEvents, hasher, ids: w.ids, clock, logger });
  advance = new AdvanceSourceEvent({
    sourceEvents,
    clock,
    logger,
    accounts,
    instruments,
    candidates: new LedgerCandidateReader(ledger),
    gateway: new AIGateway(w.executor(), ai, DEFAULT_AI_ESTIMATE_MICRO_USD),
    post: new PostTransaction({ writer: ledger, accounts, hasher, clock }),
    correct: new ReverseAndReplace({ writer: ledger, reader: ledger, accounts, hasher, clock }),
    ledger,
    profiles: { get: () => Promise.resolve(null) },
    confidence: DEFAULT_CONFIDENCE_CONFIG,
    merchantSectors,
  });
  tagMerchant = new TagMerchant({ merchantSectors, reader: ledger, writer: ledger, accounts, hasher, clock });
  undo = new UndoTypedSpend({ sourceEvents, reader: ledger, writer: ledger, accounts, hasher, clock });
  for (const [id, kind, name] of [
    [POCKET, "cash", "Cash · place not set"],
    ["cash-main", "cash", "Cash"],
    ["bank", "bank", "bank"],
    ["card", "creditLiability", "card"],
  ] as const) {
    await accounts.ensure(alice, { id: asAccountId(id), kind, name, currency: "BDT", status: "active", createdAtMs: 1 });
  }
  await instruments.create(alice, { id: "i-bank", kind: "bankAccount", provider: "brac", maskedIdentifier: "8888", linkedAccountId: asAccountId("bank"), status: "active", createdAtMs: 1 });
  await instruments.create(alice, { id: "i-card", kind: "creditCard", provider: "brac", maskedIdentifier: "9999", linkedAccountId: asAccountId("card"), status: "active", createdAtMs: 1 });
  await new RecordOpeningBalance({ writer: ledger, reader: ledger, accounts, hasher, clock }).execute({
    ownerId: alice,
    accountId: asAccountId("bank"),
    amount: Money.ofMinor(10_000_000, "BDT"),
    effectiveAtMs: Date.parse("2026-01-01T00:00:00Z"),
    actor: "user",
  });
});

describe("Undo a typed cash spend (CR-011)", () => {
  it("reverses the spend and the pocket draw it made, with the user's reason, and marks the message", async () => {
    await run(WITHDRAWAL_SMS);
    const { id, event } = await typedSpend(50_000);
    expect(event?.status).toBe("posted");
    expect(await balance(POCKET)).toBe(350_000);

    w.clock.advance(1_000);
    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance("cash-main")).toBe(0);
    for (const t of [`txn-${id}`, `txn-${id}-pocket`]) {
      expect(await tx(t)).toMatchObject({ state: "reversed" });
      expect(await tx(`${t}:rev`)).toMatchObject({ state: "posted", rationale: "Undone by the user", actor: "alice", correctionOf: t });
    }
    expect(await w.sourceEvents.get(alice, id)).toMatchObject({ status: "posted", undoneAtMs: NOW + 1_000 });
  });

  it("a second undo returns alreadyUndone and reverses nothing more", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000);
    await undoOf(id);
    const written = (await allEntries()).length;
    expect(await undoOf(id)).toEqual({ status: "alreadyUndone" });
    expect((await allEntries()).length).toBe(written);
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance(EXPENSE)).toBe(0);
  });

  it("an undo interrupted before the message is marked undone finishes on retry without reversing anything twice", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000);
    const original = w.sourceEvents.markUndone.bind(w.sourceEvents);
    w.sourceEvents.markUndone = () => Promise.reject(new Error("crash"));
    await expect(undoOf(id)).rejects.toThrow("crash");
    w.sourceEvents.markUndone = original;
    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance("cash-main")).toBe(0);
    expect(await tx(`txn-${id}-pocket:rev:rev`)).toBeNull();
  });

  it("a crash after only the pocket reversal: the retry reverses the spend, not the pocket again", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000);
    const commit = ledger.commitCorrection.bind(ledger);
    ledger.commitCorrection = (owner, c) =>
      c.originalTransactionId === `txn-${id}` ? Promise.reject(new Error("crash")) : commit(owner, c);
    await expect(undoOf(id)).rejects.toThrow("crash");
    expect(await tx(`txn-${id}-pocket`)).toMatchObject({ state: "reversed" });
    ledger.commitCorrection = commit;
    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance("cash-main")).toBe(0);
  });

  it("with an empty pocket the spend takes cash in hand below zero, and undo brings it back to 0", async () => {
    const { id, event } = await typedSpend(50_000);
    expect(event?.status).toBe("posted");
    expect(await tx(`txn-${id}-pocket`)).toBeNull();
    expect(await balance("cash-main")).toBe(-50_000);
    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await balance("cash-main")).toBe(0);
    expect(await balance(EXPENSE)).toBe(0);
  });

  const sortTeaStall = () => tagMerchant.execute({ ownerId: alice, merchantKey: "teastall", merchantName: "Tea Stall", sector: "food" });

  it("a spend re-sorted by a merchant tag is undone in its sorted version", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000, undefined, "Tea Stall");
    expect(await tx(`txn-${id}`)).toMatchObject({ merchantKey: "teastall" });
    expect(await sortTeaStall()).toMatchObject({ resorted: 1 });
    expect(await balance("nominal:expense:food:BDT")).toBe(50_000);

    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await tx(`txn-${id}:repl`)).toMatchObject({ state: "reversed" });
    expect(await tx(`txn-${id}:repl:rev`)).toMatchObject({ rationale: "Undone by the user", actor: "alice" });
    expect(await balance("nominal:expense:food:BDT")).toBe(0);
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance("cash-main")).toBe(0);
    expect((await w.sourceEvents.get(alice, id))?.undoneAtMs).not.toBeNull();
    expect(await undoOf(id)).toEqual({ status: "alreadyUndone" });
  });

  it("a merchant re-sort landing mid-undo fails that attempt, and the retry finishes cleanly", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000, undefined, "Tea Stall");
    const commit = ledger.commitCorrection.bind(ledger);
    ledger.commitCorrection = async (owner, c) => {
      if (c.originalTransactionId === `txn-${id}` && c.idempotencyKey.startsWith("undo-")) {
        // The re-sort commits after the undo read the spend as posted, before its reversal lands.
        ledger.commitCorrection = commit;
        await sortTeaStall();
      }
      return commit(owner, c);
    };
    await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
    expect(await tx(`txn-${id}-pocket`)).toMatchObject({ state: "reversed" });
    expect((await w.sourceEvents.get(alice, id))?.undoneAtMs).toBeNull();

    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await tx(`txn-${id}-pocket:rev:rev`)).toBeNull();
    expect(await tx(`txn-${id}:repl`)).toMatchObject({ state: "reversed" });
    expect(await balance("nominal:expense:food:BDT")).toBe(0);
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance("cash-main")).toBe(0);
  });

  it("a spend the user already removed counts nothing: undo returns the pocket draw and marks the message", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000);
    await new ReverseAndReplace({ writer: ledger, reader: ledger, accounts, hasher: new TestHasher(), clock: w.clock }).execute({
      ownerId: alice,
      idempotencyKey: asIdempotencyKey("user-fix"),
      originalTransactionId: asTransactionId(`txn-${id}`),
      replacement: null,
      actor: "alice",
      rationale: "wrong",
    });
    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance(POCKET)).toBe(400_000);
    expect(await balance("cash-main")).toBe(0);
  });

  it("a user correction that only borrows Undo's wording is followed to its replacement and undone there", async () => {
    await run(WITHDRAWAL_SMS);
    const { id } = await typedSpend(50_000);
    await new ReverseAndReplace({ writer: ledger, reader: ledger, accounts, hasher: new TestHasher(), clock: w.clock }).execute({
      ownerId: alice,
      idempotencyKey: asIdempotencyKey("user-edit"),
      originalTransactionId: asTransactionId(`txn-${id}`),
      replacement: {
        type: "purchase",
        funding: { id: asAccountId("cash-main"), kind: "cash", currency: "BDT" },
        category: "uncategorized",
        amount: Money.ofMinor(40_000, "BDT"),
      },
      actor: "alice",
      rationale: "Undone by the user",
    });
    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await tx(`txn-${id}:repl`)).toMatchObject({ state: "reversed" });
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance("cash-main")).toBe(0);
  });

  it("after \"Not a transfer\" on the credit SMS, the typed spend can be undone again", async () => {
    const { id } = await typedSpend(170_000);
    const credit = await run(BKASH_DEPOSIT);
    expect(credit.event?.matchKind).toBe("transferCounterpart");
    await new SplitTransfer({ sourceEvents: w.sourceEvents, reader: ledger, writer: ledger, accounts, hasher: new TestHasher(), clock: w.clock, merchantSectors: new InMemoryMerchantSectors() }).execute({ ownerId: alice, sourceEventId: credit.id });
    expect(await tx(`txn-${id}:repl:repl`)).toMatchObject({ state: "posted", intentType: "purchase" });

    expect(await undoOf(id)).toEqual({ status: "undone" });
    expect(await tx(`txn-${id}:repl:repl`)).toMatchObject({ state: "reversed" });
    expect(await balance(EXPENSE)).toBe(0);
    expect(await balance("cash-main")).toBe(0);
    expect(await tx(`txn-${credit.id}`)).toMatchObject({ state: "posted" });
  });

  describe("refused", () => {
    it("a bank SMS", async () => {
      const { id, event } = await run(CARD_PURCHASE_SMS);
      expect(event?.status).toBe("posted");
      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
      expect(await tx(`txn-${id}`)).toMatchObject({ state: "posted" });
    });

    it("a message still waiting", async () => {
      const { id, event } = await typedSpend(50_000, "bkash");
      expect(event?.status).toBe("pending");
      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
    });

    it("cash income added by hand", async () => {
      const income = new RecordCashIncome({ sourceEvents: w.sourceEvents, hasher: new TestHasher(), ids: w.ids, clock: w.clock });
      const { sourceEventId } = await income.execute({ ownerId: alice, idempotencyKey: "rent-1", amountMinor: 100_000, from: "rent", occurredOn: "2026-04-01" });
      const id = asSourceEventId(sourceEventId);
      const settled = await settle(id);
      expect(settled).toMatchObject({ status: "posted" });
      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
      expect(await balance("cash-main")).toBe(100_000);
    });

    it("a message paired into a transfer", async () => {
      const { id } = await typedSpend(50_000);
      const get = w.sourceEvents.get.bind(w.sourceEvents);
      w.sourceEvents.get = async (owner, eventId) => {
        const e = await get(owner, eventId);
        return e === null ? null : { ...e, matchKind: "transferCounterpart" };
      };
      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
      w.sourceEvents.get = get;
      expect(await tx(`txn-${id}`)).toMatchObject({ state: "posted" });
    });

    it("a typed spend a credit SMS then paired into a transfer: the transfer is left alone", async () => {
      await run(WITHDRAWAL_SMS);
      const { id, event } = await typedSpend(170_000);
      expect(event?.status).toBe("posted");
      expect(await tx(`txn-${id}-pocket`)).toMatchObject({ state: "posted" });
      const credit = await run(BKASH_DEPOSIT);
      expect(credit.event).toMatchObject({ status: "posted", matchKind: "transferCounterpart", matchedTransactionId: `txn-${id}:repl` });
      expect(await tx(`txn-${id}:repl`)).toMatchObject({ state: "posted", intentType: "transfer" });
      const written = (await allEntries()).length;

      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
      expect(await tx(`txn-${id}:repl`)).toMatchObject({ state: "posted", intentType: "transfer" });
      expect(await tx(`txn-${id}-pocket`)).toMatchObject({ state: "posted" });
      expect((await allEntries()).length).toBe(written);
      expect((await w.sourceEvents.get(alice, id))?.undoneAtMs).toBeNull();
    });

    it("a chat note with a fee, recorded after a tap", async () => {
      ai.scriptValue({ kind: "transaction", confidenceBp: 9000, candidate: { kind: "purchase", amountMinor: 50_000, feeMinor: 1_000, currency: "BDT", occurredAtMs: NOW, provider: "bkash" } });
      const { id } = await run("paid 500 by bKash, 10 charge");
      await new ConfirmCandidate({ sourceEvents: w.sourceEvents, accounts, clock: w.clock }).execute({ ownerId: alice, sourceEventId: id, decision: "confirm" });
      const settled = await settle(id);
      expect(settled).toMatchObject({ status: "posted" });
      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
      expect(await tx(`txn-${id}`)).toMatchObject({ state: "posted" });
      expect(await tx(`txn-${id}-fee`)).toMatchObject({ state: "posted" });
    });

    it("a typed withdrawal, once posted", async () => {
      const { id } = await typedSpend(50_000);
      const get = w.sourceEvents.get.bind(w.sourceEvents);
      w.sourceEvents.get = async (owner, eventId) => {
        const e = await get(owner, eventId);
        return e?.candidate == null ? e : { ...e, candidate: { ...e.candidate, kind: "withdrawal" } };
      };
      await expect(undoOf(id)).rejects.toThrow(code("invalidTransition"));
      w.sourceEvents.get = get;
      expect(await tx(`txn-${id}`)).toMatchObject({ state: "posted" });
    });

    it("another owner's message reads as not found", async () => {
      const { id } = await typedSpend(50_000);
      await expect(undoOf(id, bob)).rejects.toThrow(code("resourceNotFound"));
      await expect(undoOf(asSourceEventId("nope"))).rejects.toThrow(code("resourceNotFound"));
      expect(await tx(`txn-${id}`)).toMatchObject({ state: "posted" });
    });
  });
});

describe("decideUndo", () => {
  it("marks a posted typed spend once, and refuses a paired transfer", async () => {
    const { id } = await typedSpend(50_000);
    const event = await w.sourceEvents.get(alice, id);
    if (event === null) throw new Error("no event");
    const marked = decideUndo(event, NOW + 5);
    expect(marked).toMatchObject({ undoneAtMs: NOW + 5, status: "posted", version: event.version + 1 });
    expect(marked === null ? "none" : decideUndo(marked, NOW + 6)).toBeNull();
    expect(decideUndo({ ...event, matchKind: "transferCounterpart" }, NOW)).toBeNull();
    const candidate = event.candidate;
    if (candidate === null) throw new Error("no candidate");
    expect(decideUndo({ ...event, candidate: { ...candidate, kind: "unclassifiedDebit" } }, NOW)).not.toBeNull();
    expect(decideUndo({ ...event, candidate: { ...candidate, feeMinor: 1_000 } }, NOW)).toBeNull();
    for (const kind of ["withdrawal", "income", "transfer", "cardRepayment"] as const) {
      expect(decideUndo({ ...event, candidate: { ...candidate, kind } }, NOW)).toBeNull();
    }
    expect(decideUndo(null, NOW)).toBeNull();
  });
});
