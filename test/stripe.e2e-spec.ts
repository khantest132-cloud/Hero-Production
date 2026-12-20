import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, registerAndLogin, createOrgForUser } from './helpers';
import { getPool, withRlsBypass } from '../src/db/pool';

/**
 * Stripe was previously untested despite docs/PRODUCT.md labeling it
 * "Production-ready". These tests cover what can be verified without a
 * real Stripe account: the unconfigured-service error paths, the webhook
 * signature-verification safety check (see stripe.service.ts), and the
 * actual payment-recording logic (onCheckoutCompleted) using the
 * NODE_ENV=development unverified-body fallback plus a manually seeded
 * stripe_sessions row — this proves the ledger posting and idempotency
 * logic is correct independent of Stripe's own API being reachable.
 */
describe('Stripe payments', () => {
  let app: INestApplication;
  let token: string;
  let organizationId: string;
  let customerId: string;

  beforeAll(async () => {
    app = await createTestApp();
    const user = await registerAndLogin(app, 'stripe-flow@example.com');
    token = user.accessToken;
    organizationId = await createOrgForUser(app, token, 'Stripe Flow Org', 'AU');

    const customerRes = await request(app.getHttpServer())
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ type: 'CUSTOMER', name: 'Bright Ideas Co' })
      .expect(201);
    customerId = customerRes.body.data.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports not configured when STRIPE_SECRET_KEY is unset', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/payments/stripe/status')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(res.body.data.configured).toBe(false);
  });

  it('rejects creating a checkout session with a clear error when Stripe is not configured', async () => {
    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        contactId: customerId,
        issueDate: '2026-08-01',
        dueDate: '2026-08-15',
        lines: [{ description: 'x', quantity: '1', unitPrice: '100.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);

    const res = await request(app.getHttpServer())
      .post('/api/v1/payments/stripe/checkout')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        invoiceId: invRes.body.data.id,
        successUrl: 'https://example.com/success',
        cancelUrl: 'https://example.com/cancel',
      })
      .expect(400);
    expect(res.body.error.message).toMatch(/Stripe is not configured/);
  });

  it('rejects an unverified webhook body outside development (real signature-spoofing protection)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/payments/stripe/webhook')
      .send({ type: 'checkout.session.completed', data: { object: { id: 'evt_fake' } } })
      .expect(400);
    expect(res.body.error.code).toBe('WEBHOOK_ERROR');
  });

  it('processes a webhook correctly when running in development without a configured secret, posting a balanced ledger entry and marking the invoice paid (idempotently)', async () => {
    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        contactId: customerId,
        issueDate: '2026-08-01',
        dueDate: '2026-08-15',
        lines: [{ description: 'Design work', quantity: '1', unitPrice: '1000.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);
    const invoiceId = invRes.body.data.id;
    await request(app.getHttpServer())
      .post(`/api/v1/invoices/${invoiceId}/send`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);

    const fakeSessionId = `cs_test_${invoiceId.slice(0, 8)}`;
    const pool = getPool();
    await withRlsBypass(() =>
      pool.query(
        `INSERT INTO stripe_sessions (organization_id, invoice_id, stripe_session_id, amount, currency, status)
         VALUES ($1, $2, $3, $4, 'AUD', 'PENDING')`,
        [organizationId, invoiceId, fakeSessionId, '1100.00'],
      ),
    );

    const originalNodeEnv = process.env.NODE_ENV;
    const originalStripeKey = process.env.STRIPE_SECRET_KEY;
    process.env.NODE_ENV = 'development';
    // handleWebhook only needs a Stripe SDK client to exist locally — it
    // never calls out to Stripe's API (only createCheckoutSession does),
    // so a syntactically-plausible fake key is safe here and makes no
    // network request.
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_testing';
    try {
      const webhookRes = await request(app.getHttpServer())
        .post('/api/v1/payments/stripe/webhook')
        .send({
          type: 'checkout.session.completed',
          data: { object: { id: fakeSessionId, payment_intent: 'pi_fake_123' } },
        })
        .expect(200);
      expect(webhookRes.body.received).toBe(true);

      await request(app.getHttpServer())
        .post('/api/v1/payments/stripe/webhook')
        .send({
          type: 'checkout.session.completed',
          data: { object: { id: fakeSessionId, payment_intent: 'pi_fake_123' } },
        })
        .expect(200);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      process.env.STRIPE_SECRET_KEY = originalStripeKey;
    }

    const invoiceCheck = await request(app.getHttpServer())
      .get(`/api/v1/invoices/${invoiceId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    expect(invoiceCheck.body.data.status).toBe('PAID');

    const paymentsCount = await withRlsBypass(() =>
      pool.query(`SELECT COUNT(*)::int AS n FROM payments WHERE invoice_id = $1 AND source = 'STRIPE'`, [
        invoiceId,
      ]),
    );
    expect(paymentsCount.rows[0].n).toBe(1);

    const sessionCheck = await withRlsBypass(() =>
      pool.query(`SELECT status, journal_entry_id FROM stripe_sessions WHERE stripe_session_id = $1`, [
        fakeSessionId,
      ]),
    );
    expect(sessionCheck.rows[0].status).toBe('COMPLETED');

    const journalLines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [sessionCheck.rows[0].journal_entry_id],
      ),
    );
    const byCode = Object.fromEntries(
      journalLines.rows.map((r: any) => [r.code, { debit: parseFloat(r.debit), credit: parseFloat(r.credit) }]),
    );
    expect(byCode['1-1000'].debit).toBeCloseTo(1100, 6);
    expect(byCode['1-1200'].credit).toBeCloseTo(1100, 6);
  });
});
