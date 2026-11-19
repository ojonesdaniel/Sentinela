import { Body, ConflictException, Controller, Get, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { IsBoolean, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Roles } from './auth/auth';
import { hashKey } from './domain';
import { exposed } from './http-errors';

class CreateApplicationDto {
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsString() @Matches(/^[a-z0-9][a-z0-9-]{1,98}$/) slug!: string;
}
class UpdateApplicationDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

const COLUMNS = `a.id, a.name, a.slug, a.createdAt, a.revokedAt,
  (SELECT COUNT(*) FROM LogEvents e WHERE e.applicationId = a.id) events,
  (SELECT MAX(e.receivedAt) FROM LogEvents e WHERE e.applicationId = a.id) lastEventAt`;

/** Cadastro de aplicações monitoradas e de suas chaves de ingestão. A chave só é exibida na criação e na troca. */
@Injectable()
export class ApplicationsService {
  constructor(@Inject(DataSource) private readonly db: DataSource) {}

  list() {
    return this.db.query(`SELECT ${COLUMNS} FROM Applications a ORDER BY a.name, a.id`);
  }

  async create(name: string, slug: string) {
    const id = randomUUID();
    const key = randomBytes(32).toString('base64url');
    try {
      await this.db.query('INSERT INTO Applications (id, name, slug, keyHash) VALUES (@0, @1, @2, @3)', [id, name.trim(), slug, hashKey(key)]);
    } catch (error: any) {
      const number = error?.driverError?.number ?? error?.driverError?.originalError?.info?.number;
      if (number === 2627 || number === 2601) throw new ConflictException(exposed('Já existe uma aplicação com esse identificador'));
      throw error;
    }
    return { application: await this.get(id), key };
  }

  async rotateKey(id: string) {
    const key = randomBytes(32).toString('base64url');
    const rows = await this.db.query('UPDATE Applications SET keyHash = @1 OUTPUT inserted.id WHERE id = @0', [id, hashKey(key)]);
    if (!rows.length) throw new NotFoundException();
    return { application: await this.get(id), key };
  }

  async update(id: string, changes: { name?: string; active?: boolean }) {
    const rows = await this.db.query(
      `UPDATE Applications SET name = COALESCE(@1, name),
              revokedAt = CASE WHEN @2 = 0 THEN COALESCE(revokedAt, SYSUTCDATETIME()) WHEN @2 = 1 THEN NULL ELSE revokedAt END
       OUTPUT inserted.id WHERE id = @0`,
      [id, changes.name?.trim() || null, changes.active === undefined ? null : changes.active ? 1 : 0],
    );
    if (!rows.length) throw new NotFoundException();
    return this.get(id);
  }

  private async get(id: string) {
    const [row] = await this.db.query(`SELECT ${COLUMNS} FROM Applications a WHERE a.id = @0`, [id]);
    return row;
  }
}

@Controller('applications')
export class ApplicationsController {
  constructor(@Inject(ApplicationsService) private readonly applications: ApplicationsService) {}

  @Get()
  list() {
    return this.applications.list();
  }

  @Post() @Roles('admin')
  create(@Body() body: CreateApplicationDto) {
    return this.applications.create(body.name, body.slug);
  }

  @Post(':id/key') @Roles('admin')
  rotate(@Param('id', ParseUUIDPipe) id: string) {
    return this.applications.rotateKey(id.toLowerCase());
  }

  @Patch(':id') @Roles('admin')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateApplicationDto) {
    return this.applications.update(id.toLowerCase(), body);
  }
}
