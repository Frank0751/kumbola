// Server-side wrapper for the atomic money functions in supabase/money-functions.sql.
// Every operation that moves money, plan credits or driver earnings goes through
// one of those Postgres functions, so it fully happens or not at all, and two
// requests arriving together can't both spend the same balance.
import { fail } from '@/lib/supabase-server'

type RpcError = { message: string; details?: string | null } | null

// Friendly responses for the KB_* errors the functions raise.
const KNOWN: Record<string, { status: number; message: (detail?: string | null) => string }> = {
  KB_INSUFFICIENT_FUNDS: {
    status: 402,
    message: (d) => (d && Number(d) > 0 ? `Insufficient wallet balance, top up GHS ${Number(d).toFixed(2)} more.` : 'Insufficient wallet balance, top up first.'),
  },
  KB_NO_PLAN_CREDITS: { status: 409, message: () => 'No plan pickups left. Pay for this pickup from your wallet instead.' },
  KB_JOB_TAKEN: { status: 409, message: () => 'This job was just taken by another operator' },
  KB_ACTIVE_JOB: { status: 409, message: () => 'Finish your active job before accepting another' },
  KB_NOT_COLLECTED: { status: 409, message: () => 'This job is not awaiting disposal verification. It may already be verified.' },
  KB_CANNOT_CANCEL: { status: 409, message: () => 'This booking can no longer be cancelled' },
  KB_PLAN_NOT_FOUND: { status: 404, message: () => 'Plan not found' },
  KB_ALREADY_ON_PLAN: { status: 409, message: () => 'You are already on this plan' },
  KB_BALANCE_NEGATIVE: {
    status: 400,
    message: (d) => `Balance would go negative (currently GHS ${Number(d ?? 0).toFixed(2)})`,
  },
  KB_NOT_FOUND: { status: 404, message: () => 'Account not found' },
}

/** Turn an RPC error into the API response the route should return. */
export function moneyFail(error: RpcError, fallback = 'Something went wrong, please try again') {
  const code = Object.keys(KNOWN).find((k) => error?.message?.includes(k))
  if (code) return fail(KNOWN[code].message(error?.details), KNOWN[code].status)
  return fail(error?.message || fallback, 500)
}
