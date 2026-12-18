# Delhivery (backend)

See root `brain/DELHIVERY_INTEGRATION.md`.

## Routes

- `POST /api/store/shipping/estimate` — live serviceability + TAT
- `POST /api/store/admin/orders/:id/delhivery/create`
- `POST /api/store/admin/orders/:id/delhivery/sync`
- `POST /api/store/admin/orders/:id/delhivery/cancel`
- `POST /api/store/admin/delhivery/reconcile`
- `GET /api/store/admin/delhivery/config`

Libs: `lib/delhivery.js`, `lib/delhiverySync.js` (scheduler started from `server.js`).
