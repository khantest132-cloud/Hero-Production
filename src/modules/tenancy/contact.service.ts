import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { getPool } from '../../db/pool';
import { ContactRow } from '../../common/types';

export interface ContactInput {
  type: 'CUSTOMER' | 'SUPPLIER' | 'BOTH';
  name: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  tax_id?: string | null;
  currency?: string | null;
  is_active?: boolean;
}

export interface ContactListOptions {
  page?: number;
  limit?: number;
  search?: string;
  type?: 'CUSTOMER' | 'SUPPLIER' | 'BOTH';
  activeOnly?: boolean;
}

const CONTACT_COLUMNS = `id, organization_id, type, name, email, phone, address, tax_id, currency, is_active, created_at, updated_at`;

@Injectable()
export class ContactService {
  async create(organizationId: string, input: ContactInput): Promise<ContactRow> {
    if (!input.name?.trim()) throw new BadRequestException('Contact name is required');
    const pool = getPool();
    const result = await pool.query(
      `INSERT INTO contacts (organization_id, type, name, email, phone, address, tax_id, currency, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, 'AUD'), COALESCE($9, TRUE))
       RETURNING ${CONTACT_COLUMNS}`,
      [organizationId, input.type, input.name.trim(), input.email ?? null, input.phone ?? null,
       input.address ?? null, input.tax_id ?? null, input.currency ?? null, input.is_active ?? true],
    );
    return result.rows[0];
  }

  async update(organizationId: string, contactId: string, input: Partial<ContactInput>): Promise<ContactRow> {
    await this.findByIdForOrg(organizationId, contactId);
    const fields: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    const set = (col: string, val: unknown) => { fields.push(`${col} = $${i++}`); values.push(val); };
    if (input.type !== undefined) set('type', input.type);
    if (input.name !== undefined) {
      if (!input.name.trim()) throw new BadRequestException('Contact name is required');
      set('name', input.name.trim());
    }
    if (input.email !== undefined) set('email', input.email || null);
    if (input.phone !== undefined) set('phone', input.phone || null);
    if (input.address !== undefined) set('address', input.address || null);
    if (input.tax_id !== undefined) set('tax_id', input.tax_id || null);
    if (input.currency !== undefined) set('currency', input.currency || 'AUD');
    if (input.is_active !== undefined) set('is_active', input.is_active);
    if (fields.length === 0) return this.findByIdForOrg(organizationId, contactId);
    fields.push(`updated_at = now()`);
    values.push(contactId, organizationId);
    const pool = getPool();
    const result = await pool.query(
      `UPDATE contacts SET ${fields.join(', ')} WHERE id = $${i++} AND organization_id = $${i}
       RETURNING ${CONTACT_COLUMNS}`, values);
    return result.rows[0];
  }

  async findByIdForOrg(organizationId: string, contactId: string): Promise<ContactRow> {
    const pool = getPool();
    const result = await pool.query(
      `SELECT ${CONTACT_COLUMNS} FROM contacts WHERE id = $1 AND organization_id = $2`,
      [contactId, organizationId]);
    if (result.rows.length === 0) throw new NotFoundException('Contact not found');
    return result.rows[0];
  }

  async listForOrg(organizationId: string, options: ContactListOptions = {}) {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 50));
    const offset = (page - 1) * limit;
    const conditions = ['organization_id = $1'];
    const params: unknown[] = [organizationId];
    let idx = 2;
    if (options.activeOnly !== false) conditions.push(`is_active = TRUE`);
    if (options.type) { conditions.push(`(type = $${idx} OR type = 'BOTH')`); params.push(options.type); idx++; }
    if (options.search?.trim()) {
      const q = `%${options.search.trim().toLowerCase()}%`;
      conditions.push(`(LOWER(name) LIKE $${idx} OR LOWER(COALESCE(email,'')) LIKE $${idx} OR LOWER(COALESCE(phone,'')) LIKE $${idx} OR LOWER(COALESCE(tax_id,'')) LIKE $${idx})`);
      params.push(q); idx++;
    }
    const where = conditions.join(' AND ');
    const pool = getPool();
    const countResult = await pool.query(`SELECT COUNT(*)::int AS n FROM contacts WHERE ${where}`, params);
    const total = countResult.rows[0].n as number;
    const result = await pool.query(
      `SELECT ${CONTACT_COLUMNS} FROM contacts WHERE ${where} ORDER BY name LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]);
    return { items: result.rows, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }

  async getStatement(organizationId: string, contactId: string) {
    const contact = await this.findByIdForOrg(organizationId, contactId);
    const pool = getPool();
    const invoices = contact.type === 'CUSTOMER' || contact.type === 'BOTH'
      ? (await pool.query(
          `SELECT id, invoice_number, issue_date, due_date, status, total,
                  COALESCE((SELECT SUM(amount) FROM payments WHERE payments.invoice_id = invoices.id), 0) AS paid
           FROM invoices WHERE organization_id = $1 AND contact_id = $2 ORDER BY issue_date`,
          [organizationId, contactId],
        )).rows.map((r: any) => ({ ...r, balance: (parseFloat(r.total) - parseFloat(r.paid)).toFixed(2) }))
      : [];
    const bills = contact.type === 'SUPPLIER' || contact.type === 'BOTH'
      ? (await pool.query(
          `SELECT id, bill_number, issue_date, due_date, status, total,
                  COALESCE((SELECT SUM(amount) FROM payments WHERE payments.bill_id = bills.id), 0) AS paid
           FROM bills WHERE organization_id = $1 AND contact_id = $2 ORDER BY issue_date`,
          [organizationId, contactId],
        )).rows.map((r: any) => ({ ...r, balance: (parseFloat(r.total) - parseFloat(r.paid)).toFixed(2) }))
      : [];
    const totalReceivable = invoices.filter((i: any) => i.status !== 'VOID').reduce((s: number, i: any) => s + parseFloat(i.balance), 0);
    const totalPayable = bills.reduce((s: number, b: any) => s + parseFloat(b.balance), 0);
    return { contact, invoices, bills, totals: { totalReceivable: totalReceivable.toFixed(2), totalPayable: totalPayable.toFixed(2) } };
  }

  async archive(organizationId: string, contactId: string) {
    return this.update(organizationId, contactId, { is_active: false });
  }

  async deleteOne(organizationId: string, contactId: string) {
    await this.findByIdForOrg(organizationId, contactId);
    const pool = getPool();
    const used = await pool.query(
      `SELECT (SELECT COUNT(*) FROM invoices WHERE contact_id = $1 AND organization_id = $2) +
              (SELECT COUNT(*) FROM bills WHERE contact_id = $1 AND organization_id = $2) AS n`,
      [contactId, organizationId]);
    if (Number(used.rows[0].n) > 0) {
      await this.archive(organizationId, contactId);
      return { contactId, deleted: false, archived: true };
    }
    await pool.query(`DELETE FROM contacts WHERE id = $1 AND organization_id = $2`, [contactId, organizationId]);
    return { contactId, deleted: true, archived: false };
  }

  async bulkDelete(organizationId: string, ids: string[]) {
    const deleted: string[] = []; const archived: string[] = []; const skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      try {
        const result = await this.deleteOne(organizationId, id);
        if (result.deleted) deleted.push(id); else if (result.archived) archived.push(id);
      } catch (err: any) { skipped.push({ id, reason: err?.message || 'Failed' }); }
    }
    return { deleted, archived, skipped };
  }

  async bulkArchive(organizationId: string, ids: string[]) {
    const archived: string[] = []; const skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      try { await this.archive(organizationId, id); archived.push(id); }
      catch (err: any) { skipped.push({ id, reason: err?.message || 'Failed' }); }
    }
    return { archived, skipped };
  }

  async importFromRows(organizationId: string, rows: Array<Record<string, string>>) {
    const errors: Array<{ row: number; reason: string; data: Record<string, string> }> = [];
    let created = 0; let skipped = 0;
    const pool = getPool();
    const existing = await pool.query(
      `SELECT LOWER(name) AS name, LOWER(COALESCE(email,'')) AS email FROM contacts WHERE organization_id = $1`, [organizationId]);
    const existingNames = new Set(existing.rows.map((r: any) => r.name));
    const existingEmails = new Set(existing.rows.filter((r: any) => r.email).map((r: any) => r.email));
    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i]; const rowNum = i + 2;
      const name = (raw.name || raw.Name || '').trim();
      const typeRaw = (raw.type || raw.Type || 'CUSTOMER').trim().toUpperCase();
      const email = (raw.email || raw.Email || '').trim() || null;
      const phone = (raw.phone || raw.Phone || '').trim() || null;
      const address = (raw.address || raw.Address || '').trim() || null;
      const tax_id = (raw.tax_id || raw.taxId || raw['Tax ID'] || raw.TaxId || '').trim() || null;
      const currency = (raw.currency || raw.Currency || 'AUD').trim() || 'AUD';
      if (!name) { errors.push({ row: rowNum, reason: 'Name is required', data: raw }); skipped++; continue; }
      if (!['CUSTOMER', 'SUPPLIER', 'BOTH'].includes(typeRaw)) {
        errors.push({ row: rowNum, reason: `Invalid type "${typeRaw}"`, data: raw }); skipped++; continue;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push({ row: rowNum, reason: `Invalid email "${email}"`, data: raw }); skipped++; continue;
      }
      const nameKey = name.toLowerCase(); const emailKey = (email || '').toLowerCase();
      if (existingNames.has(nameKey) || (emailKey && existingEmails.has(emailKey))) {
        errors.push({ row: rowNum, reason: 'Duplicate contact (name or email)', data: raw }); skipped++; continue;
      }
      try {
        await this.create(organizationId, { type: typeRaw as any, name, email, phone, address, tax_id, currency });
        existingNames.add(nameKey); if (emailKey) existingEmails.add(emailKey); created++;
      } catch (err: any) { errors.push({ row: rowNum, reason: err?.message || 'Insert failed', data: raw }); skipped++; }
    }
    return { created, skipped, errors };
  }

  async exportCsv(organizationId: string): Promise<string> {
    const { items } = await this.listForOrg(organizationId, { limit: 10000, activeOnly: false });
    const escape = (v: string | null | undefined) => {
      const s = v == null ? '' : String(v);
      if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
      return s;
    };
    const header = 'name,type,email,phone,address,tax_id,currency,is_active';
    const lines = items.map((c) => [escape(c.name), escape(c.type), escape(c.email), escape(c.phone),
      escape(c.address), escape(c.tax_id), escape(c.currency), c.is_active === false ? 'false' : 'true'].join(','));
    return [header, ...lines].join('\n');
  }
}
