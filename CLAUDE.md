# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**Affiliate_Creator** — a programmatic B2B affiliate link system. E-com stores embed a client-side JS SDK; logged-in customers generate affiliate links; purchases trigger pending commissions tracked against a return window; a daily cron job pays out via Stripe Connect.

## Architecture

```
affiliate-sdk.js                         # Client-side IIFE — embeds on storefront product pages
database_schema.sql                      # Full Supabase/PostgreSQL schema (run once in SQL editor)
supabase/functions/process-webhook/      # Edge Function: Shopify webhook receiver
supabase/functions/automated-payout/     # Edge Function: daily disbursement engine
```

### Data flow

```
SDK (browser)
  └─► POST /rest/v1/rpc/generate_affiliate_link   → writes affiliate_links table
                                                     returns short_code

Shopify webhook (orders/paid)
  └─► process-webhook Edge Function
        1. verifies HMAC-SHA256 against stores.webhook_secret
        2. resolves short_code → affiliate_links
        3. inserts payout_ledger (status: pending)
           trigger auto-sets release_at = created_at + stores.return_window_days

Shopify webhook (refunds/create)
  └─► process-webhook Edge Function
        finds matching pending payout → sets status = voided

pg_cron @ 02:00 UTC  (via pg_net HTTP POST)
  └─► automated-payout Edge Function
        queries WHERE status='pending' AND release_at <= NOW()
        groups by (influencer_id, currency)
        POST stripe.com/v1/transfers per group
        marks rows approved + stores stripe_transfer_id
```

### Key tables

| Table | Purpose |
|---|---|
| `stores` | One row per merchant; holds webhook secret and commission/return config |
| `influencers` | References `auth.users`; holds `stripe_connect_id` |
| `affiliate_links` | Short codes; unique per `(store, influencer, product)` |
| `payout_ledger` | Immutable commission records; `release_at` set by trigger |

## Commands

### Deploy Edge Functions
```bash
supabase functions deploy process-webhook
supabase functions deploy automated-payout
```

### Serve locally for testing
```bash
supabase start
supabase functions serve process-webhook --env-file .env.local
supabase functions serve automated-payout --env-file .env.local
```

### Generate a test Shopify HMAC (Node)
```bash
node -e "
const {createHmac}=require('crypto');
const secret='<webhook_secret>';
const body=JSON.stringify({id:12345,total_price:'99.99',currency:'USD',financial_status:'paid',note_attributes:[{name:'affiliate_ref',value:'SHORTCODE'}],line_items:[]});
console.log(createHmac('sha256',secret).update(body).digest('base64'));
"
```

### Manually trigger payout (local)
```bash
curl -X POST http://localhost:54321/functions/v1/automated-payout
```

## Environment variables

| Variable | Where | Notes |
|---|---|---|
| `SUPABASE_URL` | Auto-injected | — |
| `SUPABASE_SERVICE_ROLE_KEY` | Auto-injected | — |
| `STRIPE_SECRET_KEY` | Function secret | Use `sk_test_...` locally |

After deploying the schema, set two database-level settings once:
```sql
ALTER DATABASE postgres SET app.supabase_url     = 'https://<ref>.supabase.co';
ALTER DATABASE postgres SET app.service_role_key = '<service_role_secret>';
```

## Security notes

- HMAC verification uses constant-time comparison — do not change to `===`.
- `generate_affiliate_link` is `SECURITY DEFINER`; the anon key can call it but cannot read the underlying tables directly.
- The `order_id` `UNIQUE` constraint on `payout_ledger` makes the webhook idempotent — Postgres error `23505` is caught and returned as 200.
- Stripe transfers use a deterministic idempotency key (SHA-256 of sorted payout IDs) so retried cron runs never double-charge.
