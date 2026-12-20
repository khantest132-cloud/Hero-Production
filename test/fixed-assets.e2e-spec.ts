import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, registerAndLogin, createOrgForUser } from './helpers';
import { getPool, withRlsBypass } from '../src/db/pool';

/**
 * Previously, running depreciation or disposing an asset only updated a
 * number on the fixed_assets row — no journal entry, no ledger effect at
 * all. This suite proves both now post real, balanced entries.
 */
describe('Fixed asset depreciation and disposal', () => {
  let app: INestApplication;
  let token: string;
  let organizationId: string;

  beforeAll(async () => {
    app = await createTestApp();
    const user = await registerAndLogin(app, 'fixed-assets@example.com');
    token = user.accessToken;
    organizationId = await createOrgForUser(app, token, 'Fixed Assets Org', 'AU');
  });

  afterAll(async () => {
    await app.close();
  });

  async function createAsset(overrides: Record<string, unknown> = {}) {
    const res = await request(app.getHttpServer())
      .post('/api/v1/ops/fixed-assets')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({
        asset_code: `AST-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        name: 'Office Laptop',
        acquisition_date: '2026-01-01',
        cost: '2400.00',
        residual_value: '0',
        useful_life_months: 24,
        ...overrides,
      })
      .expect(201);
    return res.body.data;
  }

  it('posts a balanced depreciation entry (Dr Depreciation Expense / Cr Accumulated Depreciation)', async () => {
    const asset = await createAsset();

    const depRes = await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/run-depreciation`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);

    expect(depRes.body.data.amountPosted).toBe('100.00'); // 2400 / 24 months
    expect(parseFloat(depRes.body.data.asset.accumulated_depreciation)).toBeCloseTo(100, 6);

    const pool = getPool();
    const lines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [depRes.body.data.journalEntryId],
      ),
    );
    const byCode = Object.fromEntries(
      lines.rows.map((r: any) => [r.code, { debit: parseFloat(r.debit), credit: parseFloat(r.credit) }]),
    );
    expect(byCode['6-2000'].debit).toBeCloseTo(100, 6); // Depreciation Expense
    expect(byCode['1-1900'].credit).toBeCloseTo(100, 6); // Accumulated Depreciation

    const totalDebit = lines.rows.reduce((s: number, r: any) => s + parseFloat(r.debit), 0);
    const totalCredit = lines.rows.reduce((s: number, r: any) => s + parseFloat(r.credit), 0);
    expect(totalDebit).toBeCloseTo(totalCredit, 6);
  });

  it('caps depreciation so accumulated never exceeds cost minus residual', async () => {
    const asset = await createAsset({ cost: '120.00', useful_life_months: 1 });

    const first = await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/run-depreciation`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);
    expect(first.body.data.amountPosted).toBe('120.00');

    const second = await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/run-depreciation`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201);
    expect(second.body.data.amountPosted).toBe('0.00');
    expect(second.body.data.message).toMatch(/already fully depreciated/);
  });

  it('disposing an asset posts a balanced entry clearing cost and accumulated depreciation, recognizing gain/loss', async () => {
    const asset = await createAsset({ cost: '1000.00', useful_life_months: 10 });
    await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/run-depreciation`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201); // accumulated = 100, net book value = 900

    const disposeRes = await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/dispose`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ disposalDate: '2026-03-01', proceeds: '850.00' }) // sold for less than NBV -> loss of 50
      .expect(201);

    expect(disposeRes.body.data.asset.status).toBe('DISPOSED');
    expect(disposeRes.body.data.gainLoss).toBe('-50.00');

    const pool = getPool();
    const lines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [disposeRes.body.data.journalEntryId],
      ),
    );
    const byCode = Object.fromEntries(
      lines.rows.map((r: any) => [r.code, { debit: parseFloat(r.debit), credit: parseFloat(r.credit) }]),
    );
    expect(byCode['1-1900'].debit).toBeCloseTo(100, 6); // clear accumulated depreciation
    expect(byCode['1-1800'].credit).toBeCloseTo(1000, 6); // remove asset at cost
    expect(byCode['1-1000'].debit).toBeCloseTo(850, 6); // cash proceeds received
    expect(byCode['6-3000'].debit).toBeCloseTo(50, 6); // Loss on Disposal

    const totalDebit = lines.rows.reduce((s: number, r: any) => s + parseFloat(r.debit), 0);
    const totalCredit = lines.rows.reduce((s: number, r: any) => s + parseFloat(r.credit), 0);
    expect(totalDebit).toBeCloseTo(totalCredit, 6);

    // Disposing an already-disposed asset must be rejected.
    await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/dispose`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ disposalDate: '2026-03-02' })
      .expect(400);
  });

  it('recognizes a gain when proceeds exceed net book value', async () => {
    const asset = await createAsset({ cost: '500.00', useful_life_months: 50 });
    await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/run-depreciation`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .expect(201); // accumulated = 10, NBV = 490

    const disposeRes = await request(app.getHttpServer())
      .post(`/api/v1/ops/fixed-assets/${asset.id}/dispose`)
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', organizationId)
      .send({ disposalDate: '2026-03-01', proceeds: '600.00' }) // gain of 110
      .expect(201);

    expect(disposeRes.body.data.gainLoss).toBe('110.00');

    const pool = getPool();
    const lines = await withRlsBypass(() =>
      pool.query(
        `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
         WHERE jl.journal_entry_id = $1`,
        [disposeRes.body.data.journalEntryId],
      ),
    );
    const totalDebit = lines.rows.reduce((s: number, r: any) => s + parseFloat(r.debit), 0);
    const totalCredit = lines.rows.reduce((s: number, r: any) => s + parseFloat(r.credit), 0);
    expect(totalDebit).toBeCloseTo(totalCredit, 6);
  });
});
