import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import {
  ISandraChallengeModel,
  ISandraLoginRequest,
  SandraLoginEndpointMode,
} from '../models/security.model';

export interface ParsedSandraChallenge {
  challenge: string;
  salt: string;
  sig: string;
  signature: string;
  algorithm: string;
  maxNumber: number;
  difficulty: number | null;
  precomputedSol: number | null;
  visualImageSrc: string | null;
  questionPrompt: string | null;
  expiresAt: number | null;
}

@Injectable({
  providedIn: 'root',
})
export class SandraChallengeService {
  private preferredPowPattern: 'challenge_colon' | 'challenge_concat' | 'salt_challenge_colon' | 'salt_concat' =
    'challenge_colon';

  /**
   * Construye el payload canónico exigido por Sandra Server para `login`, `loginV2` o `loginPC`.
   */
  buildLoginPayload(
    nombre: string,
    clave: string,
    challengeModel?: Partial<ISandraChallengeModel> | null,
  ): ISandraLoginRequest {
    const sigVal = (challengeModel?.sig || challengeModel?.signature || '').trim();
    const signatureVal = (challengeModel?.signature || challengeModel?.sig || '').trim();
    const rawSol = challengeModel?.sol;
    const numericSol =
      typeof rawSol === 'number' && Number.isFinite(rawSol)
        ? Math.trunc(rawSol)
        : Number.isFinite(Number(rawSol))
          ? Math.trunc(Number(rawSol))
          : 0;

    return {
      nombre: (nombre || '').trim(),
      clave: clave || '',
      sol: numericSol,
      sig: sigVal,
      signature: signatureVal,
      salt: (challengeModel?.salt || '').trim(),
      challenge: (challengeModel?.challenge || '').trim(),
    };
  }

  /**
   * Resuelve el endpoint configurado para inicio de sesión (`loginPC`, `loginV2` o `login`).
   */
  resolveLoginEndpoint(mode?: SandraLoginEndpointMode): string {
    const selected: SandraLoginEndpointMode = mode || this.getConfiguredLoginMode();
    return `v1/api/wusuario/${selected}`;
  }

  getConfiguredLoginMode(): SandraLoginEndpointMode {
    try {
      const raw = localStorage.getItem('sdc_ui_config');
      if (raw) {
        const parsed = JSON.parse(raw);
        const ep = parsed?.access?.loginEndpoint;
        if (ep === 'login' || ep === 'loginV2' || ep === 'loginPC') {
          return ep;
        }
      }
    } catch {
      // Fallback seguro a loginPC
    }
    return 'loginPC';
  }

  /**
   * Solicita un nuevo reto a Sandra Server (`GET v1/api/captcha/challenge`).
   */
  async fetchChallenge(ip: string, port: number, hash: string = ''): Promise<ParsedSandraChallenge> {
    const raw: any = await invoke('sdc_captcha_challenge', {
      ip: ip.trim(),
      port: Number(port),
      hash: hash || '',
    });

    return this.normalizeChallengeResponse(raw);
  }

  /**
   * Verifica la solución del reto contra Sandra Server (`POST v1/api/captcha/verify`).
   */
  async verifyChallengeOnServer(
    ip: string,
    port: number,
    hash: string,
    parsed: ParsedSandraChallenge,
    solValue: number | string,
  ): Promise<ISandraChallengeModel> {
    const numericSol =
      typeof solValue === 'number' && Number.isFinite(solValue)
        ? Math.trunc(solValue)
        : /^-?\d+$/.test(String(solValue).trim())
          ? parseInt(String(solValue).trim(), 10)
          : 0;

    const sig = parsed.sig || parsed.signature || '';
    const signature = parsed.signature || parsed.sig || '';

    // Compatibilidad Altcha base64 payload opcional
    const encodedPayload = this.encodeBase64Json({
      algorithm: parsed.algorithm || 'SHA-256',
      challenge: parsed.challenge,
      number: numericSol,
      sol: numericSol,
      salt: parsed.salt,
      signature: signature || sig,
    });

    const resp: any = await invoke('sdc_captcha_verify', {
      ip: ip.trim(),
      port: Number(port),
      hash: hash || '',
      verifyData: {
        challenge: parsed.challenge,
        salt: parsed.salt,
        sig,
        signature,
        sol: typeof solValue === 'string' && !/^-?\d+$/.test(solValue.trim()) ? solValue.trim() : numericSol,
        algorithm: parsed.algorithm || 'SHA-256',
        payload: encodedPayload,
      },
    });

    const body = resp && typeof resp === 'object' && resp.data && typeof resp.data === 'object' ? resp.data : resp;
    if (body && typeof body === 'object') {
      if (body.valid === false || body.verified === false || body.ok === false || body.success === false) {
        throw new Error(body.msj || body.message || body.error || 'El servidor rechazó la validación del reto.');
      }
    }

    const finalSig =
      (body && typeof body === 'object' && (body.sig || body.signature)) || sig || signature;
    const finalSignature =
      (body && typeof body === 'object' && (body.signature || body.sig)) || signature || sig;
    const finalSalt = (body && typeof body === 'object' && body.salt) || parsed.salt || '';
    const finalChallenge =
      (body && typeof body === 'object' && body.challenge) || parsed.challenge || '';

    return {
      sol: numericSol,
      sig: String(finalSig),
      signature: String(finalSignature),
      salt: String(finalSalt),
      challenge: String(finalChallenge),
    };
  }

  /**
   * Resuelve y verifica un reto criptográfico cuando el servidor no envía imagen/pregunta visual
   * (ej. reto SHA-256 / HMAC iniciado por acción explícita del usuario en el control de verificación).
   */
  async completeCryptographicHandshake(
    ip: string,
    port: number,
    hash: string,
    parsed: ParsedSandraChallenge,
    verifyRemotely: boolean = true,
  ): Promise<ISandraChallengeModel> {
    if (parsed.precomputedSol !== null) {
      if (!verifyRemotely) {
        return {
          sol: parsed.precomputedSol,
          sig: parsed.sig || parsed.signature,
          signature: parsed.signature || parsed.sig,
          salt: parsed.salt,
          challenge: parsed.challenge,
        };
      }
      return this.verifyChallengeOnServer(ip, port, hash, parsed, parsed.precomputedSol);
    }

    const isHex64 = /^[a-fA-F0-9]{64}$/.test(parsed.challenge);

    // 1. Estándar SHA-256 Target Digest (SHA-256(salt + sol) === challenge)
    if (isHex64 && parsed.salt && parsed.difficulty === null) {
      const targetLower = parsed.challenge.toLowerCase();
      const targetMatch = await this.findTargetDigestSolution(parsed.salt, targetLower, parsed.maxNumber);
      if (targetMatch !== null) {
        if (!verifyRemotely) {
          return {
            sol: targetMatch,
            sig: parsed.sig || parsed.signature,
            signature: parsed.signature || parsed.sig,
            salt: parsed.salt,
            challenge: parsed.challenge,
          };
        }
        return this.verifyChallengeOnServer(ip, port, hash, parsed, targetMatch);
      }
    }

    // 2. Reto por dificultad de prefijo SHA-256 (ceros iniciales en hex)
    if (parsed.difficulty !== null && parsed.difficulty > 0) {
      // Si viene en bits (ej. 12, 16, 20), convertir aproximado a nibbles o evaluar bits exactos
      const patterns: Array<'challenge_colon' | 'challenge_concat' | 'salt_challenge_colon' | 'salt_concat'> = [
        this.preferredPowPattern,
        'challenge_colon',
        'challenge_concat',
        'salt_challenge_colon',
        'salt_concat',
      ].filter((v, idx, arr) => arr.indexOf(v) === idx) as any;

      for (const pattern of patterns) {
        const candidateSol = await this.findDifficultySolution(parsed, pattern);
        if (candidateSol !== null) {
          if (!verifyRemotely) {
            return {
              sol: candidateSol,
              sig: parsed.sig || parsed.signature,
              signature: parsed.signature || parsed.sig,
              salt: parsed.salt,
              challenge: parsed.challenge,
            };
          }
          try {
            const verified = await this.verifyChallengeOnServer(ip, port, hash, parsed, candidateSol);
            this.preferredPowPattern = pattern;
            return verified;
          } catch {
            // Probar siguiente patrón de concatenación si el servidor Go usa otro delimitador
          }
        }
      }
    }

    // 3. Si challenge es target digest de 64 hex aún cuando difficulty estaba definido
    if (isHex64) {
      const targetMatch = await this.findTargetDigestSolution(
        parsed.salt || '',
        parsed.challenge.toLowerCase(),
        parsed.maxNumber,
      );
      if (targetMatch !== null) {
        return verifyRemotely
          ? this.verifyChallengeOnServer(ip, port, hash, parsed, targetMatch)
          : {
              sol: targetMatch,
              sig: parsed.sig || parsed.signature,
              signature: parsed.signature || parsed.sig,
              salt: parsed.salt,
              challenge: parsed.challenge,
            };
      }
    }

    // 4. Handshake directo de firma (sol = 0)
    return verifyRemotely
      ? this.verifyChallengeOnServer(ip, port, hash, parsed, 0)
      : {
          sol: 0,
          sig: parsed.sig || parsed.signature,
          signature: parsed.signature || parsed.sig,
          salt: parsed.salt,
          challenge: parsed.challenge,
        };
  }

  private normalizeChallengeResponse(raw: any): ParsedSandraChallenge {
    const src =
      raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object'
        ? raw.data
        : raw || {};

    const challenge = String(
      src.challenge ?? src.id ?? src.challenge_id ?? src.nonce ?? src.token ?? '',
    ).trim();
    const salt = String(src.salt ?? src.s ?? '').trim();
    const sig = String(src.sig ?? src.signature ?? src.hmac ?? '').trim();
    const signature = String(src.signature ?? src.sig ?? src.hmac ?? '').trim();
    const algorithm = String(src.algorithm ?? src.alg ?? 'SHA-256').trim();

    const rawMax = Number(src.maxnumber ?? src.max_number ?? src.maxNumber ?? src.limit ?? 200000);
    const maxNumber = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(rawMax, 1000000) : 200000;

    let difficulty: number | null = null;
    if (typeof src.difficulty === 'number' && src.difficulty > 0) {
      difficulty = src.difficulty;
    } else if (typeof src.zeros === 'number' && src.zeros > 0) {
      difficulty = src.zeros;
    } else if (typeof src.bits === 'number' && src.bits > 0) {
      difficulty = src.bits;
    }

    const precomputedSol =
      typeof src.sol === 'number' && Number.isFinite(src.sol) ? Math.trunc(src.sol) : null;

    let visualImageSrc: string | null = null;
    const rawImg = src.image ?? src.img ?? src.image_base64 ?? src.b64 ?? null;
    if (typeof rawImg === 'string' && rawImg.trim().length > 0) {
      const cleanImg = rawImg.trim();
      visualImageSrc = cleanImg.startsWith('data:image/')
        ? cleanImg
        : `data:image/png;base64,${cleanImg}`;
    } else if (typeof src.svg === 'string' && src.svg.trim().startsWith('<svg')) {
      // Encapsular SVG en data URI seguro para renderizar en <img> sin usar innerHTML
      visualImageSrc = `data:image/svg+xml;utf8,${encodeURIComponent(src.svg.trim())}`;
    }

    const rawPrompt =
      src.question ?? src.pregunta ?? src.prompt ?? src.math ?? src.expression ?? null;
    const questionPrompt =
      typeof rawPrompt === 'string' && rawPrompt.trim().length > 0 ? rawPrompt.trim() : null;

    let expiresAt: number | null = null;
    if (typeof src.expires === 'number' && src.expires > 0) {
      expiresAt = src.expires < 1e12 ? src.expires * 1000 : src.expires;
    } else if (typeof src.ttl === 'number' && src.ttl > 0) {
      expiresAt = Date.now() + src.ttl * 1000;
    }

    return {
      challenge,
      salt,
      sig,
      signature,
      algorithm,
      maxNumber,
      difficulty,
      precomputedSol,
      visualImageSrc,
      questionPrompt,
      expiresAt,
    };
  }

  private async findTargetDigestSolution(
    salt: string,
    targetHexLower: string,
    maxNumber: number,
  ): Promise<number | null> {
    const encoder = new TextEncoder();
    const batchSize = 600;

    for (let n = 0; n <= maxNumber; n++) {
      const digestHex = await this.sha256Hex(encoder.encode(`${salt}${n}`));
      if (digestHex === targetHexLower) {
        return n;
      }
      if (salt) {
        const colonHex = await this.sha256Hex(encoder.encode(`${salt}:${n}`));
        if (colonHex === targetHexLower) {
          return n;
        }
      }
      if (n > 0 && n % batchSize === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return null;
  }

  private async findDifficultySolution(
    parsed: ParsedSandraChallenge,
    pattern: 'challenge_colon' | 'challenge_concat' | 'salt_challenge_colon' | 'salt_concat',
  ): Promise<number | null> {
    const diff = parsed.difficulty ?? 0;
    if (diff <= 0) return 0;

    const encoder = new TextEncoder();
    const batchSize = 600;
    const maxIter = Math.max(parsed.maxNumber, 300000);
    // En Go: difficulty <= 7 suele expresar cantidad de '0' hexadecimales; > 7 suele expresar bits en cero.
    const useBitZeroCount = diff >= 8;
    const hexPrefix = useBitZeroCount ? '' : '0'.repeat(diff);

    for (let n = 0; n <= maxIter; n++) {
      let candidate = '';
      switch (pattern) {
        case 'challenge_colon':
          candidate = `${parsed.challenge}:${n}`;
          break;
        case 'challenge_concat':
          candidate = `${parsed.challenge}${n}`;
          break;
        case 'salt_challenge_colon':
          candidate = parsed.salt
            ? `${parsed.challenge}:${parsed.salt}:${n}`
            : `${parsed.challenge}:${n}`;
          break;
        case 'salt_concat':
          candidate = `${parsed.salt}${parsed.challenge}${n}`;
          break;
      }

      const buf = await crypto.subtle.digest('SHA-256', encoder.encode(candidate));
      const bytes = new Uint8Array(buf);

      if (useBitZeroCount) {
        if (this.hasLeadingZeroBits(bytes, diff)) {
          return n;
        }
      } else {
        const hex = this.bytesToHex(bytes);
        if (hex.startsWith(hexPrefix)) {
          return n;
        }
      }

      if (n > 0 && n % batchSize === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    return null;
  }

  private hasLeadingZeroBits(bytes: Uint8Array, requiredBits: number): boolean {
    let remaining = requiredBits;
    for (let i = 0; i < bytes.length && remaining > 0; i++) {
      const b = bytes[i];
      if (remaining >= 8) {
        if (b !== 0) return false;
        remaining -= 8;
      } else {
        const mask = 0xff << (8 - remaining);
        return (b & mask) === 0;
      }
    }
    return remaining <= 0;
  }

  private async sha256Hex(data: Uint8Array): Promise<string> {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data as BufferSource);
    return this.bytesToHex(new Uint8Array(hashBuffer));
  }

  private bytesToHex(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  private encodeBase64Json(obj: Record<string, unknown>): string {
    try {
      return btoa(JSON.stringify(obj));
    } catch {
      return '';
    }
  }
}
