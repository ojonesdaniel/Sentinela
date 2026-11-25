import { Component, input } from '@angular/core';

/**
 * Símbolo do Sentinela (identidade "Radar"): varredura circular que encontra o ponto da falha.
 * Usa as cores do tema atual (--accent para o radar e --signal para o ponto encontrado).
 */
@Component({
  selector: 'app-logo',
  standalone: true,
  template: `
    <svg viewBox="0 0 48 48" [attr.width]="size()" [attr.height]="size()" role="img" aria-label="Sentinela">
      <circle cx="24" cy="24" r="20" fill="none" stroke="var(--accent)" stroke-width="3" />
      <circle cx="24" cy="24" r="11" fill="none" stroke="var(--accent)" stroke-width="2" stroke-opacity="0.45" />
      <line x1="24" y1="24" x2="38" y2="11" stroke="var(--accent)" stroke-width="3" stroke-linecap="round" />
      <circle cx="32.5" cy="16" r="4" fill="var(--signal)" />
      <circle cx="24" cy="24" r="2.6" fill="var(--accent)" />
    </svg>
  `,
  host: { class: 'logo' },
})
export class LogoComponent {
  readonly size = input(34);
}
