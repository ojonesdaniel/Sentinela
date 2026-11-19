import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/** Parâmetros do scrypt (custo de CPU/memória). O hash guarda os parâmetros, então podem mudar no futuro. */
const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
}

/** Gera o hash no formato scrypt$N$r$p$salt$hash (salt e hash em base64url). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P);
  return ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

/** Compara em tempo constante. Hash malformado sempre falha. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = await derive(password, Buffer.from(salt, 'base64url'), Number(n), Number(r), Number(p));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Hash usado quando o e-mail não existe, para o tempo de resposta não revelar quais contas existem. */
export const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(86);

/** Regras mínimas de senha: 10 a 128 caracteres, com letras e números. */
export function passwordProblem(password: string): string | null {
  if (password.length < 10) return 'A senha precisa ter pelo menos 10 caracteres';
  if (password.length > 128) return 'A senha pode ter no máximo 128 caracteres';
  if (!/[A-Za-zÀ-ÿ]/.test(password) || !/\d/.test(password)) return 'A senha precisa ter letras e números';
  return null;
}

export function newSessionToken(): { token: string; id: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, id: createHash('sha256').update(token).digest('hex') };
}

export function sessionIdOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
