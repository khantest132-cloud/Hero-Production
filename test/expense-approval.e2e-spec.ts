import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, registerAndLogin, createOrgForUser } from './helpers';
import { getPool, withRlsBypass } from '../src/db/pool';

/**
 * Previously, "Expenses" was pure data entry with no path to the ledger —
 * recording an expense did nothing to your books. This suite proves the
 * fix: approving an expense posts a real, balanced journal entry, either
 * against Accounts Payable (unpaid) or a specific bank account (paid).
 */
describe('Expense approval posting', () => {
  let app: INestApplication;
  let token: string;
  let organizationId: string;
  let expenseAccountId: string;
  let bankAccountId: string;
  let bankGlCode: string;

  beforeAll(async () => {
    app = await createTestApp();
    const user = await registerAndLogin(app, 'expense-approval@example.com');
    token = user.accessToken;
    organizationId = await createOrgForUser(app, token, 'Expense Approval Org', 'AU');

    const accountsRes = await request(app.getHttpServer())
      .get('/api/v1/ledger/accounts')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    const expenseAccount = accountsRes.body.data.find((a: any) => a.code === '6-1000');
    expenseAccountId = expenseAccount.id;

    const bankRes = await request(app.getHttpServer())
      .post('/api/v1/bank-accounts')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ name: 'Everyday Account' })
      .expect(201);
    bankAccountId = bankRes.body.data.id;
    bankGlCode = bankRes.body.data.glAccountCode;
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects approving an expense with no expense_account_id set', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/ops/expenses')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ vendor_name: 'Officeworks', expense_date: '2026-08-01', amount: '100.00', tax_amount: '10.00' })
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/api/v1/ops/expenses/${createRes.body.data.id}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(400);
    expect(res.body.error.message).toMatch(/Set expense_account_id/);
  });

  it('approves an unpaid expense against Accounts Payable', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/ops/expenses')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        vendor_name: 'Telco Ltd',
        expense_date: '2026-08-02',
        amount: '200.00',
        tax_amount: '20.00',
        expense_account_id: expenseAccountId,
      })
      .expect(201);

    const approveRes = await request(app.getHttpServer())
      .post(`/api/v1/ops/expenses/${createRes.body.data.id}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);

    expect(approveRes.body.data.expense.status).toBe('APPROVED');

    const pool = getPool();
    const lines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [approveRes.body.data.journalEntryId],
      ),
    );
    const byCode = Object.fromEntries(
      lines.rows.map((r: any) => [r.code, { debit: parseFloat(r.debit), credit: parseFloat(r.credit) }]),
    );
    expect(byCode['6-1000'].debit).toBeCloseTo(220, 6); // Expense (incl GST, simplified)
    expect(byCode['2-1000'].credit).toBeCloseTo(220, 6); // Accounts Payable — unpaid
  });

  it('approves a paid expense against the chosen bank account, not Accounts Payable', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/ops/expenses')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        vendor_name: 'Corner Cafe',
        expense_date: '2026-08-03',
        amount: '50.00',
        tax_amount: '5.00',
        expense_account_id: expenseAccountId,
        paid_from_bank_account_id: bankAccountId,
      })
      .expect(201);

    const approveRes = await request(app.getHttpServer())
      .post(`/api/v1/ops/expenses/${createRes.body.data.id}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);

    const pool = getPool();
    const lines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [approveRes.body.data.journalEntryId],
      ),
    );
    const byCode = Object.fromEntries(
      lines.rows.map((r: any) => [r.code, { debit: parseFloat(r.debit), credit: parseFloat(r.credit) }]),
    );
    expect(byCode['6-1000'].debit).toBeCloseTo(55, 6);
    expect(byCode[bankGlCode].credit).toBeCloseTo(55, 6); // paid straight from the bank, not AP
  });

  it('rejects approving an already-approved expense', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/ops/expenses')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        vendor_name: 'Once Only',
        expense_date: '2026-08-04',
        amount: '10.00',
        expense_account_id: expenseAccountId,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/ops/expenses/${createRes.body.data.id}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/api/v1/ops/expenses/${createRes.body.data.id}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(400);
    expect(res.body.error.message).toMatch(/Only a DRAFT expense can be approved/);
  });
});
