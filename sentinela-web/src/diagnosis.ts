import { Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { DatePipe, DecimalPipe, PercentPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, catchError, forkJoin, of, switchMap, timer } from 'rxjs';
import { Api, CATEGORY_LABELS, Diagnosis, DiagnosisConfig, EVALUATION_LABELS, Evaluation } from './api';

/** Painel do agente de diagnóstico no detalhe da issue: resultado, histórico e avaliação humana. */
@Component({
  selector: 'app-diagnosis',
  standalone: true,
  imports: [DatePipe, DecimalPipe, PercentPipe, FormsModule, RouterLink],
  template: `
    <section class="panel diagnosis" aria-labelledby="diagnosis-title">
      <div class="panel-heading">
        <div>
          <p class="eyebrow">AGENTE DE DIAGNÓSTICO</p>
          <h2 id="diagnosis-title">Causa provável e recomendações</h2>
          @if (config(); as c) {
            <p class="muted">
              @if (c.enabled) {
                Modelo {{ c.model }} · prompt {{ c.promptVersion }} · {{ c.automatic ? 'diagnóstico automático ativo' : 'somente sob demanda' }}
              } @else {
                Agente não configurado. Defina OPENAI_API_KEY e OPENAI_MODEL no .env e reinicie a API.
              }
            </p>
          }
        </div>
        @if (config()?.enabled) {
          <button class="primary" [disabled]="busy() || requesting()" (click)="request()">
            {{ busy() ? 'Analisando…' : requesting() ? 'Solicitando…' : latest() ? 'Gerar novo diagnóstico' : 'Diagnosticar agora' }}
          </button>
        }
      </div>

      @if (error()) {
        <div class="notice error diagnosis-notice" role="alert">{{ error() }}</div>
      }

      @if (latest(); as d) {
        @switch (d.status) {
          @case ('completed') {
            <div class="diagnosis-result">
              <div class="diagnosis-tags">
                <span class="category">{{ label(d.category) }}</span>
                @if (d.isIncident === false) {
                  <span class="trigger">Erro esperado</span>
                }
                @if (d.confidence !== null) {
                  <span class="confidence">Confiança {{ d.confidence | percent: '1.0-0' }}</span>
                }
                <span class="trigger">{{ d.triggerType === 'automatic' ? 'Automático' : 'Sob demanda' }}</span>
              </div>
              <p class="hypothesis">{{ d.hypothesis }}</p>
              <dl>
                <div><dt>Serviço da causa raiz</dt><dd>{{ d.rootCauseService || 'Não identificado' }}</dd></div>
                <div><dt>Componente provável</dt><dd>{{ d.rootCauseComponent || 'Não identificado' }}</dd></div>
                <div><dt>Tempo do diagnóstico</dt><dd>{{ seconds(d.latencyMs) }}</dd></div>
              </dl>
              @if (d.evidence?.length) {
                <h3>Evidências</h3>
                <ul>@for (item of d.evidence; track $index) { <li>{{ item }}</li> }</ul>
              }
              @if (d.recommendations?.length) {
                <h3>Recomendações</h3>
                <ol>@for (item of d.recommendations; track $index) { <li>{{ item }}</li> }</ol>
              }
              @if (d.relatedIssueIds?.length) {
                <h3>Issues relacionadas</h3>
                <ul class="related">
                  @for (id of d.relatedIssueIds; track id) {
                    <li><a [routerLink]="['/issues', id]">{{ id }}</a></li>
                  }
                </ul>
              }
              <details class="trace">
                <summary>Consultas feitas pelo agente ({{ d.steps?.length || 0 }}) · {{ d.inputTokens | number }} tokens de entrada, {{ d.outputTokens | number }} de saída</summary>
                @if (d.steps?.length) {
                  <ol>
                    @for (s of d.steps; track s.step) {
                      <li><code>{{ s.tool }}</code> {{ json(s.arguments) }} → {{ s.error ? 'erro: ' + s.error : s.resultCount + ' resultado(s)' }}</li>
                    }
                  </ol>
                } @else {
                  <p>O agente concluiu sem consultas adicionais.</p>
                }
                <p>Solicitado em {{ d.requestedAt | date: 'dd/MM/yyyy HH:mm:ss' }} · concluído em {{ d.completedAt | date: 'dd/MM/yyyy HH:mm:ss' }} · modelo {{ d.model }}</p>
              </details>

              <div class="evaluation">
                <h3>Avaliação humana</h3>
                @if (d.evaluation) {
                  <p>
                    <span class="category" [class.negative]="d.evaluation === 'not_useful'">{{ evaluationLabel(d.evaluation) }}</span>
                    @if (d.evaluationNote) { · {{ d.evaluationNote }} }
                    <small>Avaliado{{ d.evaluatorName ? ' por ' + d.evaluatorName : '' }} em {{ d.evaluatedAt | date: 'dd/MM/yyyy HH:mm:ss' }}</small>
                  </p>
                } @else {
                  <p class="muted">As recomendações ajudam a resolver o problema?</p>
                  <textarea [(ngModel)]="note" maxlength="1000" rows="2" placeholder="Observação (opcional)" aria-label="Observação da avaliação"></textarea>
                  <div class="evaluation-actions">
                    @for (option of evaluationOptions; track option) {
                      <button class="secondary" [disabled]="saving()" (click)="evaluate(d, option)">{{ evaluationLabel(option) }}</button>
                    }
                  </div>
                }
              </div>
            </div>
          }
          @case ('failed') {
            <div class="notice error diagnosis-notice" role="alert">O diagnóstico falhou: {{ d.error }}</div>
          }
          @default {
            <div class="notice diagnosis-notice" role="status">
              {{ d.status === 'pending' ? 'Diagnóstico na fila…' : 'O agente está investigando os registros…' }}
            </div>
          }
        }
      } @else if (loaded() && config()?.enabled) {
        <div class="empty">Nenhum diagnóstico para esta issue.<small>Clique em “Diagnosticar agora” para acionar o agente.</small></div>
      }

      @if (history().length > 1) {
        <details class="history">
          <summary>Diagnósticos anteriores ({{ history().length - 1 }})</summary>
          <table>
            <thead><tr><th>Solicitado em</th><th>Origem</th><th>Situação</th><th>Categoria</th><th>Serviço</th><th>Avaliação</th></tr></thead>
            <tbody>
              @for (h of history().slice(1); track h.id) {
                <tr>
                  <td>{{ h.requestedAt | date: 'dd/MM/yy HH:mm:ss' }}</td>
                  <td>{{ h.triggerType === 'automatic' ? 'Automático' : 'Sob demanda' }}</td>
                  <td>{{ statusLabel(h.status) }}</td>
                  <td>{{ label(h.category) }}</td>
                  <td>{{ h.rootCauseService || '—' }}</td>
                  <td>{{ h.evaluation ? evaluationLabel(h.evaluation) : '—' }}</td>
                </tr>
              }
            </tbody>
          </table>
        </details>
      }
    </section>
  `,
})
export class DiagnosisComponent {
  readonly issueId = input.required<string>();

  private readonly api = inject(Api);
  private readonly destroy = inject(DestroyRef);
  private polling?: Subscription;

  readonly config = signal<DiagnosisConfig | null>(null);
  readonly history = signal<Diagnosis[]>([]);
  readonly loaded = signal(false);
  readonly requesting = signal(false);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  readonly latest = computed(() => this.history()[0] ?? null);
  readonly busy = computed(() => ['pending', 'running'].includes(this.latest()?.status ?? ''));
  readonly evaluationOptions: Evaluation[] = ['useful', 'partially_useful', 'not_useful'];
  note = '';

  constructor() {
    // Recarrega quando a issue muda e consulta a cada 3 s enquanto houver diagnóstico em andamento.
    effect(() => {
      const id = this.issueId();
      this.polling?.unsubscribe();
      this.loaded.set(false);
      this.history.set([]);
      this.polling = timer(0, 3000)
        .pipe(
          switchMap(index =>
            index > 0 && !this.busy()
              ? of(null)
              : forkJoin({ config: this.api.diagnosisConfig(), list: this.api.diagnoses(id) }).pipe(
                  catchError(() => {
                    this.error.set('Não foi possível carregar os diagnósticos.');
                    return of(null);
                  }),
                ),
          ),
          takeUntilDestroyed(this.destroy),
        )
        .subscribe(data => {
          if (!data) return;
          this.error.set(null);
          this.config.set(data.config);
          this.history.set(data.list);
          this.loaded.set(true);
        });
    });
  }

  request() {
    this.requesting.set(true);
    this.error.set(null);
    this.api.requestDiagnosis(this.issueId()).pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: diagnosis => {
        this.requesting.set(false);
        this.history.update(list => [diagnosis, ...list.filter(d => d.id !== diagnosis.id)]);
      },
      error: () => {
        this.requesting.set(false);
        this.error.set('Não foi possível solicitar o diagnóstico. Verifique a configuração do agente.');
      },
    });
  }

  evaluate(diagnosis: Diagnosis, evaluation: Evaluation) {
    this.saving.set(true);
    this.api.evaluate(diagnosis.id, evaluation, this.note).pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: updated => {
        this.saving.set(false);
        this.note = '';
        this.history.update(list => list.map(d => (d.id === updated.id ? updated : d)));
      },
      error: () => {
        this.saving.set(false);
        this.error.set('Não foi possível salvar a avaliação.');
      },
    });
  }

  label(category: string | null) {
    return category ? (CATEGORY_LABELS[category] ?? category) : 'Sem categoria';
  }

  statusLabel(status: Diagnosis['status']) {
    return { pending: 'Na fila', running: 'Em análise', completed: 'Concluído', failed: 'Falhou' }[status];
  }

  evaluationLabel(evaluation: Evaluation) {
    return EVALUATION_LABELS[evaluation];
  }

  seconds(ms: number | null) {
    return ms === null ? '—' : `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  }

  json(value: unknown) {
    return JSON.stringify(value);
  }
}
