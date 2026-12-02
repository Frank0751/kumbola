// /api/wallet
// GET  — balance + transaction history
// POST — { action: 'subscribe', planId }
// Wallet top-ups go through /api/payments/initialize (Paystack), never here.
import { verifyUser, json, fail, supabaseAdmin } from '@/lib/supabase-server'
import type { Transaction, Plan } from '@/lib/types'
import { moneyFail } from '@/lib/money'

export async function GET(req: Request) {
  const auth = await verifyUser(req)
  if (!auth) return fail('Unauthorized', 401)
  const admin = supabaseAdmin()
  const { data } = await admin
    .from('transactions')
    .select('*')
    .eq('user_id', auth.userId)
    .order('created_at', { ascending: false })
    .limit(60)
  return json({ balance: auth.profile.wallet_balance, transactions: (data ?? []) as Transaction[] })
}

export async function POST(req: Request) {
  const auth = await verifyUser(req)
  if (!auth) return fail('Unauthorized', 401)
  const body = (await req.json().catch(() => null)) as
    | { action?: 'subscribe'; planId?: string }
    | null
  if (!body?.action) return fail('Missing action')
  const admin = supabaseAdmin()

  if (body.action === 'subscribe') {
    if (auth.profile.role !== 'customer') return fail('Only customer accounts can subscribe to plans', 403)
    if (!body.planId) return fail('Choose a plan')

    // One database step (supabase/money-functions.sql): check the balance, charge
    // the plan price, set the plan and its pickups, and record the payment.
    const { data: result, error } = await admin.rpc('kb_subscribe_plan', { p_user: auth.userId, p_plan: body.planId })
    if (error || !result) return moneyFail(error)
    const { plan, credits } = result as { plan: Plan; credits: number }

    await admin.from('notifications').insert({
      user_id: auth.userId,
      title: 'Plan activated',
      body: `${plan.name} is now active with ${credits} pickups. Credits appear automatically when you book.`,
      kind: 'success',
    })
    return json({ plan, credits })
  }

  return fail('Unknown action')
}
