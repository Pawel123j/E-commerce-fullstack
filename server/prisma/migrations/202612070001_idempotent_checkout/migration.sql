-- Idempotent checkout. Existing orders keep NULL in both columns; SQLite treats
-- NULLs as distinct, so historical rows never collide on the unique index.
ALTER TABLE "Order" ADD COLUMN "idempotencyKey" TEXT;
ALTER TABLE "Order" ADD COLUMN "idempotencyHash" TEXT;

CREATE UNIQUE INDEX "Order_userId_idempotencyKey_key" ON "Order"("userId", "idempotencyKey");
