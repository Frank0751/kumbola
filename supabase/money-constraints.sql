-- KumBola: money safety rules
--
-- Apply AFTER the API code that uses supabase/money-functions.sql is live, and
-- after supabase/money-precheck.sql shows 0 problems. These are the safety net:
-- even if some code path is wrong, the database refuses to store a negative
-- balance, a negative credit count, a second verification for the same booking,
-- or a duplicated transaction reference.
--
-- Safe to run more than once.

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_wallet_balance_nonnegative') then
    alter table public.profiles
      add constraint profiles_wallet_balance_nonnegative check (wallet_balance >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_plan_credits_nonnegative') then
    alter table public.profiles
      add constraint profiles_plan_credits_nonnegative check (plan_credits >= 0) not valid;
  end if;
end
$$;

-- Check existing rows too (fails, and changes nothing, if any row breaks the rule).
alter table public.profiles validate constraint profiles_wallet_balance_nonnegative;
alter table public.profiles validate constraint profiles_plan_credits_nonnegative;

create unique index if not exists disposal_verifications_one_per_booking
  on public.disposal_verifications (booking_id);

create unique index if not exists transactions_reference_unique
  on public.transactions (reference) where reference is not null;
