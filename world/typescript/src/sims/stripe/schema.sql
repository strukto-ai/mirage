CREATE TABLE "StripeCustomer" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "email" TEXT,
  "phone" TEXT,
  "description" TEXT,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "created" INTEGER NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "StripePaymentIntent" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "amount" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "customer" TEXT,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'requires_payment_method',
  "payment_method" TEXT,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "latest_charge" TEXT,
  "created" INTEGER NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "StripeCharge" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "amount" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "customer" TEXT,
  "payment_intent" TEXT,
  "description" TEXT,
  "amount_refunded" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'succeeded',
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "created" INTEGER NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "StripeRefund" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "charge" TEXT NOT NULL,
  "payment_intent" TEXT,
  "amount" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "reason" TEXT,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "created" INTEGER NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "StripeIdempotencyKey" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "response" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
