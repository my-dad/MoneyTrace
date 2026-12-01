import { describe, expect, it } from "vitest";
import { FIXTURE_ACCOUNTS, FIXTURE_SOURCE_EVENTS } from "../../shared/fixtures/household";
import type { SourceEventRow } from "../../shared/read-model-gateway";
import { toRecentItems } from "./recent-items";

const base = FIXTURE_SOURCE_EVENTS.find((e) => e.id === "se-atm") as SourceEventRow;
const withStatus = (id: string, patch: Partial<SourceEventRow>, receivedAtMs: number): SourceEventRow => ({ ...base, id, receivedAtMs, ...patch });

describe("toRecentItems", () => {
  it("maps each event status to its label", () => {
    const events = [
      withStatus("a", { status: "posted" }, 9),
      withStatus("b", { status: "pending", pendingReason: "awaitingClarification" }, 8),
      withStatus("c", { status: "pending", pendingReason: "aiQuotaExhausted" }, 7),
      withStatus("d", { status: "received" }, 6),
      withStatus("e", { status: "deadLetter", deadLetterReason: "stageFailed" }, 5),
      withStatus("f", { status: "rejected" }, 4),
      withStatus("g", { status: "cancelled" }, 3),
      withStatus("h", { status: "linkedAsDuplicate" }, 2),
    ].map((e) => ({ ...e, candidate: null }));
    expect(toRecentItems(events, FIXTURE_ACCOUNTS, 10).map((i) => [i.id, i.status, i.statusLabel])).toEqual([
      ["a", "recorded", "Recorded"],
      ["b", "waiting", "Waiting for your answer"],
      ["c", "inProgress", "In progress"],
      ["d", "inProgress", "In progress"],
      ["e", "failed", "Couldn't read"],
    ]);
  });

  it("lists only money that moved or is waiting: not-money, not-counted and undone messages leave (CR-011)", () => {
    const events = [
      withStatus("posted", { status: "posted" }, 10),
      withStatus("undone", { status: "posted", undoneAtMs: 11 }, 9),
      withStatus("notMoney", { status: "pending", pendingReason: "notMoney", candidate: null }, 8),
      withStatus("waiting", { status: "pending", pendingReason: "awaitingClarification" }, 7),
      withStatus("rejected", { status: "rejected" }, 6),
      withStatus("cancelled", { status: "cancelled" }, 5),
      withStatus("duplicate", { status: "linkedAsDuplicate" }, 4),
      withStatus("reading", { status: "received" }, 3),
      withStatus("failed", { status: "deadLetter", deadLetterReason: "stageFailed" }, 2),
    ];
    expect(toRecentItems(events, FIXTURE_ACCOUNTS, 10).map((i) => i.id)).toEqual(["posted", "waiting", "reading", "failed"]);
    // The limit counts only what is listed.
    expect(toRecentItems(events, FIXTURE_ACCOUNTS, 2).map((i) => i.id)).toEqual(["posted", "waiting"]);
  });

  it("says Recorded only for posted events", () => {
    const items = toRecentItems(FIXTURE_SOURCE_EVENTS, FIXTURE_ACCOUNTS, 50);
    const posted = new Set(FIXTURE_SOURCE_EVENTS.filter((e) => e.status === "posted").map((e) => e.id));
    expect(items.filter((i) => i.statusLabel === "Recorded").every((i) => posted.has(i.id))).toBe(true);
    expect(items.some((i) => i.statusLabel === "Recorded")).toBe(true);
  });

  it("keeps at most limit items, newest first", () => {
    const items = toRecentItems(FIXTURE_SOURCE_EVENTS, FIXTURE_ACCOUNTS, 3);
    expect(items).toHaveLength(3);
    const times = items.map((i) => i.atMs);
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it("a withdrawal reads as a move from bank to cash, not spending", () => {
    const atm = toRecentItems([base], FIXTURE_ACCOUNTS, 1)[0];
    expect(atm?.title).toBe("Bank → Cash");
    expect(atm?.detail).toMatch(/ATM withdrawal · \w{3} 5 Nov/);
  });

  it("names the source once, as its chip, not again in the line under the title", () => {
    const items = toRecentItems(FIXTURE_SOURCE_EVENTS, FIXTURE_ACCOUNTS, 10).filter((i) => i.chips.length === 1);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item.detail).not.toContain(item.chips[0] ?? "");
  });

  it("lists by when the message was sent, so an old SMS pasted now still shows", () => {
    const fresh = withStatus("fresh", { status: "received", candidate: { ...(base.candidate as NonNullable<SourceEventRow["candidate"]>), occurredAtMs: Date.parse("2026-03-29T19:45:00+06:00") } }, Date.parse("2026-11-12T10:00:00+06:00"));
    const items = toRecentItems([...FIXTURE_SOURCE_EVENTS, fresh], FIXTURE_ACCOUNTS, 3);
    expect(items[0]?.id).toBe("fresh");
    expect(items[0]?.detail).toMatch(/29 Mar/);
  });

  it("shows the source as a chip, and a paired transfer as Transfer with both sources (CR-008)", () => {
    const items = toRecentItems(FIXTURE_SOURCE_EVENTS, FIXTURE_ACCOUNTS, 50);
    expect(items.find((i) => i.id === "se-salary")?.chips).toEqual(["DBBL Savings"]);
    expect(items.find((i) => i.id === "se-transfer-bkash")?.chips).toEqual(["Transfer", "DBBL Savings", "bKash"]);
    expect(items.find((i) => i.id === "se-transfer-bkash")?.title).toBe("Transfer");
  });

  it("a message waiting on DeepSeek's question waits for your answer (CR-008)", () => {
    const [item] = toRecentItems([withStatus("q", { status: "pending", pendingReason: "aiQuestion", candidate: null }, 1)], FIXTURE_ACCOUNTS, 10);
    expect(item?.statusLabel).toBe("Waiting for your answer");
  });

  it("a transfer shows once: the half it absorbed is not listed again (CR-008)", () => {
    const events = [
      withStatus("first", { status: "posted" }, 1),
      withStatus("second", { status: "posted", matchKind: "transferCounterpart", matchedTransactionId: "txn-first:repl" }, 2),
    ];
    expect(toRecentItems(events, FIXTURE_ACCOUNTS, 10).map((i) => i.id)).toEqual(["second"]);
  });
});
