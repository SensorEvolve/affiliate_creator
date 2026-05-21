/**
 * affiliate-sdk.js  —  Affiliate Link SDK  (IIFE, zero dependencies)
 *
 * Drop this script into any e-commerce product page template.
 *
 * Required configuration (set BEFORE this script loads):
 *
 *   <script>
 *     window.AffiliateSDKConfig = {
 *       supabaseUrl:     'https://<project-ref>.supabase.co',
 *       supabaseAnonKey: '<anon_public_key>',
 *       baseUrl:         'https://yourdomain.com',   // referral URL origin
 *       mountSelector:   '#product-form',            // optional override
 *     };
 *
 *     window.EcomStoreContext = {
 *       loggedInCustomer: { id: 'cust_987', email: 'user@example.com' },
 *       product: {
 *         id:       'prod_5544',
 *         title:    'Awesome Hoody',
 *         price:    59.99,
 *         imageUrl: 'https://cdn.example.com/products/hoody.jpg',
 *       },
 *     };
 *   </script>
 *   <script src="affiliate-sdk.js" defer></script>
 *
 * How it works:
 *   1. Reads store + customer context from window globals.
 *   2. If no logged-in customer is present, exits silently.
 *   3. Injects a scoped CSS style block and mounts a compact widget.
 *   4. On button click, calls the Supabase RPC generate_affiliate_link
 *      via raw fetch (no external SDK dependency).
 *   5. Short codes are cached in sessionStorage so repeat page loads show
 *      the existing link without an extra API call.
 *   6. All CSS selectors are namespaced to avoid colliding with host styles.
 */

;(function (global, doc) {
  'use strict'

  // ── Guard: prevent double-initialisation ───────────────────────────────────
  if (global.__AFF_SDK_LOADED__) return
  global.__AFF_SDK_LOADED__ = true

  // ── Configuration ─────────────────────────────────────────────────────────
  var cfg = global.AffiliateSDKConfig
  if (
    !cfg ||
    typeof cfg.supabaseUrl     !== 'string' || !cfg.supabaseUrl     ||
    typeof cfg.supabaseAnonKey !== 'string' || !cfg.supabaseAnonKey ||
    typeof cfg.baseUrl         !== 'string' || !cfg.baseUrl
  ) {
    // Config absent or incomplete — fail silently so the storefront is unaffected
    return
  }

  var SUPABASE_URL  = cfg.supabaseUrl.replace(/\/$/, '')
  var ANON_KEY      = cfg.supabaseAnonKey
  var BASE_URL      = cfg.baseUrl.replace(/\/$/, '')
  var MOUNT_SEL     = cfg.mountSelector || null

  // ── Store context ──────────────────────────────────────────────────────────
  var ctx = global.EcomStoreContext
  if (!ctx) return

  var customer = ctx.loggedInCustomer
  var product  = ctx.product

  // If there is no authenticated customer, or they have no email, do nothing.
  if (!customer || typeof customer.email !== 'string' || !customer.email) return

  // If there is no product context, there is nothing to promote.
  if (!product || !product.id) return

  // ── Namespace + scoped styles ─────────────────────────────────────────────
  var NS       = 'affsdk'
  var STYLE_ID = NS + '-css'

  // Inject once per page even if the script were somehow parsed twice
  if (!doc.getElementById(STYLE_ID)) {
    var el = doc.createElement('style')
    el.id  = STYLE_ID
    el.textContent =
      // Wrapper card
      '.' + NS + '-wrap{' +
        'box-sizing:border-box;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;' +
        'border:1.5px solid #e2e8f0;' +
        'border-radius:12px;' +
        'padding:18px 20px 16px;' +
        'margin:22px 0;' +
        'background:#f8fafc;' +
        'max-width:500px;' +
        'color:#0f172a;' +
      '}' +
      // Small eyebrow label
      '.' + NS + '-label{' +
        'font-size:11px;' +
        'font-weight:700;' +
        'letter-spacing:.08em;' +
        'text-transform:uppercase;' +
        'color:#64748b;' +
        'margin:0 0 12px;' +
        'padding:0;' +
      '}' +
      // Primary CTA button
      '.' + NS + '-btn{' +
        'display:inline-flex;' +
        'align-items:center;' +
        'gap:7px;' +
        'background:#0f172a;' +
        'color:#fff;' +
        'border:none;' +
        'border-radius:8px;' +
        'padding:11px 20px;' +
        'font-size:14px;' +
        'font-weight:500;' +
        'line-height:1;' +
        'cursor:pointer;' +
        'transition:background 0.15s ease,opacity 0.15s ease;' +
        'white-space:nowrap;' +
      '}' +
      '.' + NS + '-btn:hover:not(:disabled){background:#1e293b;}' +
      '.' + NS + '-btn:disabled{opacity:.55;cursor:not-allowed;}' +
      // Spinning loader inside the button
      '.' + NS + '-spin{' +
        'display:inline-block;' +
        'width:13px;height:13px;' +
        'border:2px solid rgba(255,255,255,0.3);' +
        'border-top-color:#fff;' +
        'border-radius:50%;' +
        'animation:' + NS + 'Rotate 0.55s linear infinite;' +
      '}' +
      '@keyframes ' + NS + 'Rotate{to{transform:rotate(360deg)}}' +
      // Link display row
      '.' + NS + '-link-row{' +
        'display:none;' +          // shown after link is generated
        'align-items:center;' +
        'gap:8px;' +
        'margin-top:14px;' +
      '}' +
      '.' + NS + '-link-row.' + NS + '-visible{display:flex;}' +
      // Read-only URL input
      '.' + NS + '-link-input{' +
        'flex:1;' +
        'min-width:0;' +           // allow text truncation in flex
        'border:1.5px solid #cbd5e1;' +
        'border-radius:8px;' +
        'background:#fff;' +
        'padding:9px 12px;' +
        'font-size:13px;' +
        'color:#334155;' +
        'outline:none;' +
        'cursor:default;' +
        'white-space:nowrap;' +
        'overflow:hidden;' +
        'text-overflow:ellipsis;' +
      '}' +
      // Copy button
      '.' + NS + '-copy{' +
        'flex-shrink:0;' +
        'background:#fff;' +
        'border:1.5px solid #cbd5e1;' +
        'border-radius:8px;' +
        'padding:9px 14px;' +
        'font-size:13px;' +
        'font-weight:500;' +
        'color:#0f172a;' +
        'cursor:pointer;' +
        'transition:border-color 0.15s,background 0.15s,color 0.15s;' +
        'white-space:nowrap;' +
      '}' +
      '.' + NS + '-copy:hover{background:#f1f5f9;border-color:#94a3b8;}' +
      '.' + NS + '-copy.' + NS + '-copied{color:#16a34a;border-color:#86efac;background:#f0fdf4;}' +
      // Download assets link
      '.' + NS + '-assets{' +
        'display:none;' +          // shown after link is generated, if imageUrl is set
        'align-items:center;' +
        'gap:5px;' +
        'margin-top:11px;' +
        'font-size:13px;' +
        'color:#3b82f6;' +
        'text-decoration:none;' +
        'width:fit-content;' +
      '}' +
      '.' + NS + '-assets.' + NS + '-visible{display:inline-flex;}' +
      '.' + NS + '-assets:hover{text-decoration:underline;}' +
      // Error state
      '.' + NS + '-error{' +
        'display:none;' +
        'margin-top:10px;' +
        'font-size:13px;' +
        'color:#dc2626;' +
        'padding:0;' +
      '}' +
      '.' + NS + '-error.' + NS + '-visible{display:block;}'

    ;(doc.head || doc.documentElement).appendChild(el)
  }

  // ── SVG icon helpers ───────────────────────────────────────────────────────
  function svg(paths, w) {
    w = w || 15
    return (
      '<svg width="' + w + '" height="' + w + '" viewBox="0 0 24 24" fill="none"' +
      ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' +
      ' aria-hidden="true">' + paths + '</svg>'
    )
  }

  var ICON_SHARE = svg(
    '<circle cx="18" cy="5" r="3"/>' +
    '<circle cx="6" cy="12" r="3"/>' +
    '<circle cx="18" cy="19" r="3"/>' +
    '<line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>' +
    '<line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>'
  )

  var ICON_CHECK = svg(
    '<path d="M5 13l4 4L19 7" stroke-width="2.5"/>',
    14
  )

  var ICON_DOWNLOAD = svg(
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/>' +
    '<line x1="12" y1="15" x2="12" y2="3"/>'
  )

  // ── Widget DOM construction ────────────────────────────────────────────────
  var wrap  = doc.createElement('div')
  wrap.className = NS + '-wrap'
  wrap.setAttribute('data-aff-sdk', '1')
  wrap.setAttribute('role', 'region')
  wrap.setAttribute('aria-label', 'Affiliate programme')

  var label = doc.createElement('p')
  label.className   = NS + '-label'
  label.textContent = 'Affiliate Programme'
  wrap.appendChild(label)

  var btn = doc.createElement('button')
  btn.type      = 'button'
  btn.className = NS + '-btn'
  btn.innerHTML = ICON_SHARE + 'Promote this product &amp; earn'
  wrap.appendChild(btn)

  var linkRow = doc.createElement('div')
  linkRow.className = NS + '-link-row'
  linkRow.setAttribute('aria-live', 'polite')

  var linkInput = doc.createElement('input')
  linkInput.type      = 'text'
  linkInput.readOnly  = true
  linkInput.className = NS + '-link-input'
  linkInput.setAttribute('aria-label', 'Your affiliate link')
  linkRow.appendChild(linkInput)

  var copyBtn = doc.createElement('button')
  copyBtn.type      = 'button'
  copyBtn.className = NS + '-copy'
  copyBtn.textContent = 'Copy'
  copyBtn.setAttribute('aria-label', 'Copy affiliate link to clipboard')
  linkRow.appendChild(copyBtn)
  wrap.appendChild(linkRow)

  var assetsLink = doc.createElement('a')
  assetsLink.className = NS + '-assets'
  assetsLink.target    = '_blank'
  assetsLink.rel       = 'noopener noreferrer'
  assetsLink.innerHTML = ICON_DOWNLOAD + 'Download creative assets'
  wrap.appendChild(assetsLink)

  var errorEl = doc.createElement('p')
  errorEl.className = NS + '-error'
  errorEl.setAttribute('role', 'alert')
  wrap.appendChild(errorEl)

  // ── Mount logic ────────────────────────────────────────────────────────────
  // Try selectors in priority order; fall back to appending to body.
  var SELECTORS = [
    MOUNT_SEL,
    '#product-form',
    '.product-form',
    '[data-product-form]',
    '#AddToCartForm',
    '.product__info',
    '.product-single__main-content',
    '.product-single__description',
    'main',
  ].filter(Boolean)

  function mountWidget() {
    // Do not mount if there's already a widget on this page
    if (doc.querySelector('[data-aff-sdk]')) return

    var anchor = null
    for (var i = 0; i < SELECTORS.length; i++) {
      anchor = doc.querySelector(SELECTORS[i])
      if (anchor) break
    }

    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(wrap, anchor.nextSibling)
    } else {
      doc.body.appendChild(wrap)
    }
  }

  // ── Session cache ──────────────────────────────────────────────────────────
  // Keyed by "storeDomain|email|productId" so a single sessionStorage namespace
  // holds codes for every product the user has promoted in this browser session.
  var CACHE_KEY_PREFIX = NS + ':'

  function cacheKey() {
    return CACHE_KEY_PREFIX + global.location.hostname + '|' + customer.email + '|' + product.id
  }

  function readCache() {
    try { return global.sessionStorage.getItem(cacheKey()) } catch (_) { return null }
  }

  function writeCache(code) {
    try { global.sessionStorage.setItem(cacheKey(), code) } catch (_) { /* quota or private mode */ }
  }

  // ── UI state helpers ───────────────────────────────────────────────────────
  function showLink(shortCode) {
    var url = BASE_URL + '/r/' + shortCode

    linkInput.value = url
    linkRow.className = NS + '-link-row ' + NS + '-visible'

    if (product.imageUrl && typeof product.imageUrl === 'string') {
      assetsLink.href = product.imageUrl
      assetsLink.className = NS + '-assets ' + NS + '-visible'
    }

    btn.disabled  = true
    btn.innerHTML = ICON_CHECK + 'Link ready — share it!'

    writeCache(shortCode)
  }

  function setError(message) {
    errorEl.textContent = message
    errorEl.className   = NS + '-error ' + NS + '-visible'
  }

  function clearError() {
    errorEl.textContent = ''
    errorEl.className   = NS + '-error'
  }

  function setButtonLoading() {
    btn.disabled  = true
    btn.innerHTML = '<span class="' + NS + '-spin" aria-hidden="true"></span>Generating link…'
  }

  function resetButton() {
    btn.disabled  = false
    btn.innerHTML = ICON_SHARE + 'Promote this product &amp; earn'
  }

  // ── API call ───────────────────────────────────────────────────────────────
  function generateLink() {
    clearError()
    setButtonLoading()

    var payload = {
      p_store_domain:     global.location.hostname,
      p_influencer_email: customer.email,
      p_product_id:       String(product.id),
    }

    global.fetch(SUPABASE_URL + '/rest/v1/rpc/generate_affiliate_link', {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'apikey':        ANON_KEY,
        'Authorization': 'Bearer ' + ANON_KEY,
      },
      body: JSON.stringify(payload),
    })
    .then(function (res) {
      if (!res.ok && res.status !== 200) {
        return res.json().then(function (body) {
          throw new Error(body && body.message ? body.message : 'HTTP ' + res.status)
        })
      }
      return res.json()
    })
    .then(function (data) {
      // The RPC returns either { short_code, store_id, influencer_id } or { error, detail }
      if (!data) {
        throw new Error('Empty response from server.')
      }
      if (data.error) {
        switch (data.error) {
          case 'store_not_found':
            throw new Error('This store is not registered in the affiliate programme.')
          case 'influencer_not_registered':
            throw new Error('Your account is not yet registered. Apply to join the affiliate programme.')
          case 'invalid_input':
            throw new Error('Invalid request: ' + (data.detail || 'please try again.'))
          default:
            throw new Error('Could not generate your link. Please try again.')
        }
      }
      if (typeof data.short_code !== 'string' || !data.short_code) {
        throw new Error('Unexpected server response. Please try again.')
      }
      showLink(data.short_code)
    })
    .catch(function (err) {
      console.error('[AffiliateSDK]', err)
      setError(err && err.message ? err.message : 'An unexpected error occurred. Please try again.')
      resetButton()
    })
  }

  // ── Copy to clipboard ──────────────────────────────────────────────────────
  function markCopied() {
    copyBtn.textContent = 'Copied!'
    copyBtn.className   = NS + '-copy ' + NS + '-copied'
    copyBtn.setAttribute('aria-label', 'Link copied!')
    setTimeout(function () {
      copyBtn.textContent = 'Copy'
      copyBtn.className   = NS + '-copy'
      copyBtn.setAttribute('aria-label', 'Copy affiliate link to clipboard')
    }, 2200)
  }

  function fallbackCopy() {
    // execCommand is deprecated but remains the only option in older browsers /
    // non-HTTPS pages where navigator.clipboard is unavailable.
    linkInput.select()
    linkInput.setSelectionRange(0, 9999)
    try {
      var ok = doc.execCommand('copy')
      if (ok) markCopied()
    } catch (_) { /* silent — user can copy manually */ }
  }

  copyBtn.addEventListener('click', function () {
    var text = linkInput.value
    if (!text) return

    if (global.navigator.clipboard && global.navigator.clipboard.writeText) {
      global.navigator.clipboard.writeText(text).then(markCopied).catch(fallbackCopy)
    } else {
      fallbackCopy()
    }
  })

  // ── Promote button ────────────────────────────────────────────────────────
  btn.addEventListener('click', generateLink)

  // ── Initialise: restore from cache or wait for user action ────────────────
  function init() {
    mountWidget()

    var cached = readCache()
    if (cached) {
      // Silently restore — no API call needed
      showLink(cached)
    }
    // If no cache, the widget sits idle until the user clicks the button.
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }

}(window, document))
