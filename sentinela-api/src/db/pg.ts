/** Utilitários do PostgreSQL usados pelas consultas SQL do Sentinela. */

/** Código SQLSTATE de um erro do PostgreSQL (ex.: 23505 chave duplicada, 40P01 deadlock), seja do driver ou do TypeORM. */
export function pgCode(error: any): string | undefined {
  return error?.code ?? error?.driverError?.code;
}

/** Violação de restrição única (UNIQUE / PRIMARY KEY). */
export const isUniqueViolation = (error: unknown) => pgCode(error) === '23505';

/**
 * Linhas devolvidas por um comando. No PostgreSQL, o TypeORM devolve UPDATE/DELETE como [linhas, quantidade];
 * SELECT e INSERT vêm só com as linhas. Esta função devolve sempre as linhas.
 */
export function rowsOf<T = Record<string, any>>(result: unknown): T[] {
  if (Array.isArray(result) && result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0] as T[];
  return result as T[];
}

/**
 * Remove parâmetros que a consulta não usa e renumera os demais ($1, $2…). O PostgreSQL recusa parâmetros
 * sem uso (não consegue inferir o tipo), e os filtros do painel montam a lista antes de saber quais serão usados.
 */
export function compactParams(sql: string, params: unknown[]): [string, unknown[]] {
  const used = [...new Set([...sql.matchAll(/\$(\d+)\b/g)].map(m => Number(m[1])))].sort((a, b) => a - b);
  const position = new Map(used.map((n, index) => [n, index + 1]));
  return [sql.replace(/\$(\d+)\b/g, (_, n) => '$' + position.get(Number(n))), used.map(n => params[n - 1])];
}
