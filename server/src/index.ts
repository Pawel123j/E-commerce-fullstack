import 'dotenv/config';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { Prisma, CouponType, Role } from '@prisma/client';
import { createPrismaClient } from './prismaClient.js';
import { z } from 'zod';
import { authRateLimit } from './authRateLimit.js';

const prisma = createPrismaClient();
const app = express();
const port = Number(process.env.PORT || 3000);
/**
 * Sekret podpisujący tokeny. Bez wartości domyślnej — i to jest celowe.
 *
 * Wcześniej stało tu `process.env.JWT_SECRET || 'super-secret-shopflow'`.
 * Ten sam ciąg był w .env.example, czyli w repozytorium publicznym: każdy, kto
 * je przeczytał, mógł podpisać token administratora dla wdrożenia, które
 * zapomniało ustawić zmiennej. Aplikacja startowała wtedy bez ostrzeżenia.
 *
 * Teraz brak konfiguracji zatrzymuje proces zamiast po cichu przyjąć klucz
 * znany całemu światu.
 */
const jwtSecret = (() => {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) {
    console.error(
      '\nJWT_SECRET nie jest ustawiony.\n\n' +
        'Wygeneruj własny i zapisz w server/.env:\n' +
        "  node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\"\n\n" +
        'Nie ma wartości domyślnej: sekret zapisany w kodzie jest publiczny ' +
        'razem z repozytorium.\n'
    );
    process.exit(1);
  }
  return secret;
})();
const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';

// EC-02: standardowe nagłówki bezpieczeństwa (CSP dla odpowiedzi API, nosniff, HSTS, brak X-Powered-By).
app.use(helmet());
app.use(cors({ origin: clientUrl, exposedHeaders: ['Idempotent-Replayed'] }));
app.use(express.json({ limit: '100kb' }));

type RequestUser = { id: number; role: Role; email: string };

declare global {
  namespace Express {
    interface Request {
      user?: RequestUser;
    }
  }
}

// Express 4 does not forward rejected async handlers to error middleware.
function asyncHandler(handler: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler {
  return (req, res, next) => { Promise.resolve(handler(req, res)).catch(next); };
}

// Prisma Int columns store signed 32-bit values, including money in cents.
const MAX_DATABASE_INT = 2_147_483_647;
class StockConflict extends Error {}

// EC-01: krótszy czas życia tokenu (wcześniej 7 dni) i jawnie przypięty algorytm.
const TOKEN_TTL = '1d';

function signToken(user: RequestUser) {
  return jwt.sign(user, jwtSecret, { expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

function auth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const token = header.slice(7);
  try {
    const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as RequestUser;
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid token' });
  }
}

// EC-01: rola jest sprawdzana w bazie przy każdym żądaniu, a nie odczytywana z tokenu —
// odebranie uprawnień administratora (lub usunięcie konta) działa natychmiast, a nie po
// wygaśnięciu wcześniej wydanego tokenu.
const adminOnly: express.RequestHandler = (req, res, next) => {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthorized' });
    return;
  }
  prisma.user
    .findUnique({ where: { id: req.user.id }, select: { role: true } })
    .then((user) => {
      if (user?.role !== Role.ADMIN) {
        res.status(403).json({ message: 'Admin only' });
        return;
      }
      next();
    })
    .catch(next);
};

// EC-02: kody kuponów można było zgadywać bez ograniczeń.
const couponLookupLimit = rateLimit({
  limit: 30,
  windowMs: 60 * 1000,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many coupon lookups. Please try again later.' },
});

function presentProduct(product: any) {
  return { ...product, price: product.price / 100, category: product.category };
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** Fingerprint of what the customer asked for; equal requests give equal hashes. */
function hashOrderRequest(data: {
  items: { productId: number; quantity: number }[];
  couponCode?: string;
  shippingName: string;
  shippingEmail: string;
  shippingAddress: string;
}) {
  const normalized = {
    items: data.items.map((item) => [item.productId, item.quantity]),
    couponCode: data.couponCode?.trim().toUpperCase() || null,
    shippingName: data.shippingName,
    shippingEmail: data.shippingEmail,
    shippingAddress: data.shippingAddress,
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function presentOrder(order: any) {
  // Internal idempotency fields stay on the server.
  const { idempotencyKey: _key, idempotencyHash: _hash, ...publicOrder } = order;
  return { ...publicOrder, subtotal: order.subtotal / 100, discount: order.discount / 100,
    total: order.total / 100, items: order.items?.map((item: any) => ({ ...item,
      unitPrice: item.unitPrice / 100, total: item.total / 100 })) };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/auth/register', authRateLimit(10, 60 * 60 * 1000), asyncHandler(async (req, res) => {
  const schema = z.object({
    name: z.string().min(2),
    email: z.string().email(),
    password: z.string().min(8),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid register payload' });
  }

  const existing = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (existing) {
    return res.status(409).json({ message: 'Email already exists' });
  }

  const passwordHash = await bcrypt.hash(parsed.data.password, 10);
  const user = await prisma.user.create({
    data: {
      name: parsed.data.name,
      email: parsed.data.email,
      passwordHash,
      role: Role.USER,
    },
  });

  const safeUser = { id: user.id, name: user.name, email: user.email, role: user.role };
  return res.status(201).json({ token: signToken({ id: user.id, email: user.email, role: user.role }), user: safeUser });
}));

app.post('/api/auth/login', authRateLimit(20, 15 * 60 * 1000, true), asyncHandler(async (req, res) => {
  const schema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid login payload' });
  }

  const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (!user) {
    return res.status(401).json({ message: 'Invalid credentials' });
  }

  const ok = await bcrypt.compare(parsed.data.password, user.passwordHash);
  if (!ok) {
    return res.status(401).json({ message: 'Invalid credentials' });
  }

  const safeUser = { id: user.id, name: user.name, email: user.email, role: user.role };
  return res.json({ token: signToken({ id: user.id, email: user.email, role: user.role }), user: safeUser });
}));

app.get('/api/auth/me', auth, asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user) {
    return res.status(404).json({ message: 'User not found' });
  }
  res.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role } });
}));

app.get('/api/categories', asyncHandler(async (_req, res) => {
  const categories = await prisma.category.findMany({ orderBy: { name: 'asc' } });
  res.json({ categories });
}));

app.get('/api/products', asyncHandler(async (req, res) => {
  const featured = req.query.featured === 'true';
  const products = await prisma.product.findMany({
    where: featured ? { featured: true } : undefined,
    include: { category: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ products: products.map(presentProduct) });
}));

app.get('/api/products/:slug', asyncHandler(async (req, res) => {
  if (typeof req.params.slug !== 'string') return res.status(400).json({ message: 'Invalid slug' });
  const product = await prisma.product.findUnique({
    where: { slug: req.params.slug },
    include: { category: true },
  });
  if (!product) {
    return res.status(404).json({ message: 'Product not found' });
  }
  res.json({ product: presentProduct(product) });
}));

app.get('/api/coupons/:code', couponLookupLimit, asyncHandler(async (req, res) => {
  if (typeof req.params.code !== 'string') return res.status(400).json({ message: 'Invalid coupon code' });
  const code = req.params.code.toUpperCase();
  const coupon = await prisma.coupon.findUnique({ where: { code } });
  if (!coupon || !coupon.active) {
    return res.status(404).json({ message: 'Coupon not found' });
  }
  res.json({ coupon: { ...coupon, value: coupon.value / 100, minTotal: coupon.minTotal / 100 } });
}));

app.post('/api/orders', auth, asyncHandler(async (req, res) => {
  const schema = z.object({
    items: z.array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().min(1).max(10000) })).min(1),
    couponCode: z.string().optional(),
    shippingName: z.string().min(2),
    shippingEmail: z.string().email(),
    shippingAddress: z.string().min(5),
    // The total the customer saw, in PLN. Optional for older clients; when it
    // is sent and no longer matches the catalog, nothing is reserved.
    expectedTotal: z.number().nonnegative().finite().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid order payload' });
  }
  // One line per product. Two lines for the same product used to fail with a
  // misleading "products are missing" message.
  if (new Set(parsed.data.items.map((item) => item.productId)).size !== parsed.data.items.length) {
    return res.status(400).json({ code: 'DUPLICATE_PRODUCT', message: 'Each product can appear only once in an order. Combine the quantities into one line.' });
  }

  // Idempotent checkout. A client that lost the response (timeout, dropped
  // connection, double click) repeats the request with the same key and gets
  // the order that already exists instead of a second order and a second stock
  // reservation. The key is unique per customer, never globally, so one
  // customer's key can neither reveal nor block another customer's order.
  const idempotencyKey = req.get('Idempotency-Key');
  if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return res.status(400).json({ message: 'Invalid Idempotency-Key header (8-128 characters: letters, digits, ".", "_", ":" or "-")' });
  }
  const userId = req.user!.id;
  const requestHash = idempotencyKey === undefined ? undefined : hashOrderRequest(parsed.data);

  /** Answers with the order already stored under this key, if there is one. */
  const replayExisting = async (): Promise<boolean> => {
    if (idempotencyKey === undefined) return false;
    const existing = await prisma.order.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
      include: { items: true },
    });
    if (!existing) return false;
    if (existing.idempotencyHash !== requestHash) {
      res.status(422).json({ message: 'This Idempotency-Key was already used with a different order. Start a new checkout to place a different order.' });
      return true;
    }
    res.setHeader('Idempotent-Replayed', 'true');
    res.status(201).json({ order: presentOrder(existing) });
    return true;
  };

  if (await replayExisting()) return;

  const productIds = parsed.data.items.map((item) => item.productId);
  const products = await prisma.product.findMany({ where: { id: { in: productIds } } });
  if (products.length !== parsed.data.items.length) {
    return res.status(400).json({ message: 'One or more products are missing' });
  }

  // Braki magazynowe sprawdzamy PRZED budową zamówienia i zwracamy 400.
  //
  // Wcześniej był tu `throw` w środku .map() w asynchronicznym handlerze.
  // Express 4 nie łapie odrzuconych promes z handlerów async, więc zamiast
  // czytelnego błędu powstawał unhandled rejection: klient nie dostawał
  // ŻADNEJ odpowiedzi i wisiał do timeoutu, a proces logował ostrzeżenie.
  // Zamówienie na więcej sztuk, niż jest na stanie, to zwykły błąd
  // użytkownika — należy mu się 400 z informacją, czego zabrakło.
  const insufficient = parsed.data.items
    .map((item) => ({ item, product: products.find((p) => p.id === item.productId)! }))
    .filter(({ item, product }) => product.stock < item.quantity)
    .map(({ item, product }) => ({
      productId: product.id,
      name: product.name,
      requested: item.quantity,
      available: product.stock,
    }));

  if (insufficient.length > 0) {
    // A concurrent request with the same key may have just taken that stock.
    if (await replayExisting()) return;
    return res.status(400).json({
      code: 'INSUFFICIENT_STOCK',
      message: 'One or more products do not have enough stock',
      items: insufficient,
    });
  }

  let subtotal = 0;
  const orderItemsInput = parsed.data.items.map((item) => {
    const product = products.find((p) => p.id === item.productId)!;
    const total = product.price * item.quantity;
    subtotal += total;
    return {
      productId: product.id,
      productName: product.name,
      unitPrice: product.price,
      quantity: item.quantity,
      total,
    };
  });

  if (!Number.isSafeInteger(subtotal) || subtotal > MAX_DATABASE_INT ||
      orderItemsInput.some(item => !Number.isSafeInteger(item.total) || item.total < 0 || item.total > MAX_DATABASE_INT)) {
    return res.status(400).json({ message: 'Order exceeds the supported subtotal limit of 21,474,836.47 PLN before discounts.' });
  }

  let discount = 0;
  let couponCode: string | undefined;
  const requestedCoupon = parsed.data.couponCode?.trim().toUpperCase();
  if (requestedCoupon) {
    const coupon = await prisma.coupon.findUnique({ where: { code: requestedCoupon } });
    // A coupon the customer asked for is never dropped silently: that would
    // charge more than the cart showed. The client checks the code first, so
    // this only happens when the coupon changed or the cart fell below its
    // minimum in the meantime.
    if (!coupon || !coupon.active) {
      return res.status(409).json({ code: 'COUPON_NOT_APPLICABLE', message: 'This coupon is no longer available. Remove it or check another code.' });
    }
    if (subtotal < coupon.minTotal) {
      return res.status(409).json({ code: 'COUPON_NOT_APPLICABLE',
        message: `This coupon needs a subtotal of at least ${(coupon.minTotal / 100).toFixed(2)} zł.` });
    }
    couponCode = coupon.code;
    discount = coupon.type === CouponType.PERCENT ? Math.floor((subtotal * coupon.value + 5000) / 10000) : coupon.value;
  }

  discount = Math.min(subtotal, discount);
  const total = subtotal - discount;

  if (parsed.data.expectedTotal !== undefined && Math.round(parsed.data.expectedTotal * 100) !== total) {
    return res.status(409).json({
      code: 'PRICE_CHANGED',
      message: 'Prices changed since the cart was loaded. Review the updated total and place the order again.',
      total: total / 100,
      items: orderItemsInput.map((item) => ({ productId: item.productId, name: item.productName, price: item.unitPrice / 100 })),
    });
  }

  try {
    const order = await prisma.$transaction(async (tx) => {
      const createdOrder = await tx.order.create({
        data: {
          userId,
          status: "DEMO_SIMULATED",
          subtotal,
          discount,
          total,
          couponCode,
          shippingName: parsed.data.shippingName,
          shippingEmail: parsed.data.shippingEmail,
          shippingAddress: parsed.data.shippingAddress,
          idempotencyKey,
          idempotencyHash: requestHash,
          items: { create: orderItemsInput },
        },
        include: { items: true },
      });

      for (const item of parsed.data.items) {
        const reserved = await tx.product.updateMany({
          where: { id: item.productId, stock: { gte: item.quantity } },
          data: { stock: { decrement: item.quantity } },
        });
        if (reserved.count !== 1) throw new StockConflict();
      }

      return createdOrder;
    });

    res.status(201).json({ order: presentOrder(order) });
  } catch (error) {
    // The order row and the stock reservation commit together or not at all,
    // so a failed attempt leaves no key behind and can be retried. A unique
    // violation on (userId, idempotencyKey) means a concurrent request with the
    // same key committed first: answer with its order.
    const duplicateKey = idempotencyKey !== undefined &&
      error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
    if ((duplicateKey || error instanceof StockConflict) && await replayExisting()) return;
    if (error instanceof StockConflict) {
      return res.status(409).json({ code: 'STOCK_CHANGED', message: 'Stock changed. Please review your cart and try again.' });
    }
    throw error;
  }
}));

app.get('/api/orders/my', auth, asyncHandler(async (req, res) => {
  const orders = await prisma.order.findMany({
    where: { userId: req.user!.id },
    include: { items: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ orders: orders.map(presentOrder) });
}));

app.get('/api/admin/stats', auth, adminOnly, asyncHandler(async (_req, res) => {
  const [products, users, orders] = await Promise.all([
    prisma.product.count(),
    prisma.user.count(),
    prisma.order.findMany(),
  ]);
  const revenue = orders.reduce((sum, order) => sum + order.total, 0);
  res.json({ stats: { products, users, orders: orders.length, revenue: revenue / 100 } });
}));

app.get('/api/admin/products', auth, adminOnly, asyncHandler(async (_req, res) => {
  const products = await prisma.product.findMany({
    include: { category: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ products: products.map(presentProduct) });
}));

app.post('/api/admin/products', auth, adminOnly, asyncHandler(async (req, res) => {
  const schema = z.object({
    name: z.string().min(2),
    slug: z.string().min(2),
    description: z.string().min(10),
    price: z.number().positive().max(1000000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-7, "Use at most two decimal places"),
    imageUrl: z.string().refine((v) => /^https?:\/\//.test(v) || /^\/products\/[a-z0-9-]+\.svg$/.test(v)),
    stock: z.number().int().min(0).max(MAX_DATABASE_INT),
    categoryId: z.number().int().positive(),
    featured: z.boolean().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid product payload' });
  }

  const exists = await prisma.product.findUnique({ where: { slug: parsed.data.slug } });
  if (exists) {
    return res.status(409).json({ message: 'Slug already exists' });
  }

  const product = await prisma.product.create({
    data: { ...parsed.data, price: Math.round(parsed.data.price * 100) },
    include: { category: true },
  });
  res.status(201).json({ product: presentProduct(product) });
}));

app.get('/api/admin/orders', auth, adminOnly, asyncHandler(async (_req, res) => {
  const orders = await prisma.order.findMany({
    include: { items: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ orders: orders.map(presentOrder) });
}));

const errorHandler: express.ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') return res.status(409).json({ message: 'Resource already exists' });
    if (error.code === 'P2003') return res.status(400).json({ message: 'Referenced resource does not exist' });
  }
  if (error instanceof SyntaxError && 'status' in error && error.status === 400) {
    return res.status(400).json({ message: 'Invalid JSON payload' });
  }
  // Preserve body-parser's client-error statuses without exposing raw input or
  // decompression details. These failures must not become generic HTTP 500s.
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({ message: 'Request body too large' });
  }
  if (error?.type === 'encoding.unsupported' || error?.type === 'charset.unsupported') {
    return res.status(415).json({ message: 'Unsupported request encoding' });
  }
  if (error?.type === 'entity.parse.failed' || error?.type === 'request.size.invalid' ||
      error?.type === 'request.aborted' ||
      (error?.status === 400 && ['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(error?.code))) {
    return res.status(400).json({ message: 'Invalid request body' });
  }
  return res.status(500).json({ message: 'Internal server error' });
};
app.use(errorHandler);

// `app` jest eksportowane, żeby testy mogły uderzać w router bez otwierania
// portu. Serwer startuje tylko wtedy, gdy ten plik jest punktem wejścia
// procesu — pod supertestem import nie wywołuje listen().
export { app, prisma };

const isEntryPoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  app.listen(port, process.env.HOST || "127.0.0.1", () => {
    console.log(`ShopFlow API listening on http://localhost:${port}`);
  });
}
