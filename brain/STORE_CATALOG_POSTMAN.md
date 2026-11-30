# Store Catalog — Postman collection

File: `brain/STORE_CATALOG_APIS.postman_collection.json`

## Import

1. Open Postman → **Import**
2. Select `tathaastu-admin-backend/brain/STORE_CATALOG_APIS.postman_collection.json`
3. Collection variable `baseUrl`:
   - Local: `http://localhost:3024/api`
   - Live: `https://storebackend.abhimantritstore.com/api`

## Folders

| Folder | What |
|--------|------|
| 1 Category List | `/store/meta`, `/store/menu` |
| 2 Product List (Catalog) | `/store/catalog` — every filter + sorts + pagination + **ALL FILTERS COMBINED** |
| 3 Facets + Search Suggest | `/store/catalog/facets`, `/store/search/suggest` |
| 4 Product Details | by slug, by SKU, related |
| 5 Collections | list + collection with products |

## Tip

Run **GET Catalog — basic** first — it auto-saves `productSlug` / `productSku` / `category` for detail requests.

Empty filter vars are ignored by the API. In **ALL FILTERS COMBINED**, enable/disable query params in the Params tab.
