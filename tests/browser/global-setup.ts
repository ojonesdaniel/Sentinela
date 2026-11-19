import { request } from '@playwright/test';
import { config } from 'dotenv';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export const STORAGE_STATE = resolve(__dirname, '../../test-results/.auth/admin.json');

/**
 * Entra no dashboard antes dos testes e salva o cookie de sessão. Usa E2E_EMAIL e E2E_PASSWORD do .env;
 * se o banco ainda não tiver usuários, cria o administrador com essas credenciais.
 */
export default async function globalSetup() {
  config({ path: resolve(__dirname, '../../.env'), quiet: true });
  const email = process.env.E2E_EMAIL;
  const password = process.env.E2E_PASSWORD;
  if (!email || !password) throw new Error('Defina E2E_EMAIL e E2E_PASSWORD no .env com um usuário do dashboard.');
  const api = await request.newContext({ baseURL: 'http://127.0.0.1:4200' });
  let status: { setupRequired: boolean } | null = null;
  for (let attempt = 0; attempt < 60 && !status; attempt++) {
    const response = await api.get('/api/auth/status').catch(() => null);
    if (response?.ok()) status = await response.json();
    else await new Promise(done => setTimeout(done, 1500));
  }
  if (!status) throw new Error('O dashboard não respondeu em http://127.0.0.1:4200.');
  const response = status.setupRequired
    ? await api.post('/api/auth/setup', { data: { name: 'Teste E2E', email, password } })
    : await api.post('/api/auth/login', { data: { email, password } });
  if (!response.ok()) throw new Error(`Login E2E falhou (HTTP ${response.status()}). Confira E2E_EMAIL e E2E_PASSWORD.`);
  mkdirSync(resolve(STORAGE_STATE, '..'), { recursive: true });
  await api.storageState({ path: STORAGE_STATE });
  await api.dispose();
}
