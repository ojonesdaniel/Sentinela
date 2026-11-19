import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Diagnósticos produzidos pelo agente LLM e a avaliação humana de cada um.
 * Também indexa o correlation ID, usado pelo agente para seguir uma requisição entre serviços.
 */
export class DiagnosesSchema1790000000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE Diagnoses (
      id uniqueidentifier NOT NULL CONSTRAINT PK_Diagnoses PRIMARY KEY,
      issueId uniqueidentifier NOT NULL CONSTRAINT FK_Diagnoses_issue REFERENCES Issues(id),
      triggerType varchar(10) NOT NULL CONSTRAINT CK_Diagnoses_trigger CHECK (triggerType IN ('automatic','manual')),
      status varchar(10) NOT NULL CONSTRAINT CK_Diagnoses_status CHECK (status IN ('pending','running','completed','failed')),
      model nvarchar(100) NULL,
      promptVersion varchar(20) NOT NULL,
      promptHash char(64) NOT NULL,
      modelParameters nvarchar(max) NULL CONSTRAINT CK_Diagnoses_parameters CHECK (modelParameters IS NULL OR ISJSON(modelParameters)=1),
      category varchar(40) NULL CONSTRAINT CK_Diagnoses_category CHECK (category IS NULL OR category IN
        ('integracao_externa','banco_de_dados','autenticacao','indisponibilidade_recurso','excecao_aplicacao','concorrencia','configuracao','rede')),
      rootCauseService nvarchar(120) NULL,
      rootCauseComponent nvarchar(300) NULL,
      hypothesis nvarchar(max) NULL,
      evidence nvarchar(max) NULL CONSTRAINT CK_Diagnoses_evidence CHECK (evidence IS NULL OR ISJSON(evidence)=1),
      recommendations nvarchar(max) NULL CONSTRAINT CK_Diagnoses_recommendations CHECK (recommendations IS NULL OR ISJSON(recommendations)=1),
      relatedIssueIds nvarchar(max) NULL CONSTRAINT CK_Diagnoses_related CHECK (relatedIssueIds IS NULL OR ISJSON(relatedIssueIds)=1),
      confidence decimal(4,3) NULL CONSTRAINT CK_Diagnoses_confidence CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
      steps nvarchar(max) NULL CONSTRAINT CK_Diagnoses_steps CHECK (steps IS NULL OR ISJSON(steps)=1),
      inputTokens int NULL,
      outputTokens int NULL,
      latencyMs int NULL,
      requestedAt datetime2(3) NOT NULL CONSTRAINT DF_Diagnoses_requested DEFAULT SYSUTCDATETIME(),
      startedAt datetime2(3) NULL,
      completedAt datetime2(3) NULL,
      error nvarchar(500) NULL,
      evaluation varchar(20) NULL CONSTRAINT CK_Diagnoses_evaluation CHECK (evaluation IS NULL OR evaluation IN ('useful','partially_useful','not_useful')),
      evaluationNote nvarchar(1000) NULL,
      evaluatedAt datetime2(3) NULL
    );
    CREATE INDEX IX_Diagnoses_issue_requested ON Diagnoses(issueId, requestedAt DESC) INCLUDE(status, category);
    CREATE INDEX IX_Diagnoses_status ON Diagnoses(status, requestedAt);
    CREATE INDEX IX_LogEvents_correlation ON LogEvents(correlationId) INCLUDE(issueId, occurredAt);`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IX_LogEvents_correlation ON LogEvents; DROP TABLE Diagnoses;');
  }
}
