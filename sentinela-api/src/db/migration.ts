import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Estrutura completa do Sentinela no PostgreSQL: aplicações, issues, eventos, diagnósticos do agente,
 * usuários e sessões. Tabelas sem aspas (minúsculas); colunas em camelCase entre aspas.
 * Datas em timestamptz (UTC); JSON em jsonb.
 */
export class PostgresSchema1810000000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
    CREATE TABLE applications (
      id uuid PRIMARY KEY,
      name varchar(120) NOT NULL,
      slug varchar(100) NOT NULL CONSTRAINT uq_applications_slug UNIQUE,
      "keyHash" char(64) NOT NULL CONSTRAINT uq_applications_key UNIQUE,
      "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
      "revokedAt" timestamptz(3) NULL
    );
    CREATE TABLE issues (
      id uuid PRIMARY KEY,
      "applicationId" uuid NOT NULL REFERENCES applications(id),
      environment varchar(60) COLLATE "C" NOT NULL,
      signature char(64) NOT NULL,
      "signatureVersion" int NOT NULL,
      type varchar(120) NOT NULL,
      origin varchar(500) NOT NULL,
      message text NOT NULL,
      "firstOccurredAt" timestamptz(3) NOT NULL,
      "lastOccurredAt" timestamptz(3) NOT NULL,
      status varchar(8) NOT NULL CONSTRAINT ck_issues_status CHECK (status IN ('open','resolved')),
      CONSTRAINT uq_issues_signature UNIQUE ("applicationId", environment, signature)
    );
    CREATE TABLE logevents (
      id uuid PRIMARY KEY,
      "applicationId" uuid NOT NULL REFERENCES applications(id),
      "issueId" uuid NOT NULL REFERENCES issues(id),
      environment varchar(60) COLLATE "C" NOT NULL,
      level varchar(10) NOT NULL CONSTRAINT ck_logevents_level CHECK (level IN ('error','fatal')),
      type varchar(120) NOT NULL,
      message text NOT NULL,
      "stackTrace" text NULL,
      "occurredAt" timestamptz(3) NOT NULL,
      "receivedAt" timestamptz(3) NOT NULL DEFAULT now(),
      endpoint varchar(1000) NULL,
      "httpMethod" varchar(10) NULL,
      "httpStatus" int NULL CONSTRAINT ck_logevents_http_status CHECK ("httpStatus" IS NULL OR "httpStatus" BETWEEN 100 AND 599),
      "correlationId" varchar(100) NULL,
      metadata jsonb NULL
    );
    CREATE INDEX ix_logevents_app_env_date ON logevents ("applicationId", environment, "occurredAt") INCLUDE ("issueId");
    CREATE INDEX ix_logevents_date ON logevents ("occurredAt") INCLUDE ("applicationId", environment, "issueId");
    CREATE INDEX ix_logevents_issue_date ON logevents ("issueId", "occurredAt" DESC, id);
    CREATE INDEX ix_logevents_correlation ON logevents ("correlationId") INCLUDE ("issueId", "occurredAt");
    CREATE INDEX ix_issues_app_first ON issues ("applicationId", environment, "firstOccurredAt");
    CREATE INDEX ix_issues_last ON issues ("lastOccurredAt" DESC);

    CREATE TABLE users (
      id uuid PRIMARY KEY,
      name varchar(120) NOT NULL,
      email varchar(254) NOT NULL CONSTRAINT uq_users_email UNIQUE,
      "passwordHash" varchar(200) NOT NULL,
      role varchar(10) NOT NULL CONSTRAINT ck_users_role CHECK (role IN ('admin','analyst')),
      active boolean NOT NULL DEFAULT true,
      "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
      "lastLoginAt" timestamptz(3) NULL
    );
    CREATE TABLE sessions (
      id char(64) PRIMARY KEY,
      "userId" uuid NOT NULL REFERENCES users(id),
      "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
      "expiresAt" timestamptz(3) NOT NULL
    );
    CREATE INDEX ix_sessions_user ON sessions ("userId");
    CREATE INDEX ix_sessions_expires ON sessions ("expiresAt");

    CREATE TABLE diagnoses (
      id uuid PRIMARY KEY,
      "issueId" uuid NOT NULL REFERENCES issues(id),
      "triggerType" varchar(10) NOT NULL CONSTRAINT ck_diagnoses_trigger CHECK ("triggerType" IN ('automatic','manual')),
      status varchar(10) NOT NULL CONSTRAINT ck_diagnoses_status CHECK (status IN ('pending','running','completed','failed')),
      model varchar(100) NULL,
      "promptVersion" varchar(20) NOT NULL,
      "promptHash" char(64) NOT NULL,
      "modelParameters" jsonb NULL,
      category varchar(40) NULL CONSTRAINT ck_diagnoses_category CHECK (category IS NULL OR category IN
        ('integracao_externa','banco_de_dados','autenticacao','indisponibilidade_recurso','excecao_aplicacao','concorrencia','configuracao','rede')),
      "rootCauseService" varchar(120) NULL,
      "rootCauseComponent" varchar(300) NULL,
      hypothesis text NULL,
      evidence jsonb NULL,
      recommendations jsonb NULL,
      "relatedIssueIds" jsonb NULL,
      confidence numeric(4,3) NULL CONSTRAINT ck_diagnoses_confidence CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
      steps jsonb NULL,
      "inputTokens" int NULL,
      "outputTokens" int NULL,
      "latencyMs" int NULL,
      "isIncident" boolean NULL,
      "requestedAt" timestamptz(3) NOT NULL DEFAULT now(),
      "startedAt" timestamptz(3) NULL,
      "completedAt" timestamptz(3) NULL,
      error varchar(500) NULL,
      evaluation varchar(20) NULL CONSTRAINT ck_diagnoses_evaluation CHECK (evaluation IS NULL OR evaluation IN ('useful','partially_useful','not_useful')),
      "evaluationNote" varchar(1000) NULL,
      "evaluatedAt" timestamptz(3) NULL,
      "evaluatedBy" uuid NULL REFERENCES users(id)
    );
    CREATE INDEX ix_diagnoses_issue_requested ON diagnoses ("issueId", "requestedAt" DESC) INCLUDE (status, category);
    CREATE INDEX ix_diagnoses_status ON diagnoses (status, "requestedAt");`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE diagnoses; DROP TABLE sessions; DROP TABLE users; DROP TABLE logevents; DROP TABLE issues; DROP TABLE applications;');
  }
}
