import { Inject, Injectable, NotFoundException, OnApplicationShutdown, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { EventDto, FilterDto, PageDto } from './contracts';
import { cleanEvent, fingerprint, growth, hashKey, windowFor } from './domain';
import { compactParams, pgCode, rowsOf } from './db/pg';
type Row = Record<string, any>;
@Injectable()
export class Store implements OnApplicationShutdown {
  constructor(@Inject(DataSource) private readonly db: DataSource) {}
  /**
   * Consulta de leitura com nova tentativa em caso de deadlock (código 40P01). Sob carga de ingestão concorrente,
   * o PostgreSQL pode escolher uma leitura do painel como vítima de um deadlock.
   */
  private async read(sql: string, params: unknown[] = []): Promise<any[]> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.db.query(...compactParams(sql, params)); }
      catch (error: any) {
        if (pgCode(error) !== '40P01' || attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  }
  async onApplicationShutdown() { if (this.db.isInitialized) await this.db.destroy(); }
  async authenticate(key: string | undefined): Promise<string> {
    if (!key || key.length < 32 || key.length > 256) throw new UnauthorizedException();
    const rows = await this.read('SELECT id FROM Applications WHERE "keyHash"=$1 AND "revokedAt" IS NULL', [hashKey(key)]);
    if (!rows.length) throw new UnauthorizedException();
    return rows[0].id;
  }
  async ingest(applicationId: string, input: EventDto, key?: string) {
    const e = cleanEvent(input,[key,process.env.DB_PASSWORD,process.env.POSTGRES_PASSWORD,process.env.SENTINELA_INGESTION_KEY,process.env.OPENAI_API_KEY].filter((v): v is string=>Boolean(v)));
    const { signature, origin } = fingerprint(applicationId, e);
    for (let attempt=0; attempt<3; attempt++) {
      try {
        return await this.db.transaction(async manager => {
          // Trava a issue (se existir) até o fim da transação; se não existir, cria sem duplicar mesmo sob concorrência.
          const find = () => manager.query(`SELECT id,status FROM Issues
            WHERE "applicationId"=$1 AND environment=$2 AND signature=$3 FOR UPDATE`, [applicationId,e.environment,signature]);
          const occurredAt = new Date(e.occurredAt);
          let rows: Row[] = await find();
          let created = false;
          if (!rows.length) {
            const inserted: Row[] = await manager.query(`INSERT INTO Issues
              (id,"applicationId",environment,signature,"signatureVersion",type,origin,message,"firstOccurredAt","lastOccurredAt",status)
              VALUES($1,$2,$3,$4,1,$5,$6,$7,$8,$8,'open')
              ON CONFLICT ("applicationId",environment,signature) DO NOTHING RETURNING id`,
              [randomUUID(),applicationId,e.environment,signature,e.type,origin,e.message,occurredAt]);
            created = inserted.length > 0;
            rows = created ? inserted : await find();
          }
          const issueId: string = rows[0].id;
          if (!created) await manager.query(`UPDATE Issues SET status='open',
            "firstOccurredAt"=LEAST("firstOccurredAt",$2::timestamptz),
            "lastOccurredAt"=GREATEST("lastOccurredAt",$2::timestamptz) WHERE id=$1`, [issueId,occurredAt]);
          const eventId = randomUUID();
          await manager.query(`INSERT INTO LogEvents
            (id,"applicationId","issueId",environment,level,type,message,"stackTrace","occurredAt",endpoint,"httpMethod","httpStatus","correlationId",metadata)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [eventId,applicationId,issueId,e.environment,e.level,e.type,e.message,e.stackTrace ?? null,occurredAt,
              e.endpoint ?? null,e.httpMethod ?? null,e.httpStatus ?? null,e.correlationId ?? null,e.metadata ? JSON.stringify(e.metadata) : null]);
          return { eventId, issueId, created, reopened: !created && rows[0]?.status === 'resolved' };
        });
      } catch (error: any) {
        // Deadlock (40P01) ou conflito de serialização (40001): tenta de novo.
        if (!['40P01','40001'].includes(pgCode(error) ?? '') || attempt===2) throw error;
        await new Promise(resolve => setTimeout(resolve, 20*(attempt+1)));
      }
    }
    throw new Error('Ingestão indisponível');
  }
  private scope(filter: FilterDto, alias='e') {
    const window = windowFor(filter);
    const params: unknown[] = [window.start,window.end,window.previous];
    let where = '1=1';
    if (filter.applicationId) { where += ` AND ${alias}."applicationId"=$${params.length+1}`; params.push(filter.applicationId); }
    if (filter.environment) { where += ` AND ${alias}.environment=$${params.length+1}`; params.push(filter.environment); }
    return { ...window, params, where };
  }
  async applications() { return this.read('SELECT id,name,slug FROM Applications ORDER BY name,id'); }
  async environments(f: FilterDto) {
    const s=this.scope(f);
    return (await this.read(`SELECT DISTINCT e.environment FROM LogEvents e WHERE ${s.where}
      AND e."occurredAt">=$1 AND e."occurredAt"<$2 ORDER BY e.environment`,s.params)).map((r: Row)=>r.environment);
  }
  async summary(f: FilterDto) {
    const s=this.scope(f);
    const [r] = await this.read(`SELECT COUNT(*) occurrences,COUNT(DISTINCT e."issueId") "distinctIssues",
      COUNT(DISTINCT CASE WHEN i."firstOccurredAt">=$1 AND i."firstOccurredAt"<$2 THEN i.id END) "newIssues",
      COUNT(DISTINCT e."applicationId") "affectedApplications"
      FROM LogEvents e JOIN Issues i ON i.id=e."issueId" WHERE ${s.where} AND e."occurredAt">=$1 AND e."occurredAt"<$2`,s.params);
    const [p] = await this.read(`SELECT COUNT(*) count FROM LogEvents e WHERE ${s.where} AND e."occurredAt">=$3 AND e."occurredAt"<$1`,s.params);
    return { ...r, growth:growth(r.occurrences,p.count), start:s.start, end:s.end };
  }
  async timeseries(f: FilterDto) {
    const s=this.scope(f);
    const minutes=f.period==='24h'?60:1440;
    const bucket=`FLOOR(EXTRACT(EPOCH FROM (e."occurredAt"-$1::timestamptz))*1000/${minutes*60000})::int`;
    const rows: Row[] = await this.read(`SELECT ${bucket} bucket,COUNT(*) count
      FROM LogEvents e WHERE ${s.where} AND e."occurredAt">=$1 AND e."occurredAt"<$2
      GROUP BY 1`,s.params);
    const counts = new Map(rows.map(r=>[r.bucket,r.count]));
    return { start:s.start,end:s.end,buckets:Array.from({length:s.duration/(minutes*60000)},(_,index)=>({
      at:new Date(s.start.getTime()+index*minutes*60000),count:counts.get(index)||0,
    })) };
  }
  async issues(f: PageDto) {
    const s=this.scope(f);
    const cte=`WITH counts AS (SELECT e."issueId",
      SUM(CASE WHEN e."occurredAt">=$1 THEN 1 ELSE 0 END) count,
      SUM(CASE WHEN e."occurredAt"<$1 THEN 1 ELSE 0 END) "previousCount",
      MAX(CASE WHEN e."occurredAt">=$1 THEN e."occurredAt" END) "periodLastOccurredAt"
      FROM LogEvents e WHERE ${s.where} AND e."occurredAt">=$3 AND e."occurredAt"<$2 GROUP BY e."issueId")
      `;
    const [total] = await this.read(cte+'SELECT COUNT(*) total FROM counts WHERE count>0',s.params);
    const offsetIndex=s.params.length;
    const items: Row[] = await this.read(cte+`SELECT i.*,a.name "applicationName",c.count,c."previousCount",c."periodLastOccurredAt",
      d.status "diagnosisStatus",d.category "diagnosisCategory"
      FROM counts c JOIN Issues i ON i.id=c."issueId" JOIN Applications a ON a.id=i."applicationId"
      LEFT JOIN LATERAL (SELECT x.status,x.category FROM Diagnoses x WHERE x."issueId"=i.id ORDER BY x."requestedAt" DESC,x.id LIMIT 1) d ON true
      WHERE c.count>0
      ORDER BY ${f.sort==='count'?'c.count':'c."periodLastOccurredAt"'} ${f.order==='asc'?'ASC':'DESC'},i.id
      OFFSET $${offsetIndex+1} ROWS FETCH NEXT $${offsetIndex+2} ROWS ONLY`,[...s.params,(f.page-1)*f.pageSize,f.pageSize]);
    return { items:items.map(r=>({...r,growth:growth(r.count,r.previousCount)})), total:total.total,page:f.page,pageSize:f.pageSize };
  }
  async detail(id: string, f: FilterDto) {
    const s=this.scope(f,'i');
    const rows=await this.read(`SELECT i.*,a.name "applicationName" FROM Issues i JOIN Applications a ON a.id=i."applicationId"
      WHERE i.id=$${s.params.length+1} AND ${s.where}`,[...s.params,id]);
    if (!rows.length) throw new NotFoundException();
    const events=await this.events(id,Object.assign(new PageDto(),f,{page:1,pageSize:1}),false);
    return { ...rows[0], representativeEvent:events.items[0] || null, periodCount:events.total };
  }
  async events(id: string,f: PageDto,check=true) {
    const s=this.scope(f);
    if (check) {
      const found=await this.read('SELECT id FROM Issues WHERE id=$1',[id]);
      if (!found.length) throw new NotFoundException();
    }
    const index=s.params.length;
    const where=`${s.where} AND e."issueId"=$${index+1} AND e."occurredAt">=$1 AND e."occurredAt"<$2`;
    const params=[...s.params,id];
    const [total]=await this.read(`SELECT COUNT(*) total FROM LogEvents e WHERE ${where}`,params);
    const items: Row[]=await this.read(`SELECT e.* FROM LogEvents e WHERE ${where} ORDER BY e."occurredAt" DESC,e.id
      OFFSET $${index+2} ROWS FETCH NEXT $${index+3} ROWS ONLY`,[...params,(f.page-1)*f.pageSize,f.pageSize]);
    return { items:items.map(r=>({...r,metadata:typeof r.metadata==='string'?JSON.parse(r.metadata):r.metadata??null})),total:total.total,page:f.page,pageSize:f.pageSize };
  }
  async status(id: string,status: string) {
    const rows=rowsOf(await this.db.query('UPDATE Issues SET status=$2 WHERE id=$1 RETURNING id,status',[id,status]));
    if (!rows.length) throw new NotFoundException();
    return rows[0];
  }
}
