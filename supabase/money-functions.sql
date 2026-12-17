-- KumBola: atomic money operations
--
-- Every operation that moves money, plan credits or driver earnings runs here as
-- ONE Postgres function, so it either fully happens or doesn't happen at all.
-- Balances are always changed relative to the current row value
-- (wallet_balance = wallet_balance - x), never overwritten with a number the API
-- read earlier, and rows are locked (FOR UPDATE) while they're checked. Two
-- requests arriving at the same moment can no longer both spend the same money,
-- double-pay a driver, double-refund, or both win the same job.
--
-- Safe to run more than once (create or replace). Nothing calls these until the
-- API code that uses them is deployed, so applying this file first is harmless.
--
-- Errors are raised as 'KB_<REASON>' messages; src/lib/money.ts maps them to
-- friendly API responses.

-- ---------- reference codes ----------
-- Generated in the database so two requests in the same millisecond can't clash
-- (the old Date.now() codes could). Numbering starts at 1000001: seed data and
-- earlier rows use six-digit numbers (KB-100001, OUT-482913), so seven digits
-- can never collide with them.
create sequence if not exists public.kb_ref_seq start with 1000001;
-- Move an existing sequence up too. Safe to run again: it never goes backwards.
select setval('public.kb_ref_seq', greatest(1000000, (select last_value from public.kb_ref_seq)));

create or replace function public.kb_ref(p_prefix text)
returns text
language sql
volatile
set search_path = public
as $$
  select p_prefix || '-' || nextval('public.kb_ref_seq')::text
$$;

-- ---------- 1. create a booking and pay for it ----------
-- Pays with a plan credit (p_use_plan) or from the wallet (p_amount > 0).
-- p_booking carries the descriptive fields: waste_size, waste_kind, estimated_kg,
-- municipality, address, pickup_code, preferred_time, notes.
create or replace function public.kb_create_booking(
  p_customer uuid,
  p_use_plan boolean,
  p_amount numeric,
  p_payout numeric,
  p_commission numeric,
  p_booking jsonb
)
returns public.bookings
language plpgsql
set search_path = public
as $$
declare
  v_profile public.profiles;
  v_booking public.bookings;
begin
  select * into v_profile from public.profiles where id = p_customer for update;
  if not found then
    raise exception 'KB_NOT_FOUND' using detail = 'customer';
  end if;

  if p_use_plan then
    if v_profile.plan_id is null or v_profile.plan_credits < 1 then
      raise exception 'KB_NO_PLAN_CREDITS';
    end if;
    update public.profiles set plan_credits = plan_credits - 1 where id = p_customer;
  elsif p_amount > 0 then
    if v_profile.wallet_balance < p_amount then
      raise exception 'KB_INSUFFICIENT_FUNDS'
        using detail = (p_amount - v_profile.wallet_balance)::text;
    end if;
    update public.profiles set wallet_balance = wallet_balance - p_amount where id = p_customer;
  end if;

  insert into public.bookings (
    reference, customer_id, booking_type, plan_id, waste_size, waste_kind, estimated_kg,
    municipality, address, pickup_code, preferred_time, notes,
    amount_ghs, driver_payout_ghs, commission_ghs, used_credit, status
  ) values (
    public.kb_ref('KB'),
    p_customer,
    case when p_use_plan then 'plan' else 'one_off' end,
    case when p_use_plan then v_profile.plan_id else null end,
    p_booking->>'waste_size',
    p_booking->>'waste_kind',
    (p_booking->>'estimated_kg')::numeric,
    p_booking->>'municipality',
    p_booking->>'address',
    p_booking->>'pickup_code',
    coalesce(p_booking->>'preferred_time', 'now'),
    p_booking->>'notes',
    case when p_use_plan then 0 else p_amount end,
    p_payout,
    p_commission,
    p_use_plan,
    'pending'
  )
  returning * into v_booking;

  if not p_use_plan and p_amount > 0 then
    insert into public.transactions (user_id, booking_id, type, amount_ghs, method, network, reference)
    values (p_customer, v_booking.id, 'payment', p_amount, 'momo', 'MTN MoMo', public.kb_ref('PAY'));
  end if;

  return v_booking;
end;
$$;

-- ---------- 2. a driver accepts a job ----------
-- Only one driver can win a job; a driver can't hold two active jobs.
create or replace function public.kb_accept_job(p_booking uuid, p_driver uuid)
returns public.bookings
language plpgsql
set search_path = public
as $$
declare
  v_booking public.bookings;
begin
  -- Lock the driver so the same driver accepting two jobs at once is serialised.
  perform 1 from public.profiles where id = p_driver for update;
  if not found then
    raise exception 'KB_NOT_FOUND' using detail = 'driver';
  end if;

  if exists (
    select 1 from public.bookings
    where driver_id = p_driver and status in ('assigned', 'collected')
  ) then
    raise exception 'KB_ACTIVE_JOB';
  end if;

  update public.bookings
     set driver_id = p_driver, status = 'assigned', assigned_at = now()
   where id = p_booking and status = 'pending'
  returning * into v_booking;
  if not found then
    raise exception 'KB_JOB_TAKEN';
  end if;

  return v_booking;
end;
$$;

-- ---------- 3. disposal verified: record proof and pay the driver ----------
-- Can only succeed once per booking. Earnings are added to the driver's totals.
create or replace function public.kb_verify_disposal(
  p_booking uuid,
  p_driver uuid,
  p_site text,
  p_weight_kg numeric,
  p_recyclables_kg numeric,
  p_lat numeric,
  p_lng numeric,
  p_distance_m numeric,
  p_within boolean,
  p_photo_url text,
  p_ticket text,
  p_bonus numeric,
  p_bonus_note text
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_verif public.disposal_verifications;
begin
  update public.bookings
     set status = 'verified', verified_at = now()
   where id = p_booking and driver_id = p_driver and status = 'collected'
  returning * into v_booking;
  if not found then
    raise exception 'KB_NOT_COLLECTED';
  end if;

  insert into public.disposal_verifications (
    booking_id, driver_id, site_id, weight_kg, recyclables_kg, lat, lng,
    distance_m, within_geofence, photo_url, site_ticket, status
  ) values (
    p_booking, p_driver, p_site, p_weight_kg, p_recyclables_kg, p_lat, p_lng,
    p_distance_m, p_within, p_photo_url, p_ticket, 'approved'
  )
  returning * into v_verif;

  insert into public.transactions (user_id, booking_id, type, amount_ghs, method, network, reference, note)
  values (p_driver, p_booking, 'payout', v_booking.driver_payout_ghs, 'momo', 'MTN MoMo',
          public.kb_ref('OUT'), 'Payout for ' || v_booking.reference);

  insert into public.transactions (user_id, booking_id, type, amount_ghs, method, reference, note)
  values (p_driver, p_booking, 'commission', v_booking.commission_ghs, 'platform',
          public.kb_ref('COM'), 'Platform commission for ' || v_booking.reference);

  if p_bonus > 0 then
    insert into public.transactions (user_id, booking_id, type, amount_ghs, method, reference, note)
    values (p_driver, p_booking, 'bonus', p_bonus, 'platform', public.kb_ref('BON'), p_bonus_note);
  end if;

  update public.profiles
     set total_jobs = total_jobs + 1,
         total_earnings = total_earnings + v_booking.driver_payout_ghs + greatest(p_bonus, 0)
   where id = p_driver;

  return jsonb_build_object('booking', to_jsonb(v_booking), 'verification', to_jsonb(v_verif));
end;
$$;

-- ---------- 4. cancel a booking and refund it ----------
-- Customers can cancel pending or assigned bookings. Admins can also cancel
-- collected ones (the customer is still refunded; the driver is not paid).
-- The refund happens exactly once, together with the status change.
create or replace function public.kb_cancel_booking(p_booking uuid, p_actor uuid, p_as_admin boolean)
returns public.bookings
language plpgsql
set search_path = public
as $$
declare
  v_booking public.bookings;
begin
  update public.bookings
     set status = 'cancelled', cancelled_at = now()
   where id = p_booking
     and (p_as_admin or customer_id = p_actor)
     and status = any (case when p_as_admin
                            then array['pending', 'assigned', 'collected']
                            else array['pending', 'assigned'] end)
  returning * into v_booking;
  if not found then
    raise exception 'KB_CANNOT_CANCEL';
  end if;

  if v_booking.used_credit then
    update public.profiles set plan_credits = plan_credits + 1 where id = v_booking.customer_id;
  elsif v_booking.amount_ghs > 0 then
    update public.profiles set wallet_balance = wallet_balance + v_booking.amount_ghs
     where id = v_booking.customer_id;
    insert into public.transactions (user_id, booking_id, type, amount_ghs, method, reference, note)
    values (v_booking.customer_id, p_booking, 'topup', v_booking.amount_ghs, 'refund',
            public.kb_ref('REF'), 'Refund for cancelled booking ' || v_booking.reference);
  end if;

  return v_booking;
end;
$$;

-- ---------- 5. subscribe to a plan ----------
create or replace function public.kb_subscribe_plan(p_user uuid, p_plan text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_profile public.profiles;
  v_plan public.plans;
  v_credits int;
begin
  select * into v_profile from public.profiles where id = p_user for update;
  if not found then
    raise exception 'KB_NOT_FOUND' using detail = 'account';
  end if;

  select * into v_plan from public.plans where id = p_plan and is_active;
  if not found then
    raise exception 'KB_PLAN_NOT_FOUND';
  end if;
  if v_profile.plan_id = v_plan.id then
    raise exception 'KB_ALREADY_ON_PLAN';
  end if;
  if v_profile.wallet_balance < v_plan.price_ghs then
    raise exception 'KB_INSUFFICIENT_FUNDS'
      using detail = (v_plan.price_ghs - v_profile.wallet_balance)::text;
  end if;

  v_credits := greatest(1, round(v_plan.pickups_per_month)::int);

  update public.profiles
     set wallet_balance = wallet_balance - v_plan.price_ghs,
         plan_id = v_plan.id,
         plan_credits = v_credits
   where id = p_user;

  insert into public.transactions (user_id, type, amount_ghs, method, network, reference, note)
  values (p_user, 'subscription', v_plan.price_ghs, 'momo', 'MTN MoMo', public.kb_ref('SUB'),
          v_plan.name || ', ' || v_credits || ' pickups activated');

  return jsonb_build_object('plan', to_jsonb(v_plan), 'credits', v_credits);
end;
$$;

-- ---------- 6. credit a successful top-up ----------
-- Claims the payment intent and credits the wallet in the same step, so a
-- Paystack webhook racing the browser's verify poll still credits exactly once.
create or replace function public.kb_credit_topup(p_intent uuid)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_intent public.payment_intents;
  v_balance numeric;
begin
  update public.payment_intents
     set status = 'succeeded', completed_at = now()
   where id = p_intent and status <> 'succeeded'
  returning * into v_intent;

  if not found then
    select p.wallet_balance into v_balance
      from public.payment_intents i join public.profiles p on p.id = i.user_id
     where i.id = p_intent;
    return jsonb_build_object('credited', false, 'balance', coalesce(v_balance, 0));
  end if;

  update public.profiles
     set wallet_balance = wallet_balance + v_intent.amount_ghs
   where id = v_intent.user_id
  returning wallet_balance into v_balance;

  insert into public.transactions (user_id, type, amount_ghs, method, network, reference, note)
  values (
    v_intent.user_id, 'topup', v_intent.amount_ghs,
    case when v_intent.channel = 'card' then 'card' else 'momo' end,
    v_intent.network,
    v_intent.reference,
    case when v_intent.simulated
         then coalesce(v_intent.network, 'MoMo') || ' top-up (simulated for demo)'
         else 'Wallet top-up via Paystack' || coalesce(' · ' || v_intent.network, '') end
  );

  return jsonb_build_object('credited', true, 'balance', v_balance,
                            'amount', v_intent.amount_ghs, 'user_id', v_intent.user_id,
                            'reference', v_intent.reference, 'network', v_intent.network);
end;
$$;

-- ---------- 7. admin wallet adjustment ----------
create or replace function public.kb_adjust_wallet(p_user uuid, p_amount numeric, p_reason text)
returns numeric
language plpgsql
set search_path = public
as $$
declare
  v_balance numeric;
begin
  select wallet_balance into v_balance from public.profiles where id = p_user for update;
  if not found then
    raise exception 'KB_NOT_FOUND' using detail = 'account';
  end if;
  if v_balance + p_amount < 0 then
    raise exception 'KB_BALANCE_NEGATIVE' using detail = v_balance::text;
  end if;

  update public.profiles set wallet_balance = wallet_balance + p_amount
   where id = p_user
  returning wallet_balance into v_balance;

  insert into public.transactions (user_id, type, amount_ghs, method, reference, note)
  values (p_user, 'adjustment', abs(p_amount),
          case when p_amount > 0 then 'admin_credit' else 'admin_debit' end,
          public.kb_ref('ADJ'), p_reason);

  return v_balance;
end;
$$;

-- ---------- who may call these ----------
-- Supabase exposes public functions over its REST API, and Postgres lets
-- everyone execute new functions by default. Only the server (service role)
-- may move money, so remove that default and grant the server alone.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.kb_ref(text)',
    'public.kb_create_booking(uuid, boolean, numeric, numeric, numeric, jsonb)',
    'public.kb_accept_job(uuid, uuid)',
    'public.kb_verify_disposal(uuid, uuid, text, numeric, numeric, numeric, numeric, numeric, boolean, text, text, numeric, text)',
    'public.kb_cancel_booking(uuid, uuid, boolean)',
    'public.kb_subscribe_plan(uuid, text)',
    'public.kb_credit_topup(uuid)',
    'public.kb_adjust_wallet(uuid, numeric, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end
$$;

revoke all on sequence public.kb_ref_seq from public, anon, authenticated;
grant usage, select on sequence public.kb_ref_seq to service_role;
