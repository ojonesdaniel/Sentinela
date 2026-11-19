/**
 * Envia cada janela de incidente (simulacao/dados/janelas_analise.csv) a um LLM real
 * pela API da OpenAI e grava as respostas cruas. O gabarito NÃO é lido nem enviado.
 *
 * Execute na raiz do projeto (PowerShell):
 *   $env:OPENAI_API_KEY = "sk-..."
 *   $env:OPENAI_MODEL   = "<modelo escolhido>"
 *   node simulacao/scripts/classificar_llm.mjs             (chama a API)
 *   node simulacao/scripts/classificar_llm.mjs --dry-run   (só gera os contextos, sem custo)
 *
 * Variáveis opcionais: OPENAI_TEMPERATURE (padrão 0; use "none" para modelos que não aceitam),
 * OPENAI_SEED (padrão 42; "none" para omitir), OPENAI_BASE_URL (padrão https://api.openai.com/v1),
 * LLM_MAX_GRUPOS (padrão 25), LLM_JANELAS (ex.: "INC-001,INC-007" para rodar só algumas).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const PROMPT_VERSAO = 'v1';
const raiz = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dryRun = process.argv.includes('--dry-run');
const sha = s => createHash('sha256').update(s).digest('hex');

const sistema = readFileSync(resolve(raiz, 'prompts', `${PROMPT_VERSAO}_sistema.txt`), 'utf8').replace(/\r\n/g, '\n');
const eventos = readFileSync(resolve(raiz, 'dados', 'eventos.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const janelas = readFileSync(resolve(raiz, 'dados', 'janelas_analise.csv'), 'utf8').replace(/^﻿/, '')
  .split(/\r?\n/).slice(1).filter(Boolean).map(l => { const [id, start, end] = l.split(','); return { id, start, end }; });
const maxGrupos = Number(process.env.LLM_MAX_GRUPOS || 25);
const filtro = process.env.LLM_JANELAS ? new Set(process.env.LLM_JANELAS.split(',').map(s => s.trim())) : null;

/** Resume os eventos da janela de forma determinística: grupos por serviço/tipo/origem/status e cadeias de correlação. */
function contexto(j) {
  const ini = Date.parse(j.start), fim = Date.parse(j.end);
  const evs = eventos.filter(e => { const t = Date.parse(e.payload.occurredAt); return t >= ini && t <= fim; });
  const grupos = new Map();
  for (const e of evs) {
    const p = e.payload;
    const k = [e.application, p.type, p.origin, p.httpStatus ?? ''].join('|');
    const g = grupos.get(k) || { servico: e.application, tipo: p.type, origem: p.origin, status: p.httpStatus ?? null, nivel: p.level,
      ocorrencias: 0, primeira: p.occurredAt, ultima: p.occurredAt, mensagem_exemplo: p.message, endpoints: new Set(),
      codigo: p.metadata?.code ?? null, versao: p.metadata?.version ?? null, stack_exemplo: p.stackTrace ?? null };
    g.ocorrencias++; g.ultima = p.occurredAt; if (p.endpoint) g.endpoints.add(`${p.httpMethod ?? ''} ${p.endpoint}`.trim());
    grupos.set(k, g);
  }
  const lista = [...grupos.values()].sort((a, b) => a.primeira.localeCompare(b.primeira)).slice(0, maxGrupos)
    .map(g => ({ ...g, endpoints: [...g.endpoints].slice(0, 3) }));
  const porCorrelacao = new Map();
  for (const e of evs) if (e.payload.correlationId) {
    const arr = porCorrelacao.get(e.payload.correlationId) || []; arr.push(e); porCorrelacao.set(e.payload.correlationId, arr);
  }
  const cadeias = [...porCorrelacao.entries()].filter(([, a]) => a.length > 1).slice(0, 3).map(([id, a]) => ({
    correlationId: id,
    eventos: a.map(e => ({ horario: e.payload.occurredAt, servico: e.application, tipo: e.payload.type, status: e.payload.httpStatus ?? null, mensagem: e.payload.message })),
  }));
  const texto = `Janela analisada: ${j.start} a ${j.end} (UTC)\nTotal de eventos de erro na janela: ${evs.length}\n` +
    `Grupos de erro (até ${maxGrupos}, por ordem de primeira ocorrência):\n${JSON.stringify(lista, null, 1)}\n` +
    `Exemplos de requisições com eventos em mais de um serviço (mesmo correlationId):\n${JSON.stringify(cadeias, null, 1)}`;
  return { texto, total: evs.length, grupos: grupos.size };
}

function parametros() {
  const p = { model: process.env.OPENAI_MODEL, response_format: { type: 'json_object' } };
  const temp = process.env.OPENAI_TEMPERATURE ?? '0';
  if (temp !== 'none') p.temperature = Number(temp);
  const seed = process.env.OPENAI_SEED ?? '42';
  if (seed !== 'none') p.seed = Number(seed);
  return p;
}

async function chamar(params, usuario) {
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  let ultima;
  for (let tentativa = 1; tentativa <= 4; tentativa++) {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ ...params, messages: [{ role: 'system', content: sistema }, { role: 'user', content: usuario }] }),
      signal: AbortSignal.timeout(120_000),
    });
    const corpo = await r.text();
    ultima = { status: r.status, corpo, tentativas: tentativa };
    if (r.status !== 429 && r.status < 500) return ultima;
    await new Promise(ok => setTimeout(ok, 2000 * tentativa));
  }
  return ultima;
}

const csv = v => { const s = v === undefined || v === null ? '' : String(v); return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

async function main() {
  if (!dryRun && (!process.env.OPENAI_API_KEY || !process.env.OPENAI_MODEL)) {
    throw new Error('Defina OPENAI_API_KEY e OPENAI_MODEL (ou use --dry-run).');
  }
  const carimbo = new Date().toISOString().replace(/[:.]/g, '-');
  const pasta = resolve(raiz, 'resultados');
  mkdirSync(resolve(pasta, `llm_contextos_${carimbo}`), { recursive: true });
  const params = parametros();
  const arqJsonl = resolve(pasta, `llm_${carimbo}.jsonl`);
  const arqCsv = resolve(pasta, `llm_${carimbo}.csv`);
  const promptSha = sha(sistema);
  if (!dryRun) writeFileSync(arqCsv, '﻿window_id,modelo,prompt_versao,inicio_requisicao,fim_requisicao,latencia_ms,http_status,tentativas,tokens_entrada,tokens_saida,parse_ok,categoria,servico_causa_raiz,componente_causa_raiz,hipotese,evidencias,recomendacoes,confianca\n', 'utf8');
  writeFileSync(resolve(pasta, `llm_${carimbo}_execucao.json`), JSON.stringify({
    dry_run: dryRun, prompt_versao: PROMPT_VERSAO, prompt_sha256: promptSha, parametros: params,
    max_grupos: maxGrupos, janelas: filtro ? [...filtro] : 'todas', node: process.version, inicio: new Date().toISOString(),
  }, null, 2));

  for (const j of janelas) {
    if (filtro && !filtro.has(j.id)) continue;
    const ctx = contexto(j);
    writeFileSync(resolve(pasta, `llm_contextos_${carimbo}`, `${j.id}.txt`), ctx.texto, 'utf8');
    if (dryRun) { console.log(`${j.id}: contexto com ${ctx.total} eventos em ${ctx.grupos} grupos`); continue; }
    const inicio = new Date(); const t0 = performance.now();
    let res; try { res = await chamar(params, ctx.texto); } catch (e) { res = { status: 0, corpo: String(e?.name || e), tentativas: 1 }; }
    const latencia = performance.now() - t0; const fim = new Date();
    let corpo = null, conteudo = '', resp = null;
    try { corpo = JSON.parse(res.corpo); conteudo = corpo?.choices?.[0]?.message?.content ?? ''; resp = JSON.parse(conteudo); } catch { /* registrado como parse_ok=false */ }
    appendFileSync(arqJsonl, JSON.stringify({
      window_id: j.id, prompt_versao: PROMPT_VERSAO, prompt_sha256: promptSha, contexto_sha256: sha(ctx.texto),
      parametros: params, inicio_requisicao: inicio.toISOString(), fim_requisicao: fim.toISOString(), latencia_ms: Number(latencia.toFixed(3)),
      http_status: res.status, tentativas: res.tentativas, resposta_bruta: corpo ?? res.corpo,
    }) + '\n', 'utf8');
    appendFileSync(arqCsv, [j.id, corpo?.model ?? params.model, PROMPT_VERSAO, inicio.toISOString(), fim.toISOString(), latencia.toFixed(3),
      res.status, res.tentativas, corpo?.usage?.prompt_tokens, corpo?.usage?.completion_tokens, resp ? 'true' : 'false',
      resp?.categoria, resp?.servico_causa_raiz, resp?.componente_causa_raiz, resp?.hipotese,
      Array.isArray(resp?.evidencias) ? resp.evidencias.join(' | ') : resp?.evidencias,
      Array.isArray(resp?.recomendacoes) ? resp.recomendacoes.join(' | ') : resp?.recomendacoes, resp?.confianca].map(csv).join(',') + '\n', 'utf8');
    console.log(`${j.id}: HTTP ${res.status} em ${Math.round(latencia)} ms`);
  }
  console.log(dryRun ? `Contextos gravados em ${pasta}` : `Respostas gravadas em ${arqJsonl} e ${arqCsv}`);
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
