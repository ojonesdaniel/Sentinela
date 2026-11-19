import { test } from 'node:test';
import assert from 'node:assert/strict';

const { DiagnosisAgent } = require('../sentinela-api/dist/diagnosis/agent.js');
const { parseDiagnosis, PROMPT_HASH, PROMPT_VERSION } = require('../sentinela-api/dist/diagnosis/prompt.js');
const { openAiSettingsFromEnv } = require('../sentinela-api/dist/diagnosis/openai-client.js');

const ISSUE = '11111111-1111-4111-8111-111111111111';
const ROOT = '22222222-2222-4222-8222-222222222222';

const data = {
  calls: [] as string[],
  async issueContext(id: string) {
    this.calls.push('context');
    if (id !== ISSUE) return null;
    return {
      issue: { id: ISSUE, application: 'checkout-service', environment: 'production', type: 'UpstreamServiceError', origin: 'CheckoutService.placeOrder' },
      recentEvents: [{ message: 'payment-service respondeu 504', correlationId: 'req-1' }],
    };
  },
  async eventsByCorrelation(id: string) {
    this.calls.push(`correlation:${id}`);
    return [
      { application: 'payment-service', issueId: ROOT, type: 'PaymentProviderTimeoutError' },
      { application: 'checkout-service', issueId: ISSUE, type: 'UpstreamServiceError' },
    ];
  },
  async issuesInWindow(environment: string) {
    this.calls.push(`window:${environment}`);
    return [];
  },
  async issueDetail(id: string) {
    this.calls.push(`detail:${id}`);
    return { id, application: 'payment-service' };
  },
};

const finalAnswer = JSON.stringify({
  categoria: 'integracao_externa',
  servico_causa_raiz: 'payment-service',
  componente_causa_raiz: 'PSP externo',
  hipotese: 'Timeout no provedor de pagamento propaga 502 ao checkout.',
  evidencias: ['payment-service registra timeout antes do checkout'],
  recomendacoes: ['Acionar o PSP', 'Ativar circuit breaker'],
  issues_relacionadas: [ROOT, '33333333-3333-4333-8333-333333333333', ISSUE],
  confianca: 0.8,
  incidente: true,
});

/** Modelo falso que segue um roteiro de respostas e guarda as mensagens recebidas. */
function scriptedLlm(script: Array<{ content?: string | null; tools?: Array<[string, unknown]> }>) {
  const received: Array<{ messages: any[]; tools: boolean }> = [];
  return {
    model: 'fake-model',
    parameters: { model: 'fake-model', temperature: 0 },
    received,
    async complete(messages: any[], options: { tools: boolean }) {
      received.push({ messages: structuredClone(messages), tools: options.tools });
      const next = script.shift() ?? { content: finalAnswer };
      return {
        model: 'fake-model-2026',
        content: next.content ?? null,
        toolCalls: (next.tools ?? []).map(([name, args], index) => ({
          id: `call_${received.length}_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
        })),
        inputTokens: 100,
        outputTokens: 10,
      };
    },
  };
}

test('agente executa ferramentas, registra passos e aceita só issues relacionadas que consultou', async () => {
  data.calls = [];
  const llm = scriptedLlm([
    { tools: [['buscar_eventos_por_correlacao', { correlationId: 'req-1' }]] },
    { tools: [['detalhar_issue', { issueId: ROOT }], ['listar_issues_na_janela', { inicio: '2026-11-10T10:00:00Z', fim: '2026-11-10T11:00:00Z' }]] },
    { content: '```json\n' + finalAnswer + '\n```' },
  ]);
  const run = await new DiagnosisAgent(llm, data, 6).run(ISSUE);
  assert.equal(run.error, null);
  assert.deepEqual(data.calls, ['context', 'correlation:req-1', `detail:${ROOT}`, 'window:production']);
  assert.equal(run.steps.length, 3);
  assert.deepEqual(run.steps.map((s: any) => [s.tool, s.resultCount]), [
    ['buscar_eventos_por_correlacao', 2], ['detalhar_issue', 1], ['listar_issues_na_janela', 0],
  ]);
  assert.equal(run.result.category, 'integracao_externa');
  assert.equal(run.result.rootCauseService, 'payment-service');
  assert.deepEqual(run.result.relatedIssueIds, [ROOT]);
  assert.equal(run.result.confidence, 0.8);
  assert.equal(run.result.isIncident, true);
  assert.equal(run.inputTokens, 300);
  assert.equal(run.model, 'fake-model-2026');
  const toolMessage = llm.received[1].messages.find((m: any) => m.role === 'tool');
  assert.match(toolMessage.content, /PaymentProviderTimeoutError/);
});

test('agente limita chamadas de ferramenta e devolve erro das ferramentas ao modelo', async () => {
  const llm = scriptedLlm([
    { tools: [['listar_issues_na_janela', { inicio: '2026-11-10T00:00:00Z', fim: '2026-11-11T00:00:00Z' }]] },
    { tools: [['detalhar_issue', { issueId: 'não-é-uuid' }]] },
    { tools: [['ferramenta_inexistente', {}]] },
  ]);
  const run = await new DiagnosisAgent(llm, data, 3).run(ISSUE);
  assert.equal(run.steps.length, 3);
  assert.deepEqual(run.steps.map((s: any) => s.error), ['Janela maior que 6 horas', 'issueId deve ser um UUID', 'Ferramenta desconhecida: ferramenta_inexistente']);
  assert.equal(llm.received.at(-1)!.tools, false);
  assert.equal(run.result.category, 'integracao_externa');
});

test('agente pede o JSON de novo uma vez e falha de forma controlada', async () => {
  const recovered = await new DiagnosisAgent(scriptedLlm([{ content: 'Não sei' }, { content: finalAnswer }]), data).run(ISSUE);
  assert.equal(recovered.result.hypothesis.startsWith('Timeout'), true);
  const failed = await new DiagnosisAgent(scriptedLlm([{ content: 'texto' }, { content: 'ainda texto' }]), data).run(ISSUE);
  assert.equal(failed.result, null);
  assert.equal(failed.error, 'Resposta sem objeto JSON');
  const missing = await new DiagnosisAgent(scriptedLlm([]), data).run('44444444-4444-4444-8444-444444444444');
  assert.equal(missing.error, 'Issue não encontrada');
  const broken = { ...scriptedLlm([]), complete: async () => { throw new Error('API do modelo respondeu HTTP 401'); } };
  assert.equal((await new DiagnosisAgent(broken, data).run(ISSUE)).error, 'API do modelo respondeu HTTP 401');
});

test('parse descarta valores fora do formato e limita confiança', () => {
  const result = parseDiagnosis(JSON.stringify({
    categoria: 'Outra', hipotese: '  causa  ', evidencias: 'uma só', recomendacoes: [1, 'ok'], confianca: 7,
  }), new Set(), ISSUE);
  assert.equal(result.category, null);
  assert.equal(result.hypothesis, 'causa');
  assert.deepEqual(result.evidence, ['uma só']);
  assert.deepEqual(result.recommendations, ['ok']);
  assert.equal(result.confidence, 1);
  assert.throws(() => parseDiagnosis('{"categoria":"rede"}', new Set(), ISSUE), /hipótese/);
  assert.equal(PROMPT_VERSION, 'v2');
  assert.match(PROMPT_HASH, /^[0-9a-f]{64}$/);
});

test('configuração exige chave e modelo e aceita desligar temperatura e seed', () => {
  assert.equal(openAiSettingsFromEnv({}), null);
  assert.equal(openAiSettingsFromEnv({ OPENAI_API_KEY: 'CHANGE_ME', OPENAI_MODEL: 'm' }), null);
  const defaults = openAiSettingsFromEnv({ OPENAI_API_KEY: 'k', OPENAI_MODEL: 'm' });
  assert.equal(defaults.temperature, 0);
  assert.equal(defaults.seed, 42);
  assert.equal(defaults.maxRetries, 2);
  assert.equal(openAiSettingsFromEnv({ OPENAI_API_KEY: 'k', OPENAI_MODEL: 'm', OPENAI_MAX_RETRIES: '6' }).maxRetries, 6);
  const custom = openAiSettingsFromEnv({ OPENAI_API_KEY: 'k', OPENAI_MODEL: 'm', OPENAI_TEMPERATURE: 'none', OPENAI_SEED: 'none' });
  assert.equal(custom.temperature, undefined);
  assert.equal(custom.seed, undefined);
});

test('agente diagnostica uma janela de tempo com as mesmas ferramentas', async () => {
  const windowData = {
    ...data,
    async windowContext(environment: string) {
      return {
        issues: [{ id: ROOT, application: 'payment-service', environment, occurrencesInWindow: 3 }],
        sampleEvents: [{ issueId: ROOT, correlationId: 'req-1' }],
      };
    },
  };
  const llm = scriptedLlm([{ tools: [['buscar_eventos_por_correlacao', { correlationId: 'req-1' }]] }]);
  const run = await new DiagnosisAgent(llm, windowData, 2).runWindow('production', new Date('2026-11-10T10:00:00Z'), new Date('2026-11-10T10:30:00Z'));
  assert.equal(run.error, null);
  assert.match(llm.received[0].messages[1].content, /Janela a diagnosticar: 2026-11-10T10:00:00.000Z/);
  // Na janela não há issue própria: as duas issues vistas pelas ferramentas são aceitas.
  assert.deepEqual(run.result.relatedIssueIds, [ROOT, ISSUE]);
  const empty = await new DiagnosisAgent(scriptedLlm([]), { ...data, windowContext: async () => ({ issues: [], sampleEvents: [] }) }).runWindow('x', new Date(), new Date());
  assert.equal(empty.error, 'Nenhum evento na janela');
});
