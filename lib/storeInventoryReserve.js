/**
 * Soft cart reservations with a per-SKU cap:
 *   maxReservable = min(inventory, max(1, min(floor(inventory * 5%), 5)))
 * when inventory > 0; else 0.
 *
 * New cart adds get priority: older carts are FIFO-evicted so total reserved
 * never exceeds the cap.
 */
const Product = require("../models/Product");
const { updateCollection, readCollection } = require("./fileDb/collectionStore");
const { createObjectId, toIdString, idsEqual } = require("./fileDb/objectId");

const RESERVE_PCT = 0.05;
const RESERVE_HARD_CAP = 5;

function maxReservableQty(inventory) {
  const inv = Math.max(0, Math.floor(Number(inventory) || 0));
  if (inv <= 0) return 0;
  const fromPct = Math.floor(inv * RESERVE_PCT);
  return Math.min(inv, Math.max(1, Math.min(fromPct, RESERVE_HARD_CAP)));
}

function skuKey(productId, variantId) {
  return `${toIdString(productId)}::${variantId ? toIdString(variantId) : ""}`;
}

function matchesOwner(doc, owner) {
  if (!doc || !owner) return false;
  if (owner.customerId) {
    return String(doc.customerId || "") === String(owner.customerId);
  }
  if (owner.guestId) {
    return String(doc.guestId || "") === String(owner.guestId);
  }
  return false;
}

function inventoryOf(product, variantId) {
  if (!product) return 0;
  const variants = Array.isArray(product.variants) ? product.variants : [];
  if (variantId) {
    const variant = variants.find((entry) => idsEqual(entry._id, variantId));
    return Math.max(0, Number(variant?.quantity) || 0);
  }
  if (variants.length > 0) {
    return variants.reduce((sum, entry) => sum + Math.max(0, Number(entry.quantity) || 0), 0);
  }
  return Math.max(0, Number(product.quantity) || 0);
}

async function loadProductsByIds(productIds) {
  const map = new Map();
  const unique = [...new Set((productIds || []).map((id) => toIdString(id)).filter(Boolean))];
  await Promise.all(
    unique.map(async (id) => {
      try {
        const product = await Product.findById(id).lean();
        if (product) map.set(id, product);
      } catch (_e) {
        /* ignore missing */
      }
    }),
  );
  return map;
}

function reservedQtyMapFromCarts(carts) {
  const map = new Map();
  for (const cart of carts || []) {
    for (const item of cart.items || []) {
      const key = skuKey(item.productId, item.variantId);
      map.set(key, (map.get(key) || 0) + Math.max(0, Number(item.qty) || 0));
    }
  }
  return map;
}

async function getReservedQtyMap() {
  const carts = await readCollection("store_carts");
  return reservedQtyMapFromCarts(carts);
}

function reservedTotalForProduct(productId, reservedMap) {
  const pid = toIdString(productId);
  let total = 0;
  for (const [key, qty] of reservedMap.entries()) {
    if (key === `${pid}::` || key.startsWith(`${pid}::`)) {
      total += Number(qty) || 0;
    }
  }
  return total;
}

/** Subtract soft reservations from public stock fields (never below 0). */
function applyAvailableToProductDoc(product, reservedMap) {
  if (!product) return product;
  const out = { ...product };
  const variants = Array.isArray(out.variants) ? out.variants.map((v) => ({ ...v })) : [];

  if (variants.length > 0) {
    out.variants = variants.map((variant) => {
      const raw = Math.max(0, Number(variant.quantity) || 0);
      const reserved = reservedMap.get(skuKey(out._id, variant._id)) || 0;
      const available = Math.max(0, raw - reserved);
      return {
        ...variant,
        inventoryQuantity: raw,
        reservedQuantity: reserved,
        quantity: available,
      };
    });
    const availableSum = out.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
    const rawSum = out.variants.reduce((sum, v) => sum + (Number(v.inventoryQuantity) || 0), 0);
    out.inventoryQuantity = rawSum;
    out.reservedQuantity = reservedTotalForProduct(out._id, reservedMap);
    out.quantity = availableSum;
    out.effectiveStock = availableSum;
    return out;
  }

  const raw = Math.max(0, Number(out.quantity) || 0);
  const reserved = reservedMap.get(skuKey(out._id, null)) || 0;
  const available = Math.max(0, raw - reserved);
  out.inventoryQuantity = raw;
  out.reservedQuantity = reserved;
  out.quantity = available;
  out.effectiveStock = available;
  return out;
}

function applyAvailableToCatalogItems(items, reservedMap) {
  return (items || []).map((item) => {
    const raw = Math.max(0, Number(item.effectiveStock ?? item.quantity) || 0);
    const reserved = reservedTotalForProduct(item._id, reservedMap);
    const available = Math.max(0, raw - reserved);
    return {
      ...item,
      inventoryQuantity: raw,
      reservedQuantity: reserved,
      effectiveStock: available,
      quantity: available,
    };
  });
}

function evictSkuFromOthers(docs, owner, sku, needQty, now, evictions) {
  let need = Math.max(0, Number(needQty) || 0);
  if (need <= 0) return;

  const holders = [];
  for (let i = 0; i < docs.length; i += 1) {
    const cart = docs[i];
    if (matchesOwner(cart, owner)) continue;
    const line = (cart.items || []).find((it) => skuKey(it.productId, it.variantId) === sku);
    if (!line) continue;
    holders.push({
      cartIndex: i,
      reservedAt: String(line.reservedAt || cart.updatedAt || cart.createdAt || ""),
    });
  }

  holders.sort((a, b) => {
    const byTime = a.reservedAt.localeCompare(b.reservedAt);
    if (byTime !== 0) return byTime;
    return a.cartIndex - b.cartIndex;
  });

  for (const holder of holders) {
    if (need <= 0) break;
    const cart = docs[holder.cartIndex];
    const items = Array.isArray(cart.items) ? cart.items.map((it) => ({ ...it })) : [];
    const idx = items.findIndex((it) => skuKey(it.productId, it.variantId) === sku);
    if (idx < 0) continue;

    const line = items[idx];
    const have = Math.max(0, Number(line.qty) || 0);
    const take = Math.min(have, need);
    if (take <= 0) continue;

    const left = have - take;
    if (left <= 0) items.splice(idx, 1);
    else items[idx] = { ...line, qty: left };

    cart.items = items;
    cart.updatedAt = now;
    need -= take;
    evictions.push({
      productId: line.productId,
      variantId: line.variantId || null,
      removedQty: take,
      fromCustomerId: cart.customerId || null,
      fromGuestId: cart.guestId || null,
    });
  }
}

/**
 * Atomically save the owner cart and FIFO-evict older reservations so the
 * per-SKU reserved total stays within the cap.
 */
async function saveCartWithReservationCap({ owner, items }) {
  if (!owner || (!owner.customerId && !owner.guestId)) {
    throw new Error("Cart owner required");
  }

  const incoming = Array.isArray(items) ? items : [];
  const productMap = await loadProductsByIds(incoming.map((item) => item.productId));
  const now = new Date().toISOString();
  const evictions = [];
  let saved = null;

  await updateCollection("store_carts", (docs) => {
    const ownerIndex = docs.findIndex((doc) => matchesOwner(doc, owner));
    const previous = ownerIndex >= 0 ? docs[ownerIndex] : null;
    const previousItems = Array.isArray(previous?.items) ? previous.items : [];

    const nextItems = [];
    for (const raw of incoming) {
      const productId = toIdString(raw.productId);
      const variantId = raw.variantId ? toIdString(raw.variantId) : null;
      const product = productMap.get(productId);
      const inventory = inventoryOf(product, variantId);
      const cap = maxReservableQty(inventory);
      const requested = Math.max(0, Math.min(99, Number(raw.qty) || 0));
      const qty = Math.min(requested, cap, inventory);
      if (qty <= 0) continue;

      const prev = previousItems.find(
        (item) => skuKey(item.productId, item.variantId) === skuKey(productId, variantId),
      );

      nextItems.push({
        productId,
        slug: String(raw.slug || ""),
        title: String(raw.title || ""),
        image: String(raw.image || ""),
        variantId,
        variantLabel: String(raw.variantLabel || ""),
        unitSalePrice: Number(raw.unitSalePrice) || 0,
        unitMrp: Number(raw.unitMrp) || 0,
        qty,
        maxQty: Math.max(1, Math.min(99, cap || 1)),
        reservedAt: prev?.reservedAt || now,
      });
    }

    for (const item of nextItems) {
      const key = skuKey(item.productId, item.variantId);
      const product = productMap.get(toIdString(item.productId));
      const cap = maxReservableQty(inventoryOf(product, item.variantId));

      let otherTotal = 0;
      for (const cart of docs) {
        if (matchesOwner(cart, owner)) continue;
        for (const line of cart.items || []) {
          if (skuKey(line.productId, line.variantId) === key) {
            otherTotal += Math.max(0, Number(line.qty) || 0);
          }
        }
      }

      const overflow = otherTotal + item.qty - cap;
      if (overflow > 0) {
        evictSkuFromOthers(docs, owner, key, overflow, now, evictions);
      }
    }

    if (ownerIndex >= 0) {
      docs[ownerIndex] = {
        ...docs[ownerIndex],
        ...owner,
        items: nextItems,
        updatedAt: now,
      };
      saved = docs[ownerIndex];
    } else {
      const created = {
        _id: createObjectId(),
        ...owner,
        items: nextItems,
        createdAt: now,
        updatedAt: now,
      };
      docs.push(created);
      saved = created;
    }

    return docs;
  });

  return {
    items: saved?.items || [],
    updatedAt: saved?.updatedAt || now,
    evictions,
  };
}

module.exports = {
  RESERVE_PCT,
  RESERVE_HARD_CAP,
  maxReservableQty,
  skuKey,
  inventoryOf,
  getReservedQtyMap,
  reservedQtyMapFromCarts,
  applyAvailableToProductDoc,
  applyAvailableToCatalogItems,
  saveCartWithReservationCap,
};
