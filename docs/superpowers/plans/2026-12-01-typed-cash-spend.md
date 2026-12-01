# Typed Cash Spend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A cash spend typed in chat posts itself (with Undo); messages that move no money stop waiting; Recent lists only money that moved or waits for the user.

**Architecture:** One new decision rule in the existing pipeline (match fills cash + send time for a typed cash spend; decide auto-posts it). AI "not money" parks under a new pending reason `notMoney` that nothing counts as waiting; a `markAsMoney` command re-reads it. An `undoTypedSpend` command reverses the posting (and its pocket draw) through `ReverseAndReplace`. Web filters Recent and adds Undo / "It was money — record it".

**Tech Stack:** TypeScript strict, Zod, Vitest, PGlite, Next.js, pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-12-01-typed-cash-spend-design.md`

## Global Constraints

- Integer minor units only; BDT only for the new rule.
- Ledger is append-only: Undo is reversal with rationale and actor, never a delete.
- Never show "Recorded" unless the event is `posted`.
- The global `aiAutoPostThresholdBp` stays 10001; pasted bank SMS read by AI still wait.
- Copy (exact): Undo button `Undo`; undone line `Undone · nothing counted`; link `It was money — record it`; non-money line stays `COPY.notFinancial` ("Nothing recorded · this message didn't move any money").
- Each task: run `pnpm verify` before committing; update `docs/superpowers/progress/typed-cash-spend.md` (one line per finished task) and commit it with the task. No co-author lines in commits.
- Spec deviation recorded here: AI `notFinancial` parks as `pending/notMoney` (not a terminal status) so "record it" can reopen it through the normal `reopen` path; terminal statuses stay terminal.

## Review Focus

1. A typed spend whose amount matches a bank SMS posted within 24h (e.g. typed "spent 500 at shop" after the bKash SMS for 500): must wait as a duplicate candidate, not post twice. → test in Task 2.
2. A typed note DeepSeek answered with a question, then the user skipped: must wait for a tap, not auto-post. → test in Task 2.
3. Undo pressed twice / retried after a crash between the two reversals: no double reversal, ends undone. → test in Task 4.
4. "Record it" on a message DeepSeek again calls not-money: ends `awaitingClarification` (the user can Reject), never loops back to `notMoney`. → test in Task 3.
5. A typed spend with the pocket empty and cash-main at 0: posts (cash may go negative as today) and Undo restores 0. → test in Task 4.

---

### Task 1: Decision rule `typedCashNote` (domain + config)

**Files:**
- Modify: `packages/domain/src/decision/confidence-policy.ts` (DecisionInput, ConfidenceConfig, `decide`)
- Modify: `packages/contracts/src/confidence-config.ts` (schema + default)
- Test: the existing confidence-policy test file next to it; `packages/contracts/src/confidence-config.test.ts`

**Interfaces:**
- Produces: `DecisionInput.typedCashNote: boolean`; `ConfidenceConfig.typedCashAutoPost?: boolean` (absent = true); new rule name `"typedCashNote"` in the rule union.

- [ ] **Step 1: Failing tests** in the confidence-policy test:
  - `typedCashNote` with all checks clean, `source:"ai"`, `confidenceBp:0`, threshold 10001 → `{ outcome:"autoPost", rule:"typedCashNote" }`.
  - same with `config.typedCashAutoPost:false` → `{ outcome:"needsClarification", rule:"aiBelowThreshold" }`.
  - `typedCashNote:true` with `unresolvedDuplicateCandidate:true` → `duplicateCandidateUnresolved`; with `dateKnown:false` → `dateUnknown`; with `accountMappingAmbiguous` → that rule (earlier checks win).
  - contracts: default config parses with no `typedCashAutoPost`; `{typedCashAutoPost:false}` parses.
- [ ] **Step 2:** run `pnpm --filter @moneytrace/domain test` → FAIL.
- [ ] **Step 3:** add the field; in `decide`, insert `if (input.typedCashNote && config.typedCashAutoPost !== false) return { outcome: "autoPost", rule: "typedCashNote" };` immediately after the `userConfirmed` line. Update every existing `DecisionInput` construction (pass `false`).
- [ ] **Step 4:** tests pass; `pnpm verify`.
- [ ] **Step 5:** commit `feat(domain): typedCashNote decision rule`.

### Task 2: Pipeline fills cash + date for typed spends and auto-posts them; CR-011 in the PRD

**Files:**
- Create: `packages/application/src/pipeline/typed-cash.ts`
- Modify: `packages/application/src/pipeline/stages/match.ts`, `packages/application/src/pipeline/stages/decide.ts`
- Modify: `MoneyTrace_PRD_v1.0.md` (append CR-011 from the spec, Status: Accepted by Mabrur on 2026-12-01)
- Test: `packages/application/src/pipeline/advance-source-event.test.ts`

**Interfaces:**
- Consumes: Task 1's `typedCashNote` input.
- Produces: `isTypedCashSpend(event: SourceEventRecord): boolean` — true when `sourceType === "chat"`, `!isManualEntry(event)`, `extraction?.source === "ai"`, `clarifications.length === 0`, candidate kind is `purchase` or `unclassifiedDebit`, currency `BDT`, and `candidate.provider` is `undefined` or `"cash"`.

- [ ] **Step 1: Failing tests** (new `describe("typed cash spends (CR-011)")`, AI scripted as in the existing "a cash note read by AI goes to Cash" test, sent as a chat note):
  - "spent 500 at tea stall", AI `{kind:"transaction", confidenceBp:9000, candidate:{kind:"purchase", amountMinor:50_000, currency:"BDT", occurredAtMs:null, counterparty:"tea stall"}}` (no provider) → status `posted`, `resolvedAccountId:"cash-main"`, candidate `occurredAtMs === receivedAtMs`, `provider:"cash"`, expense balance +50_000.
  - AI gives `occurredAtMs` = yesterday → posted with that date.
  - after a 4,000 withdrawal SMS, typed 300 spend → pocket 3,700, cash-main 0 (pocket first).
  - provider `"bkash"` → `pending/awaitingClarification`.
  - kind `income` with no provider → pending.
  - AI question then user skips (`SKIPPED_ANSWER`) with candidate → pending, not posted (Review Focus 2).
  - a bank SMS debit of 500 posted, then typed 500 spend in the same hour → pending (duplicate candidate) (Review Focus 1).
  - pasted text with `sourceType:"sms"` read by AI as cash purchase → still pending.
  - Update the existing `cashSpend` helper / "a cash note read by AI goes to Cash" tests to the new behaviour where they now post without confirm.
- [ ] **Step 2:** run `pnpm --filter @moneytrace/application test advance-source-event` → FAIL.
- [ ] **Step 3:** match stage: when `isTypedCashSpend(event)`, before `sourceOf`, patch candidate with `provider:"cash"` if absent and `occurredAtMs: event.receivedAtMs` if null (persist via the stage's `eventPatch`, so Recent shows the date). decide stage `decisionInput`: `typedCashNote: isTypedCashSpend(event) && event.resolvedAccountId === CASH_ACCOUNT_ID`.
- [ ] **Step 4:** tests pass; `pnpm verify`.
- [ ] **Step 5:** append CR-011 to the PRD; commit `feat(pipeline): typed cash spends post themselves (CR-011)`.

### Task 3: AI "not money" parks as `notMoney`; `markAsMoney` command

**Files:**
- Modify: `packages/domain/src/pipeline/source-event.ts` (`PendingReason` + `"notMoney"`)
- Modify: `packages/contracts/src/firestore/collections.ts:151` (enum)
- Modify: `packages/application/src/pipeline/stages/interpret.ts`, `stages/decide.ts` (remove the AI branch of the notFinancial check; the parser branch stays `rejected`)
- Modify: `packages/application/src/source-event-guards.ts` (new `decideMarkAsMoney`), `ports/source-event-repository.ts` (`markAsMoney`), `packages/infrastructure/src/firestore/firestore-source-event-repository.ts`
- Create: `packages/application/src/use-cases/mark-as-money.ts`
- Modify: `packages/contracts/src/commands/evidence.ts` + `registry.ts`, `apps/functions/src/callable/source-event-commands.ts` + `registry.ts`, `apps/functions/src/composition.ts`
- Test: `advance-source-event.test.ts`, `packages/contracts/src/commands/registry.test.ts`, the repository contract test for source events, `/api` command tests where the others live

**Interfaces:**
- Produces: `PendingReason` includes `"notMoney"`; command `markAsMoney` request `{ sourceEventId: string }` response `{ status: "pending" }`; repo `markAsMoney(ownerId, id, nowMs): Promise<"applied" | "stale">`.
- Constant: `MONEY_CLAIM = { question: "Did this move money?", answer: "Yes, it was money" }` exported from `source-event-guards.ts`.

- [ ] **Step 1: Failing tests:**
  - interpret: AI `notFinancial` on a note → `pending`, `pendingReason:"notMoney"`, `parkedStage:"interpret"`, `notFinancialReason` kept.
  - parser `notFinancial` (promo SMS from corpus) → still `rejected`.
  - `markAsMoney` then AI returns a cash purchase → event re-interpreted with `MONEY_CLAIM` in the clarifications sent to the AI, and ends `pending/awaitingClarification` (clarifications non-empty, so no auto-post).
  - `markAsMoney` then AI says `notFinancial` again → `pending/awaitingClarification` (Review Focus 4).
  - `markAsMoney` on an event not `pending/notMoney` → `invalidTransition`; another owner's event → `resourceNotFound`.
  - registry test lists `markAsMoney`.
- [ ] **Step 2:** run them → FAIL.
- [ ] **Step 3:** interpret: AI `notFinancial` returns `{ nextStatus:"pending", pendingReason:"notMoney", eventPatch:{candidate:null, extraction:{…, notFinancialReason}} }`, unless the clarifications already contain `MONEY_CLAIM`, then `awaitUser(...)`. `decideMarkAsMoney`: only `pending/notMoney` with no claim; appends `MONEY_CLAIM` as an answered clarification (`askedAtMs = answeredAtMs = nowMs`), sets `parkedStage:"interpret"`. Use case: `markAsMoney` then `reopen` (as `ConfirmCandidate` does), throwing `invalidTransition` on `stale`.
- [ ] **Step 4:** tests pass; `pnpm verify`.
- [ ] **Step 5:** commit `feat(pipeline): messages that move no money stop waiting; "It was money" re-reads them`.

### Task 4: `undoTypedSpend` command

**Files:**
- Create: `packages/application/src/use-cases/undo-typed-spend.ts` (+ test beside it)
- Modify: `source-event-guards.ts` (`decideUndo`), repository port + adapter (`markUndone`), `ports/source-event-repository.ts` record field `undoneAtMs: number | null`, `packages/contracts/src/firestore/collections.ts` (field, optional/nullable, old docs parse)
- Modify: contracts commands + registry, functions callable registry + composition

**Interfaces:**
- Produces: command `undoTypedSpend` request `{ sourceEventId: string }` response `{ status: "undone" | "alreadyUndone" }`; `SourceEventRecord.undoneAtMs`.

- [ ] **Step 1: Failing tests:**
  - typed 500 spend after a 4,000 withdrawal → undo → expense balance back to 0, pocket back to 4,000, cash-main 0; `txn-<id>` state `reversed`; reversal rationale `"Undone by the user"`, actor = owner; event `undoneAtMs` set, status still `posted`.
  - undo twice → second returns `alreadyUndone`, one reversal per transaction (Review Focus 3).
  - crash simulation: pocket reversal done, event not marked → undo again completes, no second pocket reversal.
  - empty pocket, cash-main 0 → posts, undo → cash-main 0 (Review Focus 5).
  - refused (`invalidTransition`): an SMS event; a `pending` event; a manual cash income; a paired transfer (`matchKind:"transferCounterpart"`). Other owner → `resourceNotFound`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** allowed when `status==="posted"`, `sourceType==="chat"`, not manual entry, `extraction.source==="ai"`, `matchKind` not `transferCounterpart`. If `txn-<id>-pocket` exists and is posted, `ReverseAndReplace` it with key `undo-pocket-<id>`, `replacement:null`; then `txn-<id>` with key `undo-<id>`; both rationale `"Undone by the user"`. Each is idempotent, so a retry finishes. Then `markUndone`. `alreadyUndone` when `undoneAtMs !== null`.
- [ ] **Step 4:** tests pass; `pnpm verify`.
- [ ] **Step 5:** commit `feat: Undo a typed cash spend`.

### Task 5: Web — Recent filter, chat lines, Undo, "record it"

**Files:**
- Modify: `apps/web/src/features/dashboard/recent-items.ts`, `apps/web/src/features/chat/chat-view-model.ts`, `EvidenceBubble.tsx`, `apps/web/src/shared/copy.ts`, `apps/web/src/shared/commands.ts`, `apps/web/src/shared/read-model-gateway.ts` (row fields `undoneAtMs`, pending reason), fixture/demo data if it types pending reasons
- Test: `recent-items` test, `chat-view-model.test.ts`, `ChatScreen.test.tsx`

**Interfaces:**
- Consumes: commands `markAsMoney`, `undoTypedSpend`; `pendingReason:"notMoney"`; `undoneAtMs`.

- [ ] **Step 1: Failing tests:**
  - `toRecentItems` drops events with status `rejected`, `cancelled`, `linkedAsDuplicate`, `pending/notMoney`, and posted with `undoneAtMs !== null`; keeps posted, waiting, in-progress, failed. `limit` applies after filtering.
  - `chatOutcome`: `pending/notMoney` → `"noChange"`; posted + undone → `"noChange"` with copy `Undone · nothing counted`. `chatStatusCopy` for `pending/awaitingClarification` with an AI `notFinancialReason` (after record-it) → `COPY.awaitingClarification`, not `notFinancial`.
  - ChatScreen: posted chat AI note shows `Undo`; clicking calls `undoTypedSpend({sourceEventId})`; `pending/notMoney` shows `It was money — record it` calling `markAsMoney`; neither appears for SMS events or in demo mode beyond `COPY.demoUnavailable`.
  - Waiting badge does not count `notMoney`.
- [ ] **Step 2:** run `pnpm --filter web test` → FAIL.
- [ ] **Step 3:** implement; Undo visible when `status==="posted" && sourceType==="chat" && extraction?.source==="ai" && undoneAtMs===null && matchKind!=="transferCounterpart"`.
- [ ] **Step 4:** `pnpm verify`, `pnpm --filter web build`, `pnpm test:e2e:fixture` pass.
- [ ] **Step 5:** commit `feat(web): typed spends show Undo; non-money and not-counted messages leave Recent`.

### Task 6: End-to-end and docs

**Files:**
- Modify: e2e fake AI / browser suite where chat notes are exercised (`pnpm test:e2e` setup), `AGENT.md` project status (one sentence), `docs/superpowers/progress/typed-cash-spend.md`

- [ ] **Step 1:** e2e test: type "spent 500 at tea stall" (fake AI returns a cash purchase without provider/date) → chat shows "Recorded · saved" and Undo; Recent shows it; Undo → "Undone · nothing counted" and gone from Recent. Type "hello" (fake AI `notFinancial`) → "Nothing recorded…", not in Recent.
- [ ] **Step 2:** run `pnpm test:e2e` (needs Docker) → pass. If Docker is unavailable, say so in the progress file.
- [ ] **Step 3:** AGENT.md status line: typed cash spends (CR-011) built on branch `typed-cash-spend`; needs `pnpm deploy:supabase` after merge (it changes `/api`).
- [ ] **Step 4:** commit `test(e2e): typed cash spend and non-money messages; docs`.
