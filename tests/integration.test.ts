import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
const database='Sentinela_test_'+randomBytes(6).toString('hex');
process.env.DB_NAME=database;
let db:any,master:any,app:any,testApp:any,store:any,llmServer:any;
const llmRequests:any[]=[];
/** Servidor no formato da API de chat da OpenAI: pede uma ferramenta e depois responde o diagnóstico. */
function startFakeLlm():Promise<string>{
  const http=require('node:http');
  llmServer=http.createServer((req:any,res:any)=>{let raw='';req.on('data',(c:string)=>raw+=c);req.on('end',()=>{
    const body=JSON.parse(raw);llmRequests.push(body);
    const context=String(body.messages[1]?.content??'');
    const reply=(message:any)=>{res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({id:'chatcmpl-test',object:'chat.completion',created:0,model:'mock-model-2026',
        choices:[{index:0,message:{role:'assistant',content:null,...message},finish_reason:'stop'}],usage:{prompt_tokens:50,completion_tokens:5,total_tokens:55}}));};
    if(context.includes('Diagnosis.failure')){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'bad',code:'bad_request'}}));return;}
    const toolMessages=body.messages.filter((m:any)=>m.role==='tool');
    const correlation=/"correlationId": "([^"]+)"/.exec(context)?.[1];
    if(!toolMessages.length&&correlation&&body.tool_choice==='auto')
      return reply({tool_calls:[{id:'call_1',type:'function',function:{name:'buscar_eventos_por_correlacao',arguments:JSON.stringify({correlationId:correlation})}}]});
    const related=[...new Set(toolMessages.flatMap((m:any)=>JSON.parse(m.content)).map((e:any)=>e.issueId).filter(Boolean))];
    reply({content:JSON.stringify({categoria:'integracao_externa',servico_causa_raiz:'other',componente_causa_raiz:'provedor externo',
      hipotese:'Timeout no serviço chamado propaga o erro.',evidencias:['mesmo correlation ID'],recomendacoes:['Verificar o provedor'],
      issues_relacionadas:related,confianca:0.7})});
  });});
  return new Promise(resolve=>llmServer.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${llmServer.address().port}/v1`)));
}
let baseUrl:string,testUrl:string;
const key=randomBytes(32).toString('hex');const applicationId=randomUUID();const otherId=randomUUID();
const anchor='2026-09-27T12:00:00.000Z';
const base={environment:'integration',level:'error',type:'TestError',message:'Pedido 123 falhou',occurredAt:'2026-09-27T11:00:00.000Z',origin:'Integration.run'};
let session='';
/** Requisição como administrador logado (cookie de sessão) e, para /events, com a chave da aplicação. */
async function request(path:string,method='GET',body?:unknown,auth:string|null=key,cookie:string|null=session){
  return fetch(baseUrl+path,{method,headers:{'Content-Type':'application/json',...(auth?{'X-Application-Key':auth}:{}),...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});
}
before(async()=>{
  const {createSource}=require('../sentinela-api/dist/db/source.js');
  const {hashKey}=require('../sentinela-api/dist/domain.js');
  master=await createSource('master').initialize();
  await master.query(`CREATE DATABASE [${database}]`);
  db=await createSource(database).initialize();
  assert.equal((await db.runMigrations()).length,3);assert.equal((await db.runMigrations()).length,0);
  for(const [id,slug,hash] of [[applicationId,'integration',hashKey(key)],[otherId,'other',hashKey('other'.repeat(16))]])
    await db.query('INSERT INTO Applications(id,name,slug,keyHash) VALUES(@0,@1,@1,@2)',[id,slug,hash]);
  // Valores fixos para o teste não depender do .env de quem roda (ex.: Groq com temperatura desligada e pausa de 60 s).
  Object.assign(process.env,{OPENAI_API_KEY:'test-key',OPENAI_MODEL:'mock-model',OPENAI_BASE_URL:await startFakeLlm(),DIAGNOSIS_AUTO:'true',DIAGNOSIS_DELAY_MS:'50',
    OPENAI_TEMPERATURE:'0',OPENAI_SEED:'42',OPENAI_MAX_RETRIES:'2',DIAGNOSIS_INTERVAL_MS:'0',DIAGNOSIS_MAX_STEPS:'6',DIAGNOSIS_TIMEOUT_MS:'60000'});
  app=await require('../sentinela-api/dist/main.js').bootstrap(0);baseUrl=await app.getUrl();
  const setup=await request('/auth/setup','POST',{name:'Admin Teste',email:'admin@teste.local',password:'integracao2026'},null,null);
  assert.equal(setup.status,201);session=setup.headers.get('set-cookie')!.split(';')[0];
  store=app.get(require('../sentinela-api/dist/store.js').Store);
},{timeout:60000});
after(async()=>{
  if(testApp) await testApp.close();
  if(app){const {DataSource}=require('typeorm');const source=app.get(DataSource);await app.close();if(source.isInitialized)await source.destroy();}
  if(llmServer)await new Promise(resolve=>llmServer.close(resolve));
  if(db?.isInitialized)await db.destroy();
  if(master?.isInitialized){
    // Only the disposable database generated in this process can be removed.
    if(/^Sentinela_test_[0-9a-f]{12}$/.test(database))await master.query(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}]`);
    await master.destroy();
  }
});
test('auth, validação, níveis e limite de payload pelo HTTP',async()=>{
  assert.equal((await request('/events','POST',base,null)).status,401);
  assert.equal((await request('/events','POST',base,'invalid'.repeat(8))).status,401);
  for(const patch of [{level:'info'},{occurredAt:'2026-09-27T12:00:00'},{password:'secret'},{httpStatus:999}])
    assert.equal((await request('/events','POST',{...base,...patch})).status,400);
  const huge=await request('/events','POST',{...base,message:'x'.repeat(270000)});assert.equal(huge.status,413);
  assert.equal((await request('/issues?period=wrong')).status,400);
  assert.equal((await request('/issues?pageSize=101')).status,400);
  const response=await request('/events','POST',{...base,level:'fatal'});assert.equal(response.status,201);
  const apps=await(await request('/applications')).json();assert.ok(apps.every((a:any)=>!('keyHash'in a)));
});
test('chave recebida nunca é persistida em texto livre e JSON inválido não é ecoado',async()=>{
  const response=await request('/events','POST',{...base,origin:'Secret.redaction',message:`Falha ${key}`,
    stackTrace:`Error: ${key}`,metadata:{scenario:key,headers:{authorization:key}}});
  assert.equal(response.status,201);
  const {issueId}=await response.json();
  const detail=await(await request(`/issues/${issueId}?asOf=${anchor}`)).text();
  assert.ok(!detail.includes(key));assert.ok(detail.includes('[REDACTED]'));
  const invalid=await fetch(baseUrl+'/events',{method:'POST',headers:{'Content-Type':'application/json','X-Application-Key':key},body:'{"password":"sensitive",'});
  assert.equal(invalid.status,400);assert.ok(!(await invalid.text()).includes('sensitive'));
});
test('ingestão concorrente cria uma issue, sanitiza e reabre sem perder ocorrências',async()=>{
  const concurrent={...base,origin:'Concurrent.first'};
  const responses=await Promise.all(Array.from({length:8},(_,i)=>request('/events','POST',{...concurrent,message:`Pedido ${i} falhou password=secret`,metadata:{scenario:'safe',token:'unsafe'}})));
  assert.ok(responses.every(r=>r.status===201));
  const ids=await Promise.all(responses.map(r=>r.json()));assert.equal(new Set(ids.map(r=>r.issueId)).size,1);
  const id=ids[0].issueId;
  assert.equal((await request(`/issues/${id}/status`,'PATCH',{status:'resolved'})).status,200);
  await request('/events','POST',concurrent);
  const detail=await(await request(`/issues/${id}?asOf=${anchor}`)).json();assert.equal(detail.status,'open');assert.equal(detail.periodCount,9);
  const events=await(await request(`/issues/${id}/events?asOf=${anchor}&pageSize=3`)).json();assert.equal(events.items.length,3);assert.equal(events.total,9);
  const persisted=await db.query('SELECT message,metadata FROM LogEvents WHERE issueId=@0',[id]);
  assert.ok(persisted.every((e:any)=>!e.message.includes('secret') && !e.metadata?.includes('unsafe')));
});
test('transação reverte criação da issue quando gravação do evento falha',async()=>{
  await assert.rejects(store.ingest(applicationId,{...base,origin:'Rollback.only',httpStatus:900}));
  const rows=await db.query("SELECT id FROM Issues WHERE origin='Rollback.only'");assert.equal(rows.length,0);
});
test('períodos, bordas semiabertas, aplicação/ambiente, novos grupos e série sem lacunas',async()=>{
  const environment='periods';
  for(const hours of [0,1,24,25,168,169,720,721]){
    const occurredAt=new Date(new Date(anchor).getTime()-hours*3600000).toISOString();
    await store.ingest(applicationId,{...base,environment,occurredAt,origin:`Period.${hours}`});
  }
  await store.ingest(otherId,{...base,environment,origin:'Other.application'});
  for(const [period,count,buckets] of [['24h',2,24],['7d',4,7],['30d',6,30]] as const){
    const query=`period=${period}&environment=${environment}&applicationId=${applicationId}&asOf=${anchor}`;
    const summary=await(await request('/dashboard/summary?'+query)).json();
    assert.equal(summary.occurrences,count);assert.equal(summary.distinctIssues,count);assert.equal(summary.newIssues,count);assert.equal(summary.affectedApplications,1);
    const series=await(await request('/dashboard/timeseries?'+query)).json();assert.equal(series.buckets.length,buckets);assert.equal(series.buckets.reduce((a:number,b:any)=>a+b.count,0),count);
    const list=await(await request('/issues?'+query+'&pageSize=1&sort=lastOccurredAt')).json();assert.equal(list.total,count);assert.equal(list.items.length,1);
    const envs=await(await request('/environments?'+query)).json();assert.deepEqual(envs,['periods']);
  }
  const summary=await(await request(`/dashboard/summary?environment=${environment}&applicationId=${applicationId}&asOf=${anchor}`)).json();
  assert.equal(summary.growth.previous,1);assert.equal(summary.growth.percentage,100);
});
test('separa grupos por ambiente, aplicação e tipo; datas antigas atualizam primeira ocorrência',async()=>{
  const first=await store.ingest(applicationId,{...base,environment:'separation'});
  for(const [id,patch] of [[otherId,{}],[applicationId,{environment:'different'}],[applicationId,{type:'OtherType'}]]){
    const result=await store.ingest(id,{...base,environment:'separation',...patch});assert.notEqual(result.issueId,first.issueId);
  }
  await store.ingest(applicationId,{...base,environment:'separation',occurredAt:'2026-08-01T00:00:00Z'});
  const d=await(await request(`/issues/${first.issueId}?asOf=${anchor}`)).json();assert.equal(d.firstOccurredAt,'2026-08-01T00:00:00.000Z');
  const s=await(await request(`/dashboard/summary?environment=separation&applicationId=${applicationId}&asOf=${anchor}`)).json();assert.equal(s.newIssues,1);
});
test('preserva milissegundos e inclui o último milissegundo no último bucket',async()=>{
  const asOf='2026-09-27T12:00:00.456Z';
  const start=new Date(new Date(asOf).getTime()-24*3600000);
  for(const occurredAt of [new Date(start.getTime()-1).toISOString(),start.toISOString(),'2026-09-27T12:00:00.455Z',asOf])
    await store.ingest(applicationId,{...base,environment:'milliseconds',occurredAt});
  const query=`environment=milliseconds&asOf=${asOf}`;
  const summary=await(await request('/dashboard/summary?'+query)).json();assert.equal(summary.occurrences,2);
  const series=await(await request('/dashboard/timeseries?'+query)).json();
  assert.equal(series.buckets[0].count,1);assert.equal(series.buckets[23].count,1);
  assert.equal(series.buckets.reduce((sum:number,b:any)=>sum+b.count,0),2);
});
test('API monitorada preserva todos os cenários quando Sentinela está indisponível',async()=>{
  process.env.SENTINELA_URL='http://127.0.0.1:1';process.env.SENTINELA_INGESTION_KEY=key;
  testApp=await require('../sentinela-test-api/dist/main.js').bootstrap(0);testUrl=await testApp.getUrl();
  for(const [scenario,status] of [['unexpected',500],['validation',400],['integration',502],['database',503]]){
    const response=await fetch(`${testUrl}/scenarios/${scenario}`,{headers:{'X-Correlation-ID':'integration-correlation'}});
    assert.equal(response.status,status);assert.equal(response.headers.get('X-Correlation-ID'),'integration-correlation');
    const body=await response.json();assert.equal(body.correlationId,'integration-correlation');
  }
  await new Promise(resolve=>setTimeout(resolve,150));assert.equal((await fetch(testUrl+'/health')).status,200);
});
test('agente diagnostica automaticamente e sob demanda, segue o correlation ID e registra avaliação',async()=>{
  const diagnoses=app.get(require('../sentinela-api/dist/diagnosis/service.js').DiagnosisService);
  const shared={...base,environment:'diagnosis',correlationId:'diag-corr-1'};
  const checkout=await(await request('/events','POST',{...shared,type:'UpstreamServiceError',origin:'Diagnosis.checkout'})).json();
  const payment=await(await request('/events','POST',{...shared,type:'TimeoutError',origin:'Diagnosis.payment'},'other'.repeat(16))).json();
  const config=await(await request('/diagnosis/config')).json();
  assert.equal(config.enabled,true);assert.equal(config.automatic,true);assert.equal(config.model,'mock-model');assert.equal(config.promptVersion,'v2');
  await new Promise(resolve=>setTimeout(resolve,200));await diagnoses.idle();
  const automatic=await(await request(`/issues/${checkout.issueId}/diagnoses`)).json();
  assert.equal(automatic.length,1);assert.equal(automatic[0].triggerType,'automatic');assert.equal(automatic[0].status,'completed');

  const requested=await request(`/issues/${checkout.issueId}/diagnoses`,'POST');assert.equal(requested.status,202);
  const pending=await requested.json();assert.equal(pending.triggerType,'manual');assert.ok(['pending','running'].includes(pending.status));
  await diagnoses.idle();
  const [latest]=await(await request(`/issues/${checkout.issueId}/diagnoses`)).json();
  assert.equal(latest.id,pending.id);assert.equal(latest.status,'completed');assert.equal(latest.category,'integracao_externa');
  assert.equal(latest.model,'mock-model-2026');assert.equal(latest.confidence,0.7);assert.equal(latest.promptVersion,'v2');
  assert.deepEqual(latest.relatedIssueIds,[payment.issueId]);
  assert.equal(latest.steps[0].tool,'buscar_eventos_por_correlacao');assert.equal(latest.steps[0].resultCount,2);
  assert.ok(latest.inputTokens>=100&&latest.latencyMs>=0&&latest.startedAt&&latest.completedAt);
  assert.deepEqual(latest.recommendations,['Verificar o provedor']);
  assert.ok(llmRequests.every(r=>r.model==='mock-model'&&r.temperature===0&&r.seed===42));

  const repository=app.get(require('../sentinela-api/dist/diagnosis/repository.js').DiagnosisRepository);
  const window=await repository.windowContext('diagnosis',new Date('2026-09-27T10:00:00Z'),new Date('2026-09-27T12:00:00Z'));
  assert.ok(window.issues.some((i:any)=>i.id===checkout.issueId)&&window.issues.some((i:any)=>i.id===payment.issueId));
  assert.ok(window.sampleEvents.length>=2&&window.sampleEvents[0].stackTrace!==undefined);
  const list=await(await request(`/issues?environment=diagnosis&asOf=${anchor}`)).json();
  const item=list.items.find((i:any)=>i.id===checkout.issueId);assert.equal(item.diagnosisStatus,'completed');assert.equal(item.diagnosisCategory,'integracao_externa');

  const evaluated=await request(`/diagnoses/${latest.id}/evaluation`,'PATCH',{evaluation:'useful',note:'Apontou o serviço correto'});
  assert.equal(evaluated.status,200);const saved=await evaluated.json();assert.equal(saved.evaluation,'useful');assert.ok(saved.evaluatedAt);assert.equal(saved.evaluatorName,'Admin Teste');
  assert.equal((await request(`/diagnoses/${latest.id}/evaluation`,'PATCH',{evaluation:'great'})).status,400);
  assert.equal((await request(`/diagnoses/${randomUUID()}/evaluation`,'PATCH',{evaluation:'useful'})).status,404);
  assert.equal((await request(`/issues/${randomUUID()}/diagnoses`,'POST')).status,404);

  const failing=await(await request('/events','POST',{...base,environment:'diagnosis',origin:'Diagnosis.failure'})).json();
  await new Promise(resolve=>setTimeout(resolve,200));await diagnoses.idle();
  const [failed]=await(await request(`/issues/${failing.issueId}/diagnoses`)).json();
  assert.equal(failed.status,'failed');assert.equal(failed.error,'API do modelo respondeu HTTP 400 (bad_request)');
  assert.equal((await request(`/diagnoses/${failed.id}/evaluation`,'PATCH',{evaluation:'useful'})).status,404);
});
test('login, sessão, perfis e limite de tentativas',async()=>{
  for(const path of ['/issues','/dashboard/summary','/applications','/diagnosis/metrics','/users'])
    assert.equal((await request(path,'GET',undefined,null,null)).status,401);
  assert.equal((await request('/health','GET',undefined,null,null)).status,200);
  const status=await(await request('/auth/status','GET',undefined,null,null)).json();assert.deepEqual(status,{setupRequired:false,user:null});
  assert.equal((await request('/auth/setup','POST',{name:'Outro',email:'outro@teste.local',password:'integracao2026'},null,null)).status,409);
  const me=await(await request('/auth/me')).json();assert.equal(me.role,'admin');assert.ok(!('passwordHash' in me));
  assert.equal((await request('/users','POST',{name:'Fraca',email:'fraca@teste.local',password:'curta',role:'analyst'})).status,400);
  const created=await request('/users','POST',{name:'Analista',email:'Analista@Teste.local',password:'analista2026',role:'analyst'});assert.equal(created.status,201);
  const analyst=await created.json();assert.equal(analyst.email,'analista@teste.local');
  assert.equal((await request('/users','POST',{name:'Dup',email:'analista@teste.local',password:'analista2026',role:'analyst'})).status,409);
  const login=await request('/auth/login','POST',{email:'analista@teste.local',password:'analista2026'},null,null);assert.equal(login.status,200);
  const cookieHeader=login.headers.get('set-cookie')!;assert.match(cookieHeader,/HttpOnly/i);assert.match(cookieHeader,/SameSite=Strict/i);
  const analystCookie=cookieHeader.split(';')[0];
  assert.equal((await request('/issues','GET',undefined,null,analystCookie)).status,200);
  assert.equal((await request('/users','GET',undefined,null,analystCookie)).status,403);
  assert.equal((await request('/applications','POST',{name:'X',slug:'x-app'},null,analystCookie)).status,403);
  const self=await request(`/users/${me.id}`,'PATCH',{role:'analyst'});assert.equal(self.status,400);
  const users=await(await request('/users')).json();assert.ok(users.every((u:any)=>!('passwordHash' in u)));
  assert.equal((await request(`/users/${analyst.id}`,'PATCH',{active:false})).status,200);
  assert.equal((await request('/issues','GET',undefined,null,analystCookie)).status,401);
  assert.equal((await request('/auth/login','POST',{email:'analista@teste.local',password:'analista2026'},null,null)).status,401);
  for(let i=0;i<4;i++)assert.equal((await request('/auth/login','POST',{email:'ninguem@teste.local',password:'errada12345'},null,null)).status,401);
  assert.equal((await request('/auth/login','POST',{email:'ninguem@teste.local',password:'errada12345'},null,null)).status,401);
  assert.equal((await request('/auth/login','POST',{email:'ninguem@teste.local',password:'errada12345'},null,null)).status,429);
  const persisted=await db.query('SELECT passwordHash FROM Users');assert.ok(persisted.every((u:any)=>u.passwordHash.startsWith('scrypt$')));
  const second=await request('/auth/login','POST',{email:'admin@teste.local',password:'integracao2026'},null,null);
  const secondCookie=second.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await request('/auth/logout','POST',undefined,null,secondCookie)).status,204);
  assert.equal((await request('/auth/me','GET',undefined,null,secondCookie)).status,401);
  assert.equal((await request('/auth/me')).status,200);
});
test('cadastro de aplicações: chave exibida uma vez, troca e revogação',async()=>{
  const created=await request('/applications','POST',{name:'API de pedidos',slug:'api-pedidos'});assert.equal(created.status,201);
  const {application,key:appKey}=await created.json();assert.ok(appKey.length>=40);assert.ok(!('keyHash' in application));
  assert.equal((await request('/applications','POST',{name:'Repetida',slug:'api-pedidos'})).status,409);
  assert.equal((await request('/applications','POST',{name:'Inválida',slug:'Com Espaço'})).status,400);
  const event={...base,environment:'apps',origin:'Apps.create'};
  assert.equal((await request('/events','POST',event,appKey,null)).status,201);
  const listed=(await(await request('/applications')).json()).find((a:any)=>a.id===application.id);
  assert.equal(listed.events,1);assert.equal(listed.revokedAt,null);
  const rotated=await(await request(`/applications/${application.id}/key`,'POST')).json();assert.notEqual(rotated.key,appKey);
  assert.equal((await request('/events','POST',event,appKey,null)).status,401);
  assert.equal((await request('/events','POST',event,rotated.key,null)).status,201);
  const revoked=await(await request(`/applications/${application.id}`,'PATCH',{active:false})).json();assert.ok(revoked.revokedAt);
  assert.equal((await request('/events','POST',event,rotated.key,null)).status,401);
  await request(`/applications/${application.id}`,'PATCH',{active:true});
  assert.equal((await request('/events','POST',event,rotated.key,null)).status,201);
});
test('métricas do agente e autor da avaliação',async()=>{
  const metrics=await(await request('/diagnosis/metrics?days=30')).json();
  assert.ok(metrics.totals.total>=3&&metrics.totals.completed>=2&&metrics.totals.failed>=1);
  assert.ok(metrics.evaluations.some((e:any)=>e.evaluation==='useful'));
  assert.ok(metrics.categories.some((c:any)=>c.category==='integracao_externa'));
  assert.ok(Array.isArray(metrics.daily)&&metrics.daily.length>=1&&Array.isArray(metrics.recent));
  assert.equal((await request('/diagnosis/metrics?days=0')).status,400);
  const [evaluated]=await db.query("SELECT d.evaluatedBy,u.name FROM Diagnoses d JOIN Users u ON u.id=d.evaluatedBy WHERE d.evaluation='useful'");
  assert.equal(evaluated.name,'Admin Teste');
});
