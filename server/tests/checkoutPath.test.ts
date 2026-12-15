/**
 * Pełna ścieżka klienta przez API i błędy checkoutu.
 *
 * Rejestracja → katalog → kupon → zamówienie → historia, a obok tego przypadki,
 * w których zamówienie NIE może powstać: brak zapasu na jednej z wielu pozycji,
 * zdublowana pozycja, kupon wyłączony w międzyczasie lub poniżej minimum
 * i cena zmieniona od załadowania koszyka. W każdym z nich sprawdzamy, że nie
 * powstało zamówienie i że stan magazynowy jest nietknięty.
 *
 * Dane są syntetyczne; własna baza SQLite w katalogu tymczasowym.
 */

import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const workDir = mkdtempSync(join(tmpdir(), 'shopflow-path-'));
const databaseUrl = `file:${join(workDir, 'test.db')}`;
writeFileSync(join(workDir, 'test.db'), '');

process.env.DATABASE_URL = databaseUrl;
process.env.JWT_SECRET = 'test-only-secret-value';
process.env.CLIENT_URL = 'http://localhost:5173';

const { app, prisma } = await import('../src/index.js');
const request = (await import('supertest')).default;

const SHIPPING = {
  shippingName: 'Path Buyer',
  shippingEmail: 'path@shopflow.test',
  shippingAddress: 'ul. Syntetyczna 2, 00-001 Warszawa',
};

let token = '';
let categoryId = 0;
let slugCounter = 0;

async function freshProduct(stock: number, price = 10000) {
  slugCounter += 1;
  return prisma.product.create({ data: {
    name: `Path item ${slugCounter}`, slug: `path-item-${slugCounter}`,
    description: 'Synthetic product for checkout path tests', price,
    imageUrl: '/products/path-item.svg', stock, categoryId,
  } });
}

const order = (body: object) => request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
const stockOf = async (id: number) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stock;
const orderCount = () => prisma.order.count();

beforeAll(async () => {
  const cwd = join(import.meta.dirname, '..');
  const env = { ...process.env, DATABASE_URL: databaseUrl };
  execSync('npx prisma migrate deploy', { cwd, env, stdio: 'pipe' });
  execSync('npx tsx prisma/seed.ts', { cwd, env, stdio: 'pipe' });
  categoryId = (await prisma.category.findFirstOrThrow()).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  rmSync(workDir, { recursive: true, force: true });
});

describe('ścieżka klienta przez API', () => {
  it('rejestracja, katalog, kupon, zamówienie i historia składają się w jedną spójną ścieżkę', async () => {
    const registered = await request(app).post('/api/auth/register')
      .send({ name: 'Path Buyer', email: 'path@shopflow.test', password: 'Passw0rd!' });
    expect(registered.status).toBe(201);
    token = registered.body.token;

    const catalog = await request(app).get('/api/products');
    const headphones = catalog.body.products.find((p: any) => p.slug === 'auralux-pro-headphones');
    expect(headphones).toMatchObject({ price: 499 });
    const stockBefore = headphones.stock;

    const coupon = await request(app).get('/api/coupons/welcome10');
    expect(coupon.status).toBe(200);
    expect(coupon.body.coupon).toMatchObject({ code: 'WELCOME10', type: 'PERCENT', value: 10 });

    // 2 × 499 zł = 998 zł, -10% = 898.20 zł: dokładnie to, co pokazuje koszyk.
    const placed = await order({
      items: [{ productId: headphones.id, quantity: 2 }], couponCode: 'welcome10', expectedTotal: 898.2, ...SHIPPING,
    });
    expect(placed.status).toBe(201);
    expect(placed.body.order).toMatchObject({
      status: 'DEMO_SIMULATED', subtotal: 998, discount: 99.8, total: 898.2, couponCode: 'WELCOME10',
      items: [{ productName: 'Auralux Pro Headphones', unitPrice: 499, quantity: 2, total: 998 }],
    });
    expect(await stockOf(headphones.id)).toBe(stockBefore - 2);

    // Ponowne logowanie: historia klienta ma zapisane zamówienie z cenami z chwili zakupu.
    const login = await request(app).post('/api/auth/login').send({ email: 'path@shopflow.test', password: 'Passw0rd!' });
    await prisma.product.update({ where: { id: headphones.id }, data: { price: 59900 } });
    const history = await request(app).get('/api/orders/my').set('Authorization', `Bearer ${login.body.token}`);
    expect(history.body.orders).toHaveLength(1);
    expect(history.body.orders[0]).toMatchObject({ id: placed.body.order.id, total: 898.2, items: [{ unitPrice: 499 }] });
  });
});

describe('rezerwacja stanu magazynowego', () => {
  it('brak zapasu na jednej pozycji nie rezerwuje żadnej i mówi, czego brakuje', async () => {
    const plenty = await freshProduct(10);
    const scarce = await freshProduct(1);
    const before = await orderCount();

    const res = await order({ items: [{ productId: plenty.id, quantity: 3 }, { productId: scarce.id, quantity: 2 }], ...SHIPPING });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'INSUFFICIENT_STOCK',
      items: [{ productId: scarce.id, name: scarce.name, requested: 2, available: 1 }] });
    expect(res.body.items).toHaveLength(1);
    expect(await stockOf(plenty.id)).toBe(10);
    expect(await stockOf(scarce.id)).toBe(1);
    expect(await orderCount()).toBe(before);
  });

  it('wielopozycyjne zamówienie zdejmuje dokładnie zamówione ilości, a ostatnia sztuka trafia do jednego klienta', async () => {
    const a = await freshProduct(5);
    const b = await freshProduct(2);

    const res = await order({ items: [{ productId: a.id, quantity: 5 }, { productId: b.id, quantity: 1 }], ...SHIPPING });
    expect(res.status).toBe(201);
    expect(await stockOf(a.id)).toBe(0);
    expect(await stockOf(b.id)).toBe(1);

    const soldOut = await order({ items: [{ productId: a.id, quantity: 1 }], ...SHIPPING });
    expect(soldOut.status).toBe(400);
    expect(soldOut.body.items[0]).toMatchObject({ requested: 1, available: 0 });
    expect(await stockOf(a.id)).toBe(0);
  });

  it('zdublowana pozycja to czytelny 400, a nie "brakujący produkt"', async () => {
    const product = await freshProduct(10);
    const before = await orderCount();

    const res = await order({ items: [{ productId: product.id, quantity: 1 }, { productId: product.id, quantity: 1 }], ...SHIPPING });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('DUPLICATE_PRODUCT');
    expect(await stockOf(product.id)).toBe(10);
    expect(await orderCount()).toBe(before);
  });

  it('nieistniejący produkt nie tworzy zamówienia', async () => {
    const res = await order({ items: [{ productId: 999_999, quantity: 1 }], ...SHIPPING });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('One or more products are missing');
  });
});

describe('kupon i cena przy składaniu zamówienia', () => {
  it('wyłączony kupon nie jest po cichu pomijany: 409 bez zamówienia i rezerwacji', async () => {
    const product = await freshProduct(4);
    await prisma.coupon.create({ data: { code: 'GONE5', type: 'FIXED', value: 500 } });
    await prisma.coupon.update({ where: { code: 'GONE5' }, data: { active: false } });
    const before = await orderCount();

    const res = await order({ items: [{ productId: product.id, quantity: 1 }], couponCode: 'GONE5', ...SHIPPING });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('COUPON_NOT_APPLICABLE');
    expect(await stockOf(product.id)).toBe(4);
    expect(await orderCount()).toBe(before);
  });

  it('nieznany kod i kwota poniżej minimum kuponu też dają 409', async () => {
    const product = await freshProduct(4, 5000);
    await prisma.coupon.create({ data: { code: 'BIG100', type: 'FIXED', value: 10000, minTotal: 20000 } });

    const unknown = await order({ items: [{ productId: product.id, quantity: 1 }], couponCode: 'NOPE', ...SHIPPING });
    expect(unknown.status).toBe(409);

    const belowMinimum = await order({ items: [{ productId: product.id, quantity: 1 }], couponCode: 'BIG100', ...SHIPPING });
    expect(belowMinimum.status).toBe(409);
    expect(belowMinimum.body.message).toContain('200.00 zł');
    expect(await stockOf(product.id)).toBe(4);
  });

  it('pusty lub biały kod kuponu oznacza zamówienie bez kuponu', async () => {
    const product = await freshProduct(4);
    const res = await order({ items: [{ productId: product.id, quantity: 1 }], couponCode: '  ', expectedTotal: 100, ...SHIPPING });
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ couponCode: null, discount: 0, total: 100 });
  });

  it('zmieniona cena od załadowania koszyka: 409 z aktualnymi cenami, potem zamówienie po nowej cenie', async () => {
    const product = await freshProduct(3, 10000);
    await prisma.product.update({ where: { id: product.id }, data: { price: 12000 } });
    const before = await orderCount();

    const stale = await order({ items: [{ productId: product.id, quantity: 1 }], expectedTotal: 100, ...SHIPPING });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'PRICE_CHANGED', total: 120, items: [{ productId: product.id, price: 120 }] });
    expect(await stockOf(product.id)).toBe(3);
    expect(await orderCount()).toBe(before);

    const accepted = await order({ items: [{ productId: product.id, quantity: 1 }], expectedTotal: 120, ...SHIPPING });
    expect(accepted.status).toBe(201);
    expect(accepted.body.order.total).toBe(120);
    expect(await stockOf(product.id)).toBe(2);
  });

  it.each([-1, 'abc', Number.NaN])('odrzuca nieprawidłowe expectedTotal (%s)', async (expectedTotal) => {
    const product = await freshProduct(1);
    const res = await order({ items: [{ productId: product.id, quantity: 1 }], expectedTotal, ...SHIPPING });
    expect(res.status).toBe(400);
    expect(await stockOf(product.id)).toBe(1);
  });
});
