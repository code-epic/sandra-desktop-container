import {
  Component,
  EventEmitter,
  Input,
  OnInit,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ChangeDetectorRef,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ISandraChallengeModel } from '../../core/models/security.model';
import {
  ParsedSandraChallenge,
  SandraChallengeService,
} from '../../core/services/sandra-challenge.service';

export type ChallengeBoxState =
  | 'idle'
  | 'fetching'
  | 'prompt'
  | 'verifying'
  | 'verified'
  | 'error';

@Component({
  selector: 'app-challenge-box',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './challenge-box.component.html',
  styleUrls: ['./challenge-box.component.css'],
})
export class ChallengeBoxComponent implements OnInit, OnChanges, OnDestroy {
  @Input() ip: string = '';
  @Input() port: number = 443;
  @Input() hash: string = '';
  @Input() verifyRemotely: boolean = true;
  @Input() compact: boolean = false;
  @Input() autoValidate: boolean = true;
  @Input() label: string = 'Verificar sesión segura con Sandra Server';

  @Output() challengeVerified = new EventEmitter<ISandraChallengeModel>();
  @Output() challengeCleared = new EventEmitter<void>();

  state: ChallengeBoxState = 'idle';
  statusText: string = 'Pulse para validar autenticidad del canal';
  errorText: string = '';
  userInputAnswer: string = '';

  parsedChallenge: ParsedSandraChallenge | null = null;
  verifiedModel: ISandraChallengeModel | null = null;

  private expiryTimer: any = null;

  constructor(
    private challengeService: SandraChallengeService,
    private cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    if (this.autoValidate && this.isTargetReady && this.state === 'idle') {
      void this.onTriggerCheck();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['ip'] && !changes['ip'].firstChange) ||
      (changes['port'] && !changes['port'].firstChange)
    ) {
      this.reset();
      if (this.autoValidate && this.isTargetReady) {
        void this.onTriggerCheck();
      }
    }
  }

  ngOnDestroy(): void {
    this.clearExpiryTimer();
  }

  get isTargetReady(): boolean {
    return !!this.ip && this.ip.trim().length > 0 && Number(this.port) > 0;
  }

  async onTriggerCheck(): Promise<void> {
    if (!this.isTargetReady) {
      this.state = 'error';
      this.errorText = 'Configure IP y puerto antes de solicitar el reto.';
      this.cdr.detectChanges();
      return;
    }

    if (this.state === 'fetching' || this.state === 'verifying' || this.state === 'verified') {
      return;
    }

    this.clearExpiryTimer();
    this.state = 'fetching';
    this.errorText = '';
    this.userInputAnswer = '';
    this.statusText = 'Solicitando reto a Sandra Server...';
    this.cdr.detectChanges();

    try {
      const parsed = await this.challengeService.fetchChallenge(
        this.ip,
        Number(this.port),
        this.hash || '',
      );
      this.parsedChallenge = parsed;

      if (!parsed.challenge && !parsed.visualImageSrc && !parsed.questionPrompt) {
        throw new Error('Respuesta de reto vacía desde el servidor.');
      }

      // Si el servidor entrega desafío visual o pregunta matemática/textual, mostrar control de respuesta al usuario
      if (parsed.visualImageSrc || parsed.questionPrompt) {
        this.state = 'prompt';
        this.statusText = parsed.questionPrompt || 'Ingrese el código mostrado en la imagen';
        this.cdr.detectChanges();
        return;
      }

      // Reto criptográfico de canal iniciado por el usuario
      this.state = 'verifying';
      this.statusText = 'Firmando verificación de seguridad...';
      this.cdr.detectChanges();

      const verified = await this.challengeService.completeCryptographicHandshake(
        this.ip,
        Number(this.port),
        this.hash || '',
        parsed,
        this.verifyRemotely,
      );

      this.markVerified(verified, parsed.expiresAt);
    } catch (err: any) {
      this.handleChallengeError(err);
    }
  }

  async submitUserPromptAnswer(): Promise<void> {
    if (!this.parsedChallenge || !this.userInputAnswer.trim()) {
      return;
    }

    this.state = 'verifying';
    this.errorText = '';
    this.statusText = 'Validando respuesta con Sandra Server...';
    this.cdr.detectChanges();

    try {
      const rawAns = this.userInputAnswer.trim();
      const parsedSol: number | string = /^-?\d+$/.test(rawAns) ? parseInt(rawAns, 10) : rawAns;

      let verified: ISandraChallengeModel;
      if (this.verifyRemotely) {
        verified = await this.challengeService.verifyChallengeOnServer(
          this.ip,
          Number(this.port),
          this.hash || '',
          this.parsedChallenge,
          parsedSol,
        );
      } else {
        verified = {
          sol: typeof parsedSol === 'number' ? parsedSol : 0,
          sig: this.parsedChallenge.sig || this.parsedChallenge.signature,
          signature: this.parsedChallenge.signature || this.parsedChallenge.sig,
          salt: this.parsedChallenge.salt,
          challenge: this.parsedChallenge.challenge,
        };
      }

      this.markVerified(verified, this.parsedChallenge.expiresAt);
    } catch (err: any) {
      this.handleChallengeError(err);
    }
  }

  refreshChallenge(event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    this.reset();
    void this.onTriggerCheck();
  }

  reset(): void {
    this.clearExpiryTimer();
    const hadVerified = this.state === 'verified';
    this.state = 'idle';
    this.statusText = 'Pulse para validar autenticidad del canal';
    this.errorText = '';
    this.userInputAnswer = '';
    this.parsedChallenge = null;
    this.verifiedModel = null;
    if (hadVerified) {
      this.challengeCleared.emit();
    }
    this.cdr.detectChanges();
  }

  private markVerified(model: ISandraChallengeModel, expiresAt: number | null): void {
    this.verifiedModel = model;
    this.state = 'verified';
    this.errorText = '';
    this.statusText = 'Canal verificado · Reto Sandra activo';
    this.challengeVerified.emit(model);

    // Expiración preventiva local (por defecto 120s si el servidor no indica TTL)
    const ttlMs =
      expiresAt && expiresAt > Date.now()
        ? Math.max(10000, expiresAt - Date.now() - 3000)
        : 120000;
    this.expiryTimer = setTimeout(() => {
      this.reset();
      this.statusText = 'El reto expiró. Pulse para renovar la verificación.';
      this.cdr.detectChanges();
    }, ttlMs);

    this.cdr.detectChanges();
  }

  private handleChallengeError(err: any): void {
    this.verifiedModel = null;
    this.state = 'error';
    const raw = typeof err === 'string' ? err : err?.message || 'Fallo al verificar el reto.';
    let clean = 'No fue posible validar el reto con Sandra Server.';
    if (typeof raw === 'string') {
      try {
        const jsonMatch = raw.match(/\{.*\}/);
        if (jsonMatch) {
          const obj = JSON.parse(jsonMatch[0]);
          clean = obj.msj || obj.message || obj.error || clean;
        } else if (raw.includes('Network error') || raw.includes('Connect')) {
          clean = 'Servidor inalcanzable al consultar v1/api/captcha/challenge.';
        } else if (raw.length < 130) {
          clean = raw;
        }
      } catch {
        // Conservar mensaje limpio por defecto
      }
    }
    this.errorText = clean;
    this.statusText = 'Reintente la verificación de seguridad';
    this.challengeCleared.emit();
    this.cdr.detectChanges();
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }
}
