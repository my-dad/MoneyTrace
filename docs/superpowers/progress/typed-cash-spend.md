# Typed cash spend (CR-011) — progress

Branch: `typed-cash-spend`. Plan: `docs/superpowers/plans/2026-12-01-typed-cash-spend.md`.

- [x] Design approved (2026-12-01)
- [x] Plan written
- [x] Task 1: typedCashNote decision rule + typedCashAutoPost config (1730e5f)
- [x] Task 2: typed cash spends post themselves; CR-011 in the PRD (d0b337b)
- [x] Task 3: AI "not money" parks as notMoney; markAsMoney re-reads it (ec591e4)
- [x] Task 4: undoTypedSpend reverses a typed cash spend and its pocket draw (0154f51)
- [x] Task 5: web — Recent lists only money that moved or waits; chat Undo and "It was money — record it" (8add7dd)
- [x] Task 6: e2e typed cash spend + non-money, fake AI greeting, AGENT.md status (a1f0e66); `pnpm test:e2e` 4 passed (Docker available)
- [x] Final review fixes 1-7: Undo refuses paired/fee/move spends, bank details or unreadable source name keep a chat note waiting, web Undo hidden/named/refused copy (a2ff486); `pnpm verify` 2215 passed, `pnpm test:e2e:fixture` 12 passed
- [x] One-off cleanup (2026-12-01): migration `20261201000000_not_money_cleanup.sql` moves messages DeepSeek called "not money" before CR-011 (still waiting) to `notMoney`. Runs with the next `pnpm deploy:supabase`.
