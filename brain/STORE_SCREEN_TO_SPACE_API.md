# Unlock Your Destiny section (Screen to Space)

Homepage carousel: **"Unlock Your Destiny With Abhimantrit Products"**

## Recommended: section-only API (videos + products)

```bash
curl --location "http://localhost:3024/api/store/content/screen-to-space"
```

Live (after deploy):

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/screen-to-space"
```

Response: `data` = section directly (`title`, `items[]`).  
Each item: `videoUrl` / `imageUrl` + `products[]` (latest 5 listed in `categorySlug`).

## Legacy (full home below — heavier)

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/content/home?scope=below"
```

Response key: `data.screenToSpace`

Each reel item includes:
- `imageUrl` / `videoUrl` — reel media (`/uploads/reels/...`)
- `categorySlug` — used to attach products
- `products[]` — latest 5 listed products in that category (overlay card)
  - product image: `products[i].images[0].url` → `/uploads/products/...`

## How to open live images

API returns **relative** paths. Prefix backend host:

| Path from API | Live URL |
|---------------|----------|
| `/uploads/products/xxx.webp` | `https://storebackend.abhimantritstore.com/uploads/products/xxx.webp` |
| `/uploads/reels/xxx.mp4` | `https://storebackend.abhimantritstore.com/uploads/reels/xxx.mp4` |

Formula:

```text
https://storebackend.abhimantritstore.com + path
```

Local:

```text
http://localhost:3024 + path
```

## Admin APIs (manage section)

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/admin/screen-to-space"
```

Upload reel media:

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/admin/screen-to-space/upload" \
  --form "image=@/path/to/poster.jpg" \
  --form "video=@/path/to/reel.mp4"
```
