import { DatePipe, DecimalPipe } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, Application, CreatedKey, ManagedUser, ROLE_LABELS, Role } from './api';
import { AuthService, errorMessage } from './auth';

/** Cadastro de aplicações monitoradas e de suas chaves de ingestão (somente administradores). */
@Component({
  selector: 'app-applications',
  standalone: true,
  imports: [FormsModule, DatePipe, DecimalPipe],
  template: `
    <section class="page-heading">
      <div>
        <p class="eyebrow">ADMINISTRAÇÃO</p>
        <h1>Aplicações monitoradas</h1>
        <p class="muted">Cada aplicação envia eventos com a própria chave pelo cabeçalho X-Application-Key.</p>
      </div>
    </section>

    @if (created(); as c) {
      <section class="panel key-panel" role="status">
        <div class="panel-heading">
          <div>
            <h2>Chave de {{ c.application.name }}</h2>
            <p class="muted">Copie agora: ela não será exibida de novo. O Sentinela guarda apenas o hash da chave.</p>
          </div>
          <button class="secondary" (click)="created.set(null)">Fechar</button>
        </div>
        <div class="key-box">
          <code>{{ c.key }}</code>
          <button class="primary" (click)="copy(c.key)">{{ copied() ? 'Copiada' : 'Copiar' }}</button>
        </div>
      </section>
    }

    <section class="panel">
      <div class="panel-heading"><h2>Nova aplicação</h2></div>
      <form class="inline-form" (ngSubmit)="create()">
        <label>Nome<input name="name" [(ngModel)]="name" required maxlength="120" placeholder="API de pedidos"></label>
        <label>Identificador<input name="slug" [(ngModel)]="slug" required maxlength="100" placeholder="api-pedidos"
          pattern="[a-z0-9][a-z0-9-]+"></label>
        <button class="primary" type="submit" [disabled]="busy()">Criar e gerar chave</button>
      </form>
      <p class="form-hint">Identificador: letras minúsculas, números e hífen (ex.: checkout-service).</p>
      @if (error()) { <p class="form-error form-pad" role="alert">{{ error() }}</p> }
    </section>

    <section class="panel">
      <div class="panel-heading"><h2>Aplicações <span class="count-badge">{{ items().length }}</span></h2></div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Aplicação</th><th>Eventos</th><th>Último evento</th><th>Criada em</th><th>Situação</th><th></th></tr></thead>
          <tbody>
            @for (a of items(); track a.id) {
              <tr>
                <td><strong class="cell-title">{{ a.name }}</strong><small>{{ a.slug }}</small></td>
                <td>{{ a.events | number }}</td>
                <td>{{ a.lastEventAt ? (a.lastEventAt | date: 'dd/MM/yy HH:mm') : '—' }}</td>
                <td>{{ a.createdAt | date: 'dd/MM/yy' }}</td>
                <td><span class="status" [class.resolved]="!a.revokedAt">{{ a.revokedAt ? 'Revogada' : 'Ativa' }}</span></td>
                <td><div class="row-actions">
                  <button class="secondary" [disabled]="busy()" (click)="rotate(a)">Gerar nova chave</button>
                  <button class="secondary" [disabled]="busy()" (click)="toggle(a)">{{ a.revokedAt ? 'Reativar' : 'Revogar' }}</button>
                </div></td>
              </tr>
            } @empty {
              <tr><td colspan="6" class="empty">Nenhuma aplicação cadastrada.</td></tr>
            }
          </tbody>
        </table>
      </div>
    </section>
  `,
})
export class ApplicationsComponent {
  private readonly api = inject(Api);
  readonly items = signal<Application[]>([]);
  readonly created = signal<CreatedKey | null>(null);
  readonly busy = signal(false);
  readonly copied = signal(false);
  readonly error = signal<string | null>(null);
  name = '';
  slug = '';

  constructor() {
    this.load();
  }

  load() {
    this.api.applications().subscribe({ next: items => this.items.set(items), error: () => this.error.set('Não foi possível carregar as aplicações.') });
  }

  create() {
    this.error.set(null);
    if (!this.name.trim() || !/^[a-z0-9][a-z0-9-]{1,98}$/.test(this.slug)) {
      this.error.set('Preencha o nome e um identificador válido.');
      return;
    }
    this.run(this.api.createApplication(this.name.trim(), this.slug), 'Não foi possível criar a aplicação.', result => {
      this.name = '';
      this.slug = '';
      this.created.set(result as CreatedKey);
    });
  }

  rotate(app: Application) {
    if (!confirm(`Gerar nova chave para "${app.name}"? A chave atual deixa de funcionar imediatamente.`)) return;
    this.run(this.api.rotateKey(app.id), 'Não foi possível gerar a nova chave.', result => this.created.set(result as CreatedKey));
  }

  toggle(app: Application) {
    const revoke = !app.revokedAt;
    if (revoke && !confirm(`Revogar "${app.name}"? Os eventos enviados com a chave dela passam a ser recusados.`)) return;
    this.run(this.api.updateApplication(app.id, { active: !revoke }), 'Não foi possível alterar a aplicação.');
  }

  async copy(key: string) {
    try {
      await navigator.clipboard.writeText(key);
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2000);
    } catch {
      this.copied.set(false);
    }
  }

  private run<T>(request: import('rxjs').Observable<T>, failure: string, done?: (value: T) => void) {
    this.busy.set(true);
    this.copied.set(false);
    request.subscribe({
      next: value => {
        this.busy.set(false);
        done?.(value);
        this.load();
      },
      error: error => {
        this.busy.set(false);
        this.error.set(errorMessage(error, failure));
      },
    });
  }
}

/** Usuários do painel (somente administradores). */
@Component({
  selector: 'app-users',
  standalone: true,
  imports: [FormsModule, DatePipe],
  template: `
    <section class="page-heading">
      <div>
        <p class="eyebrow">ADMINISTRAÇÃO</p>
        <h1>Usuários</h1>
        <p class="muted">Administradores gerenciam aplicações e usuários. Analistas acompanham issues, pedem e avaliam diagnósticos.</p>
      </div>
    </section>

    <section class="panel">
      <div class="panel-heading"><h2>Novo usuário</h2></div>
      <form class="inline-form" (ngSubmit)="create()">
        <label>Nome<input name="name" [(ngModel)]="form.name" required maxlength="120" autocomplete="off"></label>
        <label>E-mail<input name="email" type="email" [(ngModel)]="form.email" required maxlength="254" autocomplete="off"></label>
        <label>Senha inicial<input name="password" type="password" [(ngModel)]="form.password" required maxlength="128" autocomplete="new-password"></label>
        <label>Perfil
          <select name="role" [(ngModel)]="form.role"><option value="analyst">Analista</option><option value="admin">Administrador</option></select>
        </label>
        <button class="primary" type="submit" [disabled]="busy()">Criar usuário</button>
      </form>
      <p class="form-hint">Senha com no mínimo 10 caracteres, letras e números. Peça à pessoa para trocá-la no primeiro acesso.</p>
      @if (error()) { <p class="form-error form-pad" role="alert">{{ error() }}</p> }
      @if (notice()) { <p class="form-ok form-pad" role="status">{{ notice() }}</p> }
    </section>

    <section class="panel">
      <div class="panel-heading"><h2>Usuários <span class="count-badge">{{ items().length }}</span></h2></div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Usuário</th><th>Perfil</th><th>Último acesso</th><th>Situação</th><th></th></tr></thead>
          <tbody>
            @for (u of items(); track u.id) {
              <tr>
                <td><strong class="cell-title">{{ u.name }}</strong><small>{{ u.email }}{{ u.id === auth.user()?.id ? ' · você' : '' }}</small></td>
                <td>
                  <select [ngModel]="u.role" (ngModelChange)="update(u, { role: $event })" [disabled]="busy() || u.id === auth.user()?.id"
                    [attr.aria-label]="'Perfil de ' + u.name">
                    <option value="analyst">Analista</option><option value="admin">Administrador</option>
                  </select>
                </td>
                <td>{{ u.lastLoginAt ? (u.lastLoginAt | date: 'dd/MM/yy HH:mm') : 'Nunca' }}</td>
                <td><span class="status" [class.resolved]="u.active">{{ u.active ? 'Ativo' : 'Desativado' }}</span></td>
                <td><div class="row-actions">
                  <button class="secondary" [disabled]="busy()" (click)="reset(u)">Redefinir senha</button>
                  @if (u.id !== auth.user()?.id) {
                    <button class="secondary" [disabled]="busy()" (click)="update(u, { active: !u.active })">{{ u.active ? 'Desativar' : 'Reativar' }}</button>
                  }
                </div></td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    </section>
  `,
})
export class UsersComponent {
  private readonly api = inject(Api);
  readonly auth = inject(AuthService);
  readonly items = signal<ManagedUser[]>([]);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly roles = ROLE_LABELS;
  form: { name: string; email: string; password: string; role: Role } = { name: '', email: '', password: '', role: 'analyst' };

  constructor() {
    this.load();
  }

  load() {
    this.api.users().subscribe({ next: items => this.items.set(items), error: () => this.error.set('Não foi possível carregar os usuários.') });
  }

  create() {
    this.run(this.api.createUser({ ...this.form, name: this.form.name.trim(), email: this.form.email.trim() }), 'Não foi possível criar o usuário.', () => {
      this.notice.set(`Usuário ${this.form.name.trim()} criado.`);
      this.form = { name: '', email: '', password: '', role: 'analyst' };
    });
  }

  update(user: ManagedUser, changes: { role?: Role; active?: boolean }) {
    if (changes.active === false && !confirm(`Desativar ${user.name}? A pessoa perde o acesso imediatamente.`)) return;
    this.run(this.api.updateUser(user.id, changes), 'Não foi possível alterar o usuário.');
  }

  reset(user: ManagedUser) {
    const password = prompt(`Nova senha para ${user.name} (mínimo de 10 caracteres, com letras e números):`);
    if (!password) return;
    this.run(this.api.resetPassword(user.id, password), 'Não foi possível redefinir a senha.', () =>
      this.notice.set(`Senha de ${user.name} redefinida. As sessões abertas dessa pessoa foram encerradas.`),
    );
  }

  private run<T>(request: import('rxjs').Observable<T>, failure: string, done?: () => void) {
    this.busy.set(true);
    this.error.set(null);
    this.notice.set(null);
    request.subscribe({
      next: () => {
        this.busy.set(false);
        done?.();
        this.load();
      },
      error: error => {
        this.busy.set(false);
        this.error.set(errorMessage(error, failure));
        this.load();
      },
    });
  }
}

/** Troca da própria senha. */
@Component({
  selector: 'app-account',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="page-heading">
      <div><p class="eyebrow">MINHA CONTA</p><h1>Alterar senha</h1><p class="muted">As outras sessões abertas com a sua conta serão encerradas.</p></div>
    </section>
    <section class="panel narrow-panel">
      <form class="stack-form" (ngSubmit)="save()">
        <label>Senha atual<input name="current" type="password" [(ngModel)]="current" required autocomplete="current-password"></label>
        <label>Nova senha<input name="next" type="password" [(ngModel)]="next" required maxlength="128" autocomplete="new-password"></label>
        <label>Confirmar nova senha<input name="confirm" type="password" [(ngModel)]="confirm" required maxlength="128" autocomplete="new-password"></label>
        <small>Mínimo de 10 caracteres, com letras e números.</small>
        @if (error()) { <p class="form-error" role="alert">{{ error() }}</p> }
        @if (done()) { <p class="form-ok" role="status">Senha alterada.</p> }
        <button class="primary" type="submit" [disabled]="busy()">Salvar</button>
      </form>
    </section>
  `,
})
export class AccountComponent {
  private readonly api = inject(Api);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly done = signal(false);
  current = '';
  next = '';
  confirm = '';

  save() {
    this.error.set(null);
    this.done.set(false);
    if (this.next !== this.confirm) {
      this.error.set('As senhas não conferem.');
      return;
    }
    this.busy.set(true);
    this.api.changePassword(this.current, this.next).subscribe({
      next: () => {
        this.busy.set(false);
        this.done.set(true);
        this.current = this.next = this.confirm = '';
      },
      error: error => {
        this.busy.set(false);
        this.error.set(errorMessage(error, 'Não foi possível alterar a senha.'));
      },
    });
  }
}
