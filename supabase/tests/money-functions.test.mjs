// Tests for supabase/money-functions.sql and money-constraints.sql on a throwaway
// in-memory Postgres (PGlite). Touches no real database.
//
// Run:  npm i --no-save @electric-sql/pglite && node supabase/tests/money-functions.test.mjs
// (or set PGLITE_PATH to a pglite dist/index.js installed elsewhere)
//
// PGlite is a single connection, so this checks the logic: amounts, double
// calls, refunds, rollbacks, permissions and constraints. True simultaneous
// requests need a real Postgres: see scripts/race-money.ts.

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const pglitePath = process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite'
const { PGlite } = await import(pglitePath)

const db = new PGlite()
let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  ok   ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name} ${detail}`)
  }
}
const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const val = async (sql, params) => Object.values((await one(sql, params)) ?? {})[0]
async function err(sql, params) {
  try {
    await db.query(sql, params)
    return null
  } catch (e) {
    return e.message
  }
}

// ---------- Supabase stand-ins, then the real schema and migration ----------
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql as 'select null::uuid';
`)
async function apply(file) {
  // PGlite ships without pgcrypto; gen_random_uuid() is built into Postgres 13+.
  const sql = readFileSync(join(root, 'supabase', file), 'utf8').replace(/create extension[^;]*;/gi, '')
  try {
    await db.exec(sql)
  } catch (e) {
    console.error(`Setup failed applying ${file}: ${e.message}${e.detail ? ` (${e.detail})` : ''}`)
    process.exit(2)
  }
}
await apply('schema.sql')
await apply('money-functions.sql')
await apply('money-constraints.sql')
// Applying twice must be harmless.
await apply('money-functions.sql')
await apply('money-constraints.sql')

const C = '00000000-0000-0000-0000-00000000000c' // customer
const D1 = '00000000-0000-0000-0000-0000000000d1' // driver 1
const D2 = '00000000-0000-0000-0000-0000000000d2' // driver 2
await db.exec(`
  insert into public.plans (id, name, price_ghs, pickups_per_month) values ('basic', 'Basic', 50, 4);
  insert into public.disposal_sites (id, name, type, lat, lng) values ('site1', 'Site 1', 'landfill', 6.7, -1.6);
  insert into auth.users (id) values ('${C}'), ('${D1}'), ('${D2}');
  insert into public.profiles (id, role, full_name, wallet_balance) values ('${C}', 'customer', 'Ama', 30);
  insert into public.profiles (id, role, full_name, vetting_status, is_online) values
    ('${D1}', 'driver', 'Kwame', 'approved', true), ('${D2}', 'driver', 'Yaw', 'approved', true);
`)
const booking = (size = 'standard_bin') =>
  JSON.stringify({
    waste_size: size, waste_kind: 'general', estimated_kg: 40, municipality: 'Suame',
    address: 'House 12', pickup_code: '1234', preferred_time: 'now', notes: null,
  })
const create = (usePlan, amount, size) =>
  one('select * from public.kb_create_booking($1, $2, $3, $4, $5, $6)', [C, usePlan, amount, amount * 0.85, amount * 0.15, booking(size)])
const balance = () => val(`select wallet_balance::float from public.profiles where id = $1`, [C])
const credits = () => val(`select plan_credits from public.profiles where id = $1`, [C])

// Demo data (supabase/seed.ts) already holds bookings numbered from KB-100001.
await db.exec(`insert into public.bookings (reference, customer_id, municipality, address, pickup_code, status)
  values ('KB-100001', '${C}', 'Suame', 'Seeded', '0000', 'cancelled')`)

console.log('\n1. Booking paid from the wallet')
const b1 = await create(false, 20)
check('booking created with a DB reference', /^KB-\d+$/.test(b1.reference), b1.reference)
check('wallet charged: 30 -> 10', (await balance()) === 10)
check('payment recorded once', (await val(`select count(*)::int from public.transactions where booking_id = $1 and type = 'payment'`, [b1.id])) === 1)
let e = await err('select public.kb_create_booking($1, false, 20, 17, 3, $2)', [C, booking()])
check('second booking with only GHS 10 is refused', e?.includes('KB_INSUFFICIENT_FUNDS'), e)
check('refused booking charged nothing', (await balance()) === 10)
check('refused booking created nothing', (await val(`select count(*)::int from public.bookings where address <> 'Seeded'`)) === 1)
e = await err('select public.kb_create_booking($1, false, 5, 4.25, 0.75, $2)', [C, booking('not_a_size')])
check('failure after charging rolls the charge back', e !== null && (await balance()) === 10, e)

console.log('\n2. Booking paid with a plan credit')
await db.query(`update public.profiles set plan_id = 'basic', plan_credits = 1 where id = $1`, [C])
const b2 = await create(true, 0)
check('plan booking uses a credit: 1 -> 0', (await credits()) === 0 && b2.used_credit === true)
check('plan booking does not touch the wallet', (await balance()) === 10)
e = await err('select public.kb_create_booking($1, true, 0, 10, 2, $2)', [C, booking()])
check('no credits left -> refused', e?.includes('KB_NO_PLAN_CREDITS'), e)

console.log('\n3. Accepting jobs')
const a1 = await one('select * from public.kb_accept_job($1, $2)', [b1.id, D1])
check('driver 1 wins the job', a1.driver_id === D1 && a1.status === 'assigned')
e = await err('select public.kb_accept_job($1, $2)', [b1.id, D2])
check('driver 2 is told the job was taken', e?.includes('KB_JOB_TAKEN'), e)
check('job still belongs to driver 1', (await val(`select driver_id from public.bookings where id = $1`, [b1.id])) === D1)
e = await err('select public.kb_accept_job($1, $2)', [b2.id, D1])
check('driver 1 cannot hold two active jobs', e?.includes('KB_ACTIVE_JOB'), e)

console.log('\n4. Disposal verification and payout')
await db.query(`update public.bookings set status = 'collected' where id = $1`, [b1.id])
const verify = () =>
  db.query(
    `select public.kb_verify_disposal($1, $2, 'site1', 40, 10, 6.7, -1.6, 12.5, true, '/x.jpg', 'TKT-1', 5, '10 kg recyclables') as r`,
    [b1.id, D1],
  )
const v1 = (await verify()).rows[0].r
check('verification returns booking and proof', v1.booking.status === 'verified' && v1.verification.site_id === 'site1')
const d1 = await one(`select total_jobs, total_earnings::float from public.profiles where id = $1`, [D1])
check('driver totals added: 1 job, GHS 22 (17 payout + 5 bonus)', d1.total_jobs === 1 && d1.total_earnings === 22, JSON.stringify(d1))
check('payout, commission and bonus recorded', (await val(`select count(*)::int from public.transactions where booking_id = $1 and type in ('payout','commission','bonus')`, [b1.id])) === 3)
e = (await verify().then(() => null, (x) => x.message))
check('second verification refused', e?.includes('KB_NOT_COLLECTED'), e)
check('driver paid exactly once', (await val(`select count(*)::int from public.transactions where booking_id = $1 and type = 'payout'`, [b1.id])) === 1)
e = await err(`insert into public.disposal_verifications (booking_id, driver_id, site_id) values ($1, $2, 'site1')`, [b1.id, D1])
check('safety rule: one verification per booking', e?.includes('duplicate') || e?.includes('unique'), e)

console.log('\n5. Cancelling and refunding')
await db.query(`update public.profiles set wallet_balance = 30 where id = $1`, [C])
const b3 = await create(false, 20)
await one('select * from public.kb_cancel_booking($1, $2, false)', [b3.id, C])
check('wallet refunded: 10 -> 30', (await balance()) === 30)
e = await err('select public.kb_cancel_booking($1, $2, false)', [b3.id, C])
check('second cancel refused, no second refund', e?.includes('KB_CANNOT_CANCEL') && (await balance()) === 30, e)
await one('select * from public.kb_cancel_booking($1, $2, false)', [b2.id, C])
check('cancelled plan booking returns the credit: 0 -> 1', (await credits()) === 1)
const b4 = await create(false, 20)
await db.query(`update public.bookings set status = 'collected' where id = $1`, [b4.id])
e = await err('select public.kb_cancel_booking($1, $2, false)', [b4.id, C])
check('customer cannot cancel after collection', e?.includes('KB_CANNOT_CANCEL'), e)
await one('select * from public.kb_cancel_booking($1, null, true)', [b4.id])
check('admin cancel after collection refunds the customer', (await balance()) === 30)
const other = '00000000-0000-0000-0000-0000000000ff'
const b5 = await create(false, 20)
e = await err('select public.kb_cancel_booking($1, $2, false)', [b5.id, other])
check("someone else can't cancel the customer's booking", e?.includes('KB_CANNOT_CANCEL'), e)

console.log('\n6. Plan subscription')
await db.query(`update public.profiles set plan_id = null, plan_credits = 0, wallet_balance = 40 where id = $1`, [C])
e = await err(`select public.kb_subscribe_plan($1, 'basic')`, [C])
check('subscription refused with GHS 40 for a GHS 50 plan', e?.includes('KB_INSUFFICIENT_FUNDS') && (await balance()) === 40, e)
await db.query(`update public.profiles set wallet_balance = 60 where id = $1`, [C])
const s1 = (await one(`select public.kb_subscribe_plan($1, 'basic') as r`, [C])).r
check('subscription charges GHS 50 and gives 4 pickups', (await balance()) === 10 && (await credits()) === 4 && s1.credits === 4)
e = await err(`select public.kb_subscribe_plan($1, 'basic')`, [C])
check('subscribing to the same plan again is refused', e?.includes('KB_ALREADY_ON_PLAN') && (await balance()) === 10, e)
e = await err(`select public.kb_subscribe_plan($1, 'nope')`, [C])
check('unknown plan refused', e?.includes('KB_PLAN_NOT_FOUND'), e)

console.log('\n7. Paystack top-up')
const intent = await one(
  `insert into public.payment_intents (user_id, reference, amount_ghs, network) values ($1, 'PSK-1', 15, 'MTN MoMo') returning id`,
  [C],
)
const t1 = (await one('select public.kb_credit_topup($1) as r', [intent.id])).r
check('top-up credits the wallet: 10 -> 25', t1.credited === true && (await balance()) === 25)
const t2 = (await one('select public.kb_credit_topup($1) as r', [intent.id])).r
check('webhook + browser both finishing credits only once', t2.credited === false && t2.balance === 25 && (await balance()) === 25)
check('one ledger entry for the top-up', (await val(`select count(*)::int from public.transactions where reference = 'PSK-1'`)) === 1)

console.log('\n8. Admin wallet adjustment')
e = await err('select public.kb_adjust_wallet($1, -100, $2)', [C, 'test'])
check('debit below zero refused', e?.includes('KB_BALANCE_NEGATIVE') && (await balance()) === 25, e)
const nb = await val('select public.kb_adjust_wallet($1, 5, $2)::float', [C, 'goodwill'])
check('credit adds GHS 5 and returns the new balance', nb === 30 && (await balance()) === 30)

console.log('\n9. Safety rules and permissions')
e = await err(`update public.profiles set wallet_balance = -1 where id = $1`, [C])
check('database refuses a negative balance', e?.includes('profiles_wallet_balance_nonnegative'), e)
e = await err(`update public.profiles set plan_credits = -1 where id = $1`, [C])
check('database refuses negative credits', e?.includes('profiles_plan_credits_nonnegative'), e)
for (const fn of ['kb_adjust_wallet(uuid,numeric,text)', 'kb_create_booking(uuid,boolean,numeric,numeric,numeric,jsonb)', 'kb_credit_topup(uuid)']) {
  const anon = await val(`select has_function_privilege('anon', 'public.${fn}', 'execute')`)
  const authd = await val(`select has_function_privilege('authenticated', 'public.${fn}', 'execute')`)
  const svc = await val(`select has_function_privilege('service_role', 'public.${fn}', 'execute')`)
  check(`only the server can call ${fn.split('(')[0]}`, !anon && !authd && svc, JSON.stringify({ anon, authd, svc }))
}
const refs = await val(`select count(*) - count(distinct reference) from public.transactions where reference is not null`)
check('every transaction reference is unique', Number(refs) === 0)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
