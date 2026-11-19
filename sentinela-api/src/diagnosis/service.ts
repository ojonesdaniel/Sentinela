import {
  Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DiagnosisAgent, LlmClient } from './agent';
import { OpenAiClient, openAiSettingsFromEnv } from './openai-client';
import { PROMPT_HASH, PROMPT_VERSION } from './prompt';
import { DiagnosisRepository, Evaluation, Trigger } from './repository';

/** Token de injeção do cliente LLM; null quando o agente não está configurado. */
export const LLM_CLIENT = Symbol('LLM_CLIENT');

export function llmClientFromEnv(): LlmClient | null {
  const settings = openAiSettingsFromEnv();
  return settings ? new OpenAiClient(settings) : null;
}

const numberFromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/**
 * Orquestra os diagnósticos: cria o registro pendente, agenda o diagnóstico automático de issues novas
 * ou reabertas e executa uma fila em memória, um diagnóstico por vez, para limitar custo e chamadas.
 */
@Injectable()
export class DiagnosisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Diagnosis');
  private readonly queue: string[] = [];
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly agent: DiagnosisAgent | null;
  private readonly auto: boolean;
  private readonly delayMs: number;
  private readonly intervalMs: number;
  private current: Promise<void> | null = null;
  private stopped = false;
  private wake?: () => void;

  constructor(
    @Inject(DiagnosisRepository) private readonly repository: DiagnosisRepository,
    @Inject(LLM_CLIENT) private readonly llm: LlmClient | null,
  ) {
    this.agent = llm ? new DiagnosisAgent(llm, repository, numberFromEnv('DIAGNOSIS_MAX_STEPS', 6)) : null;
    this.auto = Boolean(llm) && process.env.DIAGNOSIS_AUTO !== 'false';
    this.delayMs = numberFromEnv('DIAGNOSIS_DELAY_MS', 15_000);
    this.intervalMs = numberFromEnv('DIAGNOSIS_INTERVAL_MS', 0);
  }

  async onModuleInit() {
    if (!this.agent) return;
    const pending = await this.repository.recover();
    for (const id of pending) this.enqueue(id);
  }

  async onModuleDestroy() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.queue.length = 0;
    this.wake?.();
    if (this.current) await this.current;
  }

  config() {
    return {
      enabled: Boolean(this.agent),
      automatic: this.auto,
      delayMs: this.delayMs,
      intervalMs: this.intervalMs,
      model: this.llm?.model ?? null,
      promptVersion: PROMPT_VERSION,
    };
  }

  /**
   * Chamado pela ingestão quando uma issue é criada ou reaberta. Espera delayMs para que mais eventos
   * do mesmo incidente cheguem antes de diagnosticar; novas chamadas no intervalo não reiniciam a espera.
   */
  scheduleAutomatic(issueId: string) {
    if (!this.auto || this.stopped || this.timers.has(issueId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(issueId);
      this.request(issueId, 'automatic').catch(error =>
        this.logger.warn(`Diagnóstico automático não agendado: ${error instanceof Error ? error.message : error}`),
      );
    }, this.delayMs);
    timer.unref();
    this.timers.set(issueId, timer);
  }

  async request(issueId: string, trigger: Trigger) {
    if (!this.agent) throw new ServiceUnavailableException();
    if (!(await this.repository.issueExists(issueId))) throw new NotFoundException();
    const active = await this.repository.findActive(issueId);
    if (active) return active;
    const diagnosis = await this.repository.insertPending(randomUUID(), issueId, trigger, PROMPT_VERSION, PROMPT_HASH);
    this.enqueue(diagnosis.id);
    return diagnosis;
  }

  async list(issueId: string) {
    if (!(await this.repository.issueExists(issueId))) throw new NotFoundException();
    return this.repository.list(issueId);
  }

  async evaluate(id: string, evaluation: Evaluation, note: string | undefined, userId: string | null) {
    const updated = await this.repository.evaluate(id, evaluation, note, userId);
    if (!updated) throw new NotFoundException();
    return updated;
  }

  metrics(days: number) {
    return this.repository.metrics(days);
  }

  /** Aguarda a fila esvaziar (usado pelos testes). */
  async idle() {
    while (this.current || this.queue.length) await (this.current ?? new Promise(resolve => setTimeout(resolve, 10)));
  }

  private enqueue(id: string) {
    if (this.stopped) return;
    this.queue.push(id);
    if (!this.current) this.current = this.drain().finally(() => (this.current = null));
  }

  private async drain() {
    while (this.queue.length && !this.stopped) {
      const id = this.queue.shift()!;
      try {
        await this.execute(id);
      } catch (error) {
        this.logger.error(`Falha ao registrar diagnóstico ${id}: ${error instanceof Error ? error.message : error}`);
      }
      // Pausa entre diagnósticos para respeitar limites de tokens por minuto de planos gratuitos.
      if (this.intervalMs && this.queue.length && !this.stopped) await this.pause(this.intervalMs);
    }
  }

  /** Espera interrompível: o encerramento da API não precisa aguardar o intervalo inteiro. */
  private pause(ms: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => this.wake?.(), ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }

  private async execute(id: string) {
    const agent = this.agent!;
    if (!(await this.repository.markRunning(id, this.llm!.model, this.llm!.parameters))) return;
    const issueId = await this.repository.issueIdOf(id);
    if (!issueId) return;
    const run = await agent.run(issueId);
    const metrics = {
      model: run.model,
      steps: run.steps,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      latencyMs: run.latencyMs,
    };
    if (run.result) await this.repository.complete(id, run.result, metrics);
    else await this.repository.fail(id, run.error ?? 'Falha no diagnóstico', metrics);
  }
}
