/**
 * automated-payout/index.ts
 *
 * Supabase Edge Function — Disbursement engine.
 *
 * Triggered daily by pg_cron (via pg_net HTTP POST) or manually via HTTP GET/POST.
 *
 * Algorithm:
 *   1. Query payout_ledger WHERE status = 'pending' AND release_at <= NOW()
 *   2. Group mature rows by (influencer_id, currency)
 *   3. For each group, execute one Stripe Connect transfer
 *   4. On success  → mark all rows in the batch status = 'approved', store transfer ID
 *   5. On failure  → log the error, leave rows pending for the next run
 *
 * Environment variables required:
 *   SUPABASE_URL              — injected automatically by Supabase
 *   SUPABASE_SERVICE_ROLE_KEY — injected automatically by Supabase
 *   STRIPE_SECRET_KEY         — set manually in Supabase Function secrets
 */

import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7'

// ── Types ─────────────────────────────────────────────────────────────────────

interface MaturePayout {
  id: string
  influencer_id: string
  commission_amount: number
  currency: string
}

interface InfluencerRecord {
  id: string
  stripe_connect_id: string
}

interface PayoutBatch {
  influencer_id: string
  stripe_connect_id: string
  currency: string
  /** Total commission in smallest currency unit (cents for USD) */
  total_amount_cents: number
  payout_ids: string[]
}

interface BatchResult {
  influencer_id: string
  currency: string
  total_amount_cents: number
  payout_count: number
  success: boolean
  detail: string
}

interface StripeTransferSuccess {
  id: string
  object: 'transfer'
  amount: number
  currency: string
  destination: string
}

interface StripeErrorResponse {
  error: {
    type: string
    message: string
    code?: string
    decline_code?: string
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────

const STRIPE_API_BASE    = 'https://api.stripe.com/v1'
const STRIPE_API_VERSION = '2023-10-16'

// Stripe's minimum transfer amount is $0.50 in USD (50 cents).
// We use a conservative floor of $1.00 (100 cents) to avoid edge-case errors.
const MIN_TRANSFER_CENTS = 100

// ── Supabase client ───────────────────────────────────────────────────────────

function buildSupabaseClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set')
  }
  return createClient(url, key, { auth: { persistSession: false } })
}

const supabase = buildSupabaseClient()

// ── Stripe helper ─────────────────────────────────────────────────────────────

/**
 * Executes a Stripe Connect transfer to a Connected Account.
 *
 * The idempotency key is derived from the sorted set of payout IDs being
 * settled: identical key → Stripe returns the existing transfer object
 * rather than creating a duplicate, making it safe to retry on network failure.
 *
 * Returns a discriminated union so callers get full type safety without try/catch.
 */
async function createStripeTransfer(
  stripeSecretKey: string,
  amountCents: number,
  currency: string,
  destination: string,
  idempotencyKey: string,
): Promise<
  | { ok: true;  transfer: StripeTransferSuccess }
  | { ok: false; error: string }
> {
  const body = new URLSearchParams({
    amount:      String(amountCents),
    currency:    currency.toLowerCase(),
    destination,
  })

  let res: Response
  try {
    res = await fetch(`${STRIPE_API_BASE}/transfers`, {
      method: 'POST',
      headers: {
        'Authorization':   `Bearer ${stripeSecretKey}`,
        'Content-Type':    'application/x-www-form-urlencoded',
        'Stripe-Version':  STRIPE_API_VERSION,
        'Idempotency-Key': idempotencyKey,
      },
      body: body.toString(),
    })
  } catch (networkErr) {
    return { ok: false, error: `Network error: ${(networkErr as Error).message}` }
  }

  let json: unknown
  try {
    json = await res.json()
  } catch {
    return { ok: false, error: `HTTP ${res.status}: non-JSON response from Stripe` }
  }

  if (!res.ok) {
    const errBody = json as StripeErrorResponse
    const msg = errBody?.error?.message ?? JSON.stringify(json)
    return { ok: false, error: `Stripe ${res.status}: ${msg}` }
  }

  return { ok: true, transfer: json as StripeTransferSuccess }
}

// ── Batch builder ─────────────────────────────────────────────────────────────

/**
 * Groups mature pending payouts by (influencer_id, currency) and resolves
 * each influencer's stripe_connect_id in a single batched query.
 *
 * Groups below MIN_TRANSFER_CENTS are skipped (logged as warnings).
 */
async function buildBatches(payouts: MaturePayout[]): Promise<PayoutBatch[]> {
  // Group by composite key "influencer_id|currency"
  const groups = new Map<string, { payouts: MaturePayout[]; currency: string; influencer_id: string }>()

  for (const p of payouts) {
    const key   = `${p.influencer_id}|${p.currency.toLowerCase()}`
    const entry = groups.get(key)
    if (entry) {
      entry.payouts.push(p)
    } else {
      groups.set(key, {
        payouts:       [p],
        currency:      p.currency.toLowerCase(),
        influencer_id: p.influencer_id,
      })
    }
  }

  if (groups.size === 0) return []

  // Fetch all needed Stripe account IDs in one round-trip
  const influencerIds = [...new Set(payouts.map((p) => p.influencer_id))]

  const { data: influencerRows, error: infErr } = await supabase
    .from('influencers')
    .select('id, stripe_connect_id')
    .in('id', influencerIds)

  if (infErr) {
    throw new Error(`Failed to fetch influencer Stripe accounts: ${infErr.message}`)
  }

  const stripeMap = new Map<string, string>(
    (influencerRows as InfluencerRecord[]).map((r) => [r.id, r.stripe_connect_id]),
  )

  const batches: PayoutBatch[] = []

  for (const [, group] of groups) {
    const stripeConnectId = stripeMap.get(group.influencer_id)

    if (!stripeConnectId) {
      console.error(
        `[automated-payout] No stripe_connect_id for influencer ${group.influencer_id} ` +
        `(${group.payouts.length} payout(s) skipped)`,
      )
      continue
    }

    // Sum commissions, converting to integer cents to avoid floating-point drift
    const totalCents = group.payouts.reduce(
      (acc, p) => acc + Math.round(p.commission_amount * 100),
      0,
    )

    if (totalCents < MIN_TRANSFER_CENTS) {
      console.warn(
        `[automated-payout] Skipping influencer ${group.influencer_id} ${group.currency.toUpperCase()} ` +
        `— batch total ${totalCents} cents is below the ${MIN_TRANSFER_CENTS} cent minimum`,
      )
      continue
    }

    batches.push({
      influencer_id:      group.influencer_id,
      stripe_connect_id:  stripeConnectId,
      currency:           group.currency,
      total_amount_cents: totalCents,
      payout_ids:         group.payouts.map((p) => p.id),
    })
  }

  return batches
}

/**
 * Derives a deterministic, Stripe-safe idempotency key for a batch.
 *
 * Sorting the payout IDs ensures the key is stable regardless of the order
 * rows were returned from the database. SHA-256 is used to produce a fixed-
 * length, URL-safe string from an arbitrarily long list of IDs.
 */
async function deriveIdempotencyKey(batch: PayoutBatch): Promise<string> {
  const payload = `${batch.influencer_id}|${batch.currency}|${[...batch.payout_ids].sort().join(',')}`
  const enc     = new TextEncoder()
  const buf     = await crypto.subtle.digest('SHA-256', enc.encode(payload))
  const hex     = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
  // Stripe idempotency keys: max 255 chars, ASCII printable.  We use 32 hex chars.
  return `af-payout-${hex.slice(0, 32)}`
}

// ── Main handler ──────────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405)
  }

  const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY')
  if (!stripeSecretKey) {
    console.error('[automated-payout] STRIPE_SECRET_KEY is not configured')
    return jsonResponse({ error: 'stripe_not_configured' }, 500)
  }

  const runStartedAt = new Date().toISOString()
  console.log(`[automated-payout] Run started at ${runStartedAt}`)

  // ── 1. Fetch all mature pending payouts ───────────────────────────────────
  const { data: pendingRows, error: fetchErr } = await supabase
    .from('payout_ledger')
    .select('id, influencer_id, commission_amount, currency')
    .eq('status', 'pending')
    .lte('release_at', new Date().toISOString())

  if (fetchErr) {
    console.error('[automated-payout] Failed to query payout_ledger:', fetchErr.message)
    return jsonResponse({ error: 'database_fetch_failed', detail: fetchErr.message }, 500)
  }

  const maturePayouts = (pendingRows ?? []) as MaturePayout[]

  if (maturePayouts.length === 0) {
    console.log('[automated-payout] No mature payouts found.')
    return jsonResponse({ status: 'ok', message: 'no_payouts_due', processed: 0 }, 200)
  }

  console.log(`[automated-payout] Found ${maturePayouts.length} mature pending payout(s)`)

  // ── 2. Group into per-(influencer, currency) batches ─────────────────────
  let batches: PayoutBatch[]
  try {
    batches = await buildBatches(maturePayouts)
  } catch (err) {
    console.error('[automated-payout] Batch build failed:', err)
    return jsonResponse({ error: 'batch_build_failed', detail: String(err) }, 500)
  }

  if (batches.length === 0) {
    return jsonResponse({ status: 'ok', message: 'no_eligible_batches', processed: 0 }, 200)
  }

  // ── 3. Process each batch: transfer → approve ─────────────────────────────
  const results: BatchResult[] = []

  for (const batch of batches) {
    const idempotencyKey = await deriveIdempotencyKey(batch)

    console.log(
      `[automated-payout] Transferring ${batch.total_amount_cents} ${batch.currency.toUpperCase()} ` +
      `→ ${batch.stripe_connect_id} (influencer ${batch.influencer_id}, ` +
      `${batch.payout_ids.length} order(s), key: ${idempotencyKey})`,
    )

    const result = await createStripeTransfer(
      stripeSecretKey,
      batch.total_amount_cents,
      batch.currency,
      batch.stripe_connect_id,
      idempotencyKey,
    )

    if (!result.ok) {
      console.error(
        `[automated-payout] Stripe transfer failed for influencer ${batch.influencer_id}: ${result.error}`,
      )
      results.push({
        influencer_id:      batch.influencer_id,
        currency:           batch.currency,
        total_amount_cents: batch.total_amount_cents,
        payout_count:       batch.payout_ids.length,
        success:            false,
        detail:             result.error,
      })
      // Rows remain 'pending' — they will be retried on the next cron run.
      continue
    }

    const transferId = result.transfer.id

    // ── Mark all settled rows as approved ──────────────────────────────────
    const { error: updateErr } = await supabase
      .from('payout_ledger')
      .update({
        status:             'approved',
        stripe_transfer_id: transferId,
      })
      .in('id', batch.payout_ids)

    if (updateErr) {
      // CRITICAL: Stripe has been charged but the DB update failed.
      // Log with maximum visibility for manual resolution.
      // Do NOT retry the Stripe transfer (the idempotency key protects us),
      // but the rows remain 'pending' until an operator manually corrects them.
      console.error(
        `[automated-payout] CRITICAL — Stripe transfer ${transferId} succeeded but ` +
        `DB update failed for payout IDs [${batch.payout_ids.join(', ')}]: ${updateErr.message}. ` +
        `Manual intervention required.`,
      )
      results.push({
        influencer_id:      batch.influencer_id,
        currency:           batch.currency,
        total_amount_cents: batch.total_amount_cents,
        payout_count:       batch.payout_ids.length,
        success:            false,
        detail:             `Transfer ${transferId} OK but DB update failed: ${updateErr.message}`,
      })
      continue
    }

    console.log(
      `[automated-payout] Approved ${batch.payout_ids.length} payout(s) ` +
      `for influencer ${batch.influencer_id} — Stripe transfer ${transferId}`,
    )

    results.push({
      influencer_id:      batch.influencer_id,
      currency:           batch.currency,
      total_amount_cents: batch.total_amount_cents,
      payout_count:       batch.payout_ids.length,
      success:            true,
      detail:             `stripe_transfer_id: ${transferId}`,
    })
  }

  // ── 4. Summarise and respond ───────────────────────────────────────────────
  const successes = results.filter((r) => r.success).length
  const failures  = results.filter((r) => !r.success).length

  const summary = {
    status:           failures === 0 ? 'ok' : 'partial_failure',
    run_started_at:   runStartedAt,
    mature_payouts:   maturePayouts.length,
    batches_built:    batches.length,
    batches_success:  successes,
    batches_failed:   failures,
    results,
  }

  console.log(`[automated-payout] Run complete — ${successes} succeeded, ${failures} failed.`)
  return jsonResponse(summary, 200)
})
