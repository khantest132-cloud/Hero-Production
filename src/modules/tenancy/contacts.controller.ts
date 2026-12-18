import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsArray, IsBoolean, IsEmail, IsIn, IsOptional, IsString, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermission } from '../rbac/require-permission.decorator';
import { ContactService } from '../tenancy/contact.service';
import type { Response } from 'express';

class CreateContactDto {
  @IsIn(['CUSTOMER', 'SUPPLIER', 'BOTH']) type!: 'CUSTOMER' | 'SUPPLIER' | 'BOTH';
  @IsString() name!: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() tax_id?: string;
  @IsOptional() @IsString() currency?: string;
}

class UpdateContactDto {
  @IsOptional() @IsIn(['CUSTOMER', 'SUPPLIER', 'BOTH']) type?: 'CUSTOMER' | 'SUPPLIER' | 'BOTH';
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() tax_id?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class IdsDto { @IsArray() @IsString({ each: true }) ids!: string[]; }
class ImportContactsDto { @IsArray() rows!: Array<Record<string, string>>; }
class ListQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsString() search?: string;
  @IsOptional() @IsIn(['CUSTOMER', 'SUPPLIER', 'BOTH']) type?: 'CUSTOMER' | 'SUPPLIER' | 'BOTH';
  @IsOptional() @IsString() activeOnly?: string;
}

@Controller('api/v1/contacts')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ContactsController {
  constructor(private contactService: ContactService) {}

  @Post()
  @RequirePermission('contact.create')
  async create(@Req() req: any, @Body() dto: CreateContactDto) {
    const contact = await this.contactService.create(req.membership.organizationId, dto);
    return { success: true, data: contact };
  }

  @Get()
  @RequirePermission('contact.read')
  async list(@Req() req: any, @Query() query: ListQueryDto) {
    const result = await this.contactService.listForOrg(req.membership.organizationId, {
      page: query.page, limit: query.limit, search: query.search, type: query.type,
      activeOnly: query.activeOnly === 'false' ? false : true,
    });
    return { success: true, data: result.items, meta: { page: result.page, limit: result.limit, total: result.total, totalPages: result.totalPages } };
  }

  @Get('export/csv')
  @RequirePermission('contact.read')
  async exportCsv(@Req() req: any, @Res() res: Response) {
    const csv = await this.contactService.exportCsv(req.membership.organizationId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
    res.send(csv);
  }

  @Get(':id')
  @RequirePermission('contact.read')
  async getOne(@Req() req: any, @Param('id') id: string) {
    const contact = await this.contactService.findByIdForOrg(req.membership.organizationId, id);
    return { success: true, data: contact };
  }

  @Get(':id/statement')
  @RequirePermission('contact.read')
  async getStatement(@Req() req: any, @Param('id') id: string) {
    const statement = await this.contactService.getStatement(req.membership.organizationId, id);
    return { success: true, data: statement };
  }

  @Patch(':id')
  @RequirePermission('contact.update')
  async update(@Req() req: any, @Param('id') id: string, @Body() dto: UpdateContactDto) {
    const contact = await this.contactService.update(req.membership.organizationId, id, dto);
    return { success: true, data: contact };
  }

  @Post('bulk-delete')
  @RequirePermission('contact.update')
  async bulkDelete(@Req() req: any, @Body() body: IdsDto) {
    return { success: true, data: await this.contactService.bulkDelete(req.membership.organizationId, body.ids || []) };
  }

  @Post('bulk-archive')
  @RequirePermission('contact.update')
  async bulkArchive(@Req() req: any, @Body() body: IdsDto) {
    return { success: true, data: await this.contactService.bulkArchive(req.membership.organizationId, body.ids || []) };
  }

  @Post('import')
  @RequirePermission('contact.create')
  async importRows(@Req() req: any, @Body() body: ImportContactsDto) {
    if (!body.rows || !Array.isArray(body.rows)) {
      return { success: false, error: { code: 'INVALID', message: 'rows array is required' } };
    }
    return { success: true, data: await this.contactService.importFromRows(req.membership.organizationId, body.rows) };
  }

  @Delete(':id')
  @RequirePermission('contact.update')
  async remove(@Req() req: any, @Param('id') id: string) {
    return { success: true, data: await this.contactService.deleteOne(req.membership.organizationId, id) };
  }
}
