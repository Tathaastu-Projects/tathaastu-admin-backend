# App Checkout & Payment APIs  
**(Same APIs as Abhimantrit website)**

Use these exactly like the website.  
**Not one API** — app must call them in order.

---

## Base URL

| Env | Base |
|-----|------|
| Local | `http://localhost:3024/api` |
| Live | `https://storebackend.abhimantritstore.com/api` |

Headers for all JSON APIs:
```http
Content-Type: application/json
```

Optional (if user is logged in, same as website):
```http
Authorization: Bearer <store_login_token>
```
Guest checkout also works without Bearer (website currently requires login in UI, but API is optional-auth).

---

## Flow (same as website)

### COD
```
1) POST /store/orders   (paymentMethod: "cod")
2) Show success with orderNumber
```

### Online (Easebuzz)
```
1) POST /store/orders   (paymentMethod: "online")  → save id + paymentToken
2) POST /store/payments/easebuzz/initiate          → open paymentUrl in WebView/browser
3) On initiate fail: POST /store/payments/cancel-unpaid
```

Optional before place order:
```
POST /store/coupons/validate
```

After order (track screen):
```
GET /store/orders/:orderNumber?phone=
```

---

## 1) Validate coupon (optional)

```http
POST {{base}}/store/coupons/validate
```

```json
{
  "code": "WELCOME10",
  "subtotal": 1999
}
```

Success:
```json
{
  "success": true,
  "data": {
    "code": "WELCOME10",
    "discount": 100,
    "description": "..."
  }
}
```

---

## 2) Create order *(required)*

```http
POST {{base}}/store/orders
```

```json
{
  "paymentMethod": "online",
  "customer": {
    "name": "Rahul Sharma",
    "phone": "9876543210",
    "email": "rahul@example.com"
  },
  "shippingAddress": {
    "line1": "12 MG Road",
    "line2": "Near Temple",
    "city": "Delhi",
    "state": "Delhi",
    "pincode": "110001",
    "country": "India"
  },
  "items": [
    {
      "productId": "67abc123...",
      "variantId": null,
      "quantity": 1
    }
  ],
  "couponCode": "",
  "notes": ""
}
```

Notes:
- `paymentMethod`: `"cod"` or `"online"`
- `productId` = backend catalog product `_id` (listed products only)
- Agar product pe variants hain to `variantId` bhejo
- Price mat bhejo — server DB se calculate karta hai
- `couponCode` sirf tab bhejo jab validate success ho

**Online success response (important fields):**
```json
{
  "success": true,
  "data": {
    "id": "STORE_ORDER_ID",
    "orderNumber": "TST-20261127-1234",
    "status": "placed",
    "paymentMethod": "online",
    "paymentStatus": "pending",
    "paymentToken": "1732....hexSignature",
    "paymentExpiresAt": "2026-11-27T...",
    "pricing": {
      "subtotal": 1999,
      "discount": 0,
      "shipping": 0,
      "total": 1999
    },
    "items": [],
    "customer": { "name": "Rahul Sharma", "phone": "9876543210" }
  },
  "message": "Order placed successfully"
}
```

**App must save:**
- `data.id` → `storeOrderId`
- `data.orderNumber`
- `data.paymentToken` ← payment APIs ka auth (online only)
- `data.pricing.total`

COD pe `paymentToken` nahi aata. Initiate mat call karo.

---

## 3) Start online payment *(website uses this)*

```http
POST {{base}}/store/payments/easebuzz/initiate
```

```json
{
  "storeOrderId": "STORE_ORDER_ID",
  "paymentToken": "TOKEN_FROM_CREATE_ORDER",
  "phone": "9876543210"
}
```

Success:
```json
{
  "success": true,
  "data": {
    "gateway": "easebuzz",
    "isDemo": false,
    "paymentUrl": "https://pay.easebuzz.in/...",
    "accessKey": "...",
    "txnid": "...",
    "amount": "1999.00",
    "env": "prod",
    "orderNumber": "TST-20261127-1234",
    "storeOrderId": "STORE_ORDER_ID",
    "paymentExpiresAt": "..."
  }
}
```

**App action:**
```
open data.paymentUrl  // Chrome Custom Tab / WebView / external browser
```

Agar `HTTP 409` + `PAYMENT_IN_PROGRESS` → dubara pay mat karo, wait/status dikhao.

Agar initiate fail → call cancel-unpaid (website same karta hai).

---

## 4) Cancel unpaid *(only if online initiate fails)*

```http
POST {{base}}/store/payments/cancel-unpaid
```

```json
{
  "storeOrderId": "STORE_ORDER_ID",
  "paymentToken": "TOKEN_FROM_CREATE_ORDER",
  "phone": "9876543210"
}
```

Stock restore / unpaid order cancel. Website checkout error path pe ye call karti hai.

---

## 5) Track order *(same as website track page)*

```http
GET {{base}}/store/orders/{{orderNumber}}?phone=9876543210
```

---

## Auth summary

| API | Login JWT | paymentToken |
|-----|-----------|--------------|
| coupons/validate | No | No |
| orders (create) | Optional | No (token is returned) |
| easebuzz/initiate | No | **Yes** |
| cancel-unpaid | No | **Yes** |
| orders/:orderNumber | No | No (use phone) |

- App **khud token generate nahi** karti  
- `paymentToken` create-order response se milta hai  
- **Easebuzz KEY/SALT app mein mat dalo**

---

## Website parity count

| Flow | APIs called |
|------|-------------|
| COD | 1 → create order |
| Online success | 2 → create order + initiate |
| Online initiate fail | 3 → create + initiate + cancel-unpaid |
| + coupon apply | +1 validate |

---

## Do / Don’t for app

**Do**
- Same sequence as website
- Save `paymentToken` after create order
- Open `paymentUrl` after initiate
- Send real listed `productId`

**Don’t**
- Ek hi API se payment complete expect mat karo
- Client-side price / total trust mat karo
- Easebuzz keys app mein mat rakho
- Admin / webhook APIs mat call karo

---

## Related files

- **Share this Postman collection (complete, all fields):**  
  `Abhimantrit_Checkout_Payment_APIs.postman_collection.json`
- Older alias: `STORE_CHECKOUT_PAYMENT_POSTMAN.json`
- Website code: `abhimantrit/src/app/checkout/page.tsx`
- Website API helpers: `abhimantrit/src/lib/api.ts`
