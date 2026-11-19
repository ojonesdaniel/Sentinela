/**
 * Envia os eventos simulados (simulacao/dados/eventos.jsonl) para a API do Sentinela
 * e registra, para cada evento, o horário de envio, a latência, o status HTTP e os
 * IDs devolvidos (eventId e issueId). Não calcula indicadores.
 *
 * Execute na raiz do projeto, com o banco e a sentinela-api rodando:
 *   npx tsx simulacao/scripts/ingerir_sentinela.ts            (mantém as datas originais)
 *   npx tsx simulacao/scripts/ingerir_sentinela.ts --rebase   (desloca as datas para terminar agora)
 *
 * Cada serviço simulado é cadastrado como uma aplicação (slug = nome do serviço) com uma
 * chave aleatória nova a cada execução. As chaves ficam só em memória; o banco guarda o hash.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { createSource } from '../../sentinela-api/src/db/source';

type Linha = { seq: number; application: string; payload: Record<string, unknown> & { occurredAt: string } };

const raiz = resolve(__dirname, '..');
const args = new Set(process.argv.slice(2));
const rebase = args.has('--rebase');
const url = (process.env.SENTINELA_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');

async function lerEventos(): Promise<Linha[]> {
  const linhas: Linha[] = [];
  const rl = createInterface({ input: createReadStream(resolve(raiz, 'dados', 'eventos.jsonl'), 'utf8'), crlfDelay: Infinity });
  for await (const l of rl) if (l.trim()) linhas.push(JSON.parse(l));
  return linhas;
}

async function cadastrarAplicacoes(nomes: string[]): Promise<Map<string, string>> {
  const db = createSource();
  await db.initialize();
  const chaves = new Map<string, string>();
  try {
    for (const nome of nomes) {
      const chave = randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(chave).digest('hex');
      await db.query(`IF EXISTS (SELECT 1 FROM Applications WHERE slug=@0)
        UPDATE Applications SET keyHash=@1 WHERE slug=@0
        ELSE INSERT INTO Applications(id,name,slug,keyHash) VALUES(@2,@3,@0,@1)`,
        [nome, hash, randomUUID(), `Marketplace simulado - ${nome}`]);
      chaves.set(nome, chave);
    }
  } finally { await db.destroy(); }
  return chaves;
}

const csv = (v: unknown) => {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const eventos = await lerEventos();
  if (!eventos.length) throw new Error('eventos.jsonl vazio');
  const saude = await fetch(`${url}/health`).catch(() => null);
  if (!saude?.ok) throw new Error(`sentinela-api não respondeu em ${url}/health. Rode "npm run dev" antes.`);

  const ultimo = Math.max(...eventos.map(e => Date.parse(e.payload.occurredAt)));
  const deslocamentoMs = rebase ? Date.now() - 60_000 - ultimo : 0;
  const chaves = await cadastrarAplicacoes([...new Set(eventos.map(e => e.application))].sort());

  const inicio = new Date();
  const linhas = ['seq,application,occurredAt_enviado,enviado_em,concluido_em,latencia_ms,http_status,eventId,issueId,erro'];
  let i = 0;
  for (const e of eventos) {
    const payload = { ...e.payload, occurredAt: new Date(Date.parse(e.payload.occurredAt) + deslocamentoMs).toISOString() };
    const enviado = new Date();
    const t0 = performance.now();
    let status = 0, eventId = '', issueId = '', erro = '';
    try {
      const r = await fetch(`${url}/events`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Application-Key': chaves.get(e.application)! },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000),
      });
      status = r.status;
      const corpo: any = await r.json().catch(() => ({}));
      eventId = corpo.eventId ?? ''; issueId = corpo.issueId ?? '';
      if (!r.ok) erro = corpo.message ?? '';
    } catch (x: any) { erro = x?.name || 'erro_de_rede'; }
    const latencia = performance.now() - t0;
    linhas.push([e.seq, e.application, payload.occurredAt, enviado.toISOString(), new Date().toISOString(),
      latencia.toFixed(3), status, eventId, issueId, erro].map(csv).join(','));
    if (++i % 250 === 0) console.log(`${i}/${eventos.length} enviados`);
  }
  const fim = new Date();
  const carimbo = inicio.toISOString().replace(/[:.]/g, '-');
  mkdirSync(resolve(raiz, 'resultados'), { recursive: true });
  const arquivo = resolve(raiz, 'resultados', `ingestao_${carimbo}.csv`);
  writeFileSync(arquivo, '﻿' + linhas.join('\n') + '\n', 'utf8');
  writeFileSync(resolve(raiz, 'resultados', `ingestao_${carimbo}.json`), JSON.stringify({
    url, rebase, deslocamento_ms: deslocamentoMs, inicio: inicio.toISOString(), fim: fim.toISOString(),
    eventos_lidos: eventos.length, aplicacoes: [...chaves.keys()], node: process.version,
  }, null, 2));
  console.log(`Concluído. Resultado em ${arquivo}`);
}

main().catch(err => { console.error(err instanceof Error ? err.message : 'Falha na ingestão'); process.exitCode = 1; });
