import { createHash } from 'node:crypto';

/** Versão das instruções. Altere sempre que o texto do prompt ou das ferramentas mudar. */
export const PROMPT_VERSION = 'v2';

export const CATEGORIES = [
  'integracao_externa',
  'banco_de_dados',
  'autenticacao',
  'indisponibilidade_recurso',
  'excecao_aplicacao',
  'concorrencia',
  'configuracao',
  'rede',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const SYSTEM_PROMPT = `Você é o agente de diagnóstico da plataforma Sentinela, que centraliza erros de aplicações distribuídas.
Você recebe uma issue (um grupo de erros com a mesma assinatura) e deve investigar a causa raiz.

Use as ferramentas para consultar dados adicionais antes de concluir:
- buscar_eventos_por_correlacao: mostra o caminho de uma requisição por todos os serviços;
- listar_issues_na_janela: mostra outras issues que ocorreram no mesmo intervalo, em qualquer aplicação;
- detalhar_issue: mostra a mensagem, a pilha e as datas de uma issue específica.
Lembre que o serviço onde o erro aparece nem sempre é a origem do problema: um erro pode ser consequência de outro serviço.

Ao concluir, responda somente com um objeto JSON neste formato:
{"categoria": "<uma de: ${CATEGORIES.join(', ')}>",
 "servico_causa_raiz": "<aplicação onde está a causa>",
 "componente_causa_raiz": "<componente provável, ex.: provedor externo, pool de conexões, cache>",
 "hipotese": "<explicação curta da causa raiz>",
 "evidencias": ["<fatos dos registros que sustentam a hipótese>"],
 "recomendacoes": ["<de uma a três ações de correção>"],
 "incidente": <true se é uma falha operacional que exige ação da equipe; false se é um erro esperado de uso ou de regra de negócio, como dado inválido do usuário ou pagamento recusado>,
 "issues_relacionadas": ["<ids de outras issues que fazem parte do mesmo incidente>"],
 "confianca": <número entre 0 e 1>}

Baseie-se apenas nos dados fornecidos e consultados. Se as evidências forem insuficientes, diga isso na hipótese e reduza a confiança.`;

/** Definição das ferramentas no formato de function calling da API de chat. */
export const TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'buscar_eventos_por_correlacao',
      description: 'Lista os eventos de erro de todas as aplicações que compartilham um correlation ID, em ordem de horário.',
      parameters: {
        type: 'object',
        properties: { correlationId: { type: 'string', description: 'Correlation ID de um evento da issue.' } },
        required: ['correlationId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'listar_issues_na_janela',
      description: 'Lista issues de qualquer aplicação com ocorrências entre dois instantes (máximo de 6 horas), com contagem e primeira ocorrência na janela.',
      parameters: {
        type: 'object',
        properties: {
          inicio: { type: 'string', description: 'Instante inicial ISO 8601 com timezone.' },
          fim: { type: 'string', description: 'Instante final ISO 8601 com timezone.' },
        },
        required: ['inicio', 'fim'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'detalhar_issue',
      description: 'Mostra dados de uma issue e de seu evento mais recente, incluindo a pilha de chamadas.',
      parameters: {
        type: 'object',
        properties: { issueId: { type: 'string', description: 'ID (UUID) da issue.' } },
        required: ['issueId'],
        additionalProperties: false,
      },
    },
  },
];

export const PROMPT_HASH = createHash('sha256')
  .update(PROMPT_VERSION + '\n' + SYSTEM_PROMPT + '\n' + JSON.stringify(TOOLS))
  .digest('hex');

export interface DiagnosisResult {
  category: Category | null;
  rootCauseService: string | null;
  rootCauseComponent: string | null;
  hypothesis: string;
  evidence: string[];
  recommendations: string[];
  relatedIssueIds: string[];
  confidence: number | null;
  isIncident: boolean | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function list(value: unknown, maxItems: number, maxLength: number): string[] {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return items
    .map(item => text(item, maxLength))
    .filter((item): item is string => item !== null)
    .slice(0, maxItems);
}

/** Extrai o primeiro objeto JSON do texto, tolerando cercas de código ou texto em volta. */
export function extractJson(content: string): unknown {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Resposta sem objeto JSON');
  return JSON.parse(content.slice(start, end + 1));
}

/**
 * Converte a resposta do modelo no formato gravado no banco, descartando valores fora do esperado.
 * Somente IDs de issues que o agente realmente viu (knownIssueIds) são aceitos como relacionados.
 */
export function parseDiagnosis(content: string, knownIssueIds: Set<string>, ownIssueId: string): DiagnosisResult {
  const raw = extractJson(content) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Resposta não é um objeto');
  const category = typeof raw.categoria === 'string' ? raw.categoria.trim().toLowerCase() : '';
  const confidence = typeof raw.confianca === 'number' ? raw.confianca : Number(raw.confianca);
  const hypothesis = text(raw.hipotese, 4000);
  if (!hypothesis) throw new Error('Resposta sem hipótese');
  return {
    category: (CATEGORIES as readonly string[]).includes(category) ? (category as Category) : null,
    rootCauseService: text(raw.servico_causa_raiz, 120),
    rootCauseComponent: text(raw.componente_causa_raiz, 300),
    hypothesis,
    evidence: list(raw.evidencias, 10, 1000),
    recommendations: list(raw.recomendacoes, 5, 1000),
    relatedIssueIds: [...new Set(list(raw.issues_relacionadas, 20, 36).map(id => id.toLowerCase()))].filter(
      id => UUID.test(id) && id !== ownIssueId && knownIssueIds.has(id),
    ),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, Math.round(confidence * 1000) / 1000)) : null,
    isIncident: typeof raw.incidente === 'boolean' ? raw.incidente : raw.incidente === 'true' ? true : raw.incidente === 'false' ? false : null,
  };
}
