const Product = require("../models/Product");

const CATEGORIES = [
  "crystal-bracelets",
  "rudraksha",
  "crystal-anklets",
  "tumbles",
  "crystal-trees",
  "pyramids",
  "loose-stones",
  "mala",
  "photo-frames",
  "other",
];

const INTENTIONS = [
  "Peace",
  "Wealth",
  "Health",
  "Protection",
  "Relationship",
  "Success",
  "Spirituality",
];

const INTENTION_BY_LOWER = Object.fromEntries(
  INTENTIONS.map((name) => [name.toLowerCase(), name])
);
INTENTION_BY_LOWER.love = "Relationship";

/** Canonical storefront path: /intention/spirituality */
function intentionHref(name) {
  const canonical = INTENTION_BY_LOWER[String(name || "").trim().toLowerCase()] || String(name || "");
  return `/intention/${canonical.toLowerCase()}`;
}

function resolveIntention(value) {
  return INTENTION_BY_LOWER[String(value || "").trim().toLowerCase()] || null;
}

const ZODIAC_SIGNS = [
  "Aries",
  "Taurus",
  "Gemini",
  "Cancer",
  "Leo",
  "Virgo",
  "Libra",
  "Scorpio",
  "Sagittarius",
  "Capricorn",
  "Aquarius",
  "Pisces",
];

const SORT_OPTIONS = {
  featured: { isFeatured: -1, isBestSeller: -1, createdAt: -1 },
  best_selling: { isBestSeller: -1, isFeatured: -1, createdAt: -1 },
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  title_asc: { title: 1 },
  title_desc: { title: -1 },
  price_asc: { effectiveSalePrice: 1, createdAt: -1 },
  price_desc: { effectiveSalePrice: -1, createdAt: -1 },
  discount_desc: { effectiveDiscountPercent: -1, createdAt: -1 },
};

const SORT_LABELS = {
  featured: "Featured (Most Relevant)",
  best_selling: "Best Selling",
  newest: "Newest",
  oldest: "Oldest",
  title_asc: "Title A–Z",
  title_desc: "Title Z–A",
  price_asc: "Price: Low to High",
  price_desc: "Price: High to Low",
  discount_desc: "Biggest discount",
};

function sortOptionList(preferred = Object.keys(SORT_OPTIONS)) {
  return preferred
    .filter((value) => SORT_OPTIONS[value])
    .map((value) => ({
      value,
      label: SORT_LABELS[value] || value.replace(/_/g, " "),
    }));
}

function toList(value) {
  if (value == null || value === "") return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => String(item).split(",")).map((s) => s.trim()).filter(Boolean);
  }
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function toNumber(value, fallback = null) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** "Crystal Bracelets" / "crystal_bracelet" / "crystal-bracelet" -> "crystal-bracelets" */
function resolveCategory(value) {
  const slug = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!slug) return null;
  if (CATEGORIES.includes(slug)) return slug;
  // tolerate singular / plural differences
  const alt = slug.endsWith("s") ? slug.slice(0, -1) : `${slug}s`;
  if (CATEGORIES.includes(alt)) return alt;
  return null;
}

const SEARCH_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "or",
  "the",
  "for",
  "of",
  "to",
  "with",
  "in",
  "on",
  "by",
  "from",
]);

/**
 * Split free text / slug into search tokens.
 * "pyrite-anklet for wealth" -> [pyrite, anklet, wealth]
 * Filler words ("for", "the") are dropped so a pasted product name still matches.
 */
function searchTokens(q) {
  const parts = String(q || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 || /^\d+$/.test(t));
  const meaningful = parts.filter((t) => !SEARCH_STOPWORDS.has(t));
  return (meaningful.length ? meaningful : parts).slice(0, 8);
}

/** "Natural Pyrite | For Wealth & Prosperity" and its slug share one key. */
function searchIdentityKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Listed products keyed by normalized title, slug, and sku. */
const listedProductCache = {
  source: null,
  byIdentity: new Map(),
};

function rememberIdentity(map, raw, slug) {
  const key = searchIdentityKey(raw);
  if (key && !map.has(key)) map.set(key, slug);
}

/**
 * Build (or reuse) the exact-name index used by catalog search and suggestions.
 * The file DB returns the same in-memory array until products are saved, so the
 * array reference is enough to know when the index is stale.
 */
async function getListedProductIndex() {
  const { peekCollection } = require("./fileDb/collectionStore");
  const docs = await peekCollection("products");
  if (listedProductCache.source === docs) return listedProductCache;

  const byIdentity = new Map();
  for (const product of docs) {
    if (!product || product.status !== "listed" || !product.slug) continue;
    const slug = String(product.slug);
    rememberIdentity(byIdentity, product.title, slug);
    rememberIdentity(byIdentity, product.slug, slug);
    rememberIdentity(byIdentity, product.sku, slug);
  }

  listedProductCache.source = docs;
  listedProductCache.byIdentity = byIdentity;
  return listedProductCache;
}

/**
 * Mongo clause for free-text search. Every token must match at least one field
 * (title, slug, sku, tags, category, intentions, description, stone), so both
 * "crystal bracelet" and "crystal-bracelet" (slug style) work.
 */
function buildSearchClause(q) {
  const tokens = searchTokens(q);
  if (!tokens.length) return null;
  const fields = [
    "title",
    "slug",
    "sku",
    "shortDescription",
    "description",
    "category",
    "tags",
    "intentions",
    "attributes.stone",
    "attributes.color",
  ];
  return {
    $and: tokens.map((token) => {
      const rx = new RegExp(escapeRegex(token), "i");
      return { $or: fields.map((field) => ({ [field]: rx })) };
    }),
  };
}

function parseCatalogQuery(query = {}) {
  const categories = [
    ...new Set(
      toList(query.category || query.categories)
        .map((c) => resolveCategory(c))
        .filter(Boolean),
    ),
  ];
  const intentions = toList(query.intention || query.intentions)
    .map((i) => resolveIntention(i))
    .filter(Boolean);
  const zodiac = toList(query.zodiac);
  const stone = toList(query.stone);
  const color = toList(query.color);
  const shape = toList(query.shape);
  const gender = toList(query.gender);
  const material = toList(query.material || query.metal);
  const mukhi = toList(query.mukhi || query.face);
  const jewelryType = toList(query.jewelryType || query.type || query.form);
  const occasion = toList(query.occasion);
  const planet = toList(query.planet);
  const tags = toList(query.tag || query.tags);
  const origin = toList(query.origin);

  const minPrice = toNumber(query.minPrice ?? query.priceMin ?? query["filter.v.price.gte"], null);
  const maxPrice = toNumber(query.maxPrice ?? query.priceMax ?? query["filter.v.price.lte"], null);
  const minCarat = toNumber(query.minCarat ?? query.caratMin, null);
  const maxCarat = toNumber(query.maxCarat ?? query.caratMax, null);
  const minRatti = toNumber(query.minRatti ?? query.rattiMin, null);
  const maxRatti = toNumber(query.maxRatti ?? query.rattiMax, null);

  const inStock =
    query.inStock === "true" || query.availability === "in_stock"
      ? true
      : query.inStock === "false" || query.availability === "out_of_stock"
        ? false
        : null;

  const onSale = query.onSale === "true" || query.sale === "true" ? true : null;
  const featured = query.featured === "true" ? true : null;
  const bestSeller = query.bestSeller === "true" || query.best_selling === "true" ? true : null;
  const isNewArrival = query.isNewArrival === "true" || query.isNew === "true" || query.new === "true" ? true : null;

  const q = String(query.q || query.search || "").trim();
  const collection = String(query.collection || "").trim().toLowerCase();
  const sort = String(query.sort || "featured").trim();
  const page = Math.max(toNumber(query.page, 1) || 1, 1);
  const limit = Math.min(Math.max(toNumber(query.limit, 24) || 24, 1), 100);
  const includeFacets = query.includeFacets === "true" || query.facets === "true";

  return {
    categories,
    intentions,
    zodiac,
    stone,
    color,
    shape,
    gender,
    material,
    mukhi,
    jewelryType,
    occasion,
    planet,
    tags,
    origin,
    minPrice,
    maxPrice,
    minCarat,
    maxCarat,
    minRatti,
    maxRatti,
    inStock,
    onSale,
    featured,
    bestSeller,
    isNewArrival,
    q,
    collection,
    sort: SORT_OPTIONS[sort] ? sort : "featured",
    page,
    limit,
    includeFacets,
  };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function regexAny(values) {
  if (!values.length) return null;
  return new RegExp(`^(${values.map(escapeRegex).join("|")})$`, "i");
}

function containsAny(values) {
  if (!values.length) return null;
  return new RegExp(values.map(escapeRegex).join("|"), "i");
}

/**
 * Base Mongo match before computed price/stock fields.
 * Price/stock filters are applied after $addFields.
 */
function buildBaseMatch(params, { ignoreKeys = [] } = {}) {
  const ignore = new Set(ignoreKeys);
  const filter = { status: "listed" };
  const and = [];

  if (!ignore.has("categories") && params.categories.length === 1) {
    filter.category = params.categories[0];
  } else if (!ignore.has("categories") && params.categories.length > 1) {
    filter.category = { $in: params.categories };
  }

  if (!ignore.has("intentions") && params.intentions.length) {
    filter.intentions = { $in: params.intentions };
  }

  if (!ignore.has("featured") && params.featured) filter.isFeatured = true;
  if (!ignore.has("bestSeller") && params.bestSeller) filter.isBestSeller = true;
  if (!ignore.has("isNewArrival") && params.isNewArrival) filter.isNewArrival = true;

  const attrMap = [
    ["stone", "attributes.stone", !ignore.has("stone") ? params.stone : []],
    ["color", "attributes.color", !ignore.has("color") ? params.color : []],
    ["shape", "attributes.shape", !ignore.has("shape") ? params.shape : []],
    ["gender", "attributes.gender", !ignore.has("gender") ? params.gender : []],
    ["occasion", "attributes.occasion", !ignore.has("occasion") ? params.occasion : []],
    ["planet", "attributes.planet", !ignore.has("planet") ? params.planet : []],
    ["jewelryType", "attributes.jewelryType", !ignore.has("jewelryType") ? params.jewelryType : []],
  ];

  // Zodiac: match the zodiac attribute OR the sign name in the title ("Aries Zodiac Sign Bracelet"),
  // so zodiac bracelets are found even when the attribute was not filled in.
  if (!ignore.has("zodiac") && params.zodiac.length) {
    const attrRx = containsAny(params.zodiac);
    const titleRx = new RegExp(`\\b(${params.zodiac.map(escapeRegex).join("|")})\\b`, "i");
    and.push({ $or: [{ "attributes.zodiac": attrRx }, { title: titleRx }] });
  }

  // Origin (e.g. Indonesian / Nepali): match the origin attribute OR the product title,
  // because many products carry the origin only in their name.
  if (!ignore.has("origin") && params.origin.length) {
    const rx = containsAny(params.origin);
    and.push({ $or: [{ "attributes.origin": rx }, { title: rx }] });
  }

  for (const [, path, values] of attrMap) {
    const rx = containsAny(values);
    if (rx) filter[path] = rx;
  }

  if (!ignore.has("material") && params.material.length) {
    const rx = containsAny(params.material);
    and.push({
      $or: [{ "attributes.material": rx }, { "variants.material": rx }],
    });
  }

  if (!ignore.has("mukhi") && params.mukhi.length) {
    const rx = containsAny(params.mukhi);
    and.push({
      $or: [{ "attributes.mukhi": rx }, { "attributes.face": rx }, { "variants.mukhi": rx }],
    });
  }

  if (!ignore.has("tags") && params.tags.length) {
    filter.tags = { $in: params.tags.map((t) => new RegExp(`^${escapeRegex(t)}$`, "i")) };
  }

  if (!ignore.has("q") && params.q) {
    // A full product name or slug should return that product only.
    // Word search stays for partial queries like "pyrite anklet".
    const exactSlug = listedProductCache.byIdentity?.get(searchIdentityKey(params.q)) || null;
    if (exactSlug) {
      filter.slug = exactSlug;
    } else {
      const searchClause = buildSearchClause(params.q);
      if (searchClause) and.push(searchClause);
    }
  }

  if (and.length) filter.$and = and;
  return filter;
}

const effectiveFieldsStage = {
  $addFields: {
    activeVariants: {
      $filter: {
        input: { $ifNull: ["$variants", []] },
        as: "v",
        cond: { $ne: ["$$v.isActive", false] },
      },
    },
  },
};

const effectivePriceStockStage = {
  $addFields: {
    effectiveSalePrice: {
      $cond: [
        { $gt: [{ $size: "$activeVariants" }, 0] },
        { $min: "$activeVariants.salePrice" },
        { $ifNull: ["$salePrice", 0] },
      ],
    },
    effectiveMrp: {
      $cond: [
        { $gt: [{ $size: "$activeVariants" }, 0] },
        { $min: "$activeVariants.mrp" },
        { $ifNull: ["$mrp", 0] },
      ],
    },
    effectiveStock: {
      $cond: [
        { $gt: [{ $size: "$activeVariants" }, 0] },
        { $sum: "$activeVariants.quantity" },
        { $ifNull: ["$quantity", 0] },
      ],
    },
  },
};

const discountStage = {
  $addFields: {
    effectiveDiscountPercent: {
      $cond: [
        {
          $and: [
            { $gt: ["$effectiveMrp", 0] },
            { $lt: ["$effectiveSalePrice", "$effectiveMrp"] },
          ],
        },
        {
          $round: [
            {
              $multiply: [
                {
                  $divide: [
                    { $subtract: ["$effectiveMrp", "$effectiveSalePrice"] },
                    "$effectiveMrp",
                  ],
                },
                100,
              ],
            },
          ],
        },
        0,
      ],
    },
  },
};

function buildPostMatch(params, { ignoreKeys = [] } = {}) {
  const ignore = new Set(ignoreKeys);
  const match = {};

  if (!ignore.has("minPrice") && params.minPrice != null) {
    match.effectiveSalePrice = { ...(match.effectiveSalePrice || {}), $gte: params.minPrice };
  }
  if (!ignore.has("maxPrice") && params.maxPrice != null) {
    match.effectiveSalePrice = { ...(match.effectiveSalePrice || {}), $lte: params.maxPrice };
  }
  if (!ignore.has("inStock") && params.inStock === true) {
    match.effectiveStock = { $gt: 0 };
  }
  if (!ignore.has("inStock") && params.inStock === false) {
    match.effectiveStock = { $lte: 0 };
  }
  if (!ignore.has("onSale") && params.onSale) {
    match.effectiveDiscountPercent = { $gt: 0 };
  }
  if (!ignore.has("minCarat") && params.minCarat != null) {
    match.weightCarat = { ...(match.weightCarat || {}), $gte: params.minCarat };
  }
  if (!ignore.has("maxCarat") && params.maxCarat != null) {
    match.weightCarat = { ...(match.weightCarat || {}), $lte: params.maxCarat };
  }
  if (!ignore.has("minRatti") && params.minRatti != null) {
    match.weightRatti = { ...(match.weightRatti || {}), $gte: params.minRatti };
  }
  if (!ignore.has("maxRatti") && params.maxRatti != null) {
    match.weightRatti = { ...(match.weightRatti || {}), $lte: params.maxRatti };
  }

  return Object.keys(match).length ? match : null;
}

function catalogPipeline(params, { ignoreKeys = [], forFacets = false } = {}) {
  const pipeline = [
    { $match: buildBaseMatch(params, { ignoreKeys }) },
    effectiveFieldsStage,
    effectivePriceStockStage,
    discountStage,
  ];

  const post = buildPostMatch(params, { ignoreKeys });
  if (post) pipeline.push({ $match: post });

  if (!forFacets) {
    pipeline.push({ $sort: SORT_OPTIONS[params.sort] || SORT_OPTIONS.featured });
    pipeline.push({
      $facet: {
        items: [
          { $skip: (params.page - 1) * params.limit },
          { $limit: params.limit },
          {
            // Card fields only — drop description/faqs/seo/full image galleries
            $project: {
              title: 1,
              slug: 1,
              sku: 1,
              status: 1,
              category: 1,
              intentions: 1,
              tags: 1,
              mrp: 1,
              salePrice: 1,
              discountPercent: 1,
              effectiveMrp: 1,
              effectiveSalePrice: 1,
              effectiveDiscountPercent: 1,
              effectiveStock: 1,
              totalStock: 1,
              quantity: 1,
              isFeatured: 1,
              isBestSeller: 1,
              isNewArrival: 1,
              ratingAvg: 1,
              ratingCount: 1,
              hoverDetails: 1,
              attributes: 1,
              images: 1,
              variants: 1,
              createdAt: 1,
            },
          },
        ],
        totalCount: [{ $count: "count" }],
        priceStats: [
          {
            $group: {
              _id: null,
              minPrice: { $min: "$effectiveSalePrice" },
              maxPrice: { $max: "$effectiveSalePrice" },
            },
          },
        ],
      },
    });
  }

  return pipeline;
}

async function queryCatalog(query) {
  const params = parseCatalogQuery(query);
  if (params.q) await getListedProductIndex();
  const pipeline = catalogPipeline(params);
  const [result] = await Product.aggregate(pipeline);
  const { slimCardProducts } = require("./slimProduct");
  const items = slimCardProducts(result?.items || []);
  const total = result?.totalCount?.[0]?.count || 0;
  const priceStats = result?.priceStats?.[0] || { minPrice: 0, maxPrice: 0 };

  return {
    params,
    items,
    pagination: {
      total,
      page: params.page,
      limit: params.limit,
      pages: Math.ceil(total / params.limit) || 1,
    },
    priceStats: {
      minPrice: priceStats.minPrice ?? 0,
      maxPrice: priceStats.maxPrice ?? 0,
    },
  };
}

function facetGroup(field, label) {
  return [
    {
      $group: {
        _id: `$${field}`,
        count: { $sum: 1 },
      },
    },
    { $match: { _id: { $nin: [null, ""] } } },
    { $sort: { count: -1, _id: 1 } },
    {
      $project: {
        _id: 0,
        value: "$_id",
        label: { $toString: "$_id" },
        count: 1,
      },
    },
  ];
}

function attachEffectivePricing(product) {
  const active = Array.isArray(product.variants)
    ? product.variants.filter((v) => v && v.isActive !== false)
    : [];
  const effectiveSalePrice = active.length
    ? Math.min(...active.map((v) => Number(v.salePrice) || 0))
    : Number(product.salePrice) || 0;
  const effectiveMrp = active.length
    ? Math.min(...active.map((v) => Number(v.mrp) || 0))
    : Number(product.mrp) || 0;
  const effectiveStock = active.length
    ? active.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0)
    : Number(product.quantity) || 0;
  const effectiveDiscountPercent =
    effectiveMrp > 0 && effectiveSalePrice < effectiveMrp
      ? Math.round(((effectiveMrp - effectiveSalePrice) / effectiveMrp) * 100)
      : 0;
  // Shallow copy — never mutate the in-memory fileDb cache
  return {
    ...product,
    effectiveSalePrice,
    effectiveMrp,
    effectiveStock,
    effectiveDiscountPercent,
  };
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

function materialOf(product) {
  const fromVariants = Array.isArray(product.variants)
    ? product.variants.map((v) => v?.material).find((m) => m && String(m).trim())
    : "";
  return firstNonEmpty(product.attributes?.material, fromVariants);
}

function mukhiOf(product) {
  const fromVariants = Array.isArray(product.variants)
    ? product.variants.map((v) => v?.mukhi).find((m) => m && String(m).trim())
    : "";
  return firstNonEmpty(product.attributes?.mukhi, product.attributes?.face, fromVariants);
}

function bumpFacet(map, value) {
  if (value == null || value === "") return;
  const key = String(value);
  const prev = map.get(key);
  if (prev) prev.count += 1;
  else map.set(key, { value: key, label: key, count: 1 });
}

function facetList(map) {
  return [...map.values()].sort(
    (a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value)),
  );
}

/**
 * Single-pass facets for the file DB.
 * Old path ran ~18 full aggregations (each deep-cloned every product) — very slow on category pages.
 */
async function queryFacets(query) {
  const params = parseCatalogQuery(query);
  if (params.q) await getListedProductIndex();
  const { peekCollection } = require("./fileDb/collectionStore");
  const { matches } = require("./fileDb/match");

  const enriched = (await peekCollection("products"))
    .filter((p) => p && p.status === "listed")
    .map(attachEffectivePricing);

  function filtered(ignoreKeys = []) {
    const base = buildBaseMatch(params, { ignoreKeys });
    const post = buildPostMatch(params, { ignoreKeys });
    return enriched.filter((doc) => {
      if (!matches(doc, base)) return false;
      if (post && !matches(doc, post)) return false;
      return true;
    });
  }

  function groupFacet(ignoreKey, getter) {
    const map = new Map();
    for (const doc of filtered([ignoreKey])) {
      const raw = getter(doc);
      if (Array.isArray(raw)) raw.forEach((v) => bumpFacet(map, v));
      else bumpFacet(map, raw);
    }
    return facetList(map);
  }

  const categories = groupFacet("categories", (d) => d.category);
  const intentions = groupFacet("intentions", (d) => d.intentions);
  const stones = groupFacet("stone", (d) => d.attributes?.stone);
  const colors = groupFacet("color", (d) => d.attributes?.color);
  const shapes = groupFacet("shape", (d) => d.attributes?.shape);
  const genders = groupFacet("gender", (d) => d.attributes?.gender);
  const materials = groupFacet("material", materialOf);
  const mukhis = groupFacet("mukhi", mukhiOf);
  const jewelryTypes = groupFacet("jewelryType", (d) => d.attributes?.jewelryType);
  const zodiacs = groupFacet("zodiac", (d) => d.attributes?.zodiac);
  const occasions = groupFacet("occasion", (d) => d.attributes?.occasion);
  const planets = groupFacet("planet", (d) => d.attributes?.planet);
  const tags = groupFacet("tags", (d) => d.tags);
  const origins = groupFacet("origin", (d) => d.attributes?.origin);

  const availabilityMap = new Map();
  for (const doc of filtered(["inStock"])) {
    const value = doc.effectiveStock > 0 ? "in_stock" : "out_of_stock";
    const label = value === "in_stock" ? "In stock" : "Out of stock";
    const prev = availabilityMap.get(value);
    if (prev) prev.count += 1;
    else availabilityMap.set(value, { value, label, count: 1 });
  }
  const availability = facetList(availabilityMap);

  const priceDocs = filtered(["minPrice", "maxPrice"]);
  let minPrice = 0;
  let maxPrice = 0;
  if (priceDocs.length) {
    minPrice = Math.min(...priceDocs.map((d) => Number(d.effectiveSalePrice) || 0));
    maxPrice = Math.max(...priceDocs.map((d) => Number(d.effectiveSalePrice) || 0));
  }

  const weightDocs = filtered(["minCarat", "maxCarat", "minRatti", "maxRatti"]);
  let minCarat = null;
  let maxCarat = null;
  let minRatti = null;
  let maxRatti = null;
  for (const doc of weightDocs) {
    if (doc.weightCarat != null && doc.weightCarat !== "") {
      const n = Number(doc.weightCarat);
      if (Number.isFinite(n)) {
        minCarat = minCarat == null ? n : Math.min(minCarat, n);
        maxCarat = maxCarat == null ? n : Math.max(maxCarat, n);
      }
    }
    if (doc.weightRatti != null && doc.weightRatti !== "") {
      const n = Number(doc.weightRatti);
      if (Number.isFinite(n)) {
        minRatti = minRatti == null ? n : Math.min(minRatti, n);
        maxRatti = maxRatti == null ? n : Math.max(maxRatti, n);
      }
    }
  }

  return {
    params,
    facets: {
      category: categories,
      intention: intentions,
      stone: stones,
      color: colors,
      shape: shapes,
      gender: genders,
      material: materials,
      mukhi: mukhis,
      jewelryType: jewelryTypes,
      zodiac: zodiacs,
      occasion: occasions,
      planet: planets,
      availability,
      tags,
      origin: origins,
      price: {
        min: minPrice ?? 0,
        max: maxPrice ?? 0,
      },
      weightCarat: {
        min: minCarat,
        max: maxCarat,
      },
      weightRatti: {
        min: minRatti,
        max: maxRatti,
      },
    },
    sortOptions: sortOptionList([
      "featured",
      "best_selling",
      "newest",
      "oldest",
      "price_asc",
      "price_desc",
    ]),
  };
}

async function suggestSearch(q, limit = 8) {
  const term = String(q || "").trim();
  if (!term) return [];

  await getListedProductIndex();
  const exactSlug = listedProductCache.byIdentity?.get(searchIdentityKey(term)) || null;
  const searchClause = exactSlug ? null : buildSearchClause(term);
  if (!exactSlug && !searchClause) return [];
  const products = await Product.find({
    status: "listed",
    ...(exactSlug ? { slug: exactSlug } : searchClause),
  })
    .select("title slug sku salePrice mrp images category intentions")
    .limit(Math.min(Math.max(Number(limit) || 8, 1), 20))
    .lean();

  return products.map((p) => ({
    type: "product",
    id: p._id,
    title: p.title,
    slug: p.slug,
    sku: p.sku || "",
    category: p.category,
    salePrice: p.salePrice,
    mrp: p.mrp,
    image: p.images?.find((i) => i.isPrimary)?.url || p.images?.[0]?.url || "",
  }));
}

async function relatedProducts(product, limit = 8) {
  if (!product) return [];
  const filter = {
    status: "listed",
    _id: { $ne: product._id },
    $or: [{ category: product.category }],
  };
  if (product.intentions?.length) {
    filter.$or.push({ intentions: { $in: product.intentions } });
  }
  if (product.attributes?.stone) {
    filter.$or.push({ "attributes.stone": new RegExp(escapeRegex(product.attributes.stone), "i") });
  }

  const { slimCardProducts } = require("./slimProduct");
  const rows = await Product.find(filter)
    .select(
      "title slug sku status category intentions tags mrp salePrice discountPercent quantity totalStock isFeatured isBestSeller isNewArrival ratingAvg ratingCount hoverDetails attributes images variants",
    )
    .sort({ isFeatured: -1, isBestSeller: -1, createdAt: -1 })
    .limit(Math.min(Math.max(Number(limit) || 8, 1), 24))
    .lean();
  return slimCardProducts(rows);
}

async function boughtTogetherProducts(product, limit = 4) {
  if (!product) return [];
  const ids = (product.boughtTogetherProductIds || [])
    .map((id) => String(id || "").trim())
    .filter(Boolean)
    .slice(0, Math.min(Math.max(Number(limit) || 4, 1), 8));
  if (!ids.length) return [];

  const { slimCardProducts } = require("./slimProduct");
  const rows = await Product.find({
    status: "listed",
    _id: { $in: ids, $nin: [product._id].filter(Boolean) },
  })
    .select(
      "title slug sku status category intentions tags mrp salePrice discountPercent quantity totalStock isFeatured isBestSeller isNewArrival ratingAvg ratingCount hoverDetails attributes images variants",
    )
    .lean();

  const byId = new Map(rows.map((row) => [String(row._id), row]));
  const ordered = ids.map((id) => byId.get(String(id))).filter(Boolean);
  return slimCardProducts(ordered);
}
/* ------------------------------------------------------------------ */
/* Header navigation                                                   */
/* Categories are fixed. Products are picked in admin on each server, */
/* so this menu does not ship dummy product names or slugs.           */
/* ------------------------------------------------------------------ */

const DEFAULT_NAV_ITEMS = [
  { id: "crystal-bracelets", label: "Crystal Bracelets", href: "/crystal-bracelets" },
  { id: "rudraksha", label: "Rudraksha", href: "/rudraksha" },
  { id: "crystal-anklets", label: "Crystal Anklets", href: "/crystal-anklets" },
  { id: "tumbles", label: "Tumbles", href: "/tumbles" },
  { id: "crystal-trees", label: "Crystal Trees", href: "/crystal-trees" },
  { id: "pyramids", label: "Pyramids", href: "/pyramids" },
  { id: "mala", label: "Mala", href: "/mala" },
  { id: "photo-frames", label: "Photo Frames", href: "/photo-frames" },
  { id: "shop-all", label: "Shop All", href: "/shop", layout: "mega" },
  { id: "blog", label: "Blog", href: "/blog" },
];

const BLOG_NAV_ITEM = { id: "blog", label: "Blog", href: "/blog", columns: [] };

function withBlogNavItem(primary) {
  const items = Array.isArray(primary) ? [...primary] : [];
  const hasBlog = items.some((item) => {
    const href = String(item?.href || "").replace(/\/$/, "");
    return href === "/blog" || /^blog$/i.test(String(item?.label || "").trim());
  });
  if (!hasBlog) items.push({ ...BLOG_NAV_ITEM });
  return items;
}

function defaultNavItems() {
  return DEFAULT_NAV_ITEMS.map((item) => ({
    ...item,
    columns: [],
  }));
}

const NAV_UTILITY = [
  { label: "Track Order", href: "/track-order" },
  { label: "Contact", href: "/contact" },
  { label: "Consultation", href: "/contact" },
];

async function buildHardcodedMegaMenu() {
  return {
    primary: withBlogNavItem(
      defaultNavItems().map((item) => ({
        id: item.id,
        label: item.label,
        href: item.href,
        ...(item.layout === "mega" ? { layout: "mega" } : {}),
        columns: [],
      })),
    ),
    utility: NAV_UTILITY,
  };
}

async function buildNavDraft() {
  return defaultNavItems();
}

async function buildMegaMenu() {
  const StoreNavMenu = require("../models/StoreNavMenu");
  const saved = await StoreNavMenu.findOne({ key: "header" }).lean();
  if (saved && Array.isArray(saved.items) && saved.items.length) {
    return renderSavedNav(saved.items);
  }
  return buildHardcodedMegaMenu();
}

function collectProductIds(items) {
  const ids = [];
  for (const item of items || []) {
    for (const col of item.columns || []) {
      for (const link of col.links || []) {
        if (link && link.type !== "page" && link.productId) ids.push(String(link.productId));
      }
    }
  }
  return [...new Set(ids)];
}

async function productsById(ids) {
  if (!ids.length) return new Map();
  const rows = await Product.find({ _id: { $in: ids } }).select("title slug status").lean();
  return new Map(rows.map((row) => [String(row._id), row]));
}

function publicLinks(links, byId) {
  const out = [];
  for (const link of links || []) {
    if (link?.type === "page") {
      const label = String(link.label || "").trim();
      const href = String(link.href || "").trim();
      if (!label || !href) continue;
      out.push({ label, href, ...(link.kind === "subheading" ? { kind: "subheading" } : {}) });
      continue;
    }
    const product = byId.get(String(link?.productId || ""));
    if (!product || product.status !== "listed" || !product.slug) continue;
    const label = String(link.label || "").trim() || String(product.title || "").split("|")[0].trim();
    out.push({ label, href: `/product/${product.slug}` });
  }
  return out;
}

function isShopAllItem(item) {
  if (!item) return false;
  if (String(item.id || "") === "shop-all") return true;
  return /^shop all$/i.test(String(item.label || "").trim());
}

/** Headings and products from every other category, grouped under that category name. */
function autoShopColumns(items) {
  const columns = [];
  for (const item of items || []) {
    if (isShopAllItem(item) || !item.label || !item.href) continue;
    const links = [];
    for (const col of item.columns || []) {
      const pages = [];
      const products = [];
      for (const link of col.links || []) {
        if (link?.type === "page") pages.push(link);
        else if (link?.productId) {
          products.push({ type: "product", productId: String(link.productId), label: link.label || "" });
        }
      }
      if (!pages.length && !products.length) continue;
      if (String(col.title || "").trim()) {
        links.push({
          type: "page",
          label: String(col.title).trim(),
          href: String(col.href || item.href).trim(),
          kind: "subheading",
        });
      }
      links.push(...pages, ...products);
    }
    if (links.length) columns.push({ title: item.label, href: item.href, links });
  }
  return columns;
}

function extraShopColumns(items) {
  const names = new Set(
    (items || [])
      .filter((item) => !isShopAllItem(item))
      .map((item) => String(item.label || "").trim().toLowerCase())
      .filter(Boolean),
  );
  const shop = (items || []).find(isShopAllItem);
  if (!shop) return [];
  return (shop.columns || []).filter((col) => !names.has(String(col.title || "").trim().toLowerCase()));
}

function stripShopMirrors(items) {
  const shop = (items || []).find(isShopAllItem);
  if (!shop) return items || [];
  const extras = extraShopColumns(items);
  return (items || []).map((item) => (item === shop ? { ...item, columns: extras } : item));
}

async function renderSavedNav(items) {
  const merged = (items || []).map((item) =>
    isShopAllItem(item)
      ? { ...item, columns: [...autoShopColumns(items), ...extraShopColumns(items)] }
      : item,
  );
  const byId = await productsById(collectProductIds(merged));
  return {
    primary: withBlogNavItem(
      merged
        .filter((item) => item && item.label && item.href)
        .map((item) => ({
          id: item.id,
          label: item.label,
          href: item.href,
          ...(item.layout === "mega" ? { layout: "mega" } : {}),
          columns: (item.columns || []).map((col) => {
            const links = publicLinks(col.links, byId);
            return { title: col.title || "", ...(col.href ? { href: col.href } : {}), links };
          }),
        })),
    ),
    utility: NAV_UTILITY,
  };
}

function sanitizeNavItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .slice(0, 30)
    .map((item, index) => ({
      id: String(item?.id || `item-${index + 1}`).trim().slice(0, 60),
      label: String(item?.label || "").trim().slice(0, 80),
      href: String(item?.href || "").trim().slice(0, 200),
      ...(item?.layout === "mega" ? { layout: "mega" } : {}),
      columns: (Array.isArray(item?.columns) ? item.columns : []).slice(0, 12).map((col) => ({
        title: String(col?.title || "").trim().slice(0, 80),
        href: String(col?.href || "").trim().slice(0, 200),
        links: (Array.isArray(col?.links) ? col.links : [])
          .slice(0, 40)
          .map((link) => {
            if (link?.type === "page") {
              return {
                type: "page",
                label: String(link.label || "").trim().slice(0, 80),
                href: String(link.href || "").trim().slice(0, 200),
                ...(link.kind === "subheading" ? { kind: "subheading" } : {}),
              };
            }
            return {
              type: "product",
              productId: String(link?.productId || "").trim(),
              label: String(link?.label || "").trim().slice(0, 80),
            };
          })
          .filter((link) => (link.type === "page" ? link.label && link.href : link.productId)),
      })),
    }))
    .filter((item) => item.label && item.href);
}

async function enrichNavItems(items) {
  const byId = await productsById(collectProductIds(items));
  return (items || []).map((item) => ({
    ...item,
    columns: (item.columns || []).map((col) => ({
      ...col,
      links: (col.links || []).map((link) => {
        if (link.type === "page") return link;
        const product = byId.get(String(link.productId));
        return {
          ...link,
          productTitle: product?.title || "",
          productSlug: product?.slug || "",
          productStatus: product?.status || "missing",
        };
      }),
    })),
  }));
}

async function getNavMenuAdmin() {
  const StoreNavMenu = require("../models/StoreNavMenu");
  const saved = await StoreNavMenu.findOne({ key: "header" }).lean();
  const usingSaved = Boolean(saved && Array.isArray(saved.items) && saved.items.length);
  const raw = usingSaved ? saved.items : await buildNavDraft();
  const items = stripShopMirrors(raw);
  return { saved: usingSaved, items: await enrichNavItems(items) };
}

async function saveNavMenu(items) {
  const StoreNavMenu = require("../models/StoreNavMenu");
  const clean = sanitizeNavItems(stripShopMirrors(items));
  const doc = await StoreNavMenu.findOneAndUpdate(
    { key: "header" },
    { $set: { key: "header", items: clean, updatedAt: new Date().toISOString() } },
    { upsert: true, new: true },
  );
  return { saved: true, items: await enrichNavItems(doc.items || clean) };
}

module.exports = {
  CATEGORIES,
  INTENTIONS,
  INTENTION_BY_LOWER,
  ZODIAC_SIGNS,
  SORT_OPTIONS,
  SORT_LABELS,
  sortOptionList,
  intentionHref,
  resolveIntention,
  parseCatalogQuery,
  queryCatalog,
  queryFacets,
  suggestSearch,
  relatedProducts,
  boughtTogetherProducts,
  buildMegaMenu,
  getNavMenuAdmin,
  saveNavMenu,
};
