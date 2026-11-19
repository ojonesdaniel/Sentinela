import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
export interface Filters {period:string;applicationId:string;environment:string;}
export interface Growth {current:number;previous:number;percentage:number|null;increased:boolean;noPreviousOccurrences:boolean;}
export interface Issue {id:string;applicationId:string;applicationName:string;environment:string;type:string;message:string;origin:string;firstOccurredAt:string;lastOccurredAt:string;status:'open'|'resolved';count:number;growth:Growth;diagnosisStatus?:DiagnosisStatus|null;diagnosisCategory?:string|null;}
export interface Event {id:string;message:string;stackTrace:string|null;occurredAt:string;receivedAt:string;level:string;endpoint:string|null;httpMethod:string|null;httpStatus:number|null;correlationId:string|null;metadata:Record<string,unknown>|null;}
export interface Detail extends Issue {representativeEvent:Event|null;periodCount:number;}
export interface Page<T> {items:T[];total:number;page:number;pageSize:number;}
export interface Summary {occurrences:number;distinctIssues:number;newIssues:number;affectedApplications:number;growth:Growth;}
export interface Series {buckets:{at:string;count:number}[];}
@Injectable({providedIn:'root'}) export class Api {
  private http=inject(HttpClient);
  get<T>(path:string,values:Record<string,string|number>={}) {
    let params=new HttpParams();
    for(const [key,value] of Object.entries(values)) if(value!=='') params=params.set(key,value);
    return this.http.get<T>('/api'+path,{params});
  }
  status(id:string,status:'open'|'resolved') {return this.http.patch('/api/issues/'+id+'/status',{status});}
  diagnosisConfig() {return this.http.get<DiagnosisConfig>('/api/diagnosis/config');}
  diagnoses(issueId:string) {return this.http.get<Diagnosis[]>('/api/issues/'+issueId+'/diagnoses');}
  requestDiagnosis(issueId:string) {return this.http.post<Diagnosis>('/api/issues/'+issueId+'/diagnoses',{});}
  metrics(days:number) {return this.http.get<AgentMetrics>('/api/diagnosis/metrics',{params:{days}});}
  applications() {return this.http.get<Application[]>('/api/applications');}
  createApplication(name:string,slug:string) {return this.http.post<CreatedKey>('/api/applications',{name,slug});}
  rotateKey(id:string) {return this.http.post<CreatedKey>('/api/applications/'+id+'/key',{});}
  updateApplication(id:string,changes:{name?:string;active?:boolean}) {return this.http.patch<Application>('/api/applications/'+id,changes);}
  users() {return this.http.get<ManagedUser[]>('/api/users');}
  createUser(user:{name:string;email:string;password:string;role:Role}) {return this.http.post<ManagedUser>('/api/users',user);}
  updateUser(id:string,changes:{name?:string;role?:Role;active?:boolean}) {return this.http.patch<ManagedUser>('/api/users/'+id,changes);}
  resetPassword(id:string,password:string) {return this.http.post<void>('/api/users/'+id+'/password',{password});}
  changePassword(currentPassword:string,newPassword:string) {return this.http.post<void>('/api/auth/password',{currentPassword,newPassword});}
  evaluate(id:string,evaluation:Evaluation,note:string) {return this.http.patch<Diagnosis>('/api/diagnoses/'+id+'/evaluation',{evaluation,...(note.trim()?{note}:{})});}
}
export function readFilters(params:Record<string,string>):Filters {
  return {period:['24h','7d','30d'].includes(params['period'])?params['period']:'24h',applicationId:params['applicationId']||'',environment:params['environment']||''};
}
export function describeGrowth(g:Growth):string {
  if(g.noPreviousOccurrences) return g.current?'Sem ocorrências no período anterior':'Sem variação';
  return `${g.percentage!>0?'+':''}${g.percentage}% vs. período anterior`;
}

export type DiagnosisStatus='pending'|'running'|'completed'|'failed';
export type Evaluation='useful'|'partially_useful'|'not_useful';
export interface DiagnosisConfig {enabled:boolean;automatic:boolean;delayMs:number;model:string|null;promptVersion:string;}
export interface DiagnosisStep {step:number;tool:string;arguments:unknown;resultCount:number|null;error?:string;at:string;}
export interface Diagnosis {
  id:string;issueId:string;triggerType:'automatic'|'manual';status:DiagnosisStatus;model:string|null;promptVersion:string;
  category:string|null;rootCauseService:string|null;rootCauseComponent:string|null;hypothesis:string|null;
  evidence:string[]|null;recommendations:string[]|null;relatedIssueIds:string[]|null;confidence:number|null;
  steps:DiagnosisStep[]|null;inputTokens:number|null;outputTokens:number|null;latencyMs:number|null;
  requestedAt:string;startedAt:string|null;completedAt:string|null;error:string|null;
  evaluation:Evaluation|null;evaluationNote:string|null;evaluatedAt:string|null;evaluatorName?:string|null;isIncident?:boolean|null;
}
export const CATEGORY_LABELS:Record<string,string>={
  integracao_externa:'Integração externa',banco_de_dados:'Banco de dados',autenticacao:'Autenticação',
  indisponibilidade_recurso:'Recurso indisponível',excecao_aplicacao:'Exceção da aplicação',concorrencia:'Concorrência',
  configuracao:'Configuração',rede:'Rede',
};
export const EVALUATION_LABELS:Record<Evaluation,string>={useful:'Útil',partially_useful:'Parcialmente útil',not_useful:'Não útil'};
export function diagnosisLabel(status:DiagnosisStatus|null|undefined,category:string|null|undefined):string {
  if(status==='completed') return category?CATEGORY_LABELS[category]??category:'Sem categoria';
  if(status==='pending'||status==='running') return 'Em análise';
  if(status==='failed') return 'Falhou';
  return 'Não diagnosticada';
}

export type Role='admin'|'analyst';
export interface User {id:string;name:string;email:string;role:Role;}
export interface ManagedUser extends User {active:boolean;createdAt:string;lastLoginAt:string|null;}
export interface Application {id:string;name:string;slug:string;createdAt:string;revokedAt:string|null;events:number;lastEventAt:string|null;}
export interface CreatedKey {application:Application;key:string;}
export interface AgentMetrics {
  days:number;
  totals:{total:number;completed:number;failed:number;inProgress:number;automatic:number;manual:number;avgLatencyMs:number|null;inputTokens:number;outputTokens:number;avgConfidence:number|null;incidents:number;expectedErrors:number;};
  latency:{p50:number|null;p95:number|null};
  categories:{category:string|null;total:number}[];
  evaluations:{evaluation:Evaluation|null;total:number}[];
  daily:{day:string;total:number;completed:number;failed:number}[];
  recent:{id:string;issueId:string;issueType:string;applicationName:string;status:DiagnosisStatus;triggerType:'automatic'|'manual';category:string|null;rootCauseService:string|null;confidence:number|null;latencyMs:number|null;requestedAt:string;evaluation:Evaluation|null;error:string|null}[];
}
export const ROLE_LABELS:Record<Role,string>={admin:'Administrador',analyst:'Analista'};
