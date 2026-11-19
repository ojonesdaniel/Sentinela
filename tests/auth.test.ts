import { test } from 'node:test';
import assert from 'node:assert/strict';

const { hashPassword, verifyPassword, passwordProblem, DUMMY_HASH, newSessionToken, sessionIdOf } = require('../sentinela-api/dist/auth/password.js');
const { readCookie } = require('../sentinela-api/dist/auth/auth.js');

test('senha usa scrypt com sal aleatório e verificação em tempo constante', async () => {
  const hash = await hashPassword('senhaForte123');
  assert.match(hash, /^scrypt\$16384\$8\$1\$[\w-]{22}\$[\w-]{86}$/);
  assert.notEqual(hash, await hashPassword('senhaForte123'));
  assert.equal(await verifyPassword('senhaForte123', hash), true);
  assert.equal(await verifyPassword('senhaforte123', hash), false);
  assert.equal(await verifyPassword('qualquer', DUMMY_HASH), false);
  assert.equal(await verifyPassword('qualquer', 'md5$abc'), false);
});

test('regras mínimas de senha', () => {
  assert.match(passwordProblem('curta1'), /10 caracteres/);
  assert.match(passwordProblem('somenteletras'), /letras e números/);
  assert.match(passwordProblem('1234567890'), /letras e números/);
  assert.equal(passwordProblem('sentinela2026'), null);
});

test('token de sessão é guardado apenas como hash e o cookie é lido do cabeçalho', () => {
  const { token, id } = newSessionToken();
  assert.equal(id, sessionIdOf(token));
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(readCookie({ headers: { cookie: `a=1; sentinela_session=${token}; b=2` } }, 'sentinela_session'), token);
  assert.equal(readCookie({ headers: {} }, 'sentinela_session'), null);
  assert.equal(readCookie({ headers: { cookie: 'sentinela_session=%E0%A4%A' } }, 'sentinela_session'), null);
});
