import {
  BadRequestException, CanActivate, ConflictException, ExecutionContext, HttpException, HttpStatus, Inject, Injectable,
  NotFoundException, SetMetadata, UnauthorizedException, ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { isUniqueViolation, rowsOf } from '../db/pg';
import { exposed } from '../http-errors';
import { DUMMY_HASH, hashPassword, newSessionToken, passwordProblem, sessionIdOf, verifyPassword } from './password';

export type Role = 'admin' | 'analyst';
export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: Role;
}
export type AuthenticatedRequest = Request & { user?: SessionUser };

export const SESSION_COOKIE = 'sentinela_session';
export const sessionHours = () => Math.max(1, Number(process.env.SESSION_HOURS) || 12);

/** Rotas sem login (ingestão por chave de aplicação, saúde e o próprio login). */
export const Public = () => SetMetadata('public', true);
/** Rotas restritas a um perfil. */
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const toUser = (row: Record<string, any>): SessionUser => ({ id: row.id, name: row.name, email: row.email, role: row.role });

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

class TooManyAttempts extends HttpException {
  constructor() {
    super(exposed('Muitas tentativas. Aguarde alguns minutos e tente de novo.'), HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** Usuários, sessões e limite de tentativas de login. */
@Injectable()
export class AuthService {
  /** Falhas de login por e-mail + IP: após 5 falhas em 15 min, bloqueia por 5 min. */
  private readonly failures = new Map<string, { count: number; first: number; blockedUntil: number }>();

  constructor(@Inject(DataSource) private readonly db: DataSource) {}

  async setupRequired(): Promise<boolean> {
    const [row] = await this.db.query('SELECT COUNT(*) total FROM Users');
    return row.total === 0;
  }

  async userFromToken(token: string | null): Promise<SessionUser | null> {
    if (!token || token.length > 100) return null;
    const [row] = await this.db.query(
      `SELECT u.id, u.name, u.email, u.role
         FROM Sessions s JOIN Users u ON u.id = s."userId"
        WHERE s.id = $1 AND s."expiresAt" > now() AND u.active`,
      [sessionIdOf(token)],
    );
    return row ? toUser(row) : null;
  }

  /** Cria o primeiro administrador. Só funciona enquanto não houver nenhum usuário. */
  async setup(name: string, email: string, password: string) {
    const problem = passwordProblem(password);
    if (problem) throw new BadRequestException(exposed(problem));
    const id = randomUUID();
    const hash = await hashPassword(password);
    // A trava consultiva serializa cadastros simultâneos: só o primeiro cria o administrador.
    const inserted = await this.db.transaction(async manager => {
      await manager.query("SELECT pg_advisory_xact_lock(hashtext('sentinela_setup'))");
      return manager.query(
        `INSERT INTO Users (id, name, email, "passwordHash", role)
         SELECT $1::uuid, $2, $3, $4, 'admin' WHERE NOT EXISTS (SELECT 1 FROM Users)
         RETURNING id`,
        [id, name.trim(), normalizeEmail(email), hash],
      );
    });
    if (!inserted.length) throw new ConflictException();
    return this.startSession(id);
  }

  async login(email: string, password: string, ip: string) {
    const key = `${normalizeEmail(email)}|${ip}`;
    // Limite por conta, independente do IP: protege mesmo se o IP informado pelo proxy for forjado.
    const accountKey = `${normalizeEmail(email)}|*`;
    const now = Date.now();
    const entry = this.failures.get(key);
    const accountEntry = this.failures.get(accountKey);
    if ((entry && entry.blockedUntil > now) || (accountEntry && accountEntry.blockedUntil > now)) throw new TooManyAttempts();
    const [row] = await this.db.query('SELECT id, "passwordHash", active FROM Users WHERE email = $1', [normalizeEmail(email)]);
    const valid = await verifyPassword(password, row?.passwordHash ?? DUMMY_HASH);
    if (!row || !valid || !row.active) {
      const current = entry && now - entry.first < 15 * 60_000 ? entry : { count: 0, first: now, blockedUntil: 0 };
      current.count++;
      if (current.count >= 5) current.blockedUntil = now + 5 * 60_000;
      this.failures.set(key, current);
      const account = accountEntry && now - accountEntry.first < 15 * 60_000 ? accountEntry : { count: 0, first: now, blockedUntil: 0 };
      account.count++;
      if (account.count >= 20) account.blockedUntil = now + 5 * 60_000;
      this.failures.set(accountKey, account);
      throw new UnauthorizedException();
    }
    this.failures.delete(key);
    await this.db.query('UPDATE Users SET "lastLoginAt" = now() WHERE id = $1', [row.id]);
    return this.startSession(row.id);
  }

  async logout(token: string | null) {
    if (token) await this.db.query('DELETE FROM Sessions WHERE id = $1', [sessionIdOf(token)]);
  }

  async changePassword(user: SessionUser, current: string, next: string, keepToken: string | null) {
    const [row] = await this.db.query('SELECT "passwordHash" FROM Users WHERE id = $1', [user.id]);
    if (!row || !(await verifyPassword(current, row.passwordHash))) throw new BadRequestException(exposed('Senha atual incorreta'));
    const problem = passwordProblem(next);
    if (problem) throw new BadRequestException(exposed(problem));
    await this.db.query('UPDATE Users SET "passwordHash" = $2 WHERE id = $1', [user.id, await hashPassword(next)]);
    // Encerra as outras sessões do usuário.
    await this.db.query('DELETE FROM Sessions WHERE "userId" = $1 AND id <> $2', [user.id, keepToken ? sessionIdOf(keepToken) : '']);
  }

  // ------------------------------------------------------------ administração de usuários

  async listUsers() {
    return this.db.query('SELECT id, name, email, role, active, "createdAt", "lastLoginAt" FROM Users ORDER BY name, id');
  }

  async createUser(name: string, email: string, password: string, role: Role) {
    const problem = passwordProblem(password);
    if (problem) throw new BadRequestException(exposed(problem));
    const id = randomUUID();
    try {
      const [row] = await this.db.query(
        `INSERT INTO Users (id, name, email, "passwordHash", role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, email, role, active, "createdAt", "lastLoginAt"`,
        [id, name.trim(), normalizeEmail(email), await hashPassword(password), role],
      );
      return row;
    } catch (error: any) {
      if (isUniqueViolation(error)) throw new ConflictException(exposed('E-mail já cadastrado'));
      throw error;
    }
  }

  async updateUser(actor: SessionUser, id: string, changes: { name?: string; role?: Role; active?: boolean }) {
    const [target] = await this.db.query('SELECT id, role, active FROM Users WHERE id = $1', [id]);
    if (!target) throw new NotFoundException();
    const losesAdmin = target.role === 'admin' && target.active && (changes.role === 'analyst' || changes.active === false);
    if (losesAdmin) {
      if (id === actor.id) throw new BadRequestException(exposed('Você não pode remover o próprio acesso de administrador'));
      const [admins] = await this.db.query("SELECT COUNT(*) total FROM Users WHERE role = 'admin' AND active");
      if (admins.total <= 1) throw new BadRequestException(exposed('É preciso manter pelo menos um administrador ativo'));
    }
    const [row] = rowsOf(await this.db.query(
      `UPDATE Users SET name = COALESCE($2, name), role = COALESCE($3, role), active = COALESCE($4, active)
        WHERE id = $1
        RETURNING id, name, email, role, active, "createdAt", "lastLoginAt"`,
      [id, changes.name?.trim() || null, changes.role ?? null, changes.active === undefined ? null : changes.active],
    ));
    if (changes.active === false) await this.db.query('DELETE FROM Sessions WHERE "userId" = $1', [id]);
    return row;
  }

  async resetPassword(id: string, password: string) {
    const problem = passwordProblem(password);
    if (problem) throw new BadRequestException(exposed(problem));
    const rows = rowsOf(await this.db.query('UPDATE Users SET "passwordHash" = $2 WHERE id = $1 RETURNING id', [id, await hashPassword(password)]));
    if (!rows.length) throw new NotFoundException();
    await this.db.query('DELETE FROM Sessions WHERE "userId" = $1', [id]);
  }

  private async startSession(userId: string) {
    const { token, id } = newSessionToken();
    const expires = new Date(Date.now() + sessionHours() * 3_600_000);
    await this.db.query('DELETE FROM Sessions WHERE "expiresAt" <= now()');
    await this.db.query('INSERT INTO Sessions (id, "userId", "expiresAt") VALUES ($1, $2, $3)', [id, userId, expires]);
    const [row] = await this.db.query('SELECT id, name, email, role FROM Users WHERE id = $1', [userId]);
    return { token, expires, user: toUser(row) };
  }
}

/** Guarda global: exige sessão válida, exceto em rotas @Public(); aplica @Roles(). */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>('public', targets)) return true;
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = await this.auth.userFromToken(readCookie(req, SESSION_COOKIE));
    if (!user) throw new UnauthorizedException();
    req.user = user;
    const roles = this.reflector.getAllAndOverride<Role[]>('roles', targets);
    if (roles?.length && !roles.includes(user.role)) throw new ForbiddenException();
    return true;
  }
}
