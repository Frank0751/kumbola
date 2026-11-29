// Race test for the atomic money functions (supabase/money-functions.sql) on a
// REAL Postgres. Fires bursts of simultaneous calls and checks that exactly one
// wins each time, then deletes everything it created.
//
// NEVER point this at production. It creates and deletes test accounts.
// Use a separate Supabase project (the free tier is fine) with schema.sql and
// money-functions.sql applied.
//
// Run (Node 22.6+ strips the types itself):
//   RACE_TEST_CONFIRM=not-production node --env-file=.env.race scripts/race-money.ts
// .env.race needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for the
// test project. Keep that file out of git.
import { createClient } from '@supabase/supabase-js'

if (process.env.RACE_TEST_CONFIRM !== 'not-production') {
  console.error('Refusing to run: set RACE_TEST_CONFIRM=not-production after checking the URL is a test project.')
  process.exit(2)
}
const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
if (!url || !key) {
  console.error('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for the TEST project.')
  process.exit(2)
}
const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
const BURST = 10
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)}`)
}
const burst = <T>(fn: () => PromiseLike<T>) => Promise.all(Array.from({ length: BURST }, () => fn()))
const wins = (rs: { error: unknown }[]) => rs.filter((r) => !r.error).length

const run = Date.now().toString(36)
const userIds: string[] = []
async function makeUser(role: 'customer' | 'driver', extra: Record<string, unknown>) {
  const { data, error } = await db.auth.admin.createUser({
    email: `race-${role}-${run}-${userIds.length}@example.invalid`,
    password: `race-${crypto.randomUUID()}`,
    email_confirm: true,
  })
  if (error || !data.user) throw error ?? new Error('createUser failed')
  userIds.push(data.user.id)
  const { error: pErr } = await db.from('profiles').insert({ id: data.user.id, role, full_name: `Race ${role}`, ...extra })
  if (pErr) throw pErr
  return data.user.id
}
const balanceOf = async (id: string) =>
  Number((await db.from('profiles').select('wallet_balance').eq('id', id).single()).data?.wallet_balance)
const bookingFields = {
  waste_size: 'standard_bin', waste_kind: 'general', estimated_kg: 40, municipality: 'Suame',
  address: 'Race test', pickup_code: '1234', preferred_time: 'now', notes: null,
}
const newBooking = (customer: string, amount: number) =>
  db.rpc('kb_create_booking', {
    p_customer: customer, p_use_plan: false, p_amount: amount,
    p_payout: amount * 0.85, p_commission: amount * 0.15, p_booking: bookingFields,
  })

try {
  const customer = await makeUser('customer', { wallet_balance: 20 })
  const driverA = await makeUser('driver', { vetting_status: 'approved', is_online: true })
  const driverB = await makeUser('driver', { vetting_status: 'approved', is_online: true })
  const { data: site } = await db.from('disposal_sites').select('id').limit(1).single()
  if (!site) throw new Error('The test project needs at least one disposal_sites row (run supabase/seed.ts there).')

  console.log(`\n1. ${BURST} simultaneous GHS 20 bookings with GHS 20 in the wallet`)
  const r1 = await burst(() => newBooking(customer, 20))
  check('exactly one booking goes through', wins(r1) === 1, wins(r1))
  check('wallet ends at 0, never negative', (await balanceOf(customer)) === 0, await balanceOf(customer))
  const booked = r1.find((r) => !r.error)!.data as { id: string }

  console.log(`\n2. ${BURST} simultaneous accepts of one job by two drivers`)
  const r2 = await burst(() => db.rpc('kb_accept_job', { p_booking: booked.id, p_driver: Math.random() < 0.5 ? driverA : driverB }))
  check('exactly one driver wins', wins(r2) === 1, wins(r2))

  console.log(`\n3. ${BURST} simultaneous disposal verifications`)
  const { data: job } = await db.from('bookings').select('driver_id').eq('id', booked.id).single()
  await db.from('bookings').update({ status: 'collected' }).eq('id', booked.id)
  const r3 = await burst(() =>
    db.rpc('kb_verify_disposal', {
      p_booking: booked.id, p_driver: job!.driver_id, p_site: site.id, p_weight_kg: 40, p_recyclables_kg: 0,
      p_lat: 0, p_lng: 0, p_distance_m: 1, p_within: true, p_photo_url: null, p_ticket: 'RACE', p_bonus: 0, p_bonus_note: '',
    }),
  )
  check('exactly one verification succeeds', wins(r3) === 1, wins(r3))
  const payouts = (await db.from('transactions').select('id').eq('booking_id', booked.id).eq('type', 'payout')).data ?? []
  check('driver is paid exactly once', payouts.length === 1, payouts.length)

  console.log(`\n4. ${BURST} simultaneous cancels of one booking`)
  await db.rpc('kb_adjust_wallet', { p_user: customer, p_amount: 20, p_reason: 'race test' })
  const second = (await newBooking(customer, 20)).data as { id: string }
  const r4 = await burst(() => db.rpc('kb_cancel_booking', { p_booking: second.id, p_actor: customer, p_as_admin: false }))
  check('exactly one cancel succeeds', wins(r4) === 1, wins(r4))
  check('refunded exactly once: wallet back to 20', (await balanceOf(customer)) === 20, await balanceOf(customer))

  console.log(`\n5. ${BURST} simultaneous top-up confirmations (webhook + browser)`)
  const { data: intent } = await db
    .from('payment_intents')
    .insert({ user_id: customer, reference: `RACE-${run}`, amount_ghs: 15, simulated: true })
    .select('id')
    .single()
  const r5 = await burst(() => db.rpc('kb_credit_topup', { p_intent: intent!.id }))
  const credited = r5.filter((r) => (r.data as { credited?: boolean } | null)?.credited).length
  check('credited exactly once', credited === 1, credited)
  check('wallet is 35, not more', (await balanceOf(customer)) === 35, await balanceOf(customer))

  console.log(`\n6. ${BURST} simultaneous GHS -10 admin debits on GHS 35`)
  const r6 = await burst(() => db.rpc('kb_adjust_wallet', { p_user: customer, p_amount: -10, p_reason: 'race test' }))
  check('only three debits fit', wins(r6) === 3, wins(r6))
  check('wallet ends at 5, never negative', (await balanceOf(customer)) === 5, await balanceOf(customer))
} catch (e) {
  failed++
  console.error('\nRace test crashed:', e)
} finally {
  // Delete everything this run created, children first.
  for (const id of userIds) {
    const bookings = (await db.from('bookings').select('id').or(`customer_id.eq.${id},driver_id.eq.${id}`)).data ?? []
    const ids = bookings.map((b) => b.id)
    if (ids.length) {
      await db.from('transactions').delete().in('booking_id', ids)
      await db.from('disposal_verifications').delete().in('booking_id', ids)
      await db.from('bookings').delete().in('id', ids)
    }
    await db.from('transactions').delete().eq('user_id', id)
    await db.from('payment_intents').delete().eq('user_id', id)
    await db.from('notifications').delete().eq('user_id', id)
    await db.auth.admin.deleteUser(id)
  }
  console.log(`\nCleaned up ${userIds.length} test accounts. ${failed ? `${failed} check(s) FAILED` : 'All checks passed.'}`)
  process.exit(failed ? 1 : 0)
}
