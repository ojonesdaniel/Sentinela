import { registerLocaleData } from '@angular/common';
import localePt from '@angular/common/locales/pt';
import { LOCALE_ID } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { AccountComponent, ApplicationsComponent, UsersComponent } from './admin';
import { AgentComponent } from './agent';
import { adminGuard, authGuard, guestGuard, sessionInterceptor } from './auth';
import { LoginComponent } from './login';
import { AppComponent } from './shell';
import { DashboardComponent, DetailComponent } from './ui';

registerLocaleData(localePt);

bootstrapApplication(AppComponent, {
  providers: [
    { provide: LOCALE_ID, useValue: 'pt-BR' },
    provideHttpClient(withInterceptors([sessionInterceptor])),
    provideRouter([
      { path: 'login', component: LoginComponent, canActivate: [guestGuard], title: 'Entrar · Sentinela' },
      { path: '', component: DashboardComponent, canActivate: [authGuard], title: 'Sentinela · Monitoramento de erros' },
      { path: 'issues/:id', component: DetailComponent, canActivate: [authGuard], title: 'Issue · Sentinela' },
      { path: 'agente', component: AgentComponent, canActivate: [authGuard], title: 'Agente · Sentinela' },
      { path: 'aplicacoes', component: ApplicationsComponent, canActivate: [authGuard, adminGuard], title: 'Aplicações · Sentinela' },
      { path: 'usuarios', component: UsersComponent, canActivate: [authGuard, adminGuard], title: 'Usuários · Sentinela' },
      { path: 'conta', component: AccountComponent, canActivate: [authGuard], title: 'Minha conta · Sentinela' },
      { path: '**', redirectTo: '' },
    ]),
  ],
}).catch(() => console.error('Falha ao iniciar interface'));
