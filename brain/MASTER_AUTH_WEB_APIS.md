# Master Auth web APIs

See `/brain/MASTER_AUTH_WEB_FLOW.md`.

- `POST /api/v1/master_auth/token` — static `X-Master-Key` → scoped JWT
- `POST /api/v1/master_auth/user` — find-or-create in **`store_customers`** (same as website)

Users list (existing): `GET /api/users` → admin `/users` page  
Code: `routes/masterAuth.js`, `middleware/masterAuth.js`
