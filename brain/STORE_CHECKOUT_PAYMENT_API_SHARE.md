# Store Checkout & Payment — API Share Pack

**For:** App / storefront developer integrating payment  
**Postman file:** `STORE_CHECKOUT_PAYMENT_POSTMAN.json` (import in Postman)

---

## One API or many?

**Many APIs — not one.**

Payment **ek single API se complete nahi hota**. App ko sequence follow karni padti hai:

```
Catalog (productId) 
  → Create Order (+ paymentToken)
    → Initiate Payment (paymentUrl)
      → User pays on Easebuzz
        → Status / Sync until paid or failed
```

| Step | API | App calls? |
|------|-----|------------|
| 1 | `GET /store/payments/config` | Yes |
| 2 | `POST /store/orders` | Yes (required first) |
| 3 | `POST /store/payments/easebuzz/initiate` | Yes (online only) |
| 4 | Open `paymentUrl` in browser/WebView | Yes |
| 5 | `GET /store/payments/status` | Yes (poll) |
| 6 | `POST /store/payments/easebuzz/sync` | Yes (resume/timeout) |
| 7 | `POST /store/payments/cancel-unpaid` | Yes (if user abandons) |
| 8 | `GET /store/orders/:orderNumber?phone=` | Yes (track) |
| — | Easebuzz webhook / return | **No** (backend only) |

COD = sirf step 2 (create order with `paymentMethod: "cod"`). Initiate mat karo.

---

## Base URLs

| Env | Base |
|-----|------|
| Local | `http://localhost:3024/api` |
| Live | `https://storebackend.abhimantritstore.com/api` |

Full path example: `{{base}}/store/orders`

---

## Auth

| What | Needed? |
|------|---------|
| Login / Bearer JWT | **No** (guest checkout OK) |
| Easebuzz KEY/SALT in app | **Never** |
| `paymentToken` | **Yes** for all online payment APIs after order create |

`paymentToken` **auto** milta hai `POST /store/orders` response mein jab `paymentMethod: "online"`.  
App alag se token generate **nahi** karti.

Send as JSON body `paymentToken` **or** header `X-Payment-Token`.

---

## What app sends vs what server decides

**App sends:**
- customer name / phone / email
- shipping address
- `items: [{ productId, variantId?, quantity }]`
- `paymentMethod: "cod" | "online"`
- optional `couponCode`

**Server decides (do not trust client):**
- price, stock, total
- order number
- paymentToken
- Easebuzz payment URL

Product IDs must be **your backend catalog** listed product `_id`s (from `GET /store/catalog`).

---

## Minimal online sequence (copy for developer)

```http
1) GET  /api/store/payments/config

2) POST /api/store/orders
   Body: paymentMethod=online + customer + address + items[{productId,quantity}]
   Save: data.id, data.orderNumber, data.paymentToken

3) POST /api/store/payments/easebuzz/initiate
   Body: { storeOrderId, paymentToken }
   → open data.paymentUrl
   → if HTTP 409 PAYMENT_IN_PROGRESS → processing screen only

4) After return / app resume:
   GET  /api/store/payments/status?storeOrderId=&paymentToken=
   POST /api/store/payments/easebuzz/sync
   Loop until uiState = paid | failed | expired
```

---

## APIs to share with app developer

### Must share (app uses these)

1. `GET /store/catalog` — get `productId`
2. `GET /store/payments/config`
3. `POST /store/orders`
4. `POST /store/payments/easebuzz/initiate`
5. `GET /store/payments/status`
6. `POST /store/payments/easebuzz/sync` (alias: `POST /store/payments/sync`)
7. `POST /store/payments/cancel-unpaid`
8. `GET /store/orders/:orderNumber?phone=`
9. Optional local-only: `POST /store/payments/easebuzz/confirm-demo`

### Do not share / do not call from app

- Easebuzz merchant key / salt
- Admin refund / reconcile / manual-review APIs
- Webhook URL calling from app (`/payments/easebuzz/webhook`)
- Forcing `return` URL from app

---

## How to import Postman

1. Open Postman → Import  
2. Select `STORE_CHECKOUT_PAYMENT_POSTMAN.json`  
3. Set collection vars:
   - `baseUrl` = local or live API base
   - `productId` = real listed product id from catalog
4. Run **POST create order — ONLINE** first (auto-saves token vars)
5. Then run **initiate** → open `paymentUrl` from response

---

## Related docs

- `STORE_FRONTEND_ONLY_HANDOFF.md` — UX + flow rules  
- `FRONTEND_PAYMENT_IMPLEMENTATION_AND_TEST_GUIDE.md` — test matrix  
- `EASEBUZZ_REAL_PAYMENT_SCENARIOS.md` — edge cases  
