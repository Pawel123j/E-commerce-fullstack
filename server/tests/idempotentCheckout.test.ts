/**
 * Idempotentny checkout (POST /api/orders z nagłówkiem Idempotency-Key).
 *
 * Bez klucza każde ponowienie tworzyło nowe zamówienie i drugi raz zdejmowało
 * zapas. Te testy pilnują, że:
 *  - utracona odpowiedź + ponowienie daje ten sam numer zamówienia,
 *  - dwa równoczesne żądania z tym samym kluczem dają jedno zamówienie,
 *  - zapas spada dokładnie raz,
 *  - klucz należy do klienta, a zmiana treści pod tym samym kluczem to konflikt,
 *  - zamówienie i rezerwacja zapasu są jedną transakcją: nieudana próba nie
 *    zostawia ani zamówienia, ani "spalonego" klucza.
 *
 * Własna baza SQLite w katalogu tymczasowym, tak jak w api.test.ts.
 */

import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const workDir = mkdtempSync(join(tmpdir(), 'shopflow-idem-'));
const databaseUrl = `file:${join(workDir, 'test.db')}`;
writeFileSync(join(workDir, 'test.db'), '');

process.env.DATABASE_URL = databaseUrl;
process.env.JWT_SECRET = 'test-only-secret-value';
process.env.CLIENT_URL = 'http://localhost:5173';

const { app, prisma } = await import('../src/index.js');
const request = (await import('supertest')).default;

const SHIPPING = {
  shippingName: 'Test Buyer',
  shippingEmail: 'buyer@shopflow.test',
  shippingAddress: 'ul. Syntetyczna 1, 00-001 Warszawa',
};

let alice = '';
let bob = '';
let categoryId = 0;
let slugCounter = 0;

async function register(name: string, email: string) {
  const res = await request(app).post('/api/auth/register').send({ name, email, password: 'Passw0rd!' });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

async function freshProduct(stock: number) {
  slugCounter += 1;
  return prisma.product.create({ data: {
    name: `Idempotency item ${slugCounter}`, slug: `idempotency-item-${slugCounter}`,
    description: 'Synthetic product for checkout tests', price: 1250,
    imageUrl: 'https://example.com/product.png', stock, categoryId,
  } });
}

function checkout(token: string, key: string | undefined, body: object) {
  const req = request(app).post('/api/orders').set('Authorization', `Bearer ${token}`);
  if (key !== undefined) req.set('Idempotency-Key', key);
  return req.send(body);
}

const stockOf = async (id: number) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stock;
const ordersFor = (productId: number) => prisma.order.count({ where: { items: { some: { productId } } } });

beforeAll(async () => {
  const cwd = join(import.meta.dirname, '..');
  const env = { ...process.env, DATABASE_URL: databaseUrl };
  execSync('npx prisma migrate deploy', { cwd, env, stdio: 'pipe' });
  execSync('npx tsx prisma/seed.ts', { cwd, env, stdio: 'pipe' });
  categoryId = (await prisma.category.findFirstOrThrow()).id;
  alice = await register('Alice Test', 'alice@shopflow.test');
  bob = await register('Bob Test', 'bob@shopflow.test');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.$disconnect();
  rmSync(workDir, { recursive: true, force: true });
});

describe('idempotentny checkout', () => {
  it('po utracie odpowiedzi ponowienie zwraca to samo zamówienie i zdejmuje zapas raz', async () => {
    const product = await freshProduct(5);
    const body = { items: [{ productId: product.id, quantity: 2 }], ...SHIPPING };

    // Prawdziwy serwer HTTP: klient zrywa połączenie, zanim przyjdzie odpowiedź,
    // a serwer i tak kończy transakcję. Tak wygląda timeout po stronie klienta.
    const original = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return (original as any)(...args);
    }) as any);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      await expect(fetch(`http://127.0.0.1:${port}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alice}`, 'Idempotency-Key': 'lost-response-0001' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(100),
      })).rejects.toThrow();
      await vi.waitFor(async () => expect(await ordersFor(product.id)).toBe(1), { timeout: 3000 });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const retry = await checkout(alice, 'lost-response-0001', body);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    const stored = await prisma.order.findFirstOrThrow({ where: { items: { some: { productId: product.id } } } });
    expect(retry.body.order.id).toBe(stored.id);
    expect(retry.body.order).not.toHaveProperty('idempotencyKey');
    expect(retry.body.order).not.toHaveProperty('idempotencyHash');

    // Trzecie ponowienie też nic nie zmienia.
    const again = await checkout(alice, 'lost-response-0001', body);
    expect(again.body.order.id).toBe(stored.id);
    expect(await ordersFor(product.id)).toBe(1);
    expect(await stockOf(product.id)).toBe(3);
  });

  it('dwa równoczesne żądania z tym samym kluczem dają jedno zamówienie', async () => {
    const product = await freshProduct(4);
    const body = { items: [{ productId: product.id, quantity: 3 }], ...SHIPPING };
    const responses = await Promise.all([1, 2].map(() => checkout(alice, 'concurrent-key-0001', body)));

    expect(responses.map((res) => res.status)).toEqual([201, 201]);
    expect(responses[0].body.order.id).toBe(responses[1].body.order.id);
    expect(await ordersFor(product.id)).toBe(1);
    expect(await stockOf(product.id)).toBe(1);
  });

  it('bez klucza zachowuje dotychczasowe zachowanie: każde żądanie to nowe zamówienie', async () => {
    const product = await freshProduct(4);
    const body = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    const first = await checkout(alice, undefined, body);
    const second = await checkout(alice, undefined, body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.order.id).not.toBe(first.body.order.id);
    expect(await stockOf(product.id)).toBe(2);
  });

  it('klucz należy do klienta: ten sam klucz innego klienta tworzy jego własne zamówienie', async () => {
    const product = await freshProduct(5);
    const body = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    const fromAlice = await checkout(alice, 'shared-key-value-01', body);
    const fromBob = await checkout(bob, 'shared-key-value-01', body);

    expect(fromAlice.status).toBe(201);
    expect(fromBob.status).toBe(201);
    expect(fromBob.headers['idempotent-replayed']).toBeUndefined();
    expect(fromBob.body.order.id).not.toBe(fromAlice.body.order.id);
    expect(fromBob.body.order.userId).not.toBe(fromAlice.body.order.userId);
    expect(await stockOf(product.id)).toBe(3);

    const bobsOrders = await request(app).get('/api/orders/my').set('Authorization', `Bearer ${bob}`);
    expect(bobsOrders.body.orders.map((order: { id: number }) => order.id)).not.toContain(fromAlice.body.order.id);
  });

  it('zmiana treści pod tym samym kluczem to konflikt 422 bez nowego zamówienia', async () => {
    const product = await freshProduct(6);
    const body = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    expect((await checkout(alice, 'changed-body-key-1', body)).status).toBe(201);

    const changedQuantity = await checkout(alice, 'changed-body-key-1', { ...body, items: [{ productId: product.id, quantity: 2 }] });
    const changedAddress = await checkout(alice, 'changed-body-key-1', { ...body, shippingAddress: 'ul. Inna 2, 00-002 Warszawa' });
    for (const res of [changedQuantity, changedAddress]) {
      expect(res.status).toBe(422);
      expect(res.body.message).toMatch(/Idempotency-Key/);
      expect(res.body.order).toBeUndefined();
    }
    expect(await ordersFor(product.id)).toBe(1);
    expect(await stockOf(product.id)).toBe(5);
  });

  it('równoczesne żądania z tym samym kluczem i różną treścią: jedno zamówienie i jeden konflikt', async () => {
    const product = await freshProduct(10);
    const base = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    const responses = await Promise.all([
      checkout(alice, 'racing-diff-key-1', base),
      checkout(alice, 'racing-diff-key-1', { ...base, items: [{ productId: product.id, quantity: 4 }] }),
    ]);
    expect(responses.map((res) => res.status).sort()).toEqual([201, 422]);
    expect(await ordersFor(product.id)).toBe(1);
    const created = responses.find((res) => res.status === 201)!;
    expect(await stockOf(product.id)).toBe(10 - created.body.order.items[0].quantity);
  });

  it('kod kuponu wpisany inną wielkością liter to ta sama prośba', async () => {
    const product = await freshProduct(50);
    const body = { items: [{ productId: product.id, quantity: 30 }], ...SHIPPING };
    const first = await checkout(alice, 'coupon-case-key-1', { ...body, couponCode: 'welcome10' });
    const second = await checkout(alice, 'coupon-case-key-1', { ...body, couponCode: 'WELCOME10' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.order.id).toBe(first.body.order.id);
    expect(first.body.order.couponCode).toBe('WELCOME10');
  });

  it('odrzuca nieprawidłowy klucz bez tworzenia zamówienia', async () => {
    const product = await freshProduct(3);
    const body = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    for (const key of ['short', 'x'.repeat(129), 'has spaces in key', 'slash/in/the/key']) {
      const res = await checkout(alice, key, body);
      expect(res.status).toBe(400);
    }
    expect(await ordersFor(product.id)).toBe(0);
    expect(await stockOf(product.id)).toBe(3);
  });

  it('transakcja: nieudana rezerwacja zapasu cofa zamówienie i nie zużywa klucza', async () => {
    const product = await freshProduct(1);
    const body = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    // Wstępny odczyt widzi nieaktualny zapas (jak przy wyścigu z innym
    // klientem), więc zamówienie z kluczem powstaje w transakcji, a dopiero
    // warunkowe zdjęcie zapasu w tej samej transakcji się nie udaje.
    await prisma.product.update({ where: { id: product.id }, data: { stock: 0 } });
    const realFindMany = prisma.product.findMany.bind(prisma.product);
    vi.spyOn(prisma.product, 'findMany').mockImplementationOnce((async (args: any) =>
      (await realFindMany(args)).map((p) => ({ ...p, stock: 1 }))) as any);

    const failed = await checkout(alice, 'rollback-key-0001', body);
    expect(failed.status).toBe(409);
    expect(await prisma.order.count({ where: { idempotencyKey: 'rollback-key-0001' } })).toBe(0);
    expect(await ordersFor(product.id)).toBe(0);
    expect(await stockOf(product.id)).toBe(0);

    // Po uzupełnieniu zapasu ten sam klucz działa: poprzednia próba nic nie zostawiła.
    await prisma.product.update({ where: { id: product.id }, data: { stock: 1 } });
    const retried = await checkout(alice, 'rollback-key-0001', body);
    expect(retried.status).toBe(201);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
    expect(await stockOf(product.id)).toBe(0);
  });

  it('ponowienie po wyprzedaniu ostatniej sztuki zwraca istniejące zamówienie, nie błąd braku zapasu', async () => {
    const product = await freshProduct(1);
    const body = { items: [{ productId: product.id, quantity: 1 }], ...SHIPPING };
    const first = await checkout(alice, 'last-unit-key-001', body);
    expect(first.status).toBe(201);
    expect(await stockOf(product.id)).toBe(0);

    const retry = await checkout(alice, 'last-unit-key-001', body);
    expect(retry.status).toBe(201);
    expect(retry.body.order.id).toBe(first.body.order.id);
  });
});

describe('order access boundaries', () => {
  it('keeps order history private and rejects customer edits to another order', async () => {
    const product = await freshProduct(5);
    const created = await checkout(alice, 'order-access-0001', {
      items: [{ productId: product.id, quantity: 1 }], ...SHIPPING,
    });
    expect(created.status).toBe(201);
    const id = created.body.order.id;
    const readStored = () => prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } });
    const original = await readStored();
    const ownerHistory = await request(app).get('/api/orders/my').set('Authorization', `Bearer ${alice}`).expect(200);
    expect(ownerHistory.body.orders).toContainEqual(expect.objectContaining({ id }));

    await request(app).get('/api/orders/my').expect(401);
    const otherHistory = await request(app).get('/api/orders/my')
      .query({ userId: original.userId }).set('Authorization', `Bearer ${bob}`).expect(200);
    expect(otherHistory.body.orders).not.toContainEqual(expect.objectContaining({ id }));
    await request(app).get('/api/admin/orders').set('Authorization', `Bearer ${bob}`).expect(403);

    const edit = await request(app).patch(`/api/orders/${id}`)
      .set('Authorization', `Bearer ${bob}`).send({ shippingName: 'Other customer' });
    expect([403, 404, 405]).toContain(edit.status);
    expect(await readStored()).toEqual(original);
    expect(await stockOf(product.id)).toBe(4);
  });

  it('derives the owner and price from the session and product catalog', async () => {
    const product = await freshProduct(3);
    const otherCustomer = await prisma.user.findUniqueOrThrow({ where: { email: 'alice@shopflow.test' } });
    const customer = await prisma.user.findUniqueOrThrow({ where: { email: 'bob@shopflow.test' } });
    const result = await checkout(bob, 'order-access-0002', {
      userId: otherCustomer.id, total: 1, discount: 100,
      items: [{ productId: product.id, quantity: 2, unitPrice: 1 }], ...SHIPPING,
    });
    expect(result.status).toBe(201);
    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: result.body.order.id }, include: { items: true },
    });
    expect(stored.userId).toBe(customer.id);
    expect(stored.items).toHaveLength(1);
    expect(stored.items[0].unitPrice).toBe(product.price);
    expect(stored.total).toBe(2 * product.price);
    expect(await stockOf(product.id)).toBe(1);
  });
});
