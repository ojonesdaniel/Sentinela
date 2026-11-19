import { DatePipe, DecimalPipe, PercentPipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Api, AgentMetrics, CATEGORY_LABELS, EVALUATION_LABELS, Evaluation, diagnosisLabel } from './api';

/** Painel do agente: volume, tempo, tokens, categorias atribuídas e avaliações humanas. */
@Component({
  selector: 'app-agent',
  standalone: true,
  imports: [FormsModule, DatePipe, DecimalPipe, PercentPipe, RouterLink],
  template: `
    <section class="page-heading">
      <div>
        <p class="eyebrow">AGENTE DE DIAGNÓSTICO</p>
        <h1>Desempenho do agente</h1>
        <p class="muted">Diagnósticos solicitados no período, automáticos e sob demanda.</p>
      </div>
      <label>Período
        <select aria-label="Período" [ngModel]="days()" (ngModelChange)="load(+$event)">
          <option [ngValue]="7">7 dias</option><option [ngValue]="30">30 dias</option><option [ngValue]="365">12 meses</option>
        </select>
      </label>
    </section>

    @if (error()) { <div class="notice error" role="alert">Não foi possível carregar os indicadores. <button (click)="load(days())">Tentar novamente</button></div> }
    @if (!data() && !error()) { <div class="notice" role="status">Carregando indicadores…</div> }

    @if (data(); as m) {
      <section class="metrics">
        <article>
          <span>Diagnósticos</span><strong>{{ m.totals.total | number }}</strong>
          <small>{{ m.totals.completed | number }} concluídos · {{ m.totals.failed | number }} com falha{{ m.totals.inProgress ? ' · ' + m.totals.inProgress + ' em andamento' : '' }}</small>
        </article>
        <article>
          <span>Tempo mediano</span><strong>{{ seconds(m.latency.p50) }}</strong>
          <small>Média {{ seconds(m.totals.avgLatencyMs) }} · p95 {{ seconds(m.latency.p95) }}</small>
        </article>
        <article>
          <span>Tokens consumidos</span><strong>{{ m.totals.inputTokens + m.totals.outputTokens | number }}</strong>
          <small>{{ m.totals.inputTokens | number }} de entrada · {{ m.totals.outputTokens | number }} de saída</small>
        </article>
        <article>
          <span>Avaliados como úteis</span><strong>{{ usefulShare() === null ? '—' : (usefulShare()! | percent: '1.0-0') }}</strong>
          <small>{{ evaluated() | number }} de {{ m.totals.completed | number }} diagnósticos avaliados</small>
        </article>
      </section>

      <section class="panel">
        <div class="panel-heading"><div><h2>Diagnósticos por dia</h2><p class="muted">Concluídos e com falha, pela data de solicitação</p></div></div>
        @if (!m.daily.length) {
          <div class="empty chart-empty">Nenhum diagnóstico no período.</div>
        } @else {
          <div class="day-bars" role="img" [attr.aria-label]="'Diagnósticos por dia em ' + m.daily.length + ' dias'">
            @for (d of m.daily; track d.day) {
              <div class="day-bar" [title]="dayTitle(d)">
                <div class="day-stack" [style.height.%]="100 * d.total / maxDaily()">
                  @if (d.failed) { <span class="seg failed" [style.flex-grow]="d.failed"></span> }
                  @if (d.total - d.failed) { <span class="seg" [style.flex-grow]="d.total - d.failed"></span> }
                </div>
                <small>{{ d.day.slice(8, 10) }}/{{ d.day.slice(5, 7) }}</small>
              </div>
            }
          </div>
          <p class="chart-legend"><span><i class="swatch"></i> Concluídos ou em andamento</span><span><i class="swatch failed"></i> Com falha</span></p>
        }
      </section>

      <div class="two-columns">
        <section class="panel">
          <div class="panel-heading"><div><h2>Categorias atribuídas</h2><p class="muted">Diagnósticos concluídos</p></div></div>
          <div class="bar-list">
            @for (c of m.categories; track c.category) {
              <div class="bar-row">
                <span>{{ category(c.category) }}</span>
                <div class="bar-track"><div class="bar-fill" [style.width.%]="100 * c.total / maxCategory()"></div></div>
                <strong>{{ c.total }}</strong>
              </div>
            } @empty { <p class="muted">Sem diagnósticos concluídos.</p> }
          </div>
        </section>
        <section class="panel">
          <div class="panel-heading"><div><h2>Avaliação humana</h2><p class="muted">As recomendações ajudaram?</p></div></div>
          <div class="bar-list">
            @for (e of evaluationRows(); track e.label) {
              <div class="bar-row">
                <span>{{ e.label }}</span>
                <div class="bar-track"><div class="bar-fill" [class.muted-fill]="e.key === null" [style.width.%]="m.totals.completed ? 100 * e.total / m.totals.completed : 0"></div></div>
                <strong>{{ e.total }}</strong>
              </div>
            }
          </div>
          <p class="form-hint">Incidentes: {{ m.totals.incidents }} · Erros esperados: {{ m.totals.expectedErrors }} (classificação do agente)</p>
        </section>
      </div>

      <section class="panel">
        <div class="panel-heading"><h2>Últimos diagnósticos</h2></div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Solicitado em</th><th>Issue</th><th>Origem</th><th>Resultado</th><th>Serviço apontado</th><th>Confiança</th><th>Tempo</th><th>Avaliação</th></tr></thead>
            <tbody>
              @for (r of m.recent; track r.id) {
                <tr>
                  <td>{{ r.requestedAt | date: 'dd/MM/yy HH:mm' }}</td>
                  <td><a class="issue-link" [routerLink]="['/issues', r.issueId]">{{ r.issueType }}</a><small>{{ r.applicationName }}</small></td>
                  <td>{{ r.triggerType === 'automatic' ? 'Automático' : 'Sob demanda' }}</td>
                  <td><span class="diagnosis-badge" [class.done]="r.status === 'completed'" [class.failed]="r.status === 'failed'">{{ label(r.status, r.category) }}</span></td>
                  <td>{{ r.rootCauseService || '—' }}</td>
                  <td>{{ r.confidence === null ? '—' : (r.confidence | percent: '1.0-0') }}</td>
                  <td>{{ seconds(r.latencyMs) }}</td>
                  <td>{{ r.evaluation ? evaluations[r.evaluation] : '—' }}</td>
                </tr>
              } @empty {
                <tr><td colspan="8" class="empty">Nenhum diagnóstico no período.</td></tr>
              }
            </tbody>
          </table>
        </div>
      </section>
    }
  `,
})
export class AgentComponent {
  private readonly api = inject(Api);
  readonly days = signal(30);
  readonly data = signal<AgentMetrics | null>(null);
  readonly error = signal(false);
  readonly evaluations = EVALUATION_LABELS;
  readonly label = diagnosisLabel;

  readonly maxDaily = computed(() => Math.max(1, ...(this.data()?.daily ?? []).map(d => d.total)));
  readonly maxCategory = computed(() => Math.max(1, ...(this.data()?.categories ?? []).map(c => c.total)));
  readonly evaluated = computed(() => (this.data()?.evaluations ?? []).filter(e => e.evaluation).reduce((sum, e) => sum + e.total, 0));
  readonly usefulShare = computed(() => {
    const useful = this.data()?.evaluations.find(e => e.evaluation === 'useful')?.total ?? 0;
    return this.evaluated() ? useful / this.evaluated() : null;
  });
  readonly evaluationRows = computed(() => {
    const rows = this.data()?.evaluations ?? [];
    const count = (key: Evaluation | null) => rows.find(r => r.evaluation === key)?.total ?? 0;
    return [
      { key: 'useful' as const, label: 'Útil', total: count('useful') },
      { key: 'partially_useful' as const, label: 'Parcialmente útil', total: count('partially_useful') },
      { key: 'not_useful' as const, label: 'Não útil', total: count('not_useful') },
      { key: null, label: 'Não avaliado', total: count(null) },
    ];
  });

  constructor() {
    this.load(30);
  }

  load(days: number) {
    this.days.set(days);
    this.error.set(false);
    this.data.set(null);
    this.api.metrics(days).subscribe({ next: data => this.data.set(data), error: () => this.error.set(true) });
  }

  category(value: string | null) {
    return value ? (CATEGORY_LABELS[value] ?? value) : 'Sem categoria';
  }

  seconds(ms: number | null) {
    return ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  }

  dayTitle(d: { day: string; total: number; completed: number; failed: number }) {
    return `${d.day.split('-').reverse().join('/')}: ${d.total} diagnóstico(s), ${d.completed} concluído(s), ${d.failed} com falha`;
  }
}
