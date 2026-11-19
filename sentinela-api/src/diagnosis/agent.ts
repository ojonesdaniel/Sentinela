import { performance } from 'node:perf_hooks';
import { DiagnosisResult, SYSTEM_PROMPT, parseDiagnosis } from './prompt';

/** Mensagem no formato da API de chat (subconjunto usado pelo agente). */
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LlmReply {
  model: string | null;
  content: string | null;
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
}

/** Cliente do modelo. A implementação real usa a biblioteca oficial da OpenAI; os testes usam um falso. */
export interface LlmClient {
  readonly model: string;
  readonly parameters: Record<string, unknown>;
  complete(messages: ChatMessage[], options: { tools: boolean }): Promise<LlmReply>;
}

/** Fonte de dados que o agente consulta (implementada pelo DiagnosisRepository). */
export interface DiagnosisData {
  issueContext(issueId: string): Promise<{ issue: Record<string, any>; recentEvents: Record<string, any>[] } | null>;
  eventsByCorrelation(correlationId: string): Promise<Record<string, any>[]>;
  issuesInWindow(environment: string, start: Date, end: Date): Promise<Record<string, any>[]>;
  issueDetail(issueId: string): Promise<Record<string, any> | null>;
  windowContext?(environment: string, start: Date, end: Date): Promise<{ issues: Record<string, any>[]; sampleEvents: Record<string, any>[] }>;
}

export interface AgentStep {
  step: number;
  tool: string;
  arguments: unknown;
  resultCount: number | null;
  error?: string;
  at: string;
}

export interface AgentRun {
  result: DiagnosisResult | null;
  error: string | null;
  model: string | null;
  steps: AgentStep[];
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

const MAX_WINDOW_MS = 6 * 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Agente de diagnóstico: envia o contexto da issue ao modelo, executa as ferramentas que ele pedir
 * (até maxSteps chamadas) e converte a resposta final em um diagnóstico estruturado.
 */
export class DiagnosisAgent {
  constructor(
    private readonly llm: LlmClient,
    private readonly data: DiagnosisData,
    private readonly maxSteps = 6,
  ) {}

  /** Diagnostica uma issue do Sentinela. */
  async run(issueId: string): Promise<AgentRun> {
    return this.investigate(async () => {
      const context = await this.data.issueContext(issueId);
      if (!context) throw new Error('Issue não encontrada');
      return {
        environment: String(context.issue.environment),
        ownIssueId: issueId.toLowerCase(),
        prompt: `Issue a diagnosticar:\n${JSON.stringify(context, null, 1)}`,
      };
    });
  }

  /**
   * Diagnostica o incidente principal de uma janela de tempo, com as mesmas ferramentas.
   * Usado na avaliação experimental, em que a unidade é o incidente injetado e não a issue.
   */
  async runWindow(environment: string, start: Date, end: Date): Promise<AgentRun> {
    return this.investigate(async () => {
      if (!this.data.windowContext) throw new Error('Fonte de dados sem suporte a janelas');
      const context = await this.data.windowContext(environment, start, end);
      if (!context.issues.length) throw new Error('Nenhum evento na janela');
      return {
        environment,
        ownIssueId: null,
        prompt:
          `Janela a diagnosticar: ${start.toISOString()} a ${end.toISOString()} (ambiente ${environment}).\n` +
          'Identifique o incidente principal da janela; erros de fundo podem estar presentes.\n' +
          JSON.stringify(context, null, 1),
      };
    });
  }

  private async investigate(
    load: () => Promise<{ environment: string; ownIssueId: string | null; prompt: string }>,
  ): Promise<AgentRun> {
    const started = performance.now();
    const run: AgentRun = { result: null, error: null, model: null, steps: [], inputTokens: 0, outputTokens: 0, latencyMs: 0 };
    try {
      const { environment, ownIssueId, prompt } = await load();
      const knownIssues = new Set<string>(ownIssueId ? [ownIssueId] : []);
      const messages: ChatMessage[] = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ];

      let content: string | null = null;
      for (let round = 0; ; round++) {
        const toolsAllowed = run.steps.length < this.maxSteps;
        const reply = await this.ask(run, messages, toolsAllowed);
        if (!reply.toolCalls.length) {
          content = reply.content;
          break;
        }
        messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.toolCalls });
        for (const call of reply.toolCalls) {
          const output = await this.execute(call, run, environment, knownIssues);
          messages.push({ role: 'tool', tool_call_id: call.id, content: output });
        }
        if (round > this.maxSteps + 2) throw new Error('Agente excedeu o número de rodadas');
      }

      // Na janela, as issues listadas no contexto também contam como vistas pelo agente.
      for (const id of prompt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []) {
        knownIssues.add(id.toLowerCase());
      }
      const own = ownIssueId ?? '';
      try {
        run.result = parseDiagnosis(content ?? '', knownIssues, own);
      } catch {
        // Uma nova tentativa pedindo apenas o JSON, sem ferramentas.
        messages.push({ role: 'assistant', content });
        messages.push({ role: 'user', content: 'Responda novamente apenas com o objeto JSON no formato pedido.' });
        const retry = await this.ask(run, messages, false);
        run.result = parseDiagnosis(retry.content ?? '', knownIssues, own);
      }
    } catch (error) {
      run.error = error instanceof Error ? error.message : 'Falha no diagnóstico';
    }
    run.latencyMs = performance.now() - started;
    return run;
  }

  private async ask(run: AgentRun, messages: ChatMessage[], tools: boolean): Promise<LlmReply> {
    const reply = await this.llm.complete(messages, { tools });
    run.model = reply.model ?? run.model;
    run.inputTokens += reply.inputTokens;
    run.outputTokens += reply.outputTokens;
    return tools ? reply : { ...reply, toolCalls: [] };
  }

  /** Executa uma chamada de ferramenta e devolve o resultado em JSON para o modelo. */
  private async execute(call: ToolCall, run: AgentRun, environment: string, knownIssues: Set<string>): Promise<string> {
    const step: AgentStep = { step: run.steps.length + 1, tool: call.function.name, arguments: null, resultCount: null, at: new Date().toISOString() };
    run.steps.push(step);
    try {
      const args = JSON.parse(call.function.arguments || '{}');
      step.arguments = args;
      let result: unknown;
      switch (call.function.name) {
        case 'buscar_eventos_por_correlacao': {
          const id = String(args.correlationId ?? '').slice(0, 100);
          if (!id) throw new Error('correlationId obrigatório');
          result = await this.data.eventsByCorrelation(id);
          break;
        }
        case 'listar_issues_na_janela': {
          const start = new Date(args.inicio);
          const end = new Date(args.fim);
          if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) throw new Error('Janela inválida');
          if (end.getTime() - start.getTime() > MAX_WINDOW_MS) throw new Error('Janela maior que 6 horas');
          result = await this.data.issuesInWindow(environment, start, end);
          break;
        }
        case 'detalhar_issue': {
          const id = String(args.issueId ?? '');
          if (!UUID.test(id)) throw new Error('issueId deve ser um UUID');
          result = await this.data.issueDetail(id.toLowerCase());
          break;
        }
        default:
          throw new Error(`Ferramenta desconhecida: ${call.function.name}`);
      }
      const rows = Array.isArray(result) ? result : result ? [result] : [];
      step.resultCount = rows.length;
      for (const row of rows) {
        for (const key of ['id', 'issueId']) {
          const value = (row as Record<string, unknown>)[key];
          if (typeof value === 'string' && UUID.test(value)) knownIssues.add(value.toLowerCase());
        }
      }
      return JSON.stringify(result ?? { resultado: 'não encontrado' });
    } catch (error) {
      step.error = error instanceof Error ? error.message : 'Erro na ferramenta';
      return JSON.stringify({ erro: step.error });
    }
  }
}
