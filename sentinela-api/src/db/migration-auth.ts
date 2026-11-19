import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Usuários e sessões do dashboard, autoria da avaliação humana, revogação de aplicações
 * e o campo "incidente" devolvido pelo agente (prompt v2).
 */
export class AuthSchema1800000000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE Users (
      id uniqueidentifier NOT NULL CONSTRAINT PK_Users PRIMARY KEY,
      name nvarchar(120) NOT NULL,
      email nvarchar(254) NOT NULL CONSTRAINT UQ_Users_email UNIQUE,
      passwordHash varchar(200) NOT NULL,
      role varchar(10) NOT NULL CONSTRAINT CK_Users_role CHECK (role IN ('admin','analyst')),
      active bit NOT NULL CONSTRAINT DF_Users_active DEFAULT 1,
      createdAt datetime2(3) NOT NULL CONSTRAINT DF_Users_created DEFAULT SYSUTCDATETIME(),
      lastLoginAt datetime2(3) NULL
    );
    CREATE TABLE Sessions (
      id char(64) NOT NULL CONSTRAINT PK_Sessions PRIMARY KEY,
      userId uniqueidentifier NOT NULL CONSTRAINT FK_Sessions_user REFERENCES Users(id),
      createdAt datetime2(3) NOT NULL CONSTRAINT DF_Sessions_created DEFAULT SYSUTCDATETIME(),
      expiresAt datetime2(3) NOT NULL
    );
    CREATE INDEX IX_Sessions_user ON Sessions(userId);
    CREATE INDEX IX_Sessions_expires ON Sessions(expiresAt);
    ALTER TABLE Diagnoses ADD
      evaluatedBy uniqueidentifier NULL CONSTRAINT FK_Diagnoses_evaluator REFERENCES Users(id),
      isIncident bit NULL;
    ALTER TABLE Applications ADD revokedAt datetime2(3) NULL;`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE Applications DROP COLUMN revokedAt;
      ALTER TABLE Diagnoses DROP CONSTRAINT FK_Diagnoses_evaluator;
      ALTER TABLE Diagnoses DROP COLUMN evaluatedBy, isIncident;
      DROP TABLE Sessions;
      DROP TABLE Users;`);
  }
}
