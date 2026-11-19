import OpenAI from 'openai';
import { ChatMessage, LlmClient, LlmReply } from './agent';
import { TOOLS } from './prompt';

export interface OpenAiSettings {
  apiKey: string;
  model: string;
  baseURL?: string;
  temperature?: number;
  seed?: number;
  timeoutMs: number;
  maxRetries: number;
}

/** Lê a configuração do agente no .env. Devolve null quando a chave ou o modelo não estão definidos. */
export function openAiSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiSettings | null {
  const apiKey = env.OPENAI_API_KEY?.trim();
  const model = env.OPENAI_MODEL?.trim();
  if (!apiKey || !model || apiKey.startsWith('CHANGE_ME')) return null;
  const optionalNumber = (value: string | undefined, fallback: number | undefined) => {
    if (value === undefined || value.trim() === '') return fallback;
    if (value.trim().toLowerCase() === 'none') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    apiKey,
    model,
    baseURL: env.OPENAI_BASE_URL?.trim() || undefined,
    temperature: optionalNumber(env.OPENAI_TEMPERATURE, 0),
    seed: optionalNumber(env.OPENAI_SEED, 42),
    timeoutMs: optionalNumber(env.DIAGNOSIS_TIMEOUT_MS, 60_000) ?? 60_000,
    maxRetries: Math.max(0, Math.floor(optionalNumber(env.OPENAI_MAX_RETRIES, 2) ?? 2)),
  };
}

/**
 * Implementação do LlmClient com a biblioteca oficial da OpenAI (API de Chat Completions com ferramentas).
 * Funciona com qualquer provedor compatível (ex.: Groq, Ollama) via OPENAI_BASE_URL.
 */
export class OpenAiClient implements LlmClient {
  private readonly client: OpenAI;
  readonly model: string;
  readonly parameters: Record<string, unknown>;

  constructor(settings: OpenAiSettings) {
    this.client = new OpenAI({
      apiKey: settings.apiKey,
      baseURL: settings.baseURL,
      timeout: settings.timeoutMs,
      // Em 429 a biblioteca espera o tempo indicado pelo provedor (retry-after) antes de tentar de novo.
      maxRetries: settings.maxRetries,
    });
    this.model = settings.model;
    this.parameters = {
      model: settings.model,
      ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
      ...(settings.seed === undefined ? {} : { seed: settings.seed }),
    };
  }

  async complete(messages: ChatMessage[], options: { tools: boolean }): Promise<LlmReply> {
    let response: OpenAI.Chat.Completions.ChatCompletion | undefined;
    // Alguns provedores (ex.: Groq) rejeitam a resposta com 400 tool_use_failed ou output_parse_failed quando o
    // modelo gera uma saída malformada. Nesse caso tentamos de novo e, por fim, sem ferramentas.
    const attempts: Array<'tools' | 'plain'> = options.tools ? ['tools', 'tools', 'plain', 'plain'] : ['tools', 'plain', 'plain'];
    for (const [index, mode] of attempts.entries()) {
      try {
        response = await this.client.chat.completions.create(
          mode === 'tools'
            ? {
                ...(this.parameters as { model: string; temperature?: number; seed?: number }),
                messages: messages as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
                tools: TOOLS,
                tool_choice: options.tools ? 'auto' : 'none',
              }
            : {
                ...(this.parameters as { model: string; temperature?: number; seed?: number }),
                messages: withoutToolMessages(messages),
              },
        );
        break;
      } catch (error) {
        const last = index === attempts.length - 1;
        if (last || !isToolUseFailure(error)) throw new Error(describeError(error));
      }
    }
    if (!response) throw new Error('Falha na chamada ao modelo');
    const message = response.choices[0]?.message;
    const toolCalls = (message?.tool_calls ?? [])
      .filter(call => call.type === 'function')
      .map(call => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.function.name, arguments: call.function.arguments },
      }));
    return {
      model: response.model ?? null,
      content: message?.content ?? null,
      toolCalls,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
    };
  }
}

/** Mensagem curta e sem dados sensíveis para gravar no banco quando a chamada falha. */
function describeError(error: unknown): string {
  if (error instanceof OpenAI.APIConnectionTimeoutError) return 'Tempo limite excedido na chamada à API do modelo';
  if (error instanceof OpenAI.APIConnectionError) return 'Falha de conexão com a API do modelo';
  if (error instanceof OpenAI.APIError) {
    const code = typeof error.code === 'string' ? ` (${error.code})` : '';
    return `API do modelo respondeu HTTP ${error.status ?? 'desconhecido'}${code}`;
  }
  return 'Falha na chamada ao modelo';
}

/** Erros em que o provedor não conseguiu interpretar a saída do modelo; uma nova geração costuma resolver. */
const RETRYABLE_OUTPUT_ERRORS = ['tool_use_failed', 'output_parse_failed'];

function isToolUseFailure(error: unknown): boolean {
  return error instanceof OpenAI.APIError && error.status === 400 && RETRYABLE_OUTPUT_ERRORS.includes(String(error.code));
}

/**
 * Reescreve o histórico sem mensagens de ferramenta (as consultas e resultados viram texto), para pedir
 * a resposta final a provedores que falham ao combinar ferramentas com a conclusão.
 */
function withoutToolMessages(messages: ChatMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const plain: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = messages.map(message => {
    if (message.role === 'tool') return { role: 'user', content: `Resultado da consulta:\n${message.content}` };
    if (message.role === 'assistant') {
      const calls = (message.tool_calls ?? []).map(call => `${call.function.name}(${call.function.arguments})`);
      const text = [message.content, calls.length ? `Consultas feitas: ${calls.join('; ')}` : ''].filter(Boolean).join('\n');
      return { role: 'assistant', content: text || '(sem texto)' };
    }
    if (message.role === 'system') {
      return { role: 'system', content: `${message.content}\n\nAs ferramentas não estão disponíveis nesta etapa: não tente chamá-las.` };
    }
    return { role: message.role, content: message.content };
  });
  plain.push({ role: 'user', content: 'Não há mais consultas disponíveis. Responda agora apenas com o objeto JSON no formato pedido.' });
  return plain;
}
