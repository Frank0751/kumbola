# Applying the atomic money migration

This moves every operation that changes money, plan credits or driver earnings into one Postgres function each (`supabase/money-functions.sql`). Each operation then either fully happens or doesn't happen at all, and two requests arriving together can't both spend the same balance.

Do the steps **in this order**. Each step is safe on its own, and the live site keeps working in between.

## 1. Pre-check (read only)

1. In the Supabase dashboard, open **SQL Editor**.
2. Paste and run `supabase/money-precheck.sql`.
3. Every count should be **0**. If one isn't, stop and send the result to whoever is applying this. Step 4 would fail until it's cleaned up.

## 2. Add the functions

Paste and run `supabase/money-functions.sql` in the SQL Editor.

- It's safe to run more than once.
- Nothing uses the functions yet, so the live site is unaffected.
- It ends by locking the functions so only the server can call them. Supabase otherwise lets anyone with the public key call database functions.
- Supabase's API normally picks up new functions within seconds. If the site later reports "Could not find the function", run `notify pgrst, 'reload schema';` in the SQL Editor.

## 3. Deploy the code

Merge the PR that switches the API routes to these functions. Cloudflare and Netlify deploy it from `main`.

Do this **after** step 2. If the code is live before the functions exist, booking, cancelling, verifying, subscribing, top-ups and admin wallet changes will fail.

## 4. Turn on the safety rules

Once the new code is live, paste and run `supabase/money-constraints.sql`. From then on the database itself refuses to store:

- a negative wallet balance
- negative plan credits
- a second disposal verification for the same booking
- a repeated transaction reference

## 5. Check

- **Live site:** book a pickup, cancel it and confirm the refund, and top up in demo mode.
- **Optional:** on a separate test Supabase project (never production), run the race test:

  ```
  RACE_TEST_CONFIRM=not-production node --env-file=.env.race scripts/race-money.ts
  ```

## Tests without a database

```
npm i --no-save @electric-sql/pglite
node supabase/tests/money-functions.test.mjs
```

This runs 41 checks on a throwaway in-memory Postgres: amounts, double calls, refunds, rollbacks, permissions and the safety rules.

## Fresh databases

`supabase/migrate.ts` now applies `schema.sql`, `money-functions.sql` and `money-constraints.sql` in order.
