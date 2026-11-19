/**
 * Avaliação experimental do agente do Sentinela sobre uma amostra dos itens mais comuns da simulação.
 *
 * Amostra (determinística):
 *  - Tabela 1: os N tipos de falha com mais incidentes no gabarito (padrão 4) e, de cada tipo, os
 *    K primeiros incidentes em ordem cronológica (padrão 2). O agente analisa a janela de cada incidente.
 *  - Tabela 2: as M issues do Sentinela com mais eventos na ingestão (padrão 10). O agente analisa a issue
 *    e diz se ela é incidente ou erro esperado; a resposta vale para todos os eventos da issue.
 *
 * O gabarito NÃO é enviado ao modelo: ele só define quais janelas são analisadas.
 * A execução pode ser interrompida e retomada; diagnósticos já concluídos não são repetidos.
 *
 * Execute na raiz do projeto, com o banco rodando e o npm run dev PARADO (para o diagnóstico
 * automático não consumir a mesma cota):
 *   npm run build -w sentinela-api
 *   npx tsx simulacao/scripts/avaliar_sentinela.ts
 * Opções: --plano (só mostra a amostra) --tipos 4 --por-tipo 2 --issues 10 --refazer-falhas --apenas janelas|issues
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const dist = (path: string) => require(resolve(root, 'sentinela-api', 'dist', path));
const { createSource } = dist('db/source.js');
const { DiagnosisRepository } = dist('diagnosis/repository.js');
const { DiagnosisAgent } = dist('diagnosis/agent.js');
const { OpenAiClient, openAiSettingsFromEnv } = dist('diagnosis/openai-client.js');
const { PROMPT_HASH, PROMPT_VERSION } = dist('diagnosis/prompt.js');

const sim = resolve(root, 'simulacao');
const out = resolve(sim, 'resultados', 'avaliacao');
const ENVIRONMENT = 'production';

function option(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
const only = process.argv.includes('--apenas') ? process.argv[process.argv.indexOf('--apenas') + 1] : null;
const redoFailures = process.argv.includes('--refazer-falhas');

function readCsv(path: string): Record<string, string>[] {
  const [header, ...lines] = readFileSync(path, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const split = (line: string) => {
    const cells: string[] = [];
    let cell = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { cells.push(cell); cell = ''; }
      else cell += c;
    }
    cells.push(cell);
    return cells;
  };
  const keys = split(header);
  return lines.map(line => Object.fromEntries(split(line).map((v, i) => [keys[i], v])));
}

function latestIngestion() {
  const dir = resolve(sim, 'resultados');
  const files = readdirSync(dir).filter(f => /^ingestao_.*\.json$/.test(f)).sort();
  if (!files.length) throw new Error('Nenhuma ingestão encontrada em simulacao/resultados. Rode ingerir_sentinela.ts antes.');
  const name = files[files.length - 1];
  return {
    meta: JSON.parse(readFileSync(resolve(dir, name), 'utf8')),
    rows: readCsv(resolve(dir, name.replace(/\.json$/, '.csv'))),
    name,
  };
}

/** Lê os registros já gravados e devolve os IDs concluídos (para retomar sem repetir). */
function done(file: string): Set<string> {
  if (!existsSync(file)) return new Set();
  const ids = new Set<string>();
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(line);
    if (r.resultado || !redoFailures) ids.add(r.id);
  }
  return ids;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  mkdirSync(out, { recursive: true });
  const ingestion = latestIngestion();
  const shiftMs = Number(ingestion.meta.deslocamento_ms ?? 0);

  // ---- Amostra da Tabela 1: tipos de falha mais frequentes
  const incidents = readCsv(resolve(sim, 'dados', 'gabarito_incidentes.csv'));
  const windows = new Map(readCsv(resolve(sim, 'dados', 'janelas_analise.csv')).map(w => [w.window_id, w]));
  const counts = new Map<string, number>();
  for (const i of incidents) counts.set(i.fault_code, (counts.get(i.fault_code) ?? 0) + 1);
  const topTypes = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, option('tipos', 4)).map(([code]) => code);
  const windowSample = topTypes.flatMap(code =>
    incidents.filter(i => i.fault_code === code).sort((a, b) => a.injected_at.localeCompare(b.injected_at)).slice(0, option('por-tipo', 2)),
  ).map(i => {
    const w = windows.get(i.incident_id)!;
    return { id: i.incident_id, start: new Date(Date.parse(w.start) + shiftMs), end: new Date(Date.parse(w.end) + shiftMs) };
  });

  // ---- Amostra da Tabela 2: issues com mais eventos
  const perIssue = new Map<string, number>();
  for (const r of ingestion.rows) if (r.issueId) perIssue.set(r.issueId, (perIssue.get(r.issueId) ?? 0) + 1);
  const issueSample = [...perIssue.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, option('issues', 10)).map(([id]) => id);

  console.log(`Amostra: ${windowSample.length} janelas de incidente (${topTypes.join(', ')}) e ${issueSample.length} issues.`);
  if (process.argv.includes('--plano')) {
    for (const w of windowSample) console.log(`janela ${w.id}: ${w.start.toISOString()} a ${w.end.toISOString()}`);
    for (const id of issueSample) console.log(`issue ${id}: ${perIssue.get(id)} eventos`);
    return;
  }

  const settings = openAiSettingsFromEnv();
  if (!settings) throw new Error('Configure OPENAI_API_KEY e OPENAI_MODEL no .env.');
  const db = await createSource().initialize();
  const repository = new DiagnosisRepository(db);
  const llm = new OpenAiClient(settings);
  const agent = new DiagnosisAgent(llm, repository, Number(process.env.DIAGNOSIS_MAX_STEPS) || 3);
  const intervalMs = Number(process.env.DIAGNOSIS_INTERVAL_MS) || 0;
  let first = true;

  const jobs = [
    ...(only === 'issues' ? [] : windowSample.map(w => ({ kind: 'janela', id: w.id, file: 'janelas.jsonl', run: () => agent.runWindow(ENVIRONMENT, w.start, w.end), extra: { inicio: w.start.toISOString(), fim: w.end.toISOString() } }))),
    ...(only === 'janelas' ? [] : issueSample.map(id => ({ kind: 'issue', id, file: 'issues.jsonl', run: () => agent.run(id), extra: { eventos_na_ingestao: perIssue.get(id) } }))),
  ];

  try {
    for (const job of jobs) {
      const file = resolve(out, job.file);
      if (done(file).has(job.id)) continue;
      if (!first && intervalMs) await sleep(intervalMs);
      first = false;
      const requestedAt = new Date().toISOString();
      const run = await job.run();
      if (run.error?.includes('HTTP 429')) {
        console.log(`${job.kind} ${job.id}: limite do provedor atingido (HTTP 429). Rode o script de novo mais tarde; ele continua daqui.`);
        return;
      }
      appendFileSync(file, JSON.stringify({
        id: job.id, tipo: job.kind, ...job.extra,
        modelo: run.model, parametros: llm.parameters, prompt_versao: PROMPT_VERSION, prompt_sha256: PROMPT_HASH,
        max_passos: Number(process.env.DIAGNOSIS_MAX_STEPS) || 3,
        solicitado_em: requestedAt, concluido_em: new Date().toISOString(), latencia_ms: Math.round(run.latencyMs),
        tokens_entrada: run.inputTokens, tokens_saida: run.outputTokens, passos: run.steps,
        resultado: run.result, erro: run.error, ingestao: ingestion.name,
      }) + '\n', 'utf8');
      console.log(`${job.kind} ${job.id}: ${run.result ? `${run.result.category} / ${run.result.rootCauseService}` : `falhou (${run.error})`} · ${run.inputTokens + run.outputTokens} tokens`);
    }
    console.log(`Concluído. Resultados em ${out}`);
  } finally {
    await db.destroy();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
