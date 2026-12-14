import 'reflect-metadata';
import { types } from 'pg';
import { DataSource } from 'typeorm';
import { required, settings } from '../config';
import { PostgresSchema1810000000000 } from './migration';

// Contagens (bigint) e decimais (numeric) chegam como texto no driver pg; aqui viram number.
// Os valores do Sentinela ficam muito abaixo do limite seguro de inteiros do JavaScript.
types.setTypeParser(20, value => Number(value));
types.setTypeParser(1700, value => Number(value));
// Datas sem hora (date) ficam como texto 'AAAA-MM-DD', sem conversão de fuso.
types.setTypeParser(1082, value => value);

/** SSL: DB_SSL=true verifica o certificado; DB_SSL=no-verify cifra sem verificar (ex.: pooler do Supabase); vazio = sem SSL. */
function ssl() {
  const mode = process.env.DB_SSL;
  if (mode === 'true') return { rejectUnauthorized: true };
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  return false;
}

export function createSource(database = settings.database): DataSource {
  const url = process.env.DATABASE_URL;
  return new DataSource({
    type: 'postgres',
    ...(url && database === settings.database
      ? { url }
      : { host: settings.host, port: settings.port, database, username: settings.user, password: required('DB_PASSWORD') }),
    ssl: ssl(),
    synchronize: false, logging: false, migrations: [PostgresSchema1810000000000],
    poolSize: Number(process.env.DB_POOL_MAX || 10),
    extra: { connectionTimeoutMillis: 15000, statement_timeout: 15000, application_name: 'sentinela' },
  });
}
