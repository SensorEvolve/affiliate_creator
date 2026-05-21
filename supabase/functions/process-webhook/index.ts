/**
 * process-webhook/index.ts
 *
 * Supabase Edge Function — Shopify webhook receiver.
 *
 * Responsibilities:
 *   orders/paid    → verify HMAC, look up affiliate tracking, create pending payout
 *   refunds/create → find matching pending payout by order_id, mark it voided
 *
 * Environment variables required:
 *   SUPABASE_URL              — injected automatically by Supabase
 *   SUPABASE_SERVICE_ROLE_KEY — injected automatically by Supabase
 */

import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7'

// ── Types ─────────────────────────────────────────────────────────────────────

interface ShopifyNoteAttribute {
  name: string
  value: string
}

interface ShopifyLineItem {
  id: number
  product_id: number | null
  variant_id: number | null
  title: string
  quantity: number
  price: string
  properties: ShopifyNoteAttribute[] | null
}

interface ShopifyOrder {
  id: number                             // Shopify numeric order ID
  name: string                           // e.g. "#1001"
  total_price: string                    // string decimal, e.g. "59.99"
  currency: string                       // ISO 4217, e.g. "USD"
  financial_status: string               // paid | partially_paid | etc.
  note_attributes: ShopifyNoteAttribute[]
  line_items: ShopifyLineItem[]
}

// Shopify fires refunds/create with the refund object at the payload root
interface ShopifyRefund {
  id: number         // refund ID
  order_id: number   // parent order ID
  created_at: string
}

// Union of fields that may appear at the payload root depending on topic
interface ShopifyWebhookPayload {
  // Shared
  id?: number

  // orders/paid fields
  name?: string
  total_price?: string
  currency?: string
  financial_status?: string
  note_attributes?: ShopifyNoteAttribute[]
  line_items?: ShopifyLineItem[]

  // refunds/create fields (order_id is the parent order; id is the refund)
  order_id?: number
  created_at?: string
}

interface StoreRow {
  id: string
  webhook_secret: string
  commission_percent: string | number
}

interface AffiliateLinkRow {
  id: string
  influencer_id: string
  product_id: string
}

// ── Supabase client (service role — bypasses RLS) ─────────────────────────────

function buildSupabaseClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set')
  }
  return createClient(url, key, { auth: { persistSession: false } })
}

const supabase = buildSupabaseClient()

// ── HMAC verification ─────────────────────────────────────────────────────────

/**
 * Verifies a Shopify HMAC-SHA256 header against the raw request body.
 *
 * The comparison is performed in constant time to prevent timing-oracle attacks:
 * an attacker cannot determine how many bytes matched before a failure.
 */
async function verifyShopifyHmac(
  rawBody: string,
  secret: string,
  headerHmac: string,
): Promise<boolean> {
  const enc = new TextEncoder()

  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )

  const sigBuffer = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody))
  const sigBytes  = new Uint8Array(sigBuffer)

  // Inline base64 encode — avoids a Deno stdlib version dependency
  const computed = btoa(String.fromCharCode(...sigBytes))

  if (computed.length !== headerHmac.length) return false

  let mismatch = 0
  for (let i = 0; i < computed.length; i++) {
    mismatch |= computed.charCodeAt(i) ^ headerHmac.charCodeAt(i)
  }
  return mismatch === 0
}

// ── Utility ───────────────────────────────────────────────────────────────────

function getNote(attrs: ShopifyNoteAttribute[], name: string): string | null {
  return attrs.find((a) => a.name === name)?.value ?? null
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// ── Handler: orders/paid ──────────────────────────────────────────────────────

async function handleOrderPaid(
  order: ShopifyOrder,
  store: StoreRow,
): Promise<Response> {
  const shortCode = getNote(order.note_attributes, 'affiliate_ref')

  if (!shortCode) {
    // Non-affiliate order — acknowledge cleanly so Shopify stops retrying
    return jsonResponse({ status: 'ok', message: 'no_affiliate_ref' }, 200)
  }

  // ── Resolve affiliate link ─────────────────────────────────────────────────
  const { data: linkRow, error: linkErr } = await supabase
    .from('affiliate_links')
    .select('id, influencer_id, product_id')
    .eq('short_code', shortCode)
    .eq('store_id', store.id)
    .single<AffiliateLinkRow>()

  if (linkErr || !linkRow) {
    console.error('[process-webhook] affiliate_link lookup failed:', linkErr?.message ?? 'not found')
    return jsonResponse({ error: 'affiliate_link_not_found', short_code: shortCode }, 400)
  }

  // ── Validate and compute amounts ───────────────────────────────────────────
  const grossAmount = parseFloat(order.total_price)
  if (!Number.isFinite(grossAmount) || grossAmount <= 0) {
    console.error('[process-webhook] invalid total_price:', order.total_price)
    return jsonResponse({ error: 'invalid_order_amount', total_price: order.total_price }, 400)
  }

  const commissionPct    = parseFloat(String(store.commission_percent))
  const commissionAmount = parseFloat(((grossAmount * commissionPct) / 100).toFixed(2))
  const orderId          = String(order.id)
  const currency         = (order.currency ?? 'usd').toLowerCase()

  // ── Insert into payout_ledger ──────────────────────────────────────────────
  // The trigger fn_set_payout_release_at auto-populates release_at.
  // The UNIQUE constraint on order_id means a duplicate webhook simply errors
  // with code 23505 — we catch that and return 200 for idempotency.
  const { error: insertErr } = await supabase
    .from('payout_ledger')
    .insert({
      store_id:          store.id,
      influencer_id:     linkRow.influencer_id,
      affiliate_link_id: linkRow.id,
      order_id:          orderId,
      gross_amount:      grossAmount,
      commission_amount: commissionAmount,
      currency,
      status:            'pending',
    })

  if (insertErr) {
    if (insertErr.code === '23505') {
      // Duplicate order — Shopify retried a webhook we already processed
      console.log(`[process-webhook] Duplicate order ${orderId} received — already in ledger, ignoring.`)
      return jsonResponse({ status: 'ok', message: 'duplicate_order_ignored' }, 200)
    }
    console.error('[process-webhook] payout_ledger insert failed:', insertErr)
    return jsonResponse({ error: 'ledger_insert_failed', detail: insertErr.message }, 500)
  }

  console.log(
    `[process-webhook] Pending commission created — order ${orderId}, ` +
    `commission ${commissionAmount} ${currency.toUpperCase()}, ` +
    `influencer ${linkRow.influencer_id}`,
  )

  return jsonResponse({
    status:            'ok',
    order_id:          orderId,
    commission_amount: commissionAmount,
    currency,
  }, 200)
}

// ── Handler: refunds/create ───────────────────────────────────────────────────

async function handleRefund(refund: ShopifyRefund): Promise<Response> {
  const orderId = String(refund.order_id)

  // Find the pending payout for this order (there can be at most one due to
  // the UNIQUE constraint on order_id in payout_ledger).
  const { data: row, error: findErr } = await supabase
    .from('payout_ledger')
    .select('id, status')
    .eq('order_id', orderId)
    .eq('status', 'pending')
    .maybeSingle()

  if (findErr) {
    console.error('[process-webhook] payout_ledger lookup failed on refund:', findErr)
    return jsonResponse({ error: 'ledger_lookup_failed', detail: findErr.message }, 500)
  }

  if (!row) {
    // Could be a non-affiliate order, or the payout was already approved/voided
    console.log(`[process-webhook] No pending payout for order ${orderId} — nothing to void.`)
    return jsonResponse({ status: 'ok', message: 'no_pending_payout_to_void' }, 200)
  }

  const { error: voidErr } = await supabase
    .from('payout_ledger')
    .update({ status: 'voided' })
    .eq('id', row.id)

  if (voidErr) {
    console.error('[process-webhook] payout void update failed:', voidErr)
    return jsonResponse({ error: 'void_update_failed', detail: voidErr.message }, 500)
  }

  console.log(`[process-webhook] Payout voided — order ${orderId}, ledger row ${row.id}`)
  return jsonResponse({ status: 'ok', voided_ledger_id: row.id }, 200)
}

// ── Main entry point ──────────────────────────────────────────────────────────

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405)
  }

  // ── Extract required Shopify headers ─────────────────────────────────────
  const shopDomain  = req.headers.get('X-Shopify-Shop-Domain')
  const hmacHeader  = req.headers.get('X-Shopify-Hmac-Sha256')
  const topic       = req.headers.get('X-Shopify-Topic')

  if (!shopDomain || !hmacHeader || !topic) {
    return jsonResponse({
      error: 'missing_required_headers',
      required: ['X-Shopify-Shop-Domain', 'X-Shopify-Hmac-Sha256', 'X-Shopify-Topic'],
    }, 400)
  }

  // ── Read raw body ONCE before any other processing ─────────────────────────
  // Shopify's HMAC is computed over the exact raw bytes — any re-encoding
  // will invalidate the signature.
  let rawBody: string
  try {
    rawBody = await req.text()
  } catch (err) {
    console.error('[process-webhook] Failed to read request body:', err)
    return jsonResponse({ error: 'failed_to_read_body' }, 400)
  }

  // ── Look up store by the domain claimed in the request header ─────────────
  // Note: we look up the store BEFORE verifying the HMAC so we can fetch its
  // secret. The HMAC check immediately follows and prevents any further
  // processing of spoofed requests.
  const { data: store, error: storeErr } = await supabase
    .from('stores')
    .select('id, webhook_secret, commission_percent')
    .eq('domain', shopDomain)
    .single<StoreRow>()

  if (storeErr || !store) {
    console.warn(`[process-webhook] Unknown shop domain: ${shopDomain}`)
    // Return 401, not 404 — avoids leaking which domains are registered
    return jsonResponse({ error: 'unauthorized' }, 401)
  }

  // ── Verify HMAC signature ─────────────────────────────────────────────────
  let isValid: boolean
  try {
    isValid = await verifyShopifyHmac(rawBody, store.webhook_secret, hmacHeader)
  } catch (err) {
    console.error('[process-webhook] HMAC verification threw:', err)
    return jsonResponse({ error: 'hmac_verification_error' }, 500)
  }

  if (!isValid) {
    console.warn(`[process-webhook] HMAC mismatch for domain ${shopDomain}`)
    return jsonResponse({ error: 'unauthorized' }, 401)
  }

  // ── Parse JSON body ───────────────────────────────────────────────────────
  let payload: ShopifyWebhookPayload
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return jsonResponse({ error: 'invalid_json_payload' }, 400)
  }

  // ── Route by topic ────────────────────────────────────────────────────────
  try {
    switch (topic) {
      case 'orders/paid':
      case 'orders/create': {
        // For orders/create we only act when the order is already paid.
        // Unpaid orders (e.g. pending payment) are acknowledged but not recorded.
        if (topic === 'orders/create' && payload.financial_status !== 'paid') {
          return jsonResponse({ status: 'ok', message: 'order_not_yet_paid' }, 200)
        }

        const order: ShopifyOrder = {
          id:               payload.id!,
          name:             payload.name ?? '',
          total_price:      payload.total_price ?? '0',
          currency:         payload.currency ?? 'usd',
          financial_status: payload.financial_status ?? '',
          note_attributes:  payload.note_attributes ?? [],
          line_items:       payload.line_items ?? [],
        }
        return await handleOrderPaid(order, store)
      }

      case 'refunds/create': {
        // For refunds/create, Shopify places the refund fields at the payload root.
        // payload.id  = refund ID
        // payload.order_id = the parent order's ID
        if (!payload.order_id) {
          return jsonResponse({ error: 'missing_order_id_in_refund_payload' }, 400)
        }
        const refund: ShopifyRefund = {
          id:         payload.id!,
          order_id:   payload.order_id,
          created_at: payload.created_at ?? new Date().toISOString(),
        }
        return await handleRefund(refund)
      }

      default:
        // Acknowledge all other topics so Shopify does not mark the webhook as failed
        console.log(`[process-webhook] Unhandled topic "${topic}" — acknowledged.`)
        return jsonResponse({ status: 'ok', message: `topic_${topic}_not_handled` }, 200)
    }
  } catch (err) {
    console.error('[process-webhook] Unhandled exception:', err)
    return jsonResponse({ error: 'internal_server_error' }, 500)
  }
})
