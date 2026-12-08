import 'reflect-metadata';
import './config';
import { ArgumentsHost, BadRequestException, Body, CanActivate, Catch, Controller, ExecutionContext, ExceptionFilter, Get, HttpException, Inject, Injectable, Module, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { json, Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { createSource } from './db/source';
import { EventDto, FilterDto, PageDto, StatusDto } from './contracts';
import { Store } from './store';
import { DiagnosisController } from './diagnosis/controller';
import { DiagnosisRepository } from './diagnosis/repository';
import { DiagnosisService, LLM_CLIENT, llmClientFromEnv } from './diagnosis/service';
import { AuthService, Public, SessionGuard } from './auth/auth';
import { AuthController, UsersController } from './auth/controller';
import { ApplicationsController, ApplicationsService } from './applications';
type AuthRequest = Request & { applicationId: string };
@Injectable()
class ApplicationGuard implements CanActivate {
  constructor(@Inject(Store) private readonly store: Store) {}
  async canActivate(context: ExecutionContext) {
    const req=context.switchToHttp().getRequest<AuthRequest>();
    req.applicationId=await this.store.authenticate(req.get('X-Application-Key'));
    return true;
  }
}
@Catch()
class SafeErrors implements ExceptionFilter {
  catch(error: any, host: ArgumentsHost) {
    const status=error instanceof HttpException?error.getStatus():error?.type==='entity.too.large'?413:error?.type==='entity.parse.failed'?400:500;
    const messages: Record<number,string>={400:'Requisição inválida',401:'Não autenticado',403:'Acesso não permitido',404:'Não encontrado',409:'Conflito com dados existentes',413:'Payload excede 256 KB',429:'Muitas requisições',500:'Serviço temporariamente indisponível',503:'Agente de diagnóstico não configurado'};
    // Só mensagens marcadas com exposed() chegam ao cliente; o resto usa o texto genérico do status.
    const body=error instanceof HttpException?error.getResponse() as any:null;
    const message=body?.expose&&typeof body.message==='string'?body.message:messages[status]||'Não foi possível concluir a requisição';
    if (status===500) {
      // Registra a causa no terminal da API (só tipo, código e primeira linha; sem parâmetros nem stack).
      const code=error?.driverError?.number ?? error?.driverError?.originalError?.info?.number;
      const detail=String(error?.message ?? error ?? '').split('\n')[0].slice(0,300);
      console.error(`Erro inesperado: ${error?.name ?? 'Error'}${code?` (SQL ${code})`:''}: ${detail}`);
    }
    host.switchToHttp().getResponse<Response>().status(status).json({statusCode:status,message});
  }
}
@Controller()
class ApiController {
  constructor(@Inject(Store) private readonly store: Store,@Inject(DiagnosisService) private readonly diagnoses: DiagnosisService) {}
  @Public() @Get('health') async health() { await this.store.applications(); return {status:'ok'}; }
  /** Verificação leve, sem consultar o banco: usada pelo Render para não manter o Azure SQL acordado. */
  @Public() @Get('health/live') live() { return {status:'ok'}; }
  @Public() @Post('events') @UseGuards(ApplicationGuard)
  async ingest(@Req() req: AuthRequest,@Body() event: EventDto) {
    const { eventId, issueId, created, reopened } = await this.store.ingest(req.applicationId,event,req.get('X-Application-Key'));
    if (created || reopened) this.diagnoses.scheduleAutomatic(issueId);
    return { eventId, issueId };
  }
  @Get('environments') environments(@Query() f: FilterDto) { return this.store.environments(f); }
  @Get('dashboard/summary') summary(@Query() f: FilterDto) { return this.store.summary(f); }
  @Get('dashboard/timeseries') series(@Query() f: FilterDto) { return this.store.timeseries(f); }
  @Get('issues') issues(@Query() f: PageDto) { return this.store.issues(f); }
  @Get('issues/:id') detail(@Param('id',ParseUUIDPipe) id: string,@Query() f: FilterDto) { return this.store.detail(id,f); }
  @Get('issues/:id/events') events(@Param('id',ParseUUIDPipe) id: string,@Query() f: PageDto) { return this.store.events(id,f); }
  @Patch('issues/:id/status') status(@Param('id',ParseUUIDPipe) id: string,@Body() body: StatusDto) { return this.store.status(id,body.status); }
}
@Module({controllers:[ApiController,DiagnosisController,AuthController,UsersController,ApplicationsController],
  providers:[Store,ApplicationGuard,DiagnosisRepository,DiagnosisService,AuthService,ApplicationsService,{provide:APP_GUARD,useClass:SessionGuard},
  {provide:LLM_CLIENT,useFactory:llmClientFromEnv},{provide:DataSource,useFactory:async()=>createSource().initialize()}]})
class ApiModule {}
/** Valor de 'trust proxy' do Express: número de saltos, true/false ou uma lista de sub-redes (padrão: loopback). */
function trustProxy(value=process.env.TRUST_PROXY) {
  if (!value) return 'loopback';
  if (value==='true') return true;
  if (value==='false') return false;
  return /^\d+$/.test(value)?Number(value):value;
}
export async function bootstrap(port=Number(process.env.PORT||process.env.SENTINELA_API_PORT||3000),host=process.env.HOST||'127.0.0.1') {
  const app=await NestFactory.create(ApiModule,{bodyParser:false,logger:['error','warn'],abortOnError:false});
  app.use(json({limit:'256kb'}));
  // Respostas da API dependem da sessão: nenhum proxy ou CDN (ex.: Vercel) deve guardá-las em cache.
  app.use((_req:unknown,res:Response,next:()=>void)=>{res.setHeader('Cache-Control','no-store');next();});
  app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true,
    exceptionFactory:()=>new BadRequestException(),validationError:{target:false,value:false}}));
  app.useGlobalFilters(new SafeErrors());
  // Necessário para req.ip refletir o cliente atrás de um proxy (Angular em desenvolvimento; Vercel/Render em produção).
  app.getHttpAdapter().getInstance().set('trust proxy',trustProxy());
  app.enableShutdownHooks();
  await app.listen(port,host);
  console.log(`Sentinela API em http://${host}:${port}`);
  return app;
}
if (require.main===module) bootstrap().catch(()=>{console.error('Não foi possível iniciar a API. Verifique o banco e as migrations.');process.exitCode=1;});
