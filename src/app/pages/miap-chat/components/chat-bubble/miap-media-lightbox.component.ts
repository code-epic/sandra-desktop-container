import { Component, EventEmitter, HostListener, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { LightboxMediaPayload } from './chat-bubble.models';

@Component({
    selector: 'app-miap-media-lightbox',
    standalone: true,
    imports: [CommonModule],
    template: `
      @if (media) {
        <div class="lb-backdrop" (click)="close.emit()" (contextmenu)="!media.allowDownload && $event.preventDefault()">
          <div class="lb-shell" (click)="$event.stopPropagation()">
            <header class="lb-head">
              <div class="lb-meta">
                <strong>{{ media.name }}</strong>
                <span>{{ media.sizeLabel }} · {{ media.mime }}@if (media.sha256) { · SHA-256 {{ media.sha256.slice(0, 12) }}… }</span>
              </div>
              <div class="lb-actions">
                @if (media.kind === 'image') {
                  <button type="button" class="lb-btn" (click)="zoomOut()" title="Alejar">−</button>
                  <span class="lb-zoom">{{ Math.round(zoom * 100) }}%</span>
                  <button type="button" class="lb-btn" (click)="zoomIn()" title="Acercar">+</button>
                  <button type="button" class="lb-btn" (click)="resetZoom()" title="Restablecer">1:1</button>
                }
                @if (media.allowDownload && media.rawBlobUrl) {
                  <a class="lb-btn primary" [href]="media.rawBlobUrl" [download]="media.name">Descargar</a>
                }
                <button type="button" class="lb-btn danger" (click)="close.emit()" title="Cerrar (Esc)">Cerrar</button>
              </div>
            </header>
            <div class="lb-body" (contextmenu)="!media.allowDownload && $event.preventDefault()">
              @if (media.kind === 'image' && media.safeUrl) {
                <img
                  [src]="media.safeUrl"
                  [alt]="media.name"
                  class="lb-img"
                  [style.transform]="'scale(' + zoom + ')'"
                  [attr.draggable]="media.allowDownload ? 'true' : 'false'" />
              } @else if (media.kind === 'pdf' && media.safeUrl) {
                <iframe [src]="media.safeUrl" class="lb-pdf"></iframe>
              } @else if (media.kind === 'audio' && media.safeUrl) {
                <audio controls [attr.controlsList]="media.allowDownload ? null : 'nodownload'" [src]="media.safeUrl" class="lb-audio"></audio>
              } @else if (media.kind === 'video' && media.safeUrl) {
                <video controls [attr.controlsList]="media.allowDownload ? null : 'nodownload'" [src]="media.safeUrl" class="lb-video"></video>
              } @else if (media.kind === 'text') {
                <pre class="lb-text">{{ media.textContent }}</pre>
              }
            </div>
          </div>
        </div>
      }
    `,
    styles: [`
      .lb-backdrop {
        position: fixed;
        inset: 0;
        z-index: 1250;
        background: rgba(15, 23, 42, 0.78);
        backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        animation: lbFade 0.16s ease-out;
      }
      .lb-shell {
        width: min(1100px, 96vw);
        height: 88vh;
        background: #0f172a;
        color: #f8fafc;
        border-radius: 14px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.48);
      }
      .lb-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 16px;
        background: #1e293b;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
      }
      .lb-meta {
        min-width: 0;
        strong { display: block; font-size: 0.92rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        span { font-size: 0.74rem; color: #94a3b8; }
      }
      .lb-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .lb-zoom {
        font-size: 0.76rem;
        min-width: 40px;
        text-align: center;
        color: #cbd5e1;
      }
      .lb-btn {
        border: 1px solid rgba(255, 255, 255, 0.18);
        background: rgba(255, 255, 255, 0.08);
        color: #f8fafc;
        border-radius: 8px;
        padding: 5px 10px;
        font-size: 0.78rem;
        cursor: pointer;
        text-decoration: none;
        &.primary { background: #10b981; border-color: #10b981; color: #06281e; font-weight: 600; }
        &.danger { background: rgba(239, 68, 68, 0.2); border-color: rgba(239, 68, 68, 0.5); color: #fecaca; }
      }
      .lb-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow: auto;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 14px;
      }
      .lb-img {
        max-width: 100%;
        max-height: 100%;
        border-radius: 8px;
        transition: transform 0.15s ease;
      }
      .lb-pdf {
        width: 100%;
        height: 100%;
        border: 0;
        border-radius: 8px;
        background: #ffffff;
      }
      .lb-audio { width: min(560px, 95%); }
      .lb-video { max-width: 100%; max-height: 100%; border-radius: 8px; }
      .lb-text {
        width: 100%;
        height: 100%;
        margin: 0;
        padding: 14px;
        overflow: auto;
        background: #020617;
        color: #e2e8f0;
        border-radius: 8px;
        font-size: 0.82rem;
      }
      @keyframes lbFade { from { opacity: 0; } to { opacity: 1; } }
    `]
})
export class MiapMediaLightboxComponent {
    @Input() media: LightboxMediaPayload | null = null;
    @Output() close = new EventEmitter<void>();

    readonly Math = Math;
    zoom = 1;

    @HostListener('document:keydown.escape')
    onEsc(): void {
        if (this.media) {
            this.zoom = 1;
            this.close.emit();
        }
    }

    zoomIn(): void {
        this.zoom = Math.min(3, +(this.zoom + 0.25).toFixed(2));
    }

    zoomOut(): void {
        this.zoom = Math.max(0.5, +(this.zoom - 0.25).toFixed(2));
    }

    resetZoom(): void {
        this.zoom = 1;
    }
}
