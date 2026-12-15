"use strict";
/**
 * Kreezby API security layer (used by server.js).
 *
 *  - Request checks: allowed origins (CORS + cross-site write block), JSON body clean-up
 *    (no "__proto__", "constructor", "prototype" or MongoDB "$" keys, limited depth), per-address
 *    rate limits, and hiding server error details from the browser.
 *  - Sessions: signed-in sessions are checked against the account on every request (deactivated,
 *    deleted, signed out, or password changed = the old session no longer works).
 *  - Shared data (/api/state): who may write which keys, account-list and password-list rows
 *    that only their owner may change, customer orders that only their owner may see or change,
 *    with prices and "paid" checked on the server.
 *  - Text sent by customers, retailers and guests is cleaned of script/HTML injection.
 */

// ---------------------------------------------------------------- roles
const INTERNAL = new Set(["admins", "staff"]);
function isInternal(token) { return !!token && INTERNAL.has(token.bucket); }
function isAdmin(token) { return !!token && token.bucket === "admins"; }
function isHeadAdmin(token) { return !!token && token.bucket === "admins" && token.head === true; }

// ---------------------------------------------------------------- shared-state key rules
// Only head admin may change these (they decide what every admin and staff can do).
const HEAD_ADMIN_KEYS = new Set(["kreezby_staff_permissions", "kreezby_admin_permissions"]);
// Shop records only head admin, admin and staff write. Customer, retailer and guest pages may
// read some of them, but a save from those pages is refused.
const INTERNAL_WRITE_RE = new RegExp("^(" + [
  "kreezby_data_dictionary_v1", "kreezby_pos_sales_v1", "kreezby_delivery_schedule_v5",
  "kreezby_delivery_schedule_removed_v5", "kreezbyAdminRouteNotes", "kreezbyHeadAdminRouteNotes",
  "kreezbyStaffRouteNotes", "kreezby-wholesaler-sales-v1", "kreezby-recv-receipts-v1",
  "kreezby-receive-v1", "kreezby-return-records-v1", "kreezby_production_v1",
  "kreezby_users_seed_version", "kreezbyPortalSeedVersion",
  // Issue reports: customers and retailers send theirs through /api/issue-reports.
  "kreezby-issue-reports-v1", "kreezbyCustomerIssueReports",
].join("|") + ")$");
// Never sent to customers or retailers.
// Issue reports hold other people's names, contacts and order numbers: shop accounts only.
const INTERNAL_READ_RE = /^(kreezby_login_history|kreezbyAdminRouteNotes|kreezbyHeadAdminRouteNotes|kreezbyStaffRouteNotes|kreezby_pos_sales_v1|kreezby-issue-reports-v1|kreezbyCustomerIssueReports)$/;

function writeRule(key, token) {
  if (HEAD_ADMIN_KEYS.has(key)) return isHeadAdmin(token) ? "ok" : "refuse";
  if (INTERNAL_WRITE_RE.test(key)) return isInternal(token) ? "ok" : "refuse";
  return "ok";
}
function canRead(key, token) {
  if (!token) return true; // guests: handled by the server's own guest rules
  if (INTERNAL_READ_RE.test(key)) return isInternal(token);
  return true;
}

// ---------------------------------------------------------------- input clean-up
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DEPTH = 40;

/** Removes dangerous keys from a parsed JSON body. Returns an error text, or "" when fine. */
function cleanBody(value, depth) {
  depth = depth || 0;
  if (depth > MAX_DEPTH) return "The request is nested too deeply.";
  if (!value || typeof value !== "object") return "";
  if (Array.isArray(value)) {
    for (const item of value) { const e = cleanBody(item, depth + 1); if (e) return e; }
    return "";
  }
  for (const key of Object.keys(value)) {
    if (BAD_KEYS.has(key)) { delete value[key]; continue; }
    if (key.charAt(0) === "$" || key.indexOf("\u0000") >= 0) return "The request contains a field name that is not allowed.";
    const e = cleanBody(value[key], depth + 1);
    if (e) return e;
  }
  return "";
}

// Script / HTML injection in text typed by customers, retailers and guests. Ordinary text,
// including "<3" or "a < b", is left alone; tags that can run code are removed.
const DANGER_TAG_RE = /<\s*\/?\s*(script|iframe|frame|frameset|object|embed|applet|svg|math|style|link|meta|base|form|input|button|textarea|select|img|video|audio|source|template|xml)\b[^>]*>?/gi;
const EVENT_ATTR_RE = /\bon[a-z]{3,20}\s*=/gi;
const JS_URL_RE = /(javascript|vbscript|data\s*:\s*text\/html)\s*:/gi;
const QUICK_DANGER_RE = /<\s*\/?\s*[a-z]|\bon[a-z]{3,20}\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i;

function cleanText(text) {
  const s = String(text);
  if (!QUICK_DANGER_RE.test(s)) return s;
  return s.replace(DANGER_TAG_RE, "").replace(EVENT_ATTR_RE, "data-blocked=").replace(JS_URL_RE, "blocked:");
}
/** Cleans every string inside a value (objects, arrays). Keys are left as they are. */
function cleanDeep(value, depth) {
  depth = depth || 0;
  if (typeof value === "string") return cleanText(value);
  if (!value || typeof value !== "object" || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, depth + 1));
  const out = {};
  Object.keys(value).forEach((k) => { if (!BAD_KEYS.has(k)) out[k] = cleanDeep(value[k], depth + 1); });
  return out;
}
/** Cleans a JSON text value; text that is not JSON is cleaned as plain text. */
function cleanJsonText(text) {
  if (typeof text !== "string" || !QUICK_DANGER_RE.test(text)) return text;
  try { return JSON.stringify(cleanDeep(JSON.parse(text))); } catch (e) { return cleanText(text); }
}

// ---------------------------------------------------------------- rate limits (per server instance)
function rateLimiter(limit, windowMs) {
  const hits = new Map();
  return function take(key) {
    const now = Date.now();
    let row = hits.get(key);
    if (!row || now - row.start > windowMs) { row = { start: now, n: 0 }; hits.set(key, row); }
    row.n += 1;
    if (hits.size > 20000) { for (const [k, r] of hits) { if (now - r.start > windowMs) hits.delete(k); } }
    return row.n <= limit ? 0 : Math.max(1, Math.ceil((row.start + windowMs - now) / 1000));
  };
}

// ---------------------------------------------------------------- origins
function allowedOrigins() {
  return String(process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}
function sameHost(req, origin) {
  try {
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
    return !!host && new URL(origin).host.toLowerCase() === host;
  } catch (e) { return false; }
}
/** true: same site, the local development pages (Live Server), or listed in ALLOWED_ORIGINS. */
function originAllowed(req, origin) {
  if (!origin) return true;
  if (sameHost(req, origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return true;
  if (/^https:\/\/kreezby-[a-z0-9-]+\.vercel\.app$/i.test(origin)) return true;
  return allowedOrigins().indexOf(origin.replace(/\/+$/, "")) >= 0;
}

// ---------------------------------------------------------------- customer orders
function ownerIdsFromAccount(token, account) {
  const ids = new Set();
  if (token && token.id) ids.add(String(token.id));
  if (account) [account._id, account.id, account.user_id].forEach((v) => { if (v != null && String(v)) ids.add(String(v)); });
  return ids;
}
function parseList(text) {
  try { const v = JSON.parse(text || "[]"); return Array.isArray(v) ? v : null; } catch (e) { return null; }
}
function ownOrderNumbers(ordersText, ownerIds) {
  const list = parseList(ordersText) || [];
  return new Set(list.filter((o) => o && ownerIds.has(String(o.customerId || ""))).map((o) => String(o.orderNumber || "")));
}

/** What a customer or retailer receives of the order and receipt lists: their own entries only. */
function filterOrderListForReader(key, text, token, ownerIds, ordersText) {
  if (isInternal(token)) return text;
  const list = parseList(text);
  if (!list) return text;
  if (!token || token.bucket !== "customers") return "[]";
  if (key === "kreezbyOrders") return JSON.stringify(list.filter((o) => o && ownerIds.has(String(o.customerId || ""))));
  const mine = ownOrderNumbers(ordersText, ownerIds);
  return JSON.stringify(list.filter((r) => r && mine.has(String(r.orderNumber || ""))));
}

// Fields of an existing order a customer can never change from the browser.
const LOCKED_ORDER_FIELDS = ["customerId", "orderNumber", "items", "subtotal", "total", "deliveryFee", "discount",
  "paymentVerified", "gcashWebpay", "trackingNumber", "jntTrackingNumber", "jtTrackingNumber", "refundRequest",
  "totalAmount", "deliveredAt", "shippedAt", "inventoryDeducted", "accountType", "paidAt", "refund"];
const CUSTOMER_STATUS_CHANGES = new Set(["cancelled"]);

/**
 * A customer's save of the order list: only their own orders change; everyone else's stay as stored.
 * checkNew(order) -> "" or an error, for new orders (prices); paidOk(order, stored) -> bool, when an
 * order turns "paid" (payment really received).
 */
async function mergeCustomerOrders(storedText, incomingText, ownerIds, primaryId, checkNew, paidOk) {
  const stored = parseList(storedText) || [];
  const incoming = parseList(incomingText);
  if (!incoming) return { text: storedText || "[]", dropped: ["not a list"] };
  const byNumber = new Map();
  stored.forEach((o, i) => { if (o && o.orderNumber != null) byNumber.set(String(o.orderNumber), i); });
  const result = stored.slice();
  const dropped = [];
  for (const raw of incoming) {
    if (!raw || typeof raw !== "object" || raw.orderNumber == null) continue;
    const number = String(raw.orderNumber);
    const at = byNumber.has(number) ? byNumber.get(number) : -1;
    const was = at >= 0 ? stored[at] : null;
    if (was) {
      if (!ownerIds.has(String(was.customerId || ""))) { if (JSON.stringify(raw) !== JSON.stringify(was)) dropped.push(number); continue; }
      const next = Object.assign({}, was, raw);
      LOCKED_ORDER_FIELDS.forEach((f) => { if (f in was) next[f] = was[f]; else delete next[f]; });
      const fromStatus = String(was.status || "");
      const toStatus = String(next.status || "");
      if (toStatus !== fromStatus && !CUSTOMER_STATUS_CHANGES.has(toStatus.toLowerCase())) {
        // "Awaiting payment" -> "Processing" is the browser's half of a confirmed payment.
        const paying = /awaiting/i.test(fromStatus) && /processing/i.test(toStatus) && String(next.paymentStatus) === "paid";
        if (!paying) next.status = was.status;
      }
      if (String(next.paymentStatus || "") === "paid" && String(was.paymentStatus || "") !== "paid") {
        if (await paidOk(next, was)) { next.paymentVerified = true; next.paidAt = was.paidAt || new Date().toISOString(); }
        else { next.paymentStatus = was.paymentStatus; next.paymongo = was.paymongo; if (/processing/i.test(String(next.status)) && /awaiting/i.test(fromStatus)) next.status = was.status; dropped.push(number + ":paid"); }
      } else if (String(was.paymentStatus || "") === "paid" && String(next.paymentStatus || "") !== "paid") {
        next.paymentStatus = was.paymentStatus; // a paid order stays paid
        next.paymongo = was.paymongo;
      }
      result[at] = next;
    } else {
      // New order: it is always the signed-in customer's.
      const next = Object.assign({}, raw, { customerId: String(raw.customerId && ownerIds.has(String(raw.customerId)) ? raw.customerId : primaryId) });
      const problem = checkNew(next);
      if (problem) { dropped.push(number + ":" + problem); continue; }
      delete next.refundRequest;
      delete next.refund;
      delete next.paymentVerified;
      next.inventoryDeducted = false;
      if (String(next.paymentStatus || "") === "paid") {
        if (await paidOk(next, null)) next.paymentVerified = true;
        else { next.paymentStatus = "awaiting_payment"; if (/processing/i.test(String(next.status || ""))) next.status = "Awaiting payment"; }
      }
      byNumber.set(number, result.length);
      result.push(next);
    }
  }
  return { text: JSON.stringify(result), dropped };
}

/** Receipts saved by a customer: only receipts of their own orders are added or changed. */
function mergeOwnReceipts(storedText, incomingText, ownNumbers) {
  const stored = parseList(storedText) || [];
  const incoming = parseList(incomingText);
  if (!incoming) return storedText || "[]";
  const result = stored.slice();
  const index = new Map();
  stored.forEach((r, i) => { if (r && r.receiptNumber != null) index.set(String(r.receiptNumber), i); });
  incoming.forEach((r) => {
    if (!r || typeof r !== "object" || !ownNumbers.has(String(r.orderNumber || ""))) return;
    const key = String(r.receiptNumber || "");
    if (!key) return;
    if (index.has(key)) {
      const was = result[index.get(key)];
      if (!ownNumbers.has(String((was && was.orderNumber) || ""))) return;
      result[index.get(key)] = Object.assign({}, was, r, { orderNumber: was.orderNumber, total: was.total, items: was.items, paymentStatus: r.paymentStatus === "Cancelled" ? "Cancelled" : was.paymentStatus });
    } else {
      index.set(key, result.length);
      result.push(r);
    }
  });
  return JSON.stringify(result);
}

// Shop prices for the price check of new orders (selling price set on Inventory, else the default).
const FLAVOR_IDS = [["oatmeal", "CKE-OAT-P"], ["assorted", "CRK-AST-P"], ["almond", "CRK-ALM-P"], ["cashew", "CRK-CSH-P"],
  ["butternut", "CRK-BUT-J"], ["strawberry", "CRK-STR-P"], ["velvet", "CRK-RV-P"], ["lemon", "CRK-LEM-P"],
  ["melon", "CRK-MEL-P"], ["pandan", "CRK-PAN-P"], ["mango", "CRK-MNG-J"], ["ube", "CRK-UBE-P"], ["chocolate", "CRK-CHO-P"]];
const DEFAULT_PRICE = { "CRK-BUT-J": 200 };
function shopPrice(name, dictionaryText) {
  const text = String(name || "").toLowerCase();
  const hit = FLAVOR_IDS.find((p) => text.indexOf(p[0]) !== -1);
  if (!hit) return 0;
  let prices = {};
  try { prices = (JSON.parse(dictionaryText || "{}") || {}).product_prices || {}; } catch (e) { prices = {}; }
  const set = Number(prices[hit[1]]);
  if (set > 0) return set;
  return DEFAULT_PRICE[hit[1]] || (/^CRK-/.test(hit[1]) ? 165 : 0);
}
/** A peso amount from a number or text such as "₱1,650.00". NaN when there is none. */
function money(v) {
  if (typeof v === "number") return v;
  const t = String(v == null ? "" : v).replace(/[^0-9.\-]/g, "");
  return t ? Number(t) : NaN;
}
/** The order's total in pesos (totalAmount, else total). */
function orderTotal(order) {
  const a = money(order && order.totalAmount);
  return Number.isFinite(a) ? a : money(order && order.total);
}
/** "" when the order's prices and totals are not below the shop's prices, else the reason. */
function checkOrderPrices(order, dictionaryText) {
  const items = order && order.items && typeof order.items === "object" ? Object.values(order.items) : [];
  if (!items.length) return "no items";
  let minimum = 0;
  for (const it of items) {
    const qty = Number(it && it.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000 || Math.floor(qty) !== qty) return "bad quantity";
    const cost = Number(it.cost != null ? it.cost : it.price);
    const price = shopPrice(it.name, dictionaryText);
    if (price > 0 && !(cost >= price - 0.01)) return "price below the shop price";
    minimum += qty * (price > 0 ? price : Math.max(0, cost || 0));
  }
  const subtotal = money(order.subtotal);
  if (order.subtotal != null && order.subtotal !== "" && !(subtotal >= minimum - 0.01)) return "subtotal below the shop price";
  const fee = money(order.deliveryFee) || 0;
  if (fee < 0 || fee > 100000) return "bad delivery fee";
  const total = orderTotal(order);
  if (!(total >= minimum + fee - 0.01)) return "total below the shop price";
  return "";
}

// ---------------------------------------------------------------- account list / password list rows
function squash(v) { return String(v == null ? "" : v).trim().toLowerCase().replace(/[\s._-]+/g, ""); }
function rowIds(row) { return row ? [row.id, row.user_id].filter((v) => v != null && String(v) !== "").map(String) : []; }
const LOCKED_ACCOUNT_FIELDS = ["id", "user_id", "role", "accountType", "bucket", "active", "status", "permissions",
  "access", "isHeadAdmin", "head", "area", "accountArea", "price", "fromMongo", "createdAt"];

/**
 * A non-admin save of kreezby_maintenance_users.
 *  - customers / retailers: only their own row, and not its role, status or area.
 *  - staff: their own row (same limits) plus customer and retailer rows; never admin or other staff rows.
 */
function mergeUsers(storedText, incomingText, token, ownerIds) {
  let stored, incoming;
  try { stored = JSON.parse(storedText || "{}") || {}; } catch (e) { stored = {}; }
  try { incoming = JSON.parse(incomingText || "{}") || {}; } catch (e) { return { text: storedText, changed: false }; }
  if (typeof incoming !== "object" || Array.isArray(incoming)) return { text: storedText, changed: false };
  const staff = token.bucket === "staff";
  const out = Object.assign({}, stored);
  const editable = staff ? new Set(["customers", "retailers"]) : new Set();
  Object.keys(incoming).forEach((bucket) => {
    if (!Array.isArray(incoming[bucket])) return;
    const was = Array.isArray(stored[bucket]) ? stored[bucket] : [];
    if (editable.has(bucket)) {
      // Staff may add and edit customer / retailer rows, but cannot remove them all at once
      // or change a row's group.
      out[bucket] = incoming[bucket].filter((r) => r && typeof r === "object");
      if (was.length && out[bucket].length < was.length - 2) out[bucket] = was;
      return;
    }
    if (bucket !== token.bucket) return; // other groups stay as stored
    const list = was.slice();
    incoming[bucket].forEach((row) => {
      if (!row || typeof row !== "object") return;
      const ids = rowIds(row);
      if (!ids.some((id) => ownerIds.has(id))) return;
      const at = list.findIndex((r) => rowIds(r).some((id) => ownerIds.has(id)));
      if (at < 0) return; // nobody adds themselves to a group from the browser
      const merged = Object.assign({}, list[at], row);
      LOCKED_ACCOUNT_FIELDS.forEach((f) => { if (f in list[at]) merged[f] = list[at][f]; else delete merged[f]; });
      list[at] = merged;
    });
    out[bucket] = list;
  });
  const text = JSON.stringify(out);
  return { text, changed: text !== JSON.stringify(stored) };
}

/** A non-admin save of kreezbyAuthCredentials: only the entries of their own sign-in names. */
function mergeCredentials(storedText, incomingText, ownKeys) {
  let stored, incoming;
  try { stored = JSON.parse(storedText || "{}") || {}; } catch (e) { stored = {}; }
  try { incoming = JSON.parse(incomingText || "{}") || {}; } catch (e) { return storedText; }
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return storedText;
  const out = Object.assign({}, stored);
  Object.keys(incoming).forEach((k) => {
    if (BAD_KEYS.has(k) || !ownKeys.has(squash(k))) return;
    const row = incoming[k];
    if (!row || typeof row !== "object") return;
    const keep = {};
    ["role", "accountType", "bucket", "active"].forEach((f) => { if (stored[k] && f in stored[k]) keep[f] = stored[k][f]; });
    out[k] = Object.assign({}, stored[k] || {}, row, keep);
  });
  return JSON.stringify(out);
}
function credentialKeysFor(account, token) {
  const keys = new Set();
  if (token && token.id) keys.add(squash(token.id));
  if (account) [account._id, account.id, account.user_id, account.username, account.email, account.name, account.contact]
    .forEach((v) => { const s = squash(v); if (s) keys.add(s); });
  return keys;
}

module.exports = {
  isInternal, isAdmin, isHeadAdmin, writeRule, canRead,
  cleanBody, cleanText, cleanDeep, cleanJsonText,
  rateLimiter, originAllowed,
  ownerIdsFromAccount, filterOrderListForReader, mergeCustomerOrders, mergeOwnReceipts, ownOrderNumbers, checkOrderPrices, shopPrice, money, orderTotal,
  mergeUsers, mergeCredentials, credentialKeysFor, squash,
};
