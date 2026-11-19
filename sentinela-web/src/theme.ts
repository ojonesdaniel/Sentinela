import { Component, Injectable, computed, signal } from '@angular/core';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'sentinela-theme';

/** Tema claro/escuro: segue o sistema por padrão e lembra a escolha do usuário neste navegador. */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly media = window.matchMedia('(prefers-color-scheme: dark)');
  private readonly systemDark = signal(this.media.matches);
  readonly choice = signal<ThemeChoice>(this.read());
  readonly dark = computed(() => this.choice() === 'dark' || (this.choice() === 'system' && this.systemDark()));

  constructor() {
    this.media.addEventListener('change', event => {
      this.systemDark.set(event.matches);
      this.apply();
    });
    this.apply();
  }

  /** Alterna em ciclo: sistema → claro → escuro → sistema. */
  next() {
    const order: ThemeChoice[] = ['system', 'light', 'dark'];
    this.choice.set(order[(order.indexOf(this.choice()) + 1) % order.length]);
    try {
      localStorage.setItem(KEY, this.choice());
    } catch {
      // Sem armazenamento local (modo privado): a escolha vale só nesta aba.
    }
    this.apply();
  }

  private apply() {
    document.documentElement.setAttribute('data-theme', this.dark() ? 'dark' : 'light');
  }

  private read(): ThemeChoice {
    try {
      const value = localStorage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : 'system';
    } catch {
      return 'system';
    }
  }
}

@Component({
  selector: 'app-theme-toggle',
  standalone: true,
  template: `
    <button type="button" class="icon-button" (click)="theme.next()" [attr.aria-label]="label()" [title]="label()">
      @switch (theme.choice()) {
        @case ('light') {
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/></svg>
        }
        @case ('dark') {
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/></svg>
        }
        @default {
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
        }
      }
    </button>
  `,
})
export class ThemeToggleComponent {
  constructor(readonly theme: ThemeService) {}
  label() {
    const names = { system: 'Tema: automático (sistema)', light: 'Tema: claro', dark: 'Tema: escuro' };
    return `${names[this.theme.choice()]}. Clique para trocar.`;
  }
}
