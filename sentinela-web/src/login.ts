import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthService, errorMessage } from './auth';
import { LogoComponent } from './logo';

/** Login e, no primeiro acesso, criação do administrador. */
@Component({
  selector: 'app-login',
  standalone: true,
  imports: [FormsModule, LogoComponent],
  template: `
    <section class="auth-card panel">
      <div class="auth-heading">
        <app-logo class="auth-logo" [size]="56" aria-hidden="true" />
        @if (auth.setupRequired()) {
          <h1>Criar administrador</h1>
          <p class="muted">Primeiro acesso: cadastre a conta que vai administrar o Sentinela.</p>
        } @else {
          <h1>Entrar</h1>
          <p class="muted">Acesse o painel de monitoramento.</p>
        }
      </div>
      <form (ngSubmit)="submit()" #form="ngForm" novalidate>
        @if (auth.setupRequired()) {
          <label>Nome<input name="name" [(ngModel)]="name" required minlength="2" maxlength="120" autocomplete="name"></label>
        }
        <label>E-mail<input name="email" type="email" [(ngModel)]="email" required maxlength="254" autocomplete="username"></label>
        <label>Senha<input name="password" type="password" [(ngModel)]="password" required maxlength="128"
          [attr.autocomplete]="auth.setupRequired() ? 'new-password' : 'current-password'"></label>
        @if (auth.setupRequired()) {
          <label>Confirmar senha<input name="confirm" type="password" [(ngModel)]="confirm" required maxlength="128" autocomplete="new-password"></label>
          <small>Mínimo de 10 caracteres, com letras e números.</small>
        }
        @if (error()) {
          <p class="form-error" role="alert">{{ error() }}</p>
        }
        <button class="primary" type="submit" [disabled]="busy()">
          {{ busy() ? 'Aguarde…' : auth.setupRequired() ? 'Criar e entrar' : 'Entrar' }}
        </button>
      </form>
    </section>
  `,
})
export class LoginComponent {
  readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  name = '';
  email = '';
  password = '';
  confirm = '';

  async submit() {
    this.error.set(null);
    if (!this.email.trim() || !this.password) return this.error.set('Preencha e-mail e senha.');
    if (this.auth.setupRequired()) {
      if (this.name.trim().length < 2) return this.error.set('Informe o nome.');
      if (this.password !== this.confirm) return this.error.set('As senhas não conferem.');
    }
    this.busy.set(true);
    try {
      if (this.auth.setupRequired()) await this.auth.setup(this.name, this.email, this.password);
      else await this.auth.login(this.email, this.password);
      const back = this.route.snapshot.queryParamMap.get('voltar');
      await this.router.navigateByUrl(back && back.startsWith('/') && !back.startsWith('//') ? back : '/');
    } catch (error) {
      const status = (error as { status?: number }).status;
      this.error.set(status === 401 ? 'E-mail ou senha inválidos.' : errorMessage(error, 'Não foi possível entrar. Tente novamente.'));
    } finally {
      this.busy.set(false);
      this.password = '';
      this.confirm = '';
    }
  }
}
