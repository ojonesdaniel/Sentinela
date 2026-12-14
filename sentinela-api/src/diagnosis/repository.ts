import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { rowsOf } from '../db/pg';
import { DiagnosisResult } from './prompt';

type Row = Record<string, any>;

const MESSAGE_LIMIT = 500;
const STACK_LIMIT = 3000;

const cut = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : value ?? null);
const json = (value: unknown) => (value === undefined || value === null ? null : JSON.stringify(value));
const parse = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value ?? null);

export type Trigger = 'automatic' | 'manual';
export type Evaluation = 'useful' | 'partially_useful' | 'not_useful';

/** Uso de tokens e tempo de uma execução do agente. */
export interface RunMetrics {
  model: string | null;
  steps: unknown[];
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

/** Consultas usadas pelo agente e pelo ciclo de vida dos diagnósticos. */
@Injectable()
export class DiagnosisRepository {
  constructor(@Inject(DataSource) private readonly db: DataSource) {}

  // ---------------------------------------------------------------- dados para o agente

  async issueContext(issueId: string) {
    const [issue] = await this.db.query(
      `SELECT i.id, a.name "applicationName", a.slug application, i.environment, i.type, i.origin, i.message, i.status,
              i."firstOccurredAt", i."lastOccurredAt",
              (SELECT COUNT(*) FROM LogEvents e WHERE e."issueId" = i.id) "totalEvents"
         FROM Issues i JOIN Applications a ON a.id = i."applicationId"
        WHERE i.id = $1`,
      [issueId],
    );
    if (!issue) return null;
    const events: Row[] = await this.db.query(
      `SELECT e."occurredAt", e.level, e.message, e."stackTrace", e.endpoint, e."httpMethod", e."httpStatus",
              e."correlationId", e.metadata
         FROM LogEvents e
        WHERE e."issueId" = $1
        ORDER BY e."occurredAt" DESC, e.id
        LIMIT 10`,
      [issueId],
    );
    return {
      issue: { ...issue, message: cut(issue.message, MESSAGE_LIMIT) },
      recentEvents: events.map((e, index) => ({
        ...e,
        message: cut(e.message, MESSAGE_LIMIT),
        stackTrace: index === 0 ? cut(e.stackTrace, STACK_LIMIT) : undefined,
        metadata: parse(e.metadata),
      })),
    };
  }

  async eventsByCorrelation(correlationId: string) {
    const rows: Row[] = await this.db.query(
      `SELECT e."occurredAt", a.slug application, e."issueId", e.type, i.origin, e.message, e.endpoint,
              e."httpMethod", e."httpStatus"
         FROM LogEvents e
         JOIN Issues i ON i.id = e."issueId"
         JOIN Applications a ON a.id = e."applicationId"
        WHERE e."correlationId" = $1
        ORDER BY e."occurredAt", e.id
        LIMIT 30`,
      [correlationId],
    );
    return rows.map(r => ({ ...r, message: cut(r.message, MESSAGE_LIMIT) }));
  }

  async issuesInWindow(environment: string, start: Date, end: Date) {
    const rows: Row[] = await this.db.query(
      `WITH w AS (
         SELECT e."issueId", COUNT(*) "occurrencesInWindow", MIN(e."occurredAt") "firstInWindow", MAX(e."occurredAt") "lastInWindow"
           FROM LogEvents e
          WHERE e.environment = $1 AND e."occurredAt" >= $2 AND e."occurredAt" < $3
          GROUP BY e."issueId")
       SELECT i.id, a.slug application, i.type, i.origin, LEFT(i.message, ${MESSAGE_LIMIT}) message, i.status,
              w."occurrencesInWindow", w."firstInWindow", w."lastInWindow"
         FROM w
         JOIN Issues i ON i.id = w."issueId"
         JOIN Applications a ON a.id = i."applicationId"
        ORDER BY w."firstInWindow", i.id
        LIMIT 25`,
      [environment, start, end],
    );
    return rows;
  }

  async issueDetail(issueId: string) {
    const [issue] = await this.db.query(
      `SELECT i.id, a.slug application, i.environment, i.type, i.origin, LEFT(i.message, ${MESSAGE_LIMIT}) message,
              i.status, i."firstOccurredAt", i."lastOccurredAt"
         FROM Issues i JOIN Applications a ON a.id = i."applicationId"
        WHERE i.id = $1`,
      [issueId],
    );
    if (!issue) return null;
    const [latest] = await this.db.query(
      `SELECT e."occurredAt", e.message, e."stackTrace", e.endpoint, e."httpMethod", e."httpStatus", e."correlationId"
         FROM LogEvents e WHERE e."issueId" = $1 ORDER BY e."occurredAt" DESC, e.id LIMIT 1`,
      [issueId],
    );
    return {
      ...issue,
      latestEvent: latest
        ? { ...latest, message: cut(latest.message, MESSAGE_LIMIT), stackTrace: cut(latest.stackTrace, STACK_LIMIT) }
        : null,
    };
  }

  /** Contexto de uma janela de tempo: issues com ocorrências e até dois eventos de exemplo por issue. */
  async windowContext(environment: string, start: Date, end: Date) {
    const issues = (await this.issuesInWindow(environment, start, end)).slice(0, 15);
    const sampleEvents: Row[] = [];
    for (const issue of issues) {
      const rows: Row[] = await this.db.query(
        `SELECT e."issueId", e."occurredAt", e.message, e."stackTrace", e.endpoint, e."httpMethod", e."httpStatus", e."correlationId", e.metadata
           FROM LogEvents e
          WHERE e."issueId" = $1 AND e.environment = $2 AND e."occurredAt" >= $3 AND e."occurredAt" < $4
          ORDER BY e."occurredAt", e.id
          LIMIT 2`,
        [issue.id, environment, start, end],
      );
      rows.forEach((e, index) =>
        sampleEvents.push({
          ...e,
          message: cut(e.message, MESSAGE_LIMIT),
          stackTrace: index === 0 ? cut(e.stackTrace, 1500) : undefined,
          metadata: parse(e.metadata),
        }),
      );
    }
    return { issues, sampleEvents };
  }

  // ---------------------------------------------------------------- ciclo de vida

  async issueExists(issueId: string): Promise<boolean> {
    return (await this.db.query('SELECT 1 found FROM Issues WHERE id = $1', [issueId])).length > 0;
  }

  async findActive(issueId: string) {
    const [row] = await this.db.query(
      `SELECT * FROM Diagnoses WHERE "issueId" = $1 AND status IN ('pending','running') ORDER BY "requestedAt" DESC, id LIMIT 1`,
      [issueId],
    );
    return row ? this.map(row) : null;
  }

  async insertPending(id: string, issueId: string, trigger: Trigger, promptVersion: string, promptHash: string) {
    const [row] = await this.db.query(
      `INSERT INTO Diagnoses (id, "issueId", "triggerType", status, "promptVersion", "promptHash")
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING *`,
      [id, issueId, trigger, promptVersion, promptHash],
    );
    return this.map(row);
  }

  /** Marca como em execução apenas se ainda estiver pendente; devolve false se outro processo já assumiu. */
  async markRunning(id: string, model: string, parameters: unknown): Promise<boolean> {
    const rows = rowsOf(await this.db.query(
      `UPDATE Diagnoses SET status = 'running', model = $2, "modelParameters" = $3, "startedAt" = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING id`,
      [id, model, json(parameters)],
    ));
    return rows.length > 0;
  }

  async complete(id: string, result: DiagnosisResult, metrics: RunMetrics) {
    await this.db.query(
      `UPDATE Diagnoses SET status = 'completed', "completedAt" = now(),
              model = COALESCE($2, model), category = $3, "rootCauseService" = $4, "rootCauseComponent" = $5,
              hypothesis = $6, evidence = $7, recommendations = $8, "relatedIssueIds" = $9, confidence = $10,
              steps = $11, "inputTokens" = $12, "outputTokens" = $13, "latencyMs" = $14, "isIncident" = $15, error = NULL
        WHERE id = $1`,
      [
        id, metrics.model, result.category, result.rootCauseService, result.rootCauseComponent, result.hypothesis,
        json(result.evidence), json(result.recommendations), json(result.relatedIssueIds), result.confidence,
        json(metrics.steps), metrics.inputTokens, metrics.outputTokens, Math.round(metrics.latencyMs),
        result.isIncident ?? null,
      ],
    );
  }

  async fail(id: string, error: string, metrics?: Partial<RunMetrics>) {
    await this.db.query(
      `UPDATE Diagnoses SET status = 'failed', "completedAt" = now(), error = $2,
              model = COALESCE($3, model), steps = $4, "inputTokens" = $5, "outputTokens" = $6, "latencyMs" = $7
        WHERE id = $1`,
      [
        id, error.slice(0, 500), metrics?.model ?? null, json(metrics?.steps), metrics?.inputTokens ?? null,
        metrics?.outputTokens ?? null, metrics?.latencyMs === undefined ? null : Math.round(metrics.latencyMs),
      ],
    );
  }

  async list(issueId: string) {
    const rows: Row[] = await this.db.query(
      `SELECT d.*, u.name "evaluatorName"
         FROM Diagnoses d LEFT JOIN Users u ON u.id = d."evaluatedBy"
        WHERE d."issueId" = $1 ORDER BY d."requestedAt" DESC, d.id LIMIT 20`,
      [issueId],
    );
    return rows.map(row => this.map(row));
  }

  async evaluate(id: string, evaluation: Evaluation, note: string | undefined, userId: string | null) {
    const updated = rowsOf(await this.db.query(
      `UPDATE Diagnoses SET evaluation = $2, "evaluationNote" = $3, "evaluatedAt" = now(), "evaluatedBy" = $4
        WHERE id = $1 AND status = 'completed'
        RETURNING id`,
      [id, evaluation, note?.trim() ? note.trim().slice(0, 1000) : null, userId],
    ));
    if (!updated.length) return null;
    const [row] = await this.db.query(
      'SELECT d.*, u.name "evaluatorName" FROM Diagnoses d LEFT JOIN Users u ON u.id = d."evaluatedBy" WHERE d.id = $1',
      [id],
    );
    return this.map(row);
  }

  /** Indicadores do agente nos últimos `days` dias (pela data de solicitação). */
  async metrics(days: number) {
    const since = new Date(Date.now() - days * 86_400_000);
    const [totals] = await this.db.query(
      `SELECT COUNT(*) total,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) completed,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) failed,
              SUM(CASE WHEN status IN ('pending','running') THEN 1 ELSE 0 END) "inProgress",
              SUM(CASE WHEN "triggerType" = 'automatic' THEN 1 ELSE 0 END) automatic,
              SUM(CASE WHEN "triggerType" = 'manual' THEN 1 ELSE 0 END) manual,
              AVG(CASE WHEN status = 'completed' THEN CAST("latencyMs" AS float) END) "avgLatencyMs",
              SUM(COALESCE("inputTokens", 0)::bigint) "inputTokens",
              SUM(COALESCE("outputTokens", 0)::bigint) "outputTokens",
              AVG(CASE WHEN status = 'completed' THEN CAST(confidence AS float) END) "avgConfidence",
              SUM(CASE WHEN "isIncident" THEN 1 ELSE 0 END) incidents,
              SUM(CASE WHEN NOT "isIncident" THEN 1 ELSE 0 END) "expectedErrors"
         FROM Diagnoses WHERE "requestedAt" >= $1`,
      [since],
    );
    const [percentiles] = await this.db.query(
      `SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY "latencyMs") p50,
              PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY "latencyMs") p95
         FROM Diagnoses WHERE status = 'completed' AND "latencyMs" IS NOT NULL AND "requestedAt" >= $1`,
      [since],
    );
    const categories = await this.db.query(
      `SELECT category, COUNT(*) total FROM Diagnoses
        WHERE status = 'completed' AND "requestedAt" >= $1 GROUP BY category ORDER BY COUNT(*) DESC, category`,
      [since],
    );
    const evaluations = await this.db.query(
      `SELECT evaluation, COUNT(*) total FROM Diagnoses
        WHERE status = 'completed' AND "requestedAt" >= $1 GROUP BY evaluation`,
      [since],
    );
    const daily = await this.db.query(
      `SELECT ("requestedAt" AT TIME ZONE 'UTC')::date AS day, COUNT(*) total,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) completed,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) failed
         FROM Diagnoses WHERE "requestedAt" >= $1 GROUP BY 1 ORDER BY 1`,
      [since],
    );
    const recent = await this.db.query(
      `SELECT d.id, d."issueId", i.type "issueType", a.name "applicationName", d.status, d."triggerType", d.category,
              d."rootCauseService", d.confidence, d."latencyMs", d."requestedAt", d.evaluation, d.error
         FROM Diagnoses d JOIN Issues i ON i.id = d."issueId" JOIN Applications a ON a.id = i."applicationId"
        WHERE d."requestedAt" >= $1 ORDER BY d."requestedAt" DESC, d.id LIMIT 10`,
      [since],
    );
    return {
      days,
      totals: { ...totals, avgLatencyMs: totals.avgLatencyMs === null ? null : Math.round(totals.avgLatencyMs),
        inputTokens: Number(totals.inputTokens ?? 0), outputTokens: Number(totals.outputTokens ?? 0) },
      latency: { p50: percentiles?.p50 ?? null, p95: percentiles?.p95 ?? null },
      categories,
      evaluations,
      daily: daily.map((d: Row) => ({ ...d, day: d.day instanceof Date ? d.day.toISOString().slice(0, 10) : String(d.day).slice(0, 10) })),
      recent: recent.map((r: Row) => ({ ...r, confidence: r.confidence === null ? null : Number(r.confidence) })),
    };
  }

  /** Após reinício: execuções interrompidas falham e as pendentes voltam para a fila. */
  async recover(): Promise<string[]> {
    await this.db.query(
      `UPDATE Diagnoses SET status = 'failed', "completedAt" = now(), error = 'Execução interrompida pelo reinício da API'
        WHERE status = 'running'`,
    );
    const rows: Row[] = await this.db.query(`SELECT id FROM Diagnoses WHERE status = 'pending' ORDER BY "requestedAt", id`);
    return rows.map(r => r.id);
  }

  async issueIdOf(id: string): Promise<string | null> {
    const [row] = await this.db.query('SELECT "issueId" FROM Diagnoses WHERE id = $1', [id]);
    return row?.issueId ?? null;
  }

  private map(row: Row): Row {
    return {
      ...row,
      confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
      modelParameters: parse(row.modelParameters),
      evidence: parse(row.evidence),
      recommendations: parse(row.recommendations),
      relatedIssueIds: parse(row.relatedIssueIds),
      steps: parse(row.steps),
    };
  }
}
