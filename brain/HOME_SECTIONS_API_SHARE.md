# Abhimantrit Home Sections — API share (for developers)

Base URL (live):
```text
https://storebackend.abhimantritstore.com/api
```

Base URL (local):
```text
http://localhost:3024/api
```

All endpoints are **GET**, public (no auth), JSON: `{ "success": true, "data": ... }`

Image/video paths in responses are relative (`/uploads/...`).  
Full URL = `https://storebackend.abhimantritstore.com` + path  
Example: `https://storebackend.abhimantritstore.com/uploads/products/xxx.webp`

---

## 1) Home video

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/hero-video"
```

`data`: `enabled`, `videoUrl`, `posterUrl`, `headline`, `subheadline`, `ctaLabel`, `ctaHref`

---

## 2) Home banner

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/home-banners"
```

`data.banners[]`, `data.homeSliderManaged`

---

## 3) How Abhimantrit Elevates Your Life

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/about"
```

`data`: about media + `features[]` (title, description, image/video)

---

## 4) Best Sellers

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/bestsellers"
```

`data.bestsellers[]`, also `featured`, `newArrivals`, `latestProducts`  
Product card fields: `title`, `slug`, `salePrice`, `mrp`, `images[]`, etc.

---

## 5) Shop By Intention

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/intention"
```

`data.intentions[]`, `data.intentionProducts` (map intention → product)

---

## 6) Rashi Bracelets Collection

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/rashi"
```

`data.rashiProducts[]`, `data.rashiLogos[]`, `data.zodiacSigns[]`

---

## 7) Shop Abhimantrit Collection

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/category-tiles"
```

`data[]`: category tiles (`id`, `label`, `href`, `image`, sizes)

---

## 8) Everyday Vibe, Purposeful Intention

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/featured-finds"
```

`data`: `title`, `eyebrow`, `videoUrl`, `imageUrl`, `points[]`, `ctaLabel`, `ctaHref`

---

## 9) Unlock Your Destiny With Abhimantrit Products

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/screen-to-space"
```

`data.items[]`:
- `videoUrl` / `imageUrl` — reel media
- `categorySlug`, `categoryHref`
- `products[]` — up to 5 products for the white SHOP NOW card

---

## 10) Testimonials

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/testimonials"
```

`data[]`: `quote`, `name`, `imageUrl`, `videoUrl`, `playbackUrl`

---

## 11) Explore Remedies in 3D

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/remedies-3d"
```

`data`: `enabled`, `title`, `subtitle`, `embedSrc` (`/3d/index.html`), `pricesEndpoint`

Prices map (used by 3D iframe):
```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/3d-prices"
```

---

## 12) FAQs

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/faqs"
```

`data[]`: `question`, `answer`

---

## Quick copy list

| # | Section | Endpoint |
|---|---------|----------|
| 1 | Home video | `/api/store/content/hero-video` |
| 2 | Home banner | `/api/store/content/home-banners` |
| 3 | How Abhimantrit Elevates Your Life | `/api/store/content/about` |
| 4 | Best Sellers | `/api/store/content/bestsellers` |
| 5 | Shop By Intention | `/api/store/content/intention` |
| 6 | Rashi Bracelets Collection | `/api/store/content/rashi` |
| 7 | Shop Abhimantrit Collection | `/api/store/content/category-tiles` |
| 8 | Everyday Vibe, Purposeful Intention | `/api/store/content/featured-finds` |
| 9 | Unlock Your Destiny… | `/api/store/content/screen-to-space` |
| 10 | Testimonials | `/api/store/content/testimonials` |
| 11 | Explore Remedies in 3D | `/api/store/content/remedies-3d` |
| 12 | FAQs | `/api/store/content/faqs` |

### Optional (bundled home — storefront uses this)

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/home?scope=above"
curl --location "https://storebackend.abhimantritstore.com/api/store/content/home?scope=below"
curl --location "https://storebackend.abhimantritstore.com/api/store/meta"
```

Postman collection: `brain/STORE_CATALOG_APIS.postman_collection.json` → folder **6 Home Sections**
