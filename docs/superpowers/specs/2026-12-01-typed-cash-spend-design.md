# Typed cash spends save themselves; non-money messages leave Recent

Date: 2026-12-01 · Status: approved by Mabrur on 2026-12-01 · Size: small change · Change request: CR-011 (below)

## Intent

Mabrur types "spent 500 taka at the tea stall" in the chat and expects it recorded as a cash
expense. Today it never is without more taps, and the reply reads "Waiting for your answer · not
saved yet", which looks like a failure. Separately, messages that move no money (chit-chat,
promos, declined payments, duplicates) clutter the dashboard's Recent list.

## What happens today (found by tracing the flow)

A typed note goes to DeepSeek (no bank parser matches), and three rules each park it:

1. `aiAutoPostThresholdBp` is 10001: no AI reading ever posts itself.
2. The prompt forbids guessing a date; no date gives `dateUnknown` → waits.
3. Cash is chosen only if DeepSeek returns `sourceName: "Cash"`; with no source → which account? → waits.

Bug: when DeepSeek says `notFinancial`, the event is parked `pending/awaitingClarification`
(counted in the waiting badge, listed in Recent as "Waiting for your answer") while the chat
line says "Nothing recorded · this message didn't move any money".

## Goals

- A typed chat note that DeepSeek reads as a spend with an amount, naming no account or naming
  cash, is **posted at once** as a cash expense: account `cash-main` (withdrawn pocket first, as
  today), dated from the note if it says ("yesterday", "on 28th"), otherwise the time it was sent;
  merchant from the note. The reply says "Recorded · saved" with an **Undo**.
- Undo reverses the posting (and its pocket move) with an audit trail; never a delete.
- A message DeepSeek reads as not about money: nothing saved, not waiting, not in the badge. The
  chat keeps the message with "Nothing recorded · this message didn't move any money" and a small
  **"It was money — record it"** link as the safety net against a wrong reading.
- Recent lists only items that moved money or wait for the user: `posted` and `pending` (and
  in-progress) events. `rejected`, `cancelled`, `linkedAsDuplicate` and non-money messages are
  left out. They stay in the chat history.

## Non-goals

- Typed notes naming a bank or wallet ("paid 500 by bKash") still wait for one tap: the SMS for
  the same spend usually arrives later, and a wrong AI date/amount could count it twice.
- Typed income ("got 2000 from dad") still waits; the "+ Add cash income" form covers it.
- Pasted bank SMS read by DeepSeek still wait for a tap. The global threshold stays 10001.
- No fixed-pattern parser for typed notes.

## Anti-goals

- A spend counted twice, or a guessed amount posted. Duplicate candidates still wait.
- Saying "Recorded" before the ledger confirms it.
- A real spend silently vanishing because DeepSeek misread it.

## Approaches (Mabrur picked 1)

1. **One new rule in the existing pipeline (picked).** In decide, a chat-typed, AI-read spend
   (`purchase` or `unclassifiedDebit`) with provider cash or none auto-posts. Our code, not
   DeepSeek, fills the account (`cash-main`) and the date (send time) when missing. Dedup, the
   pocket rule, merchant and sector tags all still apply. Smallest change; reuses everything.
2. A separate typed-spend command like `recordCashIncome`. Rejected: a second route into the
   ledger with its own dedup, which drifts from fixes to the main route.
3. Deterministic patterns for typed notes. Rejected: notes vary too much (Banglish, "tea 50").

## Decisions

- Auto-post requires: `sourceType: "chat"`, extraction source `ai`, DeepSeek returned
  `kind: "transaction"` (a question means doubt and still asks), candidate kind `purchase` or
  `unclassifiedDebit`, provider `cash` or absent, BDT, no unresolved duplicate, invariants pass.
  Every other existing check runs first and still wins.
- Provider absent on such a note is set to `cash` by our code; a null date becomes the send time
  (rule recorded in the decision record, e.g. `typedCashNote`).
- AI `notFinancial` (typed or pasted) ends as a final no-change status instead of
  `pending/awaitingClarification`; deterministic-parser `notFinancial` is unchanged (`rejected`).
- "It was money — record it" brings the message back as waiting with the preview card, so the
  user fills amount and account and taps Record.

## Calls left to the builder (Claude's, Mabrur can override)

- No confidence threshold for the typed-cash rule: DeepSeek signals doubt by asking, and Undo
  exists. Name the rule and a config flag so it can be switched off.
- Undo: reuse the existing reversal (`ReverseAndReplace` / correction path) or add a small
  `undoTypedSpend` command, whichever keeps the pocket move reversed atomically with the expense.
- Undo stays available on the chat reply; no time limit.
- The prompt may be bumped to `interpret-v3` to say typed notes are usually cash, but the code
  defaults decide, not the prompt.
- Copy for Undo and the "record it" link, in the existing `COPY` style.

## CR-011 (to add to the PRD)

| Field | Record |
|---|---|
| Proposed change | A cash spend the user types in chat, read by DeepSeek, naming no account or naming cash, posts at once to cash with an Undo, instead of waiting for confirmation. Our code fills cash and the send time when missing. Messages that move no money no longer wait and are left out of Recent, as are not-counted items. |
| Rationale | Mabrur, 2026-12-01: typed "spent 500 taka at …" should record as a cash expense; non-transactional messages "should not record and also … shouldn't be on the list". |
| Kept unchanged | Every accounting invariant; ledger writes only through `/api` and deterministic posting code; dedup; pocket-first cash; bank SMS read by AI still wait; integer money. |
| Security / cost impact | No new data or calls. Risk: an AI misreading of a typed note posts a wrong cash spend; bounded by the narrow rule, the visible "Recorded" reply and Undo (audited reversal). |
| Acceptance criteria | Tests: "spent 500 at tea stall" posts a 500 cash expense dated at send time; "yesterday" dates it yesterday; withdrawn pocket drawn first; "paid 500 by bKash" waits; typed income waits; a DeepSeek question still asks; a duplicate candidate waits; Undo reverses expense and pocket move with audit; AI notFinancial is not waiting, not in the badge, not in Recent, and "record it" brings it back; rejected/cancelled/duplicate events are not in Recent. |
