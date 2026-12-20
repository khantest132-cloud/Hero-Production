import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, registerAndLogin, createOrgForUser } from './helpers';

/**
 * Previously, setting an accounting period's status to LOCKED had zero
 * effect on LedgerService — you could post any journal entry into a
 * "locked" period with no error. This suite proves the fix: LedgerService
 * now checks for a LOCKED period covering the entry date before posting.
 *
 * Note: invoice/bill sends post to the ledger using the current system
 * date (`new Date()`), not the document's issue date — that's existing,
 * pre-existing behavior unrelated to this fix. So these tests lock the
 * period actually covering "today", not an arbitrary date.
 */
function monthRange(offsetMonths: number) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + offsetMonths);
  const start = d.toISOString().slice(0, 10);
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  return { start, end };
}

describe('Accounting period locking', () => {
  let app: INestApplication;
  let token: string;
  let organizationId: string;
  let customerId: string;
  const thisMonth = monthRange(0);
  const periodName = `Locked period ${thisMonth.start}`;

  beforeAll(async () => {
    app = await createTestApp();
    const user = await registerAndLogin(app, 'period-lock@example.com');
    token = user.accessToken;
    organizationId = await createOrgForUser(app, token, 'Period Lock Org', 'AU');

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

  it('allows posting before any period is locked', async () => {
    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        contactId: customerId,
        issueDate: thisMonth.start,
        dueDate: thisMonth.end,
        lines: [{ description: 'x', quantity: '1', unitPrice: '100.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/invoices/${invRes.body.data.id}/send`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);
  });

  it('blocks posting once the period covering today is LOCKED', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/ops/accounting-periods')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ name: periodName, start_date: thisMonth.start, end_date: thisMonth.end, status: 'LOCKED' })
      .expect(201);

    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        contactId: customerId,
        issueDate: thisMonth.start,
        dueDate: thisMonth.end,
        lines: [{ description: 'y', quantity: '1', unitPrice: '50.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);

    const sendRes = await request(app.getHttpServer())
      .post(`/api/v1/invoices/${invRes.body.data.id}/send`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(400);
    expect(sendRes.body.error.message).toMatch(new RegExp(`period "${periodName}" is locked`));

    const check = await request(app.getHttpServer())
      .get(`/api/v1/invoices/${invRes.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    expect(check.body.data.status).toBe('DRAFT');
  });

  it('does not block postings in a DIFFERENT organization (lock is scoped per-org, not global)', async () => {
    const otherUser = await registerAndLogin(app, 'period-lock-other-org@example.com');
    const otherOrgId = await createOrgForUser(app, otherUser.accessToken, 'Unrelated Org', 'AU');
    const otherCustomerRes = await request(app.getHttpServer())
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${otherUser.accessToken}`)
      .set('x-organization-id', otherOrgId)
      .send({ type: 'CUSTOMER', name: 'Someone Else' })
      .expect(201);

    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${otherUser.accessToken}`)
      .set('x-organization-id', otherOrgId)
      .send({
        contactId: otherCustomerRes.body.data.id,
        issueDate: thisMonth.start,
        dueDate: thisMonth.end,
        lines: [{ description: 'unrelated', quantity: '1', unitPrice: '75.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);

    // Org A has today's period LOCKED (from the previous test), but Org B
    // has no periods at all — posting there must succeed normally.
    await request(app.getHttpServer())
      .post(`/api/v1/invoices/${invRes.body.data.id}/send`)
      .set('Authorization', `Bearer ${otherUser.accessToken}`)
      .set('x-organization-id', otherOrgId)
      .expect(201);
  });

  it('unlocking the period allows posting again', async () => {
    const listRes = await request(app.getHttpServer())
      .get('/api/v1/ops/accounting-periods')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    const period = listRes.body.data.find((p: any) => p.name === periodName);

    await request(app.getHttpServer())
      .patch(`/api/v1/ops/accounting-periods/${period.id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ status: 'OPEN' })
      .expect(200);

    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        contactId: customerId,
        issueDate: thisMonth.start,
        dueDate: thisMonth.end,
        lines: [{ description: 'reopened', quantity: '1', unitPrice: '20.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/invoices/${invRes.body.data.id}/send`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);
  });

  it('also blocks posting when the period is CLOSED (not just LOCKED)', async () => {
    const closedUser = await registerAndLogin(app, 'period-closed@example.com');
    const closedOrgId = await createOrgForUser(app, closedUser.accessToken, 'Closed Period Org', 'AU');
    const closedCustomer = await request(app.getHttpServer())
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${closedUser.accessToken}`)
      .set('x-organization-id', closedOrgId)
      .send({ type: 'CUSTOMER', name: 'Closed Co' })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/v1/ops/accounting-periods')
      .set('Authorization', `Bearer ${closedUser.accessToken}`)
      .set('x-organization-id', closedOrgId)
      .send({ name: 'Closed month', start_date: thisMonth.start, end_date: thisMonth.end, status: 'CLOSED' })
      .expect(201);

    const invRes = await request(app.getHttpServer())
      .post('/api/v1/invoices')
      .set('Authorization', `Bearer ${closedUser.accessToken}`)
      .set('x-organization-id', closedOrgId)
      .send({
        contactId: closedCustomer.body.data.id,
        issueDate: thisMonth.start,
        dueDate: thisMonth.end,
        lines: [{ description: 'closed', quantity: '1', unitPrice: '10.00', taxRateCode: 'GST_STANDARD' }],
      })
      .expect(201);

    const sendRes = await request(app.getHttpServer())
      .post(`/api/v1/invoices/${invRes.body.data.id}/send`)
      .set('Authorization', `Bearer ${closedUser.accessToken}`)
      .set('x-organization-id', closedOrgId)
      .expect(400);
    expect(sendRes.body.error.message).toMatch(/period "Closed month" is closed/);
  });
});
