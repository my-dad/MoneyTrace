/** @vitest-environment jsdom */

import { MAX_EVIDENCE_TEXT_CHARS } from "@moneytrace/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COPY } from "../../shared/copy";
import { DemoUnavailableError } from "../../shared/demo-unavailable";
import { InMemoryReadModelGateway } from "../../shared/in-memory-read-model-gateway";
import type { AccountRow, FollowUpRow, ReadModelGateway, SourceEventRow } from "../../shared/read-model-gateway";
import { ChatScreen, type ChatCommands } from "./ChatScreen";

afterEach(cleanup);

const RECEIVED_AT = Date.parse("2026-11-06T12:45:00Z");

const account = (id: string, kind: AccountRow["kind"], name: string, status: AccountRow["status"] = "active"): AccountRow => ({
  id,
  kind,
  name,
  currency: "BDT",
  status,
  createdAtMs: 1,
});

const ACCOUNTS: AccountRow[] = [
  account("cash-unassigned", "cash", "Cash · place not set"),
  account("bank-1", "bank", "City Bank"),
  account("bank-2", "bank", "BRAC Bank"),
  account("card-1", "creditLiability", "Amex"),
  account("wallet-1", "cash", "My wallet"),
  account("ammu", "familyCash", "Ammu"),
  account("old-wallet", "cash", "Old wallet", "closed"),
];

type Candidate = NonNullable<SourceEventRow["candidate"]>;

const candidate = (extra: Partial<Candidate> = {}): Candidate => ({
  kind: "purchase",
  amountMinor: 250000,
  currency: "BDT",
  occurredAtMs: RECEIVED_AT,
  ...extra,
});

const event = (extra: Partial<SourceEventRow> = {}): SourceEventRow => ({
  id: "event-1",
  sourceType: "sms",
  sourceHash: "hash",
  idempotencyKey: "key-1",
  status: "received",
  stageAttempt: 0,
  claim: null,
  parkedStage: null,
  version: 1,
  receivedAtMs: RECEIVED_AT,
  terminalAtMs: null,
  providerResultsPurged: false,
  retainedText: "Tk 2,500.00 debited from A/C **4821",
  candidate: null,
  extraction: null,
  matchedTransactionId: null,
  matchKind: null,
  resolvedAccountId: null,
  resolvedDestinationAccountId: null,
  userConfirmed: false,
  clarifications: [],
  undoneAtMs: null,
  ...extra,
});

const awaiting = (extra: Partial<SourceEventRow> = {}) =>
  event({
    status: "pending",
    pendingReason: "awaitingClarification",
    candidate: candidate(),
    resolvedAccountId: "bank-1",
    ...extra,
  });

const followUp = (extra: Partial<FollowUpRow> = {}): FollowUpRow => ({
  id: "follow-1",
  trigger: "withdrawalDestination",
  targetTransactionId: "txn-1",
  question: "You withdrew ৳5,000 from an ATM. Where did the cash go?",
  dueAtMs: RECEIVED_AT,
  snoozedUntilMs: null,
  state: "open",
  createdAtMs: RECEIVED_AT + 1,
  resolvedAtMs: null,
  ...extra,
});

function fakeCommands() {
  return {
    submitEvidence: vi.fn<ChatCommands["submitEvidence"]>(() =>
      Promise.resolve({ sourceEventId: "event-1", status: "received", duplicate: false }),
    ),
    confirmCandidate: vi.fn<ChatCommands["confirmCandidate"]>(() => Promise.resolve({ status: "pending" })),
    resolveFollowUp: vi.fn<ChatCommands["resolveFollowUp"]>(() => Promise.resolve({ state: "resolved" })),
    retrySourceEvent: vi.fn<ChatCommands["retrySourceEvent"]>(() => Promise.resolve({ status: "received" })),
    cancelSourceEvent: vi.fn<ChatCommands["cancelSourceEvent"]>(() => Promise.resolve({ status: "cancelled" })),
    answerQuestion: vi.fn<ChatCommands["answerQuestion"]>(() => Promise.resolve({ status: "received" })),
    recordReconciliation: vi.fn<ChatCommands["recordReconciliation"]>(() => Promise.resolve(SHORT_COUNT)),
    splitTransfer: vi.fn<ChatCommands["splitTransfer"]>(() =>
      Promise.resolve({ spentTransactionId: "txn-a:repl:repl", cameInTransactionId: "txn-b", amountMinor: 170_000, status: "recorded" }),
    ),
    markAsMoney: vi.fn<ChatCommands["markAsMoney"]>(() => Promise.resolve({ status: "pending" })),
    undoTypedSpend: vi.fn<ChatCommands["undoTypedSpend"]>(() => Promise.resolve({ status: "undone" })),
    recordAdjustment: vi.fn<ChatCommands["recordAdjustment"]>(() =>
      Promise.resolve({ transactionId: "txn-adjust-recon-k", status: "recorded", countedMinor: 230_000, adjustmentMinor: 70_000 }),
    ),
  };
}

const SHORT_COUNT = {
  reconciliationId: "recon-k",
  status: "recorded" as const,
  countedMinor: 230_000,
  expectedMinor: 300_000,
  cashMinor: 150_000,
  unexplainedMinor: 150_000,
  differenceMinor: -70_000,
  followUpId: "fu-recon-k",
};

function setup(
  state: { events?: SourceEventRow[]; followUps?: FollowUpRow[]; accounts?: AccountRow[]; startWith?: "cashCount" } = {},
) {
  const gateway = new InMemoryReadModelGateway();
  gateway.setAccounts(state.accounts ?? ACCOUNTS);
  gateway.setSourceEvents(state.events ?? []);
  gateway.setFollowUps(state.followUps ?? []);
  const commands = fakeCommands();
  const view = render(
    <ChatScreen gateway={gateway} commands={commands} {...(state.startWith === undefined ? {} : { startWith: state.startWith })} />,
  );
  return { gateway, commands, ...view };
}

const CHAT_COPY_RETRY_FAILED = "That didn't work. Nothing changed. Please try again.";

const composer = () => screen.getByLabelText<HTMLTextAreaElement>("Message MoneyTrace");
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const log = () => screen.getByRole("log", { name: "Conversation" });

function send(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: "Enter" });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("sending", () => {
  it("shows received at once, then real status, and never Recorded before the event is posted", async () => {
    const { gateway, commands } = setup();
    const pending = deferred<Awaited<ReturnType<ChatCommands["submitEvidence"]>>>();
    commands.submitEvidence.mockReturnValueOnce(pending.promise);

    send("Tk 2,500.00 debited");
    expect(within(log()).getByRole("status").textContent).toContain("Sending");
    expect(log().textContent).not.toContain("Recorded");

    await act(async () => {
      pending.resolve({ sourceEventId: "event-1", status: "received", duplicate: false });
      await pending.promise;
    });
    expect(log().textContent).toContain("Reading");
    expect(log().textContent).not.toContain("Recorded");

    act(() => {
      gateway.setSourceEvents([event()]);
    });
    expect(log().textContent).toContain("Reading");
    expect(log().textContent).not.toContain("Recorded");

    act(() => {
      gateway.setSourceEvents([awaiting()]);
    });
    expect(log().textContent).toContain("Waiting for your answer");
    expect(log().textContent).not.toContain("Recorded");

    act(() => {
      gateway.setSourceEvents([event({ status: "posted", candidate: candidate() })]);
    });
    expect(log().textContent).toContain("Recorded");
    expect(log().textContent).not.toContain("Waiting for your answer");
  });

  it("the composer clears only after the server accepted the text", async () => {
    const { commands } = setup();
    const pending = deferred<Awaited<ReturnType<ChatCommands["submitEvidence"]>>>();
    commands.submitEvidence.mockReturnValueOnce(pending.promise);

    send("Tk 500 paid");
    expect(composer().value).toBe("Tk 500 paid");
    expect(button("Send").disabled).toBe(true);

    await act(async () => {
      pending.resolve({ sourceEventId: "event-1", status: "received", duplicate: false });
      await pending.promise;
    });
    expect(composer().value).toBe("");
  });

  it("a retry after a network error reuses the same idempotency key", async () => {
    const { commands } = setup();
    commands.submitEvidence.mockRejectedValueOnce({ code: "functions/unavailable", message: "unavailable" });

    send("Tk 500 paid");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("couldn't confirm");
    expect(composer().value).toBe("Tk 500 paid");

    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => {
      expect(commands.submitEvidence).toHaveBeenCalledTimes(2);
    });
    const [first, second] = commands.submitEvidence.mock.calls.map(([request]) => request);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(second?.text).toBe("Tk 500 paid");
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("edited text after a network error gets a new idempotency key", async () => {
    const { commands } = setup();
    commands.submitEvidence.mockRejectedValueOnce({ code: "functions/unavailable", message: "unavailable" });

    send("Tk 500 paid");
    await screen.findByRole("alert");
    send("Tk 600 paid");
    await waitFor(() => {
      expect(commands.submitEvidence).toHaveBeenCalledTimes(2);
    });
    const [first, second] = commands.submitEvidence.mock.calls.map(([request]) => request);
    expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey);
  });

  it("two accepted messages use different idempotency keys", async () => {
    const { commands } = setup();
    send("Tk 500 paid");
    await waitFor(() => {
      expect(composer().value).toBe("");
    });
    send("Tk 500 paid");
    await waitFor(() => {
      expect(commands.submitEvidence).toHaveBeenCalledTimes(2);
    });
    const [first, second] = commands.submitEvidence.mock.calls.map(([request]) => request);
    expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey);
  });

  it("an OTP refusal keeps the text out of the timeline and explains why", async () => {
    const { commands } = setup();
    commands.submitEvidence.mockRejectedValueOnce({ code: "functions/failed-precondition", message: "sensitiveEvidence" });

    send("Your OTP is 493021");
    expect(log().textContent).not.toContain("493021");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(COPY.otpRefused);
    expect(log().textContent).not.toContain("493021");
  });

  it("a definite refusal says nothing was saved", async () => {
    const { commands } = setup();
    commands.submitEvidence.mockRejectedValueOnce({ code: "functions/failed-precondition", message: "invalidIntent" });
    send("Tk 500 paid");
    expect((await screen.findByRole("alert")).textContent).toContain("Nothing was saved");
  });

  it("over-long text says so, without calling the server", async () => {
    const { commands } = setup();
    send("x".repeat(MAX_EVIDENCE_TEXT_CHARS + 1));
    expect((await screen.findByRole("alert")).textContent).toContain("too long");
    expect(commands.submitEvidence).not.toHaveBeenCalled();
  });

  it("evidence shows the server's masked text, not what was typed", async () => {
    const { gateway } = setup();
    send("Tk 500 from A/C 1234567894821");
    await waitFor(() => {
      expect(composer().value).toBe("");
    });
    act(() => {
      gateway.setSourceEvents([event({ retainedText: "Tk 500 from A/C **4821" })]);
    });
    expect(log().textContent).toContain("Tk 500 from A/C **4821");
    expect(log().textContent).not.toContain("1234567894821");
  });

  it("a repeat of a message already received says so", async () => {
    const { commands } = setup();
    commands.submitEvidence.mockResolvedValueOnce({ sourceEventId: "event-1", status: "posted", duplicate: true });
    send("Tk 500 paid");
    expect(await screen.findByText(/already received/)).toBeTruthy();
  });
});

describe("reads", () => {
  it("a listener failure says so instead of showing stale state as current", () => {
    const memory = new InMemoryReadModelGateway();
    const gateway: ReadModelGateway = {
      watchAccounts: (onValue) => memory.watchAccounts(onValue),
      watchBalances: (onValue) => memory.watchBalances(onValue),
      watchFollowUps: (onValue) => memory.watchFollowUps(onValue),
      watchExpenseEntries: () => () => undefined,
      watchIncomeEntries: () => () => undefined,
      watchAiUsage: () => () => undefined,
      watchSourceEntries: () => () => undefined,
      watchProfile: () => () => undefined,
      watchTips: () => () => undefined,
      watchTransactions: () => () => undefined,
      watchSourceEvents: (_limit, _onValue, onError) => {
        onError?.(new Error("denied"));
        return () => undefined;
      },
    };
    render(<ChatScreen gateway={gateway} commands={fakeCommands()} />);
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load");
  });

  it("stops listening when it leaves the screen", () => {
    const memory = new InMemoryReadModelGateway();
    const unsubscribe = vi.fn();
    const gateway: ReadModelGateway = {
      watchAccounts: (onValue) => memory.watchAccounts(onValue),
      watchBalances: (onValue) => memory.watchBalances(onValue),
      watchFollowUps: (onValue) => memory.watchFollowUps(onValue),
      watchExpenseEntries: () => () => undefined,
      watchIncomeEntries: () => () => undefined,
      watchAiUsage: () => () => undefined,
      watchSourceEntries: () => () => undefined,
      watchProfile: () => () => undefined,
      watchTips: () => () => undefined,
      watchTransactions: () => () => undefined,
      watchSourceEvents: () => unsubscribe,
    };
    const { unmount } = render(<ChatScreen gateway={gateway} commands={fakeCommands()} />);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("offers no upload action", () => {
    setup();
    expect(screen.queryByRole("button", { name: /attach|upload|receipt/i })).toBeNull();
  });
});

describe("transaction preview", () => {
  it("shows Not saved yet, Nothing is saved until you confirm, Confirm and Reject while waiting", () => {
    setup({ events: [awaiting()] });
    expect(log().textContent).toContain("Not saved yet");
    expect(log().textContent).toContain("Nothing is saved until you confirm");
    expect(log().textContent).toContain("৳2,500");
    expect(log().textContent).toContain("City Bank");
    expect(button("Confirm").disabled).toBe(false);
    expect(button("Reject").disabled).toBe(false);
  });

  it("a posted event has no preview wording", () => {
    setup({ events: [event({ status: "posted", candidate: candidate() })] });
    expect(log().textContent).not.toContain("Nothing is saved until you confirm");
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it("a withdrawal or transfer preview says it isn't an expense; a purchase doesn't", () => {
    const { gateway } = setup({ events: [awaiting({ candidate: candidate({ kind: "withdrawal" }) })] });
    expect(log().textContent).toContain(COPY.notAnExpense);
    act(() => {
      gateway.setSourceEvents([awaiting()]);
    });
    expect(log().textContent).not.toContain(COPY.notAnExpense);
  });

  it("Confirm sends no overrides when nothing was asked, and doesn't claim Recorded", async () => {
    const { commands } = setup({ events: [awaiting()] });
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({ sourceEventId: "event-1", decision: "confirm" });
    });
    expect(log().textContent).not.toContain("Recorded");
  });

  it("Reject rejects", async () => {
    const { commands } = setup({ events: [awaiting()] });
    fireEvent.click(button("Reject"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({ sourceEventId: "event-1", decision: "reject" });
    });
  });

  it("a failed Confirm says it failed", async () => {
    const { commands } = setup({ events: [awaiting()] });
    commands.confirmCandidate.mockRejectedValueOnce({ code: "functions/internal", message: "internal" });
    fireEvent.click(button("Confirm"));
    expect((await screen.findByRole("alert")).textContent).toContain("Your answer wasn't saved");
    expect(button("Confirm").disabled).toBe(false);
  });

  it("an unclassified credit can't be confirmed until the user says what it is", async () => {
    const { commands } = setup({ events: [awaiting({ candidate: candidate({ kind: "unclassifiedCredit" }) })] });
    expect(button("Confirm").disabled).toBe(true);
    fireEvent.click(button("Income"));
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { kind: "income" },
      });
    });
  });

  it("an incoming transfer leaves the other account and lands in the SMS's account", async () => {
    const { commands } = setup({ events: [awaiting({ candidate: candidate({ kind: "unclassifiedCredit" }) })] });
    fireEvent.click(button("Transfer between my accounts"));
    expect(button("Confirm").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "City Bank" })).toBeNull();
    fireEvent.click(button("BRAC Bank"));
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { kind: "transfer", accountId: "bank-2", destinationAccountId: "bank-1" },
      });
    });
  });

  it("an outgoing transfer leaves the SMS's account and lands in the other", async () => {
    const { commands } = setup({ events: [awaiting({ candidate: candidate({ kind: "unclassifiedDebit" }) })] });
    fireEvent.click(button("Transfer between my accounts"));
    fireEvent.click(button("BRAC Bank"));
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { kind: "transfer", destinationAccountId: "bank-2" },
      });
    });
  });

  it("a transfer offers only accounts it can record: not a family holder's cash", () => {
    setup({ events: [awaiting({ candidate: candidate({ kind: "unclassifiedDebit" }) })] });
    fireEvent.click(button("Transfer between my accounts"));
    expect(screen.queryByRole("button", { name: "Ammu" })).toBeNull();
    expect(button("BRAC Bank")).toBeTruthy();
  });

  it("an unclassified debit can be called spending", async () => {
    const { commands } = setup({ events: [awaiting({ candidate: candidate({ kind: "unclassifiedDebit" }) })] });
    fireEvent.click(button("Spending"));
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { kind: "purchase" },
      });
    });
  });

  it("Something else can only be rejected, so no kind is invented", () => {
    setup({ events: [awaiting({ candidate: candidate({ kind: "unclassifiedCredit" }) })] });
    fireEvent.click(button("Something else"));
    expect(button("Confirm").disabled).toBe(true);
    expect(button("Reject").disabled).toBe(false);
  });

  it("a foreign-currency SMS shows the original and needs a BDT amount before Confirm", async () => {
    const { commands } = setup({
      events: [awaiting({ candidate: candidate({ currency: "USD", amountMinor: 1250, kind: "cardPurchase" }) })],
    });
    expect(log().textContent).toContain("USD 12.50");
    expect(button("Confirm").disabled).toBe(true);
    const amount = screen.getByLabelText(/amount in taka/i);
    fireEvent.change(amount, { target: { value: "12.345" } });
    expect(button("Confirm").disabled).toBe(true);
    fireEvent.change(amount, { target: { value: "1,850.50" } });
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { amountMinor: 185050, currency: "BDT" },
      });
    });
  });

  it("an SMS with no date defaults to the paste time", async () => {
    const { commands } = setup({ events: [awaiting({ candidate: candidate({ occurredAtMs: null }) })] });
    expect(screen.getByLabelText<HTMLInputElement>(/date/i).value).toBe("2026-11-06");
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { occurredAtMs: RECEIVED_AT },
      });
    });
  });

  it("a changed date means the start of that date in Dhaka, not UTC", async () => {
    const { commands } = setup({ events: [awaiting({ candidate: candidate({ occurredAtMs: null }) })] });
    fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2026-11-02" } });
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { occurredAtMs: Date.parse("2026-11-01T18:00:00Z") },
      });
    });
  });

  it("an unknown card ending asks which account, never guessing, and hides unusable accounts", async () => {
    const { commands } = setup({ events: [awaiting({ resolvedAccountId: null })] });
    expect(button("Confirm").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Old wallet" })).toBeNull();
    expect(screen.queryByRole("button", { name: /place not set/ })).toBeNull();
    fireEvent.click(button("Amex"));
    fireEvent.click(button("Confirm"));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({
        sourceEventId: "event-1",
        decision: "confirm",
        overrides: { accountId: "card-1" },
      });
    });
  });

  it("a possible other half asks if it was a transfer between your own accounts (CR-008)", async () => {
    const { commands } = setup({ events: [awaiting({ matchKind: "possibleCounterpart", matchedTransactionId: "txn-9" })] });
    expect(log().textContent).toMatch(/Was this ৳[\d,]+ a transfer between your own accounts\?/);
    expect(screen.queryByRole("button", { name: /same as one already recorded/i })).toBeNull();
    fireEvent.click(button(/yes, a transfer/i));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({ sourceEventId: "event-1", decision: "link" });
    });
  });

  it("a possible duplicate can be linked to what's already recorded", async () => {
    const { commands } = setup({ events: [awaiting({ matchKind: "ambiguous", matchedTransactionId: null })] });
    fireEvent.click(button(/same as one already recorded/i));
    await waitFor(() => {
      expect(commands.confirmCandidate).toHaveBeenCalledWith({ sourceEventId: "event-1", decision: "link" });
    });
  });

  it("evidence nothing could be read from offers no Confirm", () => {
    setup({ events: [awaiting({ candidate: null, resolvedAccountId: null })] });
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(log().textContent).toContain("couldn't read");
    expect(button("Reject").disabled).toBe(false);
  });
});

describe("question card", () => {
  it("question chips list the user's cash wallets, family holders, and Not sure yet", () => {
    setup({ followUps: [followUp()] });
    const group = screen.getByRole("group", { name: followUp().question });
    const labels = within(group)
      .getAllByRole("button")
      .map((chip) => chip.textContent);
    expect(labels).toEqual(["With me · My wallet", "With Ammu", "Not sure yet"]);
  });

  it("the wording never implies the cash was spent", () => {
    setup({ followUps: [followUp()] });
    expect(log().textContent).toContain("won't count as spending");
    expect(log().textContent).not.toMatch(/missing|lost|unaccounted/i);
  });

  it("answering sends the chosen account", async () => {
    const { commands } = setup({ followUps: [followUp()] });
    fireEvent.click(button("With Ammu"));
    await waitFor(() => {
      expect(commands.resolveFollowUp).toHaveBeenCalledWith({
        followUpId: "follow-1",
        resolution: { kind: "destination", accountId: "ammu" },
      });
    });
  });

  it("Not sure yet is honest that it will ask again", async () => {
    const { commands } = setup({ followUps: [followUp()] });
    commands.resolveFollowUp.mockResolvedValueOnce({ state: "open" });
    fireEvent.click(button("Not sure yet"));
    await waitFor(() => {
      expect(commands.resolveFollowUp).toHaveBeenCalledWith({
        followUpId: "follow-1",
        resolution: { kind: "notSureYet" },
      });
    });
    expect((await screen.findByText(/ask again/i)).textContent).toBeTruthy();
  });

  it("a failed answer says it wasn't saved", async () => {
    const { commands } = setup({ followUps: [followUp()] });
    commands.resolveFollowUp.mockRejectedValueOnce({ code: "functions/internal", message: "internal" });
    fireEvent.click(button("With me · My wallet"));
    expect((await screen.findByRole("alert")).textContent).toContain("Your answer wasn't saved");
  });

  it("with nowhere to put the cash, it says what to do", () => {
    setup({ followUps: [followUp()], accounts: [account("bank-1", "bank", "City Bank")] });
    expect(log().textContent).toContain("Add a wallet");
    expect(button("Not sure yet").disabled).toBe(false);
  });
});

describe("retry", () => {
  const unknown = () =>
    event({ status: "pending", pendingReason: "providerOutcomeUnknown", parkedStage: "interpret" });

  it("an unknown-outcome event offers Retry, warning that a second charge is possible", async () => {
    const { commands } = setup({ events: [unknown()] });
    expect(log().textContent).toMatch(/charge.*second time|second charge/i);
    fireEvent.click(button("Retry"));
    await waitFor(() => {
      expect(commands.retrySourceEvent).toHaveBeenCalledWith({ sourceEventId: "event-1" });
    });
  });

  it("an unknown-outcome event can be cancelled instead", async () => {
    const { commands } = setup({ events: [unknown()] });
    fireEvent.click(button("Cancel"));
    await waitFor(() => {
      expect(commands.cancelSourceEvent).toHaveBeenCalledWith({ sourceEventId: "event-1" });
    });
  });

  it("a quota wait offers Retry with no charge warning", () => {
    setup({ events: [event({ status: "pending", pendingReason: "aiQuotaExhausted" })] });
    expect(button("Retry").disabled).toBe(false);
    expect(log().textContent).not.toMatch(/second/i);
  });

  it("a failed Retry says it failed", async () => {
    const { commands } = setup({ events: [unknown()] });
    commands.retrySourceEvent.mockRejectedValueOnce({ code: "functions/internal", message: "internal" });
    fireEvent.click(button("Retry"));
    expect((await screen.findByRole("alert")).textContent).toContain("didn't work");
  });

  it("a dead-lettered event offers no Retry that the server would refuse", () => {
    setup({ events: [event({ status: "deadLetter", deadLetterReason: "stageFailed" })] });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("keyboard", () => {
  it("keyboard: tab to composer, type, Enter sends; chips are reachable", async () => {
    const { commands } = setup({ followUps: [followUp()] });
    composer().focus();
    expect(document.activeElement).toBe(composer());
    send("Tk 500 paid");
    await waitFor(() => {
      expect(commands.submitEvidence).toHaveBeenCalledOnce();
    });
    for (const name of ["With me · My wallet", "With Ammu", "Not sure yet"]) {
      const chip = button(name);
      expect(chip.tagName).toBe("BUTTON");
      expect(chip.tabIndex).toBe(0);
      expect(chip.disabled).toBe(false);
    }
  });
});

const gapFollowUp = (extra: Partial<FollowUpRow> = {}): FollowUpRow =>
  followUp({
    id: "fu-recon-k",
    trigger: "reconciliationDifference",
    targetTransactionId: undefined,
    targetAccountId: "cash-main",
    targetReconciliationId: "recon-k",
    question: "Your cash count was ৳700 less than expected. What explains the difference?",
    ...extra,
  });

const amountField = () => screen.getByLabelText<HTMLInputElement>("Cash you have, in taka");

function check(text: string) {
  fireEvent.change(amountField(), { target: { value: text } });
  fireEvent.click(button("Check"));
}

describe("count my cash (gate 32)", () => {
  it("hides the Count my cash button while a count is being asked, and brings it back with the result", async () => {
    setup();
    fireEvent.click(button("Count my cash"));
    expect(screen.queryByRole("button", { name: "Count my cash" })).toBeNull();
    check("2300");
    expect(await screen.findByRole("button", { name: "Count my cash" })).toBeTruthy();
  });

  it("the quick action opens the count, and Check sends the amount in poisha", async () => {
    const { commands } = setup();
    fireEvent.click(button("Count my cash"));
    expect(screen.getByText("How much cash do you have right now?")).toBeTruthy();
    expect(screen.getByText("Count your wallet and any cash at home. Leave out cash family members are holding.")).toBeTruthy();
    expect(amountField().inputMode).toBe("decimal");
    check("2,300");
    await waitFor(() => {
      expect(commands.recordReconciliation).toHaveBeenCalledTimes(1);
    });
    expect(commands.recordReconciliation.mock.calls[0]?.[0]).toMatchObject({ countedMinor: 230_000, currency: "BDT" });
  });

  it("a short count shows three lines, with where the expected amount comes from, and says nothing changed", async () => {
    setup({ startWith: "cashCount" });
    check("2300");
    expect(await screen.findByText("৳700 isn't accounted for")).toBeTruthy();
    const card = screen.getByRole("group", { name: "Cash count" });
    expect(within(card).getAllByRole("term").map((term) => term.textContent)).toEqual(["The app expected", "You counted", "Difference"]);
    for (const [label, value] of [
      ["The app expected", "৳3,000"],
      ["You counted", "৳2,300"],
      ["Difference", "−৳700"],
    ] as const) {
      expect(within(card).getByText(label).parentElement?.textContent).toContain(value);
    }
    expect(card.textContent).toContain("৳1,500 in cash + ৳1,500 withdrawn, not yet explained");
    expect(card.textContent).toContain("Nothing has been changed, and this isn't counted as spending.");
    expect(button("Tell me what it was for")).toBeTruthy();
    expect(button("Adjust to my count…")).toBeTruthy();
    expect(button("Leave it open")).toBeTruthy();
  });

  it("the stored question for this count is not shown twice", async () => {
    const { gateway } = setup({ startWith: "cashCount" });
    check("2300");
    await screen.findByText("৳700 isn't accounted for");
    act(() => {
      gateway.setFollowUps([gapFollowUp()]);
    });
    expect(screen.queryByText("Your cash count was ৳700 less than expected. What explains the difference?")).toBeNull();
  });

  it("a count over expected says more", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    commands.recordReconciliation.mockResolvedValueOnce({ ...SHORT_COUNT, countedMinor: 310_000, differenceMinor: 10_000 });
    check("3100");
    expect(await screen.findByText("৳100 more than expected")).toBeTruthy();
    expect(screen.getByText("Difference").parentElement?.textContent).toContain("+৳100");
  });

  it("a matching count says so and offers nothing to do", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    commands.recordReconciliation.mockResolvedValueOnce({
      reconciliationId: "recon-k",
      status: "recorded",
      countedMinor: 300_000,
      expectedMinor: 300_000,
      cashMinor: 150_000,
      unexplainedMinor: 150_000,
      differenceMinor: 0,
    });
    check("3000");
    expect(await screen.findByText("Recorded · Your count matches. ৳3,000 — nothing to do.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Adjust to my count…" })).toBeNull();
  });

  it("counting zero is sent", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    check("0");
    await waitFor(() => {
      expect(commands.recordReconciliation).toHaveBeenCalledWith(expect.objectContaining({ countedMinor: 0 }));
    });
  });

  it("an unclear amount is refused before anything is sent", () => {
    const { commands } = setup({ startWith: "cashCount" });
    check("abc");
    expect(screen.getByRole("alert").textContent).toBe("Type an amount like 2300 or 2,300.50");
    expect(commands.recordReconciliation).not.toHaveBeenCalled();
  });

  it("a double tap sends once, and a retry after a failure reuses the same key", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    const pending = deferred<typeof SHORT_COUNT>();
    commands.recordReconciliation.mockReturnValueOnce(pending.promise);
    check("2300");
    fireEvent.click(button("Check"));
    expect(commands.recordReconciliation).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.reject(new Error("offline"));
      await pending.promise.catch(() => undefined);
    });
    expect(screen.getByRole("alert").textContent).toBe("Couldn't confirm your count. Try again — it won't be saved twice.");
    fireEvent.click(button("Check"));
    await waitFor(() => {
      expect(commands.recordReconciliation).toHaveBeenCalledTimes(2);
    });
    const [first, second] = commands.recordReconciliation.mock.calls;
    expect(second?.[0].idempotencyKey).toBe(first?.[0].idempotencyKey);
  });

  it("adjusting needs a reason, then records it and says what it is", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    check("2300");
    fireEvent.click(await screen.findByRole("button", { name: "Adjust to my count…" }));
    expect(screen.getByText("Adjust your cash to ৳2,300?")).toBeTruthy();
    expect(screen.getByText("Recorded as a cash adjustment of −৳700 with your reason. It is not counted as spending.")).toBeTruthy();
    fireEvent.click(button("Adjust"));
    expect(commands.recordAdjustment).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Why is it different? (required)"), { target: { value: "maybe lost" } });
    fireEvent.click(button("Adjust"));
    expect(
      await screen.findByText("Recorded · Cash now matches your count of ৳2,300. The ৳700 adjustment is saved with your reason."),
    ).toBeTruthy();
    expect(commands.recordAdjustment).toHaveBeenCalledWith({ reconciliationId: "recon-k", cause: "maybe lost" });
  });

  it("a failed adjustment claims nothing", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    commands.recordAdjustment.mockRejectedValueOnce(new Error("offline"));
    check("2300");
    fireEvent.click(await screen.findByRole("button", { name: "Adjust to my count…" }));
    fireEvent.change(screen.getByLabelText("Why is it different? (required)"), { target: { value: "maybe lost" } });
    fireEvent.click(button("Adjust"));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't confirm the adjustment. Try again — it won't be recorded twice.");
    expect(screen.queryByText(/Cash now matches/)).toBeNull();
  });

  it("a count that can no longer be adjusted says so instead of asking to try again", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    commands.recordAdjustment.mockRejectedValueOnce(Object.assign(new Error("invalidTransition"), { code: "functions/failed-precondition" }));
    check("2300");
    fireEvent.click(await screen.findByRole("button", { name: "Adjust to my count…" }));
    fireEvent.change(screen.getByLabelText("Why is it different? (required)"), { target: { value: "maybe lost" } });
    fireEvent.click(button("Adjust"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This count was replaced by a newer one or already adjusted. Count again to check.",
    );
  });

  it("leave it open closes the choices and calls nothing", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    check("2300");
    fireEvent.click(await screen.findByRole("button", { name: "Leave it open" }));
    expect(screen.queryByRole("button", { name: "Adjust to my count…" })).toBeNull();
    expect(screen.getByText("Left open · it stays as a question here.")).toBeTruthy();
    expect(commands.recordAdjustment).not.toHaveBeenCalled();
  });

  it("tell me what it was for focuses the composer with an example", async () => {
    setup({ startWith: "cashCount" });
    check("2300");
    fireEvent.click(await screen.findByRole("button", { name: "Tell me what it was for" }));
    expect(document.activeElement).toBe(composer());
    expect(composer().placeholder).toBe("e.g. ৳500 rickshaw and lunch, ৳200 to Rafi");
  });

  it("a stored gap question offers the same three answers", async () => {
    const { commands } = setup({ followUps: [gapFollowUp()] });
    const question = screen.getByRole("group", { name: "Your cash count was ৳700 less than expected. What explains the difference?" });
    expect(within(question).getByRole("button", { name: "Tell me what it was for" })).toBeTruthy();
    fireEvent.click(within(question).getByRole("button", { name: "Adjust to my count…" }));
    expect(screen.getByText("Adjust your cash to your count?")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Why is it different? (required)"), { target: { value: "spent, forgot" } });
    fireEvent.click(button("Adjust"));
    await waitFor(() => {
      expect(commands.recordAdjustment).toHaveBeenCalledWith({ reconciliationId: "recon-k", cause: "spent, forgot" });
    });
  });

  it("a stored gap question without its count hides Adjust", () => {
    setup({ followUps: [gapFollowUp({ targetReconciliationId: undefined })] });
    expect(screen.queryByRole("button", { name: "Adjust to my count…" })).toBeNull();
    expect(button("Leave it open")).toBeTruthy();
  });

  it("in demo mode a count says nothing was saved", async () => {
    const { commands } = setup({ startWith: "cashCount" });
    commands.recordReconciliation.mockRejectedValueOnce(new DemoUnavailableError());
    check("2300");
    expect((await screen.findByRole("alert")).textContent).toBe(COPY.demoUnavailable);
  });
});

const PAIR_ACCOUNTS: AccountRow[] = [
  ...ACCOUNTS,
  account("src-ucb-7777", "bank", "UCB card ••7777"),
  account("src-bkash-main", "cash", "bKash"),
];

const pairedCredit = (extra: Partial<SourceEventRow> = {}) =>
  event({
    id: "event-b",
    status: "posted",
    retainedText: "You have received Tk 1,700.00 … bKash",
    candidate: candidate({ kind: "unclassifiedCredit", amountMinor: 170_000 }),
    matchKind: "transferCounterpart",
    matchedTransactionId: "txn-event-a:repl",
    resolvedAccountId: "src-bkash-main",
    resolvedDestinationAccountId: "src-ucb-7777",
    ...extra,
  });

describe("not a transfer (CR-008 §9)", () => {
  it("a paired transfer offers to count the two SMS separately, naming each side", () => {
    setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    fireEvent.click(button("Not a transfer?"));
    const panel = screen.getByRole("group", { name: "Count these two separately?" });
    expect(within(panel).getByText("Spent, from UCB card ••7777").parentElement?.textContent).toContain("৳1,700");
    expect(within(panel).getByText("Came in, to bKash").parentElement?.textContent).toContain("৳1,700");
    expect(panel.textContent).toContain("The transfer is reversed and both are recorded again, with the change kept in the history.");
  });

  it("the debit half names the debit source as Spent", () => {
    setup({
      events: [
        pairedCredit({
          candidate: candidate({ kind: "unclassifiedDebit", amountMinor: 170_000 }),
          resolvedAccountId: "src-ucb-7777",
          resolvedDestinationAccountId: "src-bkash-main",
        }),
      ],
      accounts: PAIR_ACCOUNTS,
    });
    fireEvent.click(button("Not a transfer?"));
    expect(screen.getByText("Spent, from UCB card ••7777")).toBeTruthy();
    expect(screen.getByText("Came in, to bKash")).toBeTruthy();
  });

  it("keep as transfer closes it and changes nothing", () => {
    const { commands } = setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    fireEvent.click(button("Not a transfer?"));
    fireEvent.click(button("Keep as transfer"));
    expect(screen.queryByRole("group", { name: "Count these two separately?" })).toBeNull();
    expect(commands.splitTransfer).not.toHaveBeenCalled();
  });

  it("yes splits once, even on a double tap, and says what was recorded", async () => {
    const { commands } = setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    const pending = deferred<Awaited<ReturnType<ChatCommands["splitTransfer"]>>>();
    commands.splitTransfer.mockReturnValueOnce(pending.promise);
    fireEvent.click(button("Not a transfer?"));
    fireEvent.click(button("Yes, count separately"));
    fireEvent.click(button("Yes, count separately"));
    expect(commands.splitTransfer).toHaveBeenCalledTimes(1);
    expect(commands.splitTransfer).toHaveBeenCalledWith({ sourceEventId: "event-b" });
    await act(async () => {
      pending.resolve({ spentTransactionId: "a", cameInTransactionId: "b", amountMinor: 170_000, status: "recorded" });
      await pending.promise;
    });
    expect(screen.getByText("Recorded · Counted separately: Spent ৳1,700 and Came in ৳1,700.")).toBeTruthy();
  });

  it("the done line stays when the server's update arrives, and a split message offers nothing more", async () => {
    const { gateway } = setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    fireEvent.click(button("Not a transfer?"));
    fireEvent.click(button("Yes, count separately"));
    await screen.findByText("Recorded · Counted separately: Spent ৳1,700 and Came in ৳1,700.");
    act(() => {
      gateway.setSourceEvents([pairedCredit({ matchKind: "none", resolvedDestinationAccountId: null })]);
    });
    expect(screen.getByText("Recorded · Counted separately: Spent ৳1,700 and Came in ৳1,700.")).toBeTruthy();
    cleanup();
    setup({ events: [pairedCredit({ matchKind: "none", resolvedDestinationAccountId: null })], accounts: PAIR_ACCOUNTS });
    expect(screen.queryByRole("button", { name: "Not a transfer?" })).toBeNull();
  });

  it("a failed split claims nothing", async () => {
    const { commands } = setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    commands.splitTransfer.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(button("Not a transfer?"));
    fireEvent.click(button("Yes, count separately"));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't confirm the change. Try again — it won't be made twice.");
    expect(screen.queryByText(/Counted separately/)).toBeNull();
  });

  it("a transfer that was already changed says so instead of asking to try again", async () => {
    const { commands } = setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    commands.splitTransfer.mockRejectedValueOnce(Object.assign(new Error("invalidTransition"), { code: "functions/failed-precondition" }));
    fireEvent.click(button("Not a transfer?"));
    fireEvent.click(button("Yes, count separately"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This was already changed, so it can't be split here. Nothing new was recorded.",
    );
  });

  it("a message that isn't a paired transfer has no button", () => {
    setup({ events: [event({ status: "posted", candidate: candidate() })], accounts: PAIR_ACCOUNTS });
    expect(screen.queryByRole("button", { name: "Not a transfer?" })).toBeNull();
  });

  it("has no axe violations with the panel open", async () => {
    const { container } = setup({ events: [pairedCredit()], accounts: PAIR_ACCOUNTS });
    fireEvent.click(button("Not a transfer?"));
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe("typed spends and messages that moved no money (CR-011)", () => {
  const typedSpend = (extra: Partial<SourceEventRow> = {}) =>
    event({
      id: "event-typed",
      sourceType: "chat",
      status: "posted",
      retainedText: "rickshaw 80",
      candidate: candidate({ amountMinor: 8_000 }),
      extraction: { source: "ai", confidenceBp: 9000 },
      resolvedAccountId: "cash-unassigned",
      matchKind: "none",
      ...extra,
    });
  const notMoney = (extra: Partial<SourceEventRow> = {}) =>
    event({
      id: "event-hello",
      sourceType: "chat",
      status: "pending",
      pendingReason: "notMoney",
      retainedText: "hello",
      extraction: { source: "ai", confidenceBp: 0, notFinancialReason: "greeting" },
      ...extra,
    });
  const RECORD_IT = "It was money — record it";
  /** Each Undo is named for its spend; the visible text stays "Undo". */
  const UNDO = /^Undo\b/;

  it("a posted typed spend offers Undo, which asks the server to undo it", async () => {
    const { commands } = setup({ events: [typedSpend()] });
    fireEvent.click(button(UNDO));
    await waitFor(() => {
      expect(commands.undoTypedSpend).toHaveBeenCalledWith({ sourceEventId: "event-typed" });
    });
    expect(commands.undoTypedSpend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Undo is sent once on a double tap", () => {
    const { commands } = setup({ events: [typedSpend()] });
    const pending = deferred<Awaited<ReturnType<ChatCommands["undoTypedSpend"]>>>();
    commands.undoTypedSpend.mockReturnValueOnce(pending.promise);
    fireEvent.click(button(UNDO));
    fireEvent.click(button(UNDO));
    expect(commands.undoTypedSpend).toHaveBeenCalledTimes(1);
  });

  it("an undone spend says nothing is counted and offers no Undo", () => {
    setup({ events: [typedSpend({ undoneAtMs: RECEIVED_AT + 5 })] });
    expect(screen.getByText("Undone")).toBeTruthy();
    expect(screen.getByText(/nothing counted/)).toBeTruthy();
    expect(screen.queryByText("Recorded")).toBeNull();
    expect(screen.queryByRole("button", { name: UNDO })).toBeNull();
  });

  it("no Undo on an SMS, a confirmed entry, a parser reading, a paired transfer or a message not yet posted", () => {
    setup({
      events: [
        typedSpend({ id: "sms", sourceType: "sms" }),
        typedSpend({ id: "parser", extraction: { source: "deterministicParser", confidenceBp: 10000 } }),
        typedSpend({ id: "pair", matchKind: "transferCounterpart" }),
        typedSpend({ id: "waiting", status: "pending", pendingReason: "awaitingClarification" }),
      ],
    });
    expect(screen.queryByRole("button", { name: UNDO })).toBeNull();
  });

  it("each Undo shows only \"Undo\" but is named for its spend", () => {
    setup({
      events: [
        typedSpend(),
        typedSpend({ id: "event-tea", retainedText: "500 at the tea stall", candidate: candidate({ amountMinor: 50_000, counterparty: "tea stall" }) }),
      ],
    });
    const buttons = screen.getAllByRole("button", { name: UNDO });
    expect(buttons.map((b) => b.textContent)).toEqual(["Undo", "Undo"]);
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Undo ৳80 rickshaw 80", "Undo ৳500 tea stall"]);
  });

  it("no Undo on a note with a fee or a typed withdrawal: Undo would leave part of it counted", () => {
    setup({
      events: [
        typedSpend({ id: "fee", candidate: candidate({ amountMinor: 8_000, feeMinor: 500 }) }),
        typedSpend({ id: "withdrawal", candidate: candidate({ kind: "withdrawal", amountMinor: 8_000 }) }),
      ],
    });
    expect(screen.queryByRole("button", { name: UNDO })).toBeNull();
  });

  it("no Undo on a typed spend a later SMS paired into a transfer", () => {
    setup({
      events: [
        typedSpend(),
        event({ id: "event-credit", status: "posted", receivedAtMs: RECEIVED_AT + 60_000, matchKind: "transferCounterpart", matchedTransactionId: "txn-event-typed:repl", candidate: candidate({ kind: "unclassifiedCredit", amountMinor: 8_000 }) }),
      ],
    });
    expect(screen.queryByRole("button", { name: UNDO })).toBeNull();
  });

  it("an Undo the server refuses for good says it can't be undone here, not to try again", async () => {
    const { commands } = setup({ events: [typedSpend()] });
    commands.undoTypedSpend.mockRejectedValueOnce(Object.assign(new Error("invalidTransition"), { code: "functions/failed-precondition" }));
    fireEvent.click(button(UNDO));
    expect((await screen.findByRole("alert")).textContent).toBe("This can't be undone here · nothing changed");
  });

  it("a failed Undo says nothing changed", async () => {
    const { commands } = setup({ events: [typedSpend()] });
    commands.undoTypedSpend.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(button(UNDO));
    expect((await screen.findByRole("alert")).textContent).toBe(CHAT_COPY_RETRY_FAILED);
  });

  it("a message read as not money says so and offers to record it", async () => {
    const { commands } = setup({ events: [notMoney()] });
    expect(screen.getByText(/this message didn't move any money/)).toBeTruthy();
    fireEvent.click(button(RECORD_IT));
    await waitFor(() => {
      expect(commands.markAsMoney).toHaveBeenCalledWith({ sourceEventId: "event-hello" });
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a repeat tap the server already moved past isn't shown as an error", async () => {
    const { commands } = setup({ events: [notMoney()] });
    commands.markAsMoney.mockRejectedValueOnce(Object.assign(new Error("invalidTransition"), { code: "functions/failed-precondition" }));
    fireEvent.click(button(RECORD_IT));
    await waitFor(() => {
      expect(commands.markAsMoney).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a failed record-it says nothing changed", async () => {
    const { commands } = setup({ events: [notMoney()] });
    commands.markAsMoney.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(button(RECORD_IT));
    expect((await screen.findByRole("alert")).textContent).toBe(CHAT_COPY_RETRY_FAILED);
  });

  it("no record-it on a parser's rejected SMS or a message that is no longer parked", () => {
    setup({
      events: [
        notMoney({ id: "sms", sourceType: "sms", status: "rejected", extraction: { source: "deterministicParser", confidenceBp: 10000, notFinancialReason: "balanceOnly" } }),
        notMoney({ id: "reread", pendingReason: "awaitingClarification" }),
      ],
    });
    expect(screen.queryByRole("button", { name: RECORD_IT })).toBeNull();
  });

  it("in the demo both say only that nothing was saved", async () => {
    const { commands } = setup({ events: [typedSpend(), notMoney()] });
    commands.undoTypedSpend.mockRejectedValueOnce(new DemoUnavailableError());
    commands.markAsMoney.mockRejectedValueOnce(new DemoUnavailableError());
    fireEvent.click(button(UNDO));
    fireEvent.click(button(RECORD_IT));
    await waitFor(() => {
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([COPY.demoUnavailable, COPY.demoUnavailable]);
    });
    expect(screen.queryByText(/Undone/)).toBeNull();
  });

  it("has no axe violations", async () => {
    const { container } = setup({ events: [typedSpend(), notMoney()] });
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe("axe", () => {
  const states: [string, Parameters<typeof setup>[0]][] = [
    ["empty", {}],
    ["reading", { events: [event()] }],
    ["preview", { events: [awaiting()] }],
    ["unclassified preview", { events: [awaiting({ candidate: candidate({ kind: "unclassifiedCredit" }) })] }],
    ["foreign, undated, no account", { events: [awaiting({ resolvedAccountId: null, candidate: candidate({ currency: "USD", occurredAtMs: null }) })] }],
    ["question", { events: [event({ status: "posted", candidate: candidate() })], followUps: [followUp()] }],
    ["unknown outcome", { events: [event({ status: "pending", pendingReason: "providerOutcomeUnknown" })] }],
    ["failed", { events: [event({ status: "deadLetter", deadLetterReason: "stageFailed" })] }],
  ];

  it.each(states)("has no axe violations when %s", async (_name, state) => {
    const { container } = setup(state);
    // Contrast needs real layout, which jsdom lacks; ui-kit's token test covers the palette.
    const results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
    });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it("has no axe violations on the count, the gap and the adjust form", async () => {
    const { container } = setup({ startWith: "cashCount" });
    const run = async () =>
      (await axe.run(container, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } })).violations.map((v) => v.id);
    expect(await run()).toEqual([]);
    check("2300");
    await screen.findByText("৳700 isn't accounted for");
    expect(await run()).toEqual([]);
    fireEvent.click(button("Adjust to my count…"));
    expect(await run()).toEqual([]);
  });

  it("says a demo send was not saved instead of asking to send again", async () => {
    const { commands } = setup();
    commands.submitEvidence.mockImplementation(() => Promise.reject(new DemoUnavailableError()));
    send("Tk 500 paid");
    expect((await screen.findByRole("alert")).textContent).toBe(COPY.demoUnavailable);
  });
});
