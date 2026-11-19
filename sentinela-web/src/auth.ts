import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { catchError, firstValueFrom, throwError } from 'rxjs';
import { User } from './api';

interface Status { setupRequired: boolean; user: User | null; }

/** Sessão do usuário no frontend. O token fica num cookie HttpOnly; aqui só guardamos quem está logado. */
@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  readonly user = signal<User | null>(null);
  readonly setupRequired = signal(false);
  readonly isAdmin = computed(() => this.user()?.role === 'admin');
  private loaded: Promise<void> | null = null;

  /** Carrega o estado uma vez; os guards aguardam esta promessa. */
  ensureLoaded(): Promise<void> {
    this.loaded ??= this.refresh();
    return this.loaded;
  }

  async refresh() {
    try {
      const status = await firstValueFrom(this.http.get<Status>('/api/auth/status'));
      this.user.set(status.user);
      this.setupRequired.set(status.setupRequired);
    } catch {
      this.user.set(null);
    }
  }

  async login(email: string, password: string) {
    this.user.set(await firstValueFrom(this.http.post<User>('/api/auth/login', { email, password })));
    this.setupRequired.set(false);
  }

  async setup(name: string, email: string, password: string) {
    this.user.set(await firstValueFrom(this.http.post<User>('/api/auth/setup', { name, email, password })));
    this.setupRequired.set(false);
  }

  async logout() {
    try {
      await firstValueFrom(this.http.post('/api/auth/logout', {}));
    } finally {
      this.user.set(null);
    }
  }

  /** Chamado quando a API responde 401: a sessão expirou ou foi encerrada. */
  expired() {
    this.user.set(null);
  }
}

// inject() só funciona antes do primeiro await; por isso o Router é obtido no início.
export const authGuard: CanActivateFn = async (_route, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureLoaded();
  return auth.user() ? true : router.createUrlTree(['/login'], { queryParams: { voltar: state.url } });
};

export const adminGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureLoaded();
  return auth.isAdmin() ? true : router.createUrlTree(['/']);
};

export const guestGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureLoaded();
  return auth.user() ? router.createUrlTree(['/']) : true;
};

/** Em qualquer 401 fora das rotas de autenticação, volta para o login preservando a página atual. */
export const sessionInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  return next(req).pipe(
    catchError((error: HttpErrorResponse) => {
      if (error.status === 401 && !req.url.startsWith('/api/auth/')) {
        auth.expired();
        if (!router.url.startsWith('/login')) void router.navigate(['/login'], { queryParams: { voltar: router.url } });
      }
      return throwError(() => error);
    }),
  );
};

/** Mensagem amigável a partir do erro da API (a API só expõe mensagens seguras). */
export function errorMessage(error: unknown, fallback: string): string {
  const message = (error as HttpErrorResponse)?.error?.message;
  const status = (error as HttpErrorResponse)?.status;
  if (status === 0) return 'Não foi possível conectar à API. Verifique se ela está rodando.';
  return typeof message === 'string' && message && !['Requisição inválida', 'Não autenticado'].includes(message) ? message : fallback;
}
