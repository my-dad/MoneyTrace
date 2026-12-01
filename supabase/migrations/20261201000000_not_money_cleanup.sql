-- CR-011 one-off cleanup. Before CR-011, a message DeepSeek read as "not about money" was parked
-- waiting for the user (pending / awaitingClarification, no reading). New ones park as `notMoney`,
-- which nothing counts as waiting and Recent leaves out. This moves the old ones there too, exactly
-- as the interpret stage now parks them: re-read at interpret if the user says "It was money".
-- Only unclaimed AI not-money messages with room for the user's claim (fewer than 3 answers) move.
-- No ledger change. Safe to run again: moved rows no longer match.
update public.docs
set data = data
      || jsonb_build_object(
           'pendingReason', 'notMoney',
           'parkedStage', 'interpret',
           'version', (data ->> 'version')::bigint + 1
         ),
    updated_at = now()
where collection_id = 'sourceEvents'
  and data ->> 'status' = 'pending'
  and data ->> 'pendingReason' = 'awaitingClarification'
  and jsonb_typeof(data -> 'candidate') = 'null'
  and jsonb_typeof(data -> 'claim') = 'null'
  and data -> 'extraction' ->> 'source' = 'ai'
  and data -> 'extraction' ? 'notFinancialReason'
  and coalesce((data ->> 'userConfirmed')::boolean, false) = false
  and coalesce(jsonb_array_length(data -> 'clarifications'), 0) < 3;
