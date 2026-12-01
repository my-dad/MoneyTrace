import { CHAT_COPY } from "../../shared/copy";
import { dhakaDayLabel } from "../../shared/dhaka-date";
import type { AccountRow, SourceEventRow } from "../../shared/read-model-gateway";

export type RecentStatus = "recorded" | "waiting" | "inProgress" | "failed";

export type RecentItem = {
  id: string;
  title: string;
  detail: string;
  amountMinor: number | null;
  atMs: number;
  status: RecentStatus;
  statusLabel: string;
  /** Where the money moved, as chips: the source, or "Transfer" with both sources (CR-008). */
  chips: string[];
};

const LABELS: Record<RecentStatus, string> = {
  recorded: "Recorded",
  waiting: "Waiting for your answer",
  inProgress: "In progress",
  failed: "Couldn't read",
};

/** Read from the server's status only; "Recorded" means the ledger confirmed it. */
function statusOf(event: SourceEventRow): RecentStatus {
  switch (event.status) {
    case "posted":
      return "recorded";
    case "pending":
      return event.pendingReason === "awaitingClarification" || event.pendingReason === "aiQuestion" ? "waiting" : "inProgress";
    case "deadLetter":
      return "failed";
    default:
      return "inProgress";
  }
}

/** Money that moved or may yet move (CR-011): not-money, not-counted and undone messages leave Recent. */
function listed(event: SourceEventRow): boolean {
  if (event.status === "rejected" || event.status === "cancelled" || event.status === "linkedAsDuplicate") return false;
  if (event.status === "pending" && event.pendingReason === "notMoney") return false;
  return !(event.status === "posted" && event.undoneAtMs !== null);
}

const preview = (text: string): string => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

/** The messages a paired transfer absorbed: the other half points at their `txn-<id>:repl` (CR-008). */
export function absorbedIntoTransfer(events: SourceEventRow[]): Set<string> {
  return new Set(
    events
      .filter((e) => e.matchKind === "transferCounterpart" && e.matchedTransactionId?.endsWith(":repl") === true)
      .map((e) => (e.matchedTransactionId ?? "").replace(/^txn-/, "").replace(/:repl$/, "")),
  );
}

export function toRecentItems(events: SourceEventRow[], accounts: AccountRow[], limit: number): RecentItem[] {
  const names = new Map(accounts.map((account) => [account.id, account.name]));
  // A paired transfer is one item: the half it absorbed (now `txn-<id>:repl`) is not listed again.
  const absorbed = absorbedIntoTransfer(events);
  // The last messages *sent*: an old SMS pasted today is the newest item, shown with its own date.
  return events
    .filter((e) => listed(e) && !absorbed.has(e.id))
    .sort((a, b) => b.receivedAtMs - a.receivedAtMs)
    .slice(0, limit)
    .map((event): RecentItem => {
      const candidate = event.candidate;
      const kind = candidate?.kind;
      const withdrawal = kind === "withdrawal";
      const kindTitle = kind === undefined ? null : CHAT_COPY.kindTitle[kind];
      const isMove = withdrawal || kind === "transfer" || kind === "cardRepayment";
      const transfer = event.matchKind === "transferCounterpart";
      const title = transfer ? "Transfer" : withdrawal ? "Bank → Cash" : ((isMove ? kindTitle : candidate?.counterparty) ?? kindTitle ?? preview(event.retainedText));
      const account = event.resolvedAccountId === null ? undefined : names.get(event.resolvedAccountId);
      const other = event.resolvedDestinationAccountId === null ? undefined : names.get(event.resolvedDestinationAccountId);
      // A paired transfer's other half: money moved from one source to another.
      const incoming = candidate !== null && (kind === "unclassifiedCredit" || kind === "income" || kind === "refund");
      const chips =
        transfer && account !== undefined && other !== undefined
          ? ["Transfer", incoming ? other : account, incoming ? account : other]
          : account === undefined
            ? []
            : [account];
      const source = withdrawal ? "ATM withdrawal" : (account ?? (event.sourceType === "sms" ? "SMS" : "Chat"));
      const atMs = candidate?.occurredAtMs ?? event.receivedAtMs;
      const status = statusOf(event);
      return {
        id: event.id,
        title,
        // A source already shown as a chip isn't repeated here; only the date is.
        detail: chips.includes(source) ? dhakaDayLabel(atMs) : `${source} · ${dhakaDayLabel(atMs)}`,
        amountMinor: candidate?.amountMinor ?? null,
        atMs,
        status,
        statusLabel: LABELS[status],
        chips,
      };
    });
}
