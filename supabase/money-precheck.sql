-- KumBola: money safety pre-check (READ ONLY, changes nothing)
-- Run in the Supabase SQL editor before supabase/money-constraints.sql.
-- Every count should be 0. If one isn't, the matching safety rule would fail
-- to apply: send the result to whoever is applying the migration first.

select 'negative wallet balances' as check, count(*) as problems
  from public.profiles where wallet_balance < 0
union all
select 'negative plan credits', count(*)
  from public.profiles where plan_credits < 0
union all
select 'bookings with more than one disposal verification', count(*)
  from (select booking_id from public.disposal_verifications
        group by booking_id having count(*) > 1) d
union all
select 'transaction references used more than once', count(*)
  from (select reference from public.transactions
        where reference is not null
        group by reference having count(*) > 1) t;
