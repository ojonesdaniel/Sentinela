import { randomUUID, createHash } from 'node:crypto';
import { createSource } from './source';
import { required, settings } from '../config';
async function main() {
  const action = process.argv[2];
  if (!['create','migrate','revert','seed'].includes(action)) throw new Error('Comando inválido');
  const source = createSource(action === 'create' ? 'postgres' : settings.database);
  await source.initialize();
  try {
    if (action === 'create') {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(settings.database)) throw new Error('DB_NAME inválido');
      if (!(await source.query('SELECT 1 FROM pg_database WHERE datname=$1', [settings.database])).length)
        await source.query(`CREATE DATABASE "${settings.database}"`);
    } else if (action === 'migrate') await source.runMigrations({ transaction: 'all' });
    else if (action === 'revert') await source.undoLastMigration({ transaction: 'all' });
    else {
      const key = required('SENTINELA_INGESTION_KEY');
      if (key.length < 32) throw new Error('Chave precisa de pelo menos 32 caracteres aleatórios');
      const hash = createHash('sha256').update(key).digest('hex');
      await source.query(`INSERT INTO Applications(id,name,slug,"keyHash") VALUES($3,$4,$1,$2)
        ON CONFLICT (slug) DO UPDATE SET "keyHash"=EXCLUDED."keyHash"`,
        ['sentinela-test-api', hash, randomUUID(), 'API de demonstração']);
    }
    console.log(`Banco: ${action} concluído.`);
  } finally { await source.destroy(); }
}
main().catch((error: any) => {
  // Mostra a causa (sem senhas) para facilitar o diagnóstico; mensagens do driver não incluem credenciais.
  const secrets = [process.env.DB_PASSWORD, process.env.POSTGRES_PASSWORD, process.env.DATABASE_URL].filter((v): v is string => Boolean(v));
  const detail = String(error?.message ?? error ?? '').split('\n')[0];
  const safe = secrets.reduce((text, secret) => text.split(secret).join('[REDACTED]'), detail);
  console.error('Operação de banco falhou. Confira configuração, disponibilidade e migrations. Nenhuma credencial foi registrada.');
  if (safe) console.error(`Causa: ${safe}`);
  process.exitCode = 1;
});
