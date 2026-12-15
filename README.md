# ShopFlow

ShopFlow is a local e-commerce demo that takes a customer from the product catalog through a coupon checkout to a saved order. It includes registration, sign-in, role checks, inventory reservation, order history and an admin page. The catalog uses original local SVG illustrations, so the demo does not depend on an image host.

![ShopFlow catalog with local product illustrations](docs/screenshots/browser-catalog.png)

![Saved demo order after coupon checkout](docs/screenshots/browser-checkout.png)

## Run locally

Requirements: Node.js 24.15 or newer within the Node.js 24 line, matching CI and both package engines.

### 1. Start the API

```bash
cd server
cp .env.example .env
```

Set a private `JWT_SECRET` in `server/.env`. Generate one with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Then install the server, generate Prisma Client, create the SQLite file, apply the migrations and load the demo records:

```bash
npm ci
npx prisma generate
node -e "require('fs').closeSync(require('fs').openSync('prisma/dev.db', 'a'))"
npx prisma migrate deploy
npm run seed
npm run dev
```

The API runs at `http://127.0.0.1:3000`. The seed is for a fresh local database; it refuses to run if users, products or orders already exist. It provides a local admin account (`admin@shopflow.com` / `Admin123!`) and the `WELCOME10` coupon. These are demo credentials for a private local database only.

### 2. Start the frontend

In another terminal:

```bash
cd client
cp .env.example .env
npm ci
npm run dev
```

Open `http://localhost:5173`. Register a customer, add Auralux Pro Headphones to the cart, check `WELCOME10`, enter a demo address and place the order. The account page keeps the order after reload.

## What the demo does

- Authenticates customers and separates user and admin routes
- Searches, filters and sorts the seeded catalog
- Validates coupons and shipping fields
- Reserves stock atomically inside the order transaction
- Makes checkout idempotent: a retried order with the same `Idempotency-Key` returns the existing order instead of creating a second one
- Refuses an order instead of silently changing it: a coupon that stopped applying, a price that changed since the cart was loaded, or missing stock each return a clear error, reserve nothing, and the cart refreshes to current prices and stock
- Keeps the customer's order history with the prices and discount from the moment of purchase
- Saves order totals and item prices in integer grosz
- Keeps cart data in a versioned, validated local-storage format; also reads historical arrays without writing on mount
- Displays all orders as `DEMO_SIMULATED`; the checkout does not charge money or arrange delivery

The API returns prices as PLN decimal values for the UI, but stores them as integer grosz. Fixed coupon amounts use grosz; percentage coupons use basis points. The `202610280001_exact_demo_money` migration converts earlier floating-point values with two-decimal rounding and changes prior simulated `PAID` labels to `DEMO_SIMULATED`.

Orders are limited to a subtotal of 21,474,836.47 PLN before discounts; larger requests return a validation error without reserving stock. Each line is limited to 10,000 units and product prices to 1,000,000 PLN.

Before applying migrations to an existing database, make a copy. Never use `prisma migrate reset` on a database with records you need. The tests create their own temporary SQLite databases. They cover fresh installation and a populated historical schema, preserving records and relations while converting money, then applying migrations again without changes. An existing database created by `db push` requires schema comparison and deliberate Prisma baselining; do not mark an unknown schema as already migrated.

## Idempotent checkout

`POST /api/orders` accepts an `Idempotency-Key` header (8-128 characters: letters, digits, `.`, `_`, `:`, `-`). The cart page generates one key per checkout attempt and keeps it, also across a reload, until the server confirms the order; any change to the cart, coupon or shipping data starts a new attempt.

- A retry after a lost response, a double click, or two simultaneous requests with the same key return the same order number (`201`, with `Idempotent-Replayed: true` on replays). Stock is reserved once.
- Keys are scoped to the signed-in customer: the same key from another customer creates that customer's own order and never reveals someone else's.
- Reusing a key with a different order body returns `422` and creates nothing.
- The order row, its key and the stock reservation commit in one database transaction. A failed attempt (for example, stock taken by someone else) leaves no order and no used key, so the same key can be retried.
- Requests without the header keep the previous behavior, so older API clients still work, but they are not protected against duplicates.

The `202612070001_idempotent_checkout` migration adds two nullable columns to `Order`; existing orders keep `NULL` and are unaffected.

## Checkout errors

`POST /api/orders` either stores the whole order and reserves all of its stock in one transaction, or stores nothing. Every rejection carries a `code` the cart uses to explain what to change:

| Status and `code` | When | What the customer sees |
| --- | --- | --- |
| `400 INSUFFICIENT_STOCK` | A line asks for more than is in stock. `items` lists each short line with `requested` and `available`. | "Pulse Smartwatch X: you asked for 3, only 2 left". The cart reloads current stock and lowers the quantity; a sold-out product is removed. |
| `409 STOCK_CHANGED` | Another order took the stock between the check and the reservation. | The same cart refresh. |
| `409 PRICE_CHANGED` | The optional `expectedTotal` (PLN, the total shown in the cart) differs from the current catalog total. The response has the current `total` and unit prices. | The cart shows the new prices and total; the next attempt is a new checkout with its own `Idempotency-Key`. |
| `409 COUPON_NOT_APPLICABLE` | The coupon was deactivated, does not exist, or the subtotal is below its minimum. Before, the server dropped such a coupon silently and charged the full price. | The coupon is cleared from the summary. A coupon checked in the cart but below its minimum is not sent at all, so the order matches the summary. |
| `400 DUPLICATE_PRODUCT` | The same product appears on two lines. | API clients only; the cart keeps one line per product. |

Clients that do not send `expectedTotal` keep working; they only miss the price-change check. The account page shows an error with **Retry loading orders** when the history cannot be loaded, instead of "No orders yet", and an unknown product link shows "This product does not exist."

## Browser storage and sessions

If a cart is malformed or storage is unavailable, the app explains that it is working only in the current tab. It preserves the original `shopflow_cart` value and does not automatically replace it with an empty or partially filtered cart. Edits in this mode are not saved and disappear on reload; the original remains available for recovery. Valid edits write the current version 1 format and calculate totals in integer grosz.

Sign-in can work in memory when persistence fails. Requests use the active tab's token, so a failed logout cannot silently reuse an older stored token. If removal fails, the app explicitly warns that the saved sign-in may return after reload; clear the site's browser data before sharing the device. Late responses and sign-in changes in another tab cannot restore a session that was ended locally.

Temporary failures checking the session preserve the token and show **Retry session**. Rejected, deleted or invalid account responses end the session. Browser token storage remains unencrypted and accessible to page JavaScript; this demo does not claim a production cookie-based session design.

## Checks

```bash
cd server
npm test
npm run typecheck
npm run build
npm audit --audit-level=low
cd ../client
npm test
npm run typecheck
npm run build
npm audit --audit-level=low
```

The backend has 87 tests for authentication, roles, request parsing, limits, coupons, integer money, concurrency, idempotent checkout, populated-database migration and the full customer path (`tests/checkoutPath.test.ts`: registration, catalog, coupon, order, history after a new sign-in, plus stock reservation across several lines, duplicate lines, rejected coupons and changed prices, each checked to leave stock and orders untouched). The 48 frontend tests use real React providers and Axios with controlled storage/HTTP adapters; they are component tests, not a substitute for API integration. Four sandboxed Chromium scenarios exercise the real API and temporary SQLite:

1. Registration, catalog, cart, fixed coupon, checkout and the saved order after reload, with accessibility checks.
2. Corrupt-cart preservation and legacy cart migration.
3. Session-network recovery plus failed persistent logout.
4. End-to-end recovery: a customer registers, puts 3 smartwatches in the cart with `WELCOME10`, and while they fill the form the catalog changes (new price, only 2 left). The order is refused with the product named, the cart refreshes to 2 × 400 zł − 10% = 720 zł, the second attempt succeeds, the product page shows **Sold out**, and after logging out and back in the account history still shows the order with its discount.

All test data is synthetic. The browser tests refresh screenshots under `docs/screenshots/`:

```bash
cd client
VITE_API_URL=http://127.0.0.1:18311/api npm run build
cd ..
python -m pip install -r e2e/requirements.txt
python -m playwright install chromium
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chromium python -m pytest -q e2e
```

See [dated recovery evidence and prior PR dispositions](docs/RECOVERY_VALIDATION.md). The dependency gate rejects all reported severities.

## Boundaries

This is a portfolio demo, not a live store. It has no payment processor, shipping integration, production-grade session cookies or multi-instance database. The API defaults to loopback and requires a private JWT secret. The demo admin password is intentionally public; do not reuse it outside the local demo.

## License

All rights reserved. © 2026 Paweł Jankowicz. No use, copying, modification or distribution without written permission. See [LICENSE](LICENSE).
