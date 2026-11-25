import { Component, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ROLE_LABELS } from './api';
import { AuthService } from './auth';
import { LogoComponent } from './logo';
import { ThemeToggleComponent } from './theme';

/** Estrutura da aplicação: topo com navegação, tema e usuário; conteúdo; rodapé. */
@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, ThemeToggleComponent, LogoComponent],
  template: `
    <header class="topbar">
      <a routerLink="/" class="brand" aria-label="Sentinela, ir para a visão geral"><app-logo [size]="32" aria-hidden="true" /> sentinela</a>
      @if (auth.user(); as user) {
        <nav class="main-nav" aria-label="Navegação principal">
          <a routerLink="/" routerLinkActive="active" [routerLinkActiveOptions]="{ exact: true }">Visão geral</a>
          <a routerLink="/agente" routerLinkActive="active">Agente</a>
          @if (auth.isAdmin()) {
            <a routerLink="/aplicacoes" routerLinkActive="active">Aplicações</a>
            <a routerLink="/usuarios" routerLinkActive="active">Usuários</a>
          }
        </nav>
      } @else {
        <span class="topbar-note">MONITORAMENTO DE ERROS</span>
      }
      <div class="topbar-actions">
        <app-theme-toggle />
        @if (auth.user(); as user) {
          <div class="user-menu">
            <button type="button" class="user-button" (click)="menuOpen.set(!menuOpen())" [attr.aria-expanded]="menuOpen()" aria-haspopup="true">
              <span class="avatar" aria-hidden="true">{{ initials(user.name) }}</span>
              <span class="user-name">{{ user.name }}</span>
            </button>
            @if (menuOpen()) {
              <div class="menu" role="menu">
                <p class="menu-header"><strong>{{ user.name }}</strong><small>{{ user.email }} · {{ roles[user.role] }}</small></p>
                <a routerLink="/conta" role="menuitem" (click)="menuOpen.set(false)">Alterar senha</a>
                <button type="button" role="menuitem" (click)="logout()">Sair</button>
              </div>
            }
          </div>
        }
      </div>
    </header>
    <main><router-outlet /></main>
    <footer>Sentinela · Diagnósticos claros. Respostas rápidas.<span>Horários exibidos no seu fuso local</span></footer>
  `,
  host: { '(document:keydown.escape)': 'menuOpen.set(false)' },
})
export class AppComponent {
  readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  readonly menuOpen = signal(false);
  readonly roles = ROLE_LABELS;

  constructor() {
    void this.auth.ensureLoaded();
  }

  initials(name: string) {
    return name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]!.toUpperCase()).join('');
  }

  async logout() {
    this.menuOpen.set(false);
    await this.auth.logout();
    await this.router.navigate(['/login']);
  }
}
