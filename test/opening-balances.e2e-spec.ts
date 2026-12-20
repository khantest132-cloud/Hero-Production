import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, registerAndLogin, createOrgForUser } from './helpers';
import { getPool, withRlsBypass } from '../src/db/pool';

/**
 * Previously, "Opening Balances" was pure data entry with no path to the
 * ledger at all — a business converting onto Hero could type in numbers
 * that meant nothing to their actual books. This suite proves the fix:
 * posting a balanced set of draft opening-balance lines creates a real,
 * balanced journal entry and marks those lines POSTED.
 */
describe('Opening balances posting', () => {
  let app: INestApplication;
  let token: string;
  let organizationId: string;
  let bankAccountCode: string;
  let apAccountId: string;
  let bankAccountId: string;

  beforeAll(async () => {
    app = await createTestApp();
    const user = await registerAndLogin(app, 'opening-balances@example.com');
    token = user.accessToken;
    organizationId = await createOrgForUser(app, token, 'Opening Balances Org', 'AU');

    const accountsRes = await request(app.getHttpServer())
      .get('/api/v1/ledger/accounts')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    const bank = accountsRes.body.data.find((a: any) => a.code === '1-1000');
    const ap = accountsRes.body.data.find((a: any) => a.code === '2-1000');
    bankAccountCode = bank.code;
    bankAccountId = bank.id;
    apAccountId = ap.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects posting when there are no draft lines', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances/post')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(400);
    expect(res.body.error.message).toMatch(/No draft opening balance lines/);
  });

  it('rejects an unbalanced set of draft lines and posts nothing', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ account_id: bankAccountId, effective_date: '2026-01-01', debit: '5000.00', credit: '0' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ account_id: apAccountId, effective_date: '2026-01-01', debit: '0', credit: '4999.00' })
      .expect(201);

    const res = await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances/post')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(400);
    expect(res.body.error.message).toMatch(/do not balance/);

    // Nothing should have been marked POSTED.
    const listRes = await request(app.getHttpServer())
      .get('/api/v1/ops/opening-balances?status=DRAFT')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    expect(listRes.body.data.length).toBe(2);

    // Clean up so the next test starts fresh.
    for (const row of listRes.body.data) {
      await request(app.getHttpServer())
        .delete(`/api/v1/ops/opening-balances/${row.id}`)
        .set('Authorization', `Bearer ${token}`)
        .set('x-organization-id', organizationId)
        .expect(200);
    }
  });

  it('posts a balanced set of draft lines as one real, balanced journal entry', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ account_id: bankAccountId, effective_date: '2026-01-01', debit: '5000.00', credit: '0', memo: 'Opening cash' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ account_id: apAccountId, effective_date: '2026-01-01', debit: '0', credit: '5000.00', memo: 'Amount owed at conversion' })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances/post')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);

    expect(postRes.body.data.linesPosted).toBe(2);
    expect(postRes.body.data.totalDebit).toBe('5000.00');

    const pool = getPool();
    const journalLines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [postRes.body.data.journalEntryId],
      ),
    );
    const byCode = Object.fromEntries(
      journalLines.rows.map((r: any) => [r.code, { debit: parseFloat(r.debit), credit: parseFloat(r.credit) }]),
    );
    expect(byCode[bankAccountCode].debit).toBeCloseTo(5000, 6);
    expect(byCode['2-1000'].credit).toBeCloseTo(5000, 6);

    // The rows themselves are now POSTED, not still sitting as DRAFT.
    const draftCheck = await request(app.getHttpServer())
      .get('/api/v1/ops/opening-balances?status=DRAFT')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(200);
    expect(draftCheck.body.data.length).toBe(0);
  });

  it('rejects posting again once already posted (nothing left in DRAFT)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/ops/opening-balances/post')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(400);
    expect(res.body.error.message).toMatch(/No draft opening balance lines/);
  });
});
