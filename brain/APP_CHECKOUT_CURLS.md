# Checkout & Payment — cURL (one by one)

Base (live):
```bash
BASE=https://storebackend.abhimantritstore.com/api
```

Local:
```bash
BASE=http://localhost:3024/api
```

Windows PowerShell: `curl.exe` use karo (ya Git Bash).

Replace placeholders:
- `PRODUCT_ID`
- `STORE_ORDER_ID`
- `PAYMENT_TOKEN`
- `ORDER_NUMBER`

---

## 0) Catalog — get productId

```bash
curl.exe -s "%BASE%/store/catalog?page=1&limit=20"
```

Bash:
```bash
curl -s "$BASE/store/catalog?page=1&limit=20"
```

---

## 1) Validate coupon (optional)

```bash
curl.exe -s -X POST "%BASE%/store/coupons/validate" ^
  -H "Content-Type: application/json" ^
  -d "{\"code\":\"WELCOME10\",\"subtotal\":1999}"
```

Bash:
```bash
curl -s -X POST "$BASE/store/coupons/validate" \
  -H "Content-Type: application/json" \
  -d '{"code":"WELCOME10","subtotal":1999}'
```

---

## 2a) Create order — ONLINE

```bash
curl.exe -s -X POST "%BASE%/store/orders" ^
  -H "Content-Type: application/json" ^
  -d "{\"paymentMethod\":\"online\",\"customer\":{\"name\":\"Rahul Sharma\",\"phone\":\"9876543210\",\"email\":\"rahul@example.com\"},\"shippingAddress\":{\"line1\":\"12 MG Road\",\"line2\":\"Near Temple\",\"city\":\"Delhi\",\"state\":\"Delhi\",\"pincode\":\"110001\",\"country\":\"India\"},\"items\":[{\"productId\":\"PRODUCT_ID\",\"variantId\":null,\"quantity\":1}],\"couponCode\":\"\",\"notes\":\"Please call before delivery\"}"
```

Bash:
```bash
curl -s -X POST "$BASE/store/orders" \
  -H "Content-Type: application/json" \
  -d '{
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
        "productId": "PRODUCT_ID",
        "variantId": null,
        "quantity": 1
      }
    ],
    "couponCode": "",
    "notes": "Please call before delivery"
  }'
```

**Save from response:** `data.id`, `data.orderNumber`, `data.paymentToken`

---

## 2b) Create order — ONLINE with variant + coupon

```bash
curl -s -X POST "$BASE/store/orders" \
  -H "Content-Type: application/json" \
  -d '{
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
        "productId": "PRODUCT_ID",
        "variantId": "VARIANT_ID",
        "quantity": 2
      }
    ],
    "couponCode": "WELCOME10",
    "notes": ""
  }'
```

---

## 2c) Create order — COD

```bash
curl -s -X POST "$BASE/store/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "paymentMethod": "cod",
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
        "productId": "PRODUCT_ID",
        "variantId": null,
        "quantity": 1
      }
    ],
    "couponCode": "",
    "notes": "COD order"
  }'
```

COD pe initiate mat call karo.

---

## 3) Initiate Easebuzz payment (online only)

```bash
curl -s -X POST "$BASE/store/payments/easebuzz/initiate" \
  -H "Content-Type: application/json" \
  -d '{
    "storeOrderId": "STORE_ORDER_ID",
    "paymentToken": "PAYMENT_TOKEN",
    "phone": "9876543210"
  }'
```

**Open:** `data.paymentUrl`

---

## 4) Cancel unpaid (if initiate fails)

```bash
curl -s -X POST "$BASE/store/payments/cancel-unpaid" \
  -H "Content-Type: application/json" \
  -d '{
    "storeOrderId": "STORE_ORDER_ID",
    "paymentToken": "PAYMENT_TOKEN",
    "phone": "9876543210"
  }'
```

---

## 5) Track order

```bash
curl -s "$BASE/store/orders/ORDER_NUMBER?phone=9876543210"
```

Example:
```bash
curl -s "$BASE/store/orders/TST-20261127-1234?phone=9876543210"
```
