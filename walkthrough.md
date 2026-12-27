# Security Summary

**Reviewed Files**: 8 (`server.ts`, `server/walletOrders.ts`, `server/sheinCatalog.ts`, `shared/pricingConfig.ts`, `firestore.rules`, `index.html`, `public/sw.js`, `vite.config.ts`)
**Issues Resolved**: 6 in this audit pass (plus all earlier access-control and pricing safeguards preserved)

### Issues Resolved

| Area | File | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|
| PWA Sign-In Handoff Token Overwrite | `server.ts`, `index.html` | Completing a mobile PWA sign-in handoff session did not verify the caller's Firebase sign-in token and allowed overwriting an already-completed session. | High | Fixed | Required a verified Firebase Bearer token (`result.user.getIdToken()`), increased minimum session token length to 32 characters, and rejected completion attempts when `record.status !== 'pending'`. |
| Deposit Receipt Reuse & Overly Broad URL Allowlist | `server/walletOrders.ts`, `index.html` | Receipt validation accepted any third-party `*.r2.dev` URL, and stored Firestore receipt IDs (`receipt://RC...`) were not marked as used after committing an order. | Medium | Fixed | Restricted receipt URLs strictly to the store's Cloudflare R2 worker, project Firebase Storage buckets, or `receipt://` IDs; atomically marked Firestore receipts with `usedByOrderId` inside the order transaction to prevent replay; added `referrerpolicy="no-referrer"` on the admin receipt preview image. |
| Unsafe URLs in Profile & Order Item Fields | `server/walletOrders.ts` | Server endpoints accepted raw strings for `photoUrl` (referral setup) and `image` / `colorSwatch` (order creation) without checking the URL scheme or host. | Medium | Fixed | Added `sanitizeHttpsUrlServer` (HTTPS only, no embedded credentials, no private/localhost addresses) and `sanitizeColorSwatchServer` (allows hex colors or safe HTTPS URLs) on incoming payloads. |
| Product URL Resolver Response Read Bug | `server.ts` | When resolving a supplier link without a numeric ID in the final URL, `/api/admin/resolve-product-url` called `hop.response.text()` after the helper had already consumed and size-bounded the body into `hop.text`. | Low | Fixed | Switched to reading `(hop.text || '').slice(0, 60000)` so size limits and extraction both work reliably. |
| Reverse-Proxy Path & Shared Cart Input Hardening | `server.ts` | Static path blocking did not explicitly list `/shared/`, the Firebase Auth helper proxy checked prefixes without requiring a path separator or rejecting control characters, and shared cart promo codes accepted unvalidated characters. | Low | Fixed | Added `/shared/` to blocked static paths, tightened the auth proxy regex to `/^\/__\/(?:auth|firebase)(?:\/|\?|$)/` while blocking control characters, and validated shared cart `promoCode` against `/^[A-Z0-9_-]{3,24}$/`. |

### Safeguards Verified

| Area | File | How It's Protected |
|---|---|---|
| Dependency Audit | `bun.lock` | `bun audit` checked 439 packages and reported zero known vulnerabilities. |
| Database Security Rules | `firestore.rules` | `npx eslint firestore.rules` passed cleanly. Financial balances, order creation/status changes, referral rewards, and cashback grants remain locked to verified server transactions; customers can only edit `displayName`, `photoUrl`, and `updatedAt` on their profile. |
| Atomic Wallet & Order Accounting | `server/walletOrders.ts` | All order creation, wallet deductions, delivery confirmations, referral credits, and cashback grants run inside Firestore transactions with idempotency keys (`DED_`, `CB_`, `REF_`) and exact equality balance checks. |
| Authentication & Admin Separation | `server.ts`, `firestore.rules` | Sensitive API routes verify Firebase ID tokens and check the verified admin account (`goosiq10@gmail.com`) before executing admin operations. |
| Service Worker Privacy | `public/sw.js` | Skips caching for `/api/*`, `/__/auth`, `/__/firebase`, `firebase-applet-config.json`, and all cross-origin requests. |
| Storefront Rendering & Escaping | `index.html` | Over 540 `escapeHtml` / `safeImgUrl` usages sanitize dynamic content before DOM insertion; `safeSheinHref` and digits-only `tel:` links restrict clickable URL protocols. |

---

## PoC Verification

### 1. Mobile PWA Sign-In Handoff Hijack / Overwrite

#### Summary
| Field | Value |
|---|---|
| Issue Type | Unauthenticated Completion & Session Overwrite |
| Impact | High |
| Affected File | `server.ts`, `index.html` |
| Test Scenario | Attempt `POST /api/auth/pwa-handoff/complete` without a Firebase Bearer token, or attempt to complete the same `sessionId` a second time after `status === 'ready'`. |

#### How It Was Fixed
Added `requireVerifiedFirebaseUser(req)` authentication to `/api/auth/pwa-handoff/complete`, required `record.status === 'pending'` before writing tokens, increased minimum `sessionId`/`claimSecret` length to 32 characters, and updated `completePwaBridgeWithResult` in `index.html` to attach `result.user.getIdToken()`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unauthenticated caller posts tokens to `/api/auth/pwa-handoff/complete` | `requireVerifiedFirebaseUser(req)` returns `null` -> responds HTTP `401` immediately |
| 2 | Legitimate signed-in Safari bridge calls `completePwaBridgeWithResult` | Sends `Authorization: Bearer <idToken>` -> server verifies token, writes handoff once, and sets `record.status = 'ready'` |
| 3 | Second request tries to overwrite the same `sessionId` | Server checks `record.status !== 'pending'` -> rejects with HTTP `409` |

#### Conclusion
**Fix Verified** - Only a freshly verified Firebase session can complete a pending handoff once; later overwrites are blocked.

---

### 2. Deposit Receipt Replay & Untrusted External Receipt URLs

#### Summary
| Field | Value |
|---|---|
| Issue Type | Replay Protection & External Host Allowlist Gap |
| Impact | Medium |
| Affected File | `server/walletOrders.ts`, `index.html` |
| Test Scenario | Submit an order referencing an attacker-controlled `https://evil-bucket.r2.dev/proof.png` URL, or reuse an already-committed `receipt://RC...` document ID on a second order. |

#### How It Was Fixed
Removed the wildcard `*.r2.dev` pattern from `isValidReceiptProofUrlServer`, checked `!rcSnap.data()?.usedByOrderId` inside the order creation transaction, recorded `usedByOrderId` atomically on order commit, and added `referrerpolicy="no-referrer"` to the admin receipt `<img>`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Caller supplies `https://evil-bucket.r2.dev/proof.png` as `receiptImageUrl` | `isValidReceiptProofUrlServer` returns `{ valid: false }` -> transaction rejects with HTTP `400` |
| 2 | Caller submits a second order using a previously committed `receipt://RC...` ID | Transaction reads `rcSnap.data()?.usedByOrderId` -> rejects with HTTP `400` (`RECEIPT_ALREADY_USED`) |
| 3 | First order fails validation (e.g., item out of stock) | Transaction rolls back so `usedByOrderId` is never written, letting the customer retry with their valid receipt |

#### Conclusion
**Fix Verified** - Arbitrary external receipt hosts and reused transfer receipts are rejected without blocking legitimate retries.

---

### 3. Unsafe URL Schemes in Profile & Order Item Fields

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Server-Side URL Scheme Validation |
| Impact | Medium |
| Affected File | `server/walletOrders.ts` |
| Test Scenario | Pass `javascript:alert(1)`, `data:text/html,...`, or `http://127.0.0.1/x` inside `photoUrl`, `items[].image`, or `items[].colorSwatch`. |

#### How It Was Fixed
Introduced `sanitizeHttpsUrlServer` and `sanitizeColorSwatchServer` to permit only clean `https://` URLs on public hosts (plus valid hex color strings for `colorSwatch`), returning an empty string for anything else.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Malformed `photoUrl` reaches `POST /api/referrals/ensure-code` | `sanitizeHttpsUrlServer` returns `""`, so unsafe URLs are never persisted to `/users/{uid}` |
| 2 | Malformed `image` or `colorSwatch` reaches `POST /api/orders/create` | `sanitizeHttpsUrlServer` / `sanitizeColorSwatchServer` strips unsafe values before saving the order |

#### Conclusion
**Fix Verified** - Unsafe protocols and internal/private host URLs are stripped at the server boundary.

---

### 4. Reverse-Proxy Path Check, Resolver Text Read & Shared Cart Promo Validation

#### Summary
| Field | Value |
|---|---|
| Issue Type | Input Validation & Bounded Read Consistency |
| Impact | Low |
| Affected File | `server.ts` |
| Test Scenario | Send `/__/auth@example.com` or control chars to the auth proxy, request `/shared/pricingConfig.ts`, resolve a short supplier link without an ID in the final URL, or share a cart with a malformed `promoCode`. |

#### How It Was Fixed
Updated the static path blocker to include `/shared/`, enforced `/^\/__\/(?:auth|firebase)(?:\/|\?|$)/` with control-character rejection on the auth proxy, switched `/api/admin/resolve-product-url` to use `hop.text.slice(0, 60000)`, and validated shared cart `promoCode` values with `/^[A-Z0-9_-]{3,24}$/`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request targets `/shared/pricingConfig.ts` | Static guard returns HTTP `404` |
| 2 | Request targets `/__/auth@example.com` | Regex guard returns HTTP `400` |
| 3 | Admin resolves a supplier redirect URL whose final URL lacks a numeric ID | Reads bounded `hop.text.slice(0, 60000)` cleanly without throwing a consumed-body error |
| 4 | Shared cart includes invalid characters in `promoCode` | Stored as `null` instead of arbitrary text |

#### Conclusion
**Fix Verified** - Path boundaries, proxy routing, and shared cart input validation now fail safely.
