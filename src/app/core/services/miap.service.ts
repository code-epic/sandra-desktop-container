import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';

export const MIAP_FLAG_TEXT = 0x00;
export const MIAP_FLAG_ACK = 0x01;
export const MIAP_FLAG_SIGNAL = 0x02;
export const MIAP_FLAG_SECRET = 0x04;
export const MIAP_FLAG_FILE_REF = 0x08;

export interface MiapStatus {
  session_id: string;
  epoch: number;
  send_counter: number;
  recv_counter: number;
  max_skipped: number;
  provider: string;
  local_public_b64?: string;
  peer_public_b64?: string;
  role?: string;
  fingerprint_sas?: string;
}

export interface SealedEnvelopeOut {
  session_id: string;
  epoch: number;
  counter: number;
  msg_id_hex?: string;
  envelope_hex: string;
}

export interface OpenedEnvelopeOut {
  session_id: string;
  epoch: number;
  counter: number;
  flags: number;
  msg_id_hex?: string;
  ack: number;
  payload: number[];
}

export interface EncryptedBucketMeta {
  object_name: string;
  size_plain: number;
  size_cipher: number;
  sha256_plain: string;
  sha256_cipher: string;
  dek_b64: string;
  nonce_b64: string;
  cipher: string;
}

export interface MiapEncryptedBucketOut {
  cipher_bytes: number[];
  meta: EncryptedBucketMeta;
}

export interface MiapConnectionDefaults {
  connection_name: string;
  api_host: string;
  api_port: number;
  wss_host: string;
  wss_port: number;
  has_jwt: boolean;
  self_login?: string | null;
}

export interface MiapConnectRelayInput {
  session_id_hex: string;
  api_host?: string;
  api_port?: number;
  wss_host?: string;
  wss_port?: number;
  jwt?: string;
  ticket?: string;
}

export interface MiapConnectRelayOut {
  endpoint: string;
  api_used: string;
  local_public_b64: string;
  hello_sent: string;
  ticket_expires_in?: number | null;
}

export type MiapWsEvent =
  | { kind: 'control'; verb: string; args: string[]; raw: string }
  | { kind: 'paired'; status: MiapStatus }
  | { kind: 'rotated'; status: MiapStatus }
  | { kind: 'rekeyed'; status: MiapStatus }
  | { kind: 'envelope'; bytes: number; envelope_hex: string }
  | { kind: 'closed'; reason: string }
  | { kind: 'error'; message: string };

export interface MiapVaultPersistentStore {
  initialized: boolean;
  sessionId: string;
  localPublic: string;
  peerPublic: string;
  apiHost: string;
  apiPort: number;
  wssHost: string;
  wssPort: number;
  bearerToken: string;
  activeEndpoint: string;
  status: MiapStatus | null;
  connected: boolean;
  outgoingInviteSessionId: string;
  outgoingInvitePeerLogin: string;
  connectedPeers: any[];
  pendingInvites: any[];
  activePeer: any | null;
  messages: any[];
  traceLogs: any[];
  activeBlobUrls: Set<string>;
  openedMiapTabIds: Set<string>;
}

@Injectable({ providedIn: 'root' })
export class MiapService {
  private bridgePorts = new Set<MessagePort>();
  private bridgeRelayUnlisten: UnlistenFn | null = null;
  private activeSessionIdHex = '';

  readonly vaultStore: MiapVaultPersistentStore = {
    initialized: false,
    sessionId: '',
    localPublic: '',
    peerPublic: '',
    apiHost: 'localhost',
    apiPort: 443,
    wssHost: 'localhost',
    wssPort: 8443,
    bearerToken: '',
    activeEndpoint: '',
    status: null,
    connected: false,
    outgoingInviteSessionId: '',
    outgoingInvitePeerLogin: '',
    connectedPeers: [],
    pendingInvites: [],
    activePeer: null,
    messages: [],
    traceLogs: [],
    activeBlobUrls: new Set<string>(),
    openedMiapTabIds: new Set<string>()
  };

  private persistentListenersStarted = false;
  private activeRelayConsumer: ((ev: MiapWsEvent) => void) | null = null;
  private activeSignalConsumer: ((payload: any) => void) | null = null;
  private bufferedRelayEvents: MiapWsEvent[] = [];
  private bufferedSignalEvents: any[] = [];

  async attachVaultConsumers(
    relayHandler: (ev: MiapWsEvent) => void,
    signalHandler: (payload: any) => void
  ): Promise<() => void> {
    if (!this.persistentListenersStarted) {
      this.persistentListenersStarted = true;
      await listen<MiapWsEvent>('miap-ws-event', (event) => {
        if (this.activeRelayConsumer) {
          this.activeRelayConsumer(event.payload);
        } else if (this.vaultStore.connected) {
          this.bufferedRelayEvents.push(event.payload);
        }
      });
      await listen<any>('miap-signaling-event', (event) => {
        if (this.activeSignalConsumer) {
          this.activeSignalConsumer(event.payload);
        } else if (this.vaultStore.connected) {
          this.bufferedSignalEvents.push(event.payload);
        }
      });
    }

    this.activeRelayConsumer = relayHandler;
    this.activeSignalConsumer = signalHandler;

    const pendingRelay = this.bufferedRelayEvents.splice(0);
    for (const ev of pendingRelay) {
      relayHandler(ev);
    }
    const pendingSig = this.bufferedSignalEvents.splice(0);
    for (const sig of pendingSig) {
      signalHandler(sig);
    }

    return () => {
      if (this.activeRelayConsumer === relayHandler) {
        this.activeRelayConsumer = null;
      }
      if (this.activeSignalConsumer === signalHandler) {
        this.activeSignalConsumer = null;
      }
    };
  }

  clearBufferedVaultEvents(): void {
    this.bufferedRelayEvents = [];
    this.bufferedSignalEvents = [];
  }

  activeConnection(): Promise<MiapConnectionDefaults> {
    return invoke<MiapConnectionDefaults>('miap_active_connection');
  }

  async connectRelay(input: MiapConnectRelayInput): Promise<MiapConnectRelayOut> {
    this.activeSessionIdHex = input.session_id_hex;
    return invoke<MiapConnectRelayOut>('miap_connect_relay', { input });
  }

  disconnectRelay(): Promise<void> {
    return invoke<void>('miap_disconnect_relay');
  }

  sendControl(line: string): Promise<void> {
    return invoke<void>('miap_send_control', { line });
  }

  sendEnvelope(envelopeHex: string): Promise<void> {
    return invoke<void>('miap_send_envelope', { envelopeHex });
  }

  onRelayEvent(handler: (ev: MiapWsEvent) => void): Promise<UnlistenFn> {
    return listen<MiapWsEvent>('miap-ws-event', (event) => handler(event.payload));
  }

  createSession(sessionIdHex: string, peerPublicB64: string, maxSkipped = 64): Promise<MiapStatus> {
    this.activeSessionIdHex = sessionIdHex;
    return invoke<MiapStatus>('miap_create_session', {
      input: { session_id_hex: sessionIdHex, peer_public_b64: peerPublicB64, max_skipped: maxSkipped }
    });
  }

  rotateEpoch(sessionIdHex: string, nextEpoch: number): Promise<MiapStatus> {
    return invoke<MiapStatus>('miap_rotate_epoch', { sessionIdHex, nextEpoch });
  }

  status(sessionIdHex: string): Promise<MiapStatus> {
    return invoke<MiapStatus>('miap_status', { sessionIdHex });
  }

  close(sessionIdHex: string): Promise<void> {
    return invoke<void>('miap_close_session', { sessionIdHex });
  }

  buildHello(sessionIdHex: string, ephB64: string, sig: string, kid: string): Promise<string> {
    return invoke<string>('miap_build_hello', { sessionIdHex, ephB64, sig, kid });
  }

  parseControl(line: string): Promise<{ verb: string; args: string[] }> {
    return invoke('miap_parse_control', { line });
  }

  sealEnvelope(
    sessionIdHex: string,
    payload: Uint8Array,
    flags = 0,
    ack = 0,
    counter?: number
  ): Promise<SealedEnvelopeOut> {
    return invoke<SealedEnvelopeOut>('miap_seal_envelope', {
      sessionIdHex,
      payload: Array.from(payload),
      flags,
      ack,
      counter: counter ?? null
    });
  }

  openEnvelope(sessionIdHex: string, envelopeHex: string): Promise<OpenedEnvelopeOut> {
    return invoke<OpenedEnvelopeOut>('miap_open_envelope', { sessionIdHex, envelopeHex });
  }

  generateLocalPublic(): Promise<string> {
    return invoke<string>('miap_generate_local_public');
  }

  regenerateLocalPublic(): Promise<string> {
    return invoke<string>('miap_regenerate_local_public');
  }

  encryptBucketPayload(plain: Uint8Array, origMime: string): Promise<MiapEncryptedBucketOut> {
    return invoke<MiapEncryptedBucketOut>('miap_encrypt_bucket_payload', {
      plain: Array.from(plain),
      origMime
    });
  }

  decryptBucketPayload(input: {
    cipher_bytes: Uint8Array;
    dek_b64: string;
    nonce_b64: string;
    sha256_plain: string;
    sha256_cipher?: string;
    orig_mime: string;
  }): Promise<number[]> {
    return invoke<number[]>('miap_decrypt_bucket_payload', {
      input: {
        cipher_bytes: Array.from(input.cipher_bytes),
        dek_b64: input.dek_b64,
        nonce_b64: input.nonce_b64,
        sha256_plain: input.sha256_plain,
        sha256_cipher: input.sha256_cipher || '',
        orig_mime: input.orig_mime
      }
    });
  }

  secureCopyWithTtl(secret: string, ttlSecs = 15): Promise<void> {
    return invoke<void>('miap_secure_copy_ttl', { secret, ttlSecs });
  }

  uploadBucketBytes(input: {
    bucketId: string;
    objectName: string;
    cipherBytes: number[];
    apiHost?: string;
    apiPort?: number;
    jwt?: string;
  }): Promise<any> {
    return invoke<any>('miap_upload_bucket_bytes', {
      bucketId: input.bucketId,
      objectName: input.objectName,
      cipherBytes: input.cipherBytes,
      apiHost: input.apiHost ?? null,
      apiPort: input.apiPort ?? null,
      jwt: input.jwt ?? null
    });
  }

  downloadBucketBytes(input: {
    bucketId: string;
    objectName: string;
    apiHost?: string;
    apiPort?: number;
    jwt?: string;
  }): Promise<number[]> {
    return invoke<number[]>('miap_download_bucket_bytes', {
      bucketId: input.bucketId,
      objectName: input.objectName,
      apiHost: input.apiHost ?? null,
      apiPort: input.apiPort ?? null,
      jwt: input.jwt ?? null
    });
  }

  /**
   * Conecta un MessagePort proveniente de un iframe autorizado (ej. v2consola soporte/chatroom)
   * delegando operaciones criptográficas y de transporte MIAP 1.0 al motor Rust de SDC.
   */
  async attachIframeBridgePort(port: MessagePort): Promise<void> {
    this.bridgePorts.add(port);
    port.start();

    if (!this.bridgeRelayUnlisten) {
      this.bridgeRelayUnlisten = await this.onRelayEvent(async (ev) => {
        if (ev.kind === 'envelope' && this.activeSessionIdHex) {
          try {
            const opened = await this.openEnvelope(this.activeSessionIdHex, ev.envelope_hex);
            const rawBytes = new Uint8Array(opened.payload);
            const decodedText = new TextDecoder().decode(rawBytes);
            rawBytes.fill(0);
            let parsedPayload: any = null;
            try {
              parsedPayload = JSON.parse(decodedText);
            } catch {
              parsedPayload = { v: 1, kind: 'text', body: decodedText, sent_at: Date.now() };
            }
            const status = await this.status(this.activeSessionIdHex).catch(() => null);
            this.broadcastToBridge({
              type: 'SDC_MIAP_BRIDGE_EVENT',
              event: {
                kind: 'incoming_payload',
                sessionId: this.activeSessionIdHex,
                epoch: opened.epoch,
                counter: opened.counter,
                flags: opened.flags,
                msgIdHex: opened.msg_id_hex,
                payload: parsedPayload,
                status
              }
            });
          } catch (e: any) {
            this.broadcastToBridge({
              type: 'SDC_MIAP_BRIDGE_EVENT',
              event: {
                kind: 'integrity_error',
                message: String(e?.message || e)
              }
            });
          }
          return;
        }
        this.broadcastToBridge({
          type: 'SDC_MIAP_BRIDGE_EVENT',
          event: ev
        });
      });
    }

    port.onmessage = async (msgEv: MessageEvent) => {
      const data = msgEv.data || {};
      const { reqId, action, payload } = data;
      if (!action) return;

      const reply = (ok: boolean, result?: any, error?: string, transfer: Transferable[] = []) => {
        try {
          port.postMessage({ type: 'SDC_MIAP_BRIDGE_REPLY', reqId, ok, result, error }, transfer);
        } catch {}
      };

      try {
        switch (action) {
          case 'MIAP_CONNECT_SESSION': {
            const sid = String(payload?.sessionId || '');
            this.activeSessionIdHex = sid;
            const out = await this.connectRelay({
              session_id_hex: sid,
              jwt: payload?.jwt || undefined
            });
            reply(true, out);
            break;
          }
          case 'MIAP_DISCONNECT_SESSION': {
            const sid = String(payload?.sessionId || this.activeSessionIdHex || '');
            await this.disconnectRelay().catch(() => {});
            if (sid) await this.close(sid).catch(() => {});
            reply(true, { closed: true });
            break;
          }
          case 'MIAP_SEND_TYPED_PAYLOAD': {
            const sid = String(payload?.sessionId || this.activeSessionIdHex || '');
            const flags = Number(payload?.flags ?? MIAP_FLAG_TEXT);
            const bodyJson = JSON.stringify(payload?.body ?? {});
            const encoded = new TextEncoder().encode(bodyJson);
            const sealed = await this.sealEnvelope(sid, encoded, flags, 0);
            encoded.fill(0);
            await this.sendEnvelope(sealed.envelope_hex);
            const st = await this.status(sid).catch(() => null);
            reply(true, { sealed: { epoch: sealed.epoch, counter: sealed.counter, msgIdHex: sealed.msg_id_hex }, status: st });
            break;
          }
          case 'MIAP_PING': {
            await this.sendControl('MIAP/1.0 PING');
            reply(true, { sent: true });
            break;
          }
          case 'MIAP_ENCRYPT_BUCKET': {
            const rawBuffer: ArrayBuffer = payload?.bytes;
            const origMime = String(payload?.origMime || 'application/octet-stream');
            const plain = new Uint8Array(rawBuffer);
            const out = await this.encryptBucketPayload(plain, origMime);
            plain.fill(0);
            const cipherArr = new Uint8Array(out.cipher_bytes);
            reply(true, { cipherBuffer: cipherArr.buffer, meta: out.meta }, undefined, [cipherArr.buffer]);
            break;
          }
          case 'MIAP_DECRYPT_BUCKET': {
            const cipherBuffer: ArrayBuffer = payload?.cipherBuffer;
            const plainNums = await this.decryptBucketPayload({
              cipher_bytes: new Uint8Array(cipherBuffer),
              dek_b64: String(payload?.dekB64 || ''),
              nonce_b64: String(payload?.nonceB64 || ''),
              sha256_plain: String(payload?.sha256Plain || ''),
              sha256_cipher: String(payload?.sha256Cipher || ''),
              orig_mime: String(payload?.origMime || 'application/octet-stream')
            });
            const plainArr = new Uint8Array(plainNums);
            reply(true, { plainBuffer: plainArr.buffer }, undefined, [plainArr.buffer]);
            break;
          }
          case 'MIAP_SECURE_COPY': {
            await this.secureCopyWithTtl(String(payload?.secret || ''), Number(payload?.ttlSecs ?? 15));
            reply(true, { copied: true });
            break;
          }
          case 'MIAP_STATUS': {
            const sid = String(payload?.sessionId || this.activeSessionIdHex || '');
            const st = await this.status(sid);
            reply(true, st);
            break;
          }
          default:
            reply(false, undefined, `Acción bridge desconocida: ${action}`);
        }
      } catch (e: any) {
        reply(false, undefined, String(e?.message || e));
      }
    };

    const connInfo = await this.activeConnection().catch(() => null);
    const localPub = await this.generateLocalPublic().catch(() => '');
    port.postMessage({
      type: 'SDC_MIAP_BRIDGE_READY',
      protocol: 'MIAP/1.0',
      engine: 'rust-sdc',
      localPublicB64: localPub,
      connection: connInfo,
      capabilities: ['miap-1.0', 'filebucket-crypto', 'secure-clipboard']
    });
  }

  private broadcastToBridge(msg: any): void {
    for (const port of Array.from(this.bridgePorts)) {
      try {
        port.postMessage(msg);
      } catch {
        this.bridgePorts.delete(port);
      }
    }
  }
}
