# Master Auth web APIs

See `/brain/MASTER_AUTH_WEB_FLOW.md`.

## What frontend calls (safe)

Existing store auth only — no master key in browser/app:

- `POST /api/store/auth/register`
- `POST /api/store/auth/login`
- `POST /api/store/auth/firebase`

Backend hits Thirve remote token + user **before** local DB create/login and reuses `user_id` as `store_customers._id`.

## Remote (server-only)

- `POST {MASTER_AUTH_REMOTE_BASE_URL}/token` — `X-Master-Key`
- `POST {MASTER_AUTH_REMOTE_BASE_URL}/user` — Bearer + phone only
- `GET {MASTER_AUTH_REMOTE_BASE_URL}/suggested-amounts?user_id&page_size&page` — wallet packs
- `GET {MASTER_AUTH_REMOTE_BASE_URL}/wallet/balance?user_id` — available / credit / debit
- `GET {MASTER_AUTH_REMOTE_BASE_URL}/wallet/history?user_id&page&page_size` — ledger
- `POST {MASTER_AUTH_REMOTE_BASE_URL}/checkout-payment` — WALLET recharge → Easebuzz `access_key`
- `POST {MASTER_AUTH_REMOTE_BASE_URL}/debit_wallet_amount` — debit for store orders

Store wrappers (safe for frontend — master token never exposed):

- `GET /api/store/wallet/summary` — balance + packs + history
- `GET /api/store/wallet/balance`
- `GET /api/store/wallet/suggested-amounts`
- `GET /api/store/wallet/history`
- `POST /api/store/wallet/checkout` — returns `paymentUrl` (`pay.easebuzz.in/pay/{access_key}`)
- `POST /api/store/wallet/debit` — debit helper
- Order create: `paymentMethod: "wallet"` → debit inside `POST /api/store/orders`

Code: `lib/masterAuthRemote.js`, `routes/store.js`, `routes/storePhaseC.js`, `routes/storeWallet.js`.

## Local issuer (optional)

- `POST /api/v1/master_auth/token` — static `X-Master-Key` → scoped JWT
- `POST /api/v1/master_auth/user` — find-or-create in **`store_customers`** (also syncs remote when enabled)

Users list: `GET /api/users` → admin `/users` page
