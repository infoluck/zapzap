import { GatewayConfig, WhatsAppSession, Contact, WhatsAppChat, ChatMessage } from '../types';

/**
 * Sanitizes phone numbers to standard WhatsApp format (digits only).
 * Handles Brazilian DDD/DDI automatically.
 */
export function cleanPhoneNumber(phone: string): string {
  let digits = phone.replace(/\D/g, '');
  // If Brazilian number without DDI 55, add 55
  if (digits.length === 10 || digits.length === 11) {
    digits = `55${digits}`;
  }
  return digits;
}

/**
 * Formats a raw phone string or digits into standard display format
 */
export function formatDisplayPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('55')) {
    const ddd = digits.slice(2, 4);
    const rest = digits.slice(4);
    if (rest.length === 9) {
      return `+55 (${ddd}) ${rest.slice(0, 5)}-${rest.slice(5)}`;
    } else if (rest.length === 8) {
      return `+55 (${ddd}) ${rest.slice(0, 4)}-${rest.slice(4)}`;
    }
    return `+55 ${ddd} ${rest}`;
  }
  if (digits.length >= 10) {
    return `+${digits}`;
  }
  return raw;
}

export interface SendMessageResult {
  success: boolean;
  messageId?: string;
  error?: string;
  rawResponse?: any;
}

// ---------------------------------------------------------------------------
// Estado da conexão e chamadas à Evolution (sempre via /api/whatsapp-proxy)
// ---------------------------------------------------------------------------

/**
 * Resposta do proxy já interpretada. `status` é o HTTP da Evolution (ou 503 quando o proxy do nosso servidor
 * não consegue falar com ela). `error` traz a mensagem legível quando o proxy devolve um erro nosso.
 */
interface EvoResponse {
  status: number;
  ok: boolean;
  text: string;
  json: any;
  base64: string | null;
  error?: string;
}

// ---------------------------------------------------------------------------
// Diagnóstico: registro curto do que o app fez e do que a Evolution respondeu.
// Nunca guarda a chave, o conteúdo do QR Code nem nomes de contas. Aparece no painel "Diagnóstico da conexão".
// ---------------------------------------------------------------------------
export interface DiagEvent {
  id: number;
  time: string;
  kind: 'requisição' | 'estado' | 'erro' | 'info';
  text: string;
}
const MAX_DIAG_EVENTS = 80;
let diagSeq = 0;
const diagBuffer: DiagEvent[] = [];
const diagListeners = new Set<() => void>();

export function logDiag(kind: DiagEvent['kind'], text: string) {
  diagBuffer.push({ id: ++diagSeq, time: new Date().toLocaleTimeString('pt-BR'), kind, text });
  if (diagBuffer.length > MAX_DIAG_EVENTS) diagBuffer.shift();
  diagListeners.forEach((fn) => fn());
}
export const getDiagnostics = (): DiagEvent[] => diagBuffer.slice();
export function clearDiagnostics() {
  diagBuffer.length = 0;
  diagListeners.forEach((fn) => fn());
}
export function subscribeDiagnostics(fn: () => void): () => void {
  diagListeners.add(fn);
  return () => {
    diagListeners.delete(fn);
  };
}

function summarizeCall(url: string, method: string, r: EvoResponse): string {
  let path = url;
  try {
    path = new URL(url, 'http://x').pathname;
  } catch {
    // keep as is
  }
  const parts = [`${method} ${path} → ${r.status || 'sem resposta'}`];
  const d = r.json?.data ?? r.json;
  if (r.ok && d && typeof d === 'object') {
    if (typeof d.LoggedIn === 'boolean' || typeof d.Connected === 'boolean') {
      parts.push(`Connected=${d.Connected} LoggedIn=${d.LoggedIn}`);
    } else if (typeof r.json?.instance?.state === 'string') {
      parts.push(`state=${r.json.instance.state}`);
    }
  }
  if (r.ok && path.endsWith('/qr')) parts.push(extractQr(r).qr ? 'QR presente' : 'sem QR no corpo');
  if (r.error) parts.push(r.error);
  else if (!r.ok && r.text) parts.push(r.text.replace(/\s+/g, ' ').slice(0, 90));
  return parts.join(' | ');
}

async function evoCall(url: string, method = 'GET', payload?: unknown): Promise<EvoResponse> {
  const result = await evoCallRaw(url, method, payload);
  logDiag(result.ok ? 'requisição' : 'erro', summarizeCall(url, method, result));
  return result;
}

async function evoCallRaw(url: string, method = 'GET', payload?: unknown): Promise<EvoResponse> {
  let res: Response;
  try {
    res = await fetch('/api/whatsapp-proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, method, payload }),
    });
  } catch {
    return { status: 0, ok: false, text: '', json: null, base64: null, error: 'Não foi possível falar com o servidor do aplicativo.' };
  }
  if (!res.ok) {
    return { status: res.status, ok: false, text: '', json: null, base64: null, error: `O aplicativo respondeu HTTP ${res.status}.` };
  }
  const env = await res.json().catch(() => ({}));
  const text: string = typeof env?.text === 'string' ? env.text : '';
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const status = Number(env?.status) || 0;
  return {
    status,
    ok: status >= 200 && status < 300,
    text,
    json,
    base64: typeof env?.base64 === 'string' ? env.base64 : null,
    // our own proxy errors (not configured, host blocked, network) come as {error}
    error: status >= 500 && typeof json?.error === 'string' ? json.error : undefined,
  };
}

/**
 * Dois jeitos de a Evolution se organizar:
 *  - "go": Evolution Go. Rotas na raiz (/instance/status, /instance/qr, POST /instance/connect); o token identifica a instância.
 *  - "v2": Evolution API v2. Rotas com o nome da instância (/instance/connectionState/:nome, GET /instance/connect/:nome).
 * Descobrimos uma vez por instância e lembramos, para nunca mais "adivinhar" rota por rota.
 */
type EvoApiMode = 'go' | 'v2';
const detectedModes = new Map<string, EvoApiMode>();

/**
 * "Conectado" = o WhatsApp fez login (o QR foi lido).
 * Na Evolution Go, `Connected: true` só diz que o servidor falou com o WhatsApp; quem indica login é `LoggedIn`.
 * Se existir um `LoggedIn` booleano, só ele vale. Sem ele, usamos o estado ("open"/"connected"), com
 * comparação exata: "disconnected" contém "connected" e não pode contar.
 */
function isLoggedIn(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const scopes = [payload?.data, payload?.instance, payload].filter((s) => s && typeof s === 'object');

  for (const s of scopes) {
    for (const k of ['LoggedIn', 'loggedIn', 'isLogged']) {
      if (typeof s[k] === 'boolean') return s[k];
    }
  }

  const OK_STATES = new Set(['open', 'connected', 'online', 'loggedin', 'logged_in']);
  for (const s of scopes) {
    for (const k of ['state', 'status', 'connectionStatus']) {
      if (typeof s[k] === 'string' && OK_STATES.has(s[k].trim().toLowerCase())) return true;
    }
    for (const k of ['connected', 'Connected', 'isConnected']) {
      if (typeof s[k] === 'boolean') return s[k];
    }
  }
  return false;
}

/** Lê o QR Code de qualquer formato conhecido (Evolution Go/v2/Wuzapi), sem depender de maiúsculas/minúsculas. */
function extractQr(res: EvoResponse): { qr: string | null; pairingCode: string | null } {
  if (res.base64) return { qr: res.base64, pairingCode: null };

  const entries: Array<[string, string]> = [];
  const walk = (v: unknown, key: string, depth: number) => {
    if (typeof v === 'string') entries.push([key.toLowerCase(), v.trim()]);
    else if (v && typeof v === 'object' && depth < 4) {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) walk(child, k, depth + 1);
    }
  };
  if (res.json && typeof res.json === 'object') walk(res.json, '', 0);
  else if (res.text) entries.push(['', res.text.trim()]);

  const pairingCode = entries.find(([k, v]) => k.includes('pairingcode') && v.length >= 6 && v.length <= 12)?.[1] ?? null;

  // 1) imagem pronta (data URL ou PNG em base64)
  const image = entries.find(([, v]) => v.startsWith('data:image/') || v.startsWith('iVBORw0KGgo'));
  if (image) {
    const v = image[1];
    return { qr: v.startsWith('data:image/') ? v : `data:image/png;base64,${v}`, pairingCode };
  }
  // 2) texto do QR ("2@...") — a tela desenha o QR localmente; nunca enviamos isso a serviços externos
  const raw = entries.find(([k, v]) => ['qrcode', 'code', 'qr'].includes(k) && (v.startsWith('2@') || (v.length > 40 && !/\s/.test(v))));
  return { qr: raw ? raw[1] : null, pairingCode };
}

const postgresExhausted = (res: EvoResponse) => /53300|too many clients/i.test(res.text);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface GatewayConnectionResult {
  status: 'connected' | 'disconnected' | 'qr_ready' | 'connecting';
  qrCodeBase64?: string | null;
  pairingCode?: string | null;
  phoneNumber?: string | null;
  pushName?: string | null;
  platform?: string;
  battery?: number;
  message?: string;
}

/**
 * Gateway API communication service for Evolution API, Z-API and Custom REST
 */
export const whatsappGatewayService = {
  /**
   * Checks the connection state and retrieves QR code if disconnected
   */
  /**
   * Consulta o estado da conexão (somente leitura). Com `statusOnly` faz UMA requisição (só o status), sem buscar o QR:
   * usada na consulta rápida enquanto o QR está na tela, esperando a leitura.
   */
  async checkConnectionState(
    config: GatewayConfig,
    opts: { statusOnly?: boolean } = {}
  ): Promise<GatewayConnectionResult> {
    if (config.provider === 'simulator') {
      return {
        status: 'connected',
        phoneNumber: '+55 11 97654-3210',
        pushName: 'Simulador WhatsApp Web',
        platform: 'WhatsApp Web Simulado',
      };
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const instance = encodeURIComponent(config.instanceName.trim());

    if (!baseUrl || !instance) {
      throw new Error('URL da API e Nome da Instância são obrigatórios.');
    }

    try {
      if (config.provider === 'evolution') {
        // Consulta SOMENTE de leitura. Nunca dispara /instance/connect: isso só acontece quando o usuário
        // clica em "Gerar QR Code" (um connect em loop esgotou o Postgres da Evolution: SQLSTATE 53300).
        const name = config.instanceName.trim();
        const mode = detectedModes.get(name);

        const refused = () =>
          new Error('Chave de API inválida (Erro 401/403 na Evolution API). Verifique a chave de API informada.');
        const connected = (data: any): GatewayConnectionResult => ({
          status: 'connected',
          phoneNumber: data?.data?.Phone || data?.phone || data?.owner || data?.number || 'WhatsApp Ativo',
          pushName: data?.data?.Name || data?.name || data?.profileName || 'WhatsApp Conectado',
          platform: 'WhatsApp Web (Evolution API)',
          battery: 100,
        });

        // Evolution Go (ou ainda não descoberto): rotas na raiz
        if (mode !== 'v2') {
          const st = await evoCall(`${baseUrl}/instance/status`);
          if (st.status === 401 || st.status === 403) throw refused();
          if (st.error) return { status: 'disconnected', message: st.error };

          if (st.ok) {
            detectedModes.set(name, 'go');
            if (isLoggedIn(st.json)) return connected(st.json);
            if (opts.statusOnly) return { status: 'connecting' };

            // Ainda sem login: se já existe um QR, mostra (leitura apenas)
            const qrRes = await evoCall(`${baseUrl}/instance/qr`);
            if (postgresExhausted(qrRes)) {
              return {
                status: 'disconnected',
                message: 'O PostgreSQL do servidor Evolution atingiu o limite de conexões (SQLSTATE 53300). Reinicie o container do PostgreSQL e depois o da Evolution API no Easypanel.',
              };
            }
            const { qr, pairingCode } = qrRes.ok ? extractQr(qrRes) : { qr: null, pairingCode: null };
            if (qr) {
              return { status: 'qr_ready', qrCodeBase64: qr, pairingCode, message: 'QR Code recebido. Aponte a câmera do WhatsApp.' };
            }
            return { status: 'disconnected', message: 'Sessão desconectada. Clique em "Gerar QR Code" para conectar.' };
          }
          if (st.status !== 404) {
            return { status: 'disconnected', message: `A Evolution respondeu HTTP ${st.status}.` };
          }
          // 404 nas rotas da raiz: pode ser a Evolution v2 (rotas com o nome da instância)
        }

        const cs = await evoCall(`${baseUrl}/instance/connectionState/${encodeURIComponent(name)}`);
        if (cs.status === 401 || cs.status === 403) throw refused();
        if (cs.error) return { status: 'disconnected', message: cs.error };
        if (cs.ok) {
          detectedModes.set(name, 'v2');
          if (isLoggedIn(cs.json)) return connected(cs.json);
          if (opts.statusOnly) return { status: 'connecting' };
          return { status: 'disconnected', message: 'Instância desconectada. Clique em "Gerar QR Code" para conectar.' };
        }
        detectedModes.delete(name);
        return {
          status: 'disconnected',
          message: `Não encontrei a instância "${name}" nesse servidor. Confira o nome da instância e a chave de API.`,
        };
      }

      if (config.provider === 'zapi') {
        // Z-API status
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (config.zapiClientToken) {
          headers['Client-Token'] = config.zapiClientToken;
        }

        const statusRes = await fetch(`${baseUrl}/instances/${instance}/token/${config.apiKey}/status`, {
          headers,
        });

        if (!statusRes.ok) {
          throw new Error(`Erro Z-API (${statusRes.status}): ${await statusRes.text()}`);
        }

        const statusData = await statusRes.json();
        // Z-API returns connected: boolean
        if (statusData?.connected) {
          return {
            status: 'connected',
            phoneNumber: statusData?.phone ? `+${statusData.phone}` : `Instância: ${config.instanceName}`,
            pushName: statusData?.name || 'Z-API Conectada',
            platform: 'WhatsApp Cloud (Z-API)',
            battery: 100,
          };
        } else {
          // Get QR Code
          const qrRes = await fetch(`${baseUrl}/instances/${instance}/token/${config.apiKey}/qr-code/image`, {
            headers,
          });

          if (qrRes.ok) {
            const qrData = await qrRes.json();
            return {
              status: 'qr_ready',
              qrCodeBase64: qrData?.value || qrData?.link || null,
              message: 'QR Code recebido da Z-API.',
            };
          }

          return {
            status: 'disconnected',
            message: 'Aguardando inicialização da Z-API.',
          };
        }
      }

      if (config.provider === 'custom_rest') {
        // Custom REST API ping
        const res = await fetch(`${baseUrl}/status`, {
          headers: {
            'Authorization': `Bearer ${config.apiKey}`,
            'x-api-key': config.apiKey,
          },
        });

        if (res.ok) {
          const data = await res.json();
          return {
            status: data?.status === 'connected' ? 'connected' : 'disconnected',
            phoneNumber: data?.phone || config.instanceName,
            pushName: data?.pushName || 'Custom REST Gateway',
            platform: 'Custom Gateway REST',
          };
        } else {
          throw new Error(`Custom Gateway retornou status ${res.status}`);
        }
      }

      return {
        status: 'disconnected',
        message: 'Provedor não configurado.',
      };
    } catch (err: any) {
      throw new Error(err?.message || 'Falha ao comunicar com o Gateway do WhatsApp.');
    }
  },

  /**
   * Sends real WhatsApp message using the selected Gateway API
   */
  async sendMessage(
    config: GatewayConfig,
    rawPhone: string,
    message: string
  ): Promise<SendMessageResult> {
    const cleanPhone = cleanPhoneNumber(rawPhone);

    if (config.provider === 'simulator') {
      // Simulation mode: instantly succeeds with realistic mock response
      return {
        success: true,
        messageId: `sim_msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      };
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const instance = encodeURIComponent(config.instanceName.trim());

    try {
      if (config.provider === 'evolution') {
        const trimmedKey = config.apiKey.trim();
        const evoSendHeaders: Record<string, string> = {
          'Apikey': trimmedKey,
          'Content-Type': 'application/json',
        };

        const payload = {
          number: cleanPhone,
          phone: cleanPhone,
          text: message,
          message: message,
          delay: 1200,
          linkPreview: true,
        };

        const sendRequest = async (url: string) => {
          try {
            const proxyRes = await fetch('/api/whatsapp-proxy', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                url,
                method: 'POST',
                apiKey: trimmedKey,
                payload,
              }),
            });
            if (proxyRes.ok) {
              const pData = await proxyRes.json();
              return {
                ok: pData.status >= 200 && pData.status < 300,
                status: pData.status,
                json: async () => {
                  try {
                    return JSON.parse(pData.text);
                  } catch {
                    return pData;
                  }
                },
              };
            }
          } catch {
            // fallback
          }

          return fetch(url, {
            method: 'POST',
            headers: evoSendHeaders,
            body: JSON.stringify(payload),
          });
        };

        // Try primary endpoint 1: /send/text (Evolution-Go / Wuzapi)
        let response = await sendRequest(`${baseUrl}/send/text`);

        // Fallback 1: /message/sendText/{instance} (Evolution Node v2)
        if (response.status === 404) {
          response = await sendRequest(`${baseUrl}/message/sendText/${instance}`);
        }

        // Fallback 2: Direct endpoint /message/sendText (monoinstance)
        if (response.status === 404) {
          response = await sendRequest(`${baseUrl}/message/sendText`);
        }

        // Fallback 3: Direct endpoint /message/send
        if (response.status === 404) {
          response = await sendRequest(`${baseUrl}/message/send`);
        }

        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
          return {
            success: false,
            error: data?.response?.message || data?.message || data?.error || `Erro ${response.status} na Evolution API`,
            rawResponse: data,
          };
        }

        const messageId = data?.key?.id || data?.id || data?.messageId || `evo_${Date.now()}`;
        return {
          success: true,
          messageId,
          rawResponse: data,
        };
      }

      if (config.provider === 'zapi') {
        // Z-API: POST /instances/{instance}/token/{token}/send-text
        const endpoint = `${baseUrl}/instances/${instance}/token/${config.apiKey}/send-text`;
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (config.zapiClientToken) {
          headers['Client-Token'] = config.zapiClientToken;
        }

        const response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            phone: cleanPhone,
            message: message,
          }),
        });

        const data = await response.json();

        if (!response.ok) {
          return {
            success: false,
            error: data?.message || data?.error || `Erro ${response.status} na Z-API`,
            rawResponse: data,
          };
        }

        const messageId = data?.messageId || data?.id || `zapi_${Date.now()}`;
        return {
          success: true,
          messageId,
          rawResponse: data,
        };
      }

      if (config.provider === 'custom_rest') {
        // Custom REST POST /send
        const endpoint = `${baseUrl}/send`;
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${config.apiKey}`,
            'x-api-key': config.apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            number: cleanPhone,
            message: message,
            instance: config.instanceName,
          }),
        });

        const data = await response.json();

        if (!response.ok) {
          return {
            success: false,
            error: data?.message || `Erro ${response.status} no Custom Gateway`,
            rawResponse: data,
          };
        }

        return {
          success: true,
          messageId: data?.id || data?.messageId || `custom_${Date.now()}`,
          rawResponse: data,
        };
      }

      return {
        success: false,
        error: 'Provedor de Gateway desconhecido.',
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Falha de rede ao tentar enviar para a API do WhatsApp.',
      };
    }
  },

  /**
   * Fetches real contacts from WhatsApp via Evolution API / Z-API
   */
  async fetchContacts(config: GatewayConfig): Promise<{
    success: boolean;
    contacts: Contact[];
    count: number;
    error?: string;
  }> {
    if (config.provider === 'simulator') {
      return {
        success: true,
        contacts: [],
        count: 0,
        error: 'No modo Simulador, utilize os contatos pré-carregados para testes.',
      };
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const instance = encodeURIComponent(config.instanceName.trim());
    const trimmedKey = config.apiKey.trim();

    if (!baseUrl) {
      return {
        success: false,
        contacts: [],
        count: 0,
        error: 'URL da API não informada.',
      };
    }

    const fetchHelper = async (url: string, method: string = 'GET', payload?: any) => {
      try {
        const proxyRes = await fetch('/api/whatsapp-proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url,
            method,
            apiKey: trimmedKey,
            payload,
          }),
        });
        if (proxyRes.ok) {
          const pData = await proxyRes.json();
          return {
            ok: pData.status >= 200 && pData.status < 300,
            status: pData.status,
            json: async () => {
              try {
                return JSON.parse(pData.text);
              } catch {
                return pData;
              }
            },
          };
        }
      } catch {
        // fallback to direct
      }

      return fetch(url, {
        method,
        headers: {
          'Apikey': trimmedKey,
          'Content-Type': 'application/json',
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
    };

    try {
      let rawContactsList: any[] = [];

      if (config.provider === 'evolution') {
        // Attempt 1: /user/contacts (Evolution-Go / Wuzapi - user server priority)
        let res = await fetchHelper(`${baseUrl}/user/contacts`, 'GET');

        if (!res.ok || res.status === 404) {
          // Attempt 2: /chat/findContacts/{instance} (Evolution Node v2)
          res = await fetchHelper(`${baseUrl}/chat/findContacts/${instance}`, 'POST', {});
        }

        if (!res.ok || res.status === 404) {
          // Attempt 3: /chat/findChats/{instance} (Evolution Node v2 chats)
          res = await fetchHelper(`${baseUrl}/chat/findChats/${instance}`, 'GET');
        }

        if (!res.ok || res.status === 404) {
          // Attempt 4: /chat/findContacts (Evolution single-instance)
          res = await fetchHelper(`${baseUrl}/chat/findContacts`, 'GET');
        }

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          return {
            success: false,
            contacts: [],
            count: 0,
            error: errData?.message || `Falha ao buscar contatos na API (HTTP ${res.status}).`,
          };
        }

        const resData = await res.json();
        if (Array.isArray(resData)) {
          rawContactsList = resData;
        } else if (Array.isArray(resData?.data)) {
          rawContactsList = resData.data;
        } else if (Array.isArray(resData?.contacts)) {
          rawContactsList = resData.contacts;
        } else if (Array.isArray(resData?.chats)) {
          rawContactsList = resData.chats;
        }
      } else if (config.provider === 'zapi') {
        const res = await fetchHelper(`${baseUrl}/instances/${instance}/token/${trimmedKey}/contacts`, 'GET');
        if (res.ok) {
          const data = await res.json();
          rawContactsList = Array.isArray(data) ? data : (data?.data || []);
        }
      }

      if (!rawContactsList || rawContactsList.length === 0) {
        return {
          success: true,
          contacts: [],
          count: 0,
          error: 'Nenhum contato encontrado na instância do WhatsApp.',
        };
      }

      // Format and sanitize contacts into Contact interface
      const seenPhones = new Set<string>();
      const parsedContacts: Contact[] = [];

      for (const item of rawContactsList) {
        if (!item) continue;
        const jid = String(item.Jid || item.jid || item.id || item.remoteJid || item.number || item.phone || '');

        // Exclude group chats, status broadcasts, newsletters
        if (
          jid.includes('@g.us') || 
          jid.includes('@broadcast') || 
          jid.includes('@newsletter') ||
          jid.includes('status@')
        ) {
          continue;
        }

        const digits = jid.split('@')[0].replace(/\D/g, '');
        if (!digits || digits.length < 8) continue;

        // Prevent duplicates
        if (seenPhones.has(digits)) continue;
        seenPhones.add(digits);

        const fullName = String(
          item.FullName ||
          item.fullName ||
          item.name ||
          item.PushName ||
          item.pushName ||
          item.FirstName ||
          item.firstName ||
          item.BusinessName ||
          item.businessName ||
          ''
        ).trim();

        const business = String(item.BusinessName || item.businessName || '').trim();
        const displayPhone = formatDisplayPhone(digits);
        const contactName = fullName || displayPhone;
        const firstName = String(item.FirstName || item.firstName || contactName.split(' ')[0] || '').trim();

        parsedContacts.push({
          id: `wpp_${digits}`,
          name: contactName,
          phone: displayPhone,
          profileIds: [],
          notes: business ? `Empresa: ${business}` : 'Importado do WhatsApp',
          addedAt: new Date().toISOString(),
          customData: {
            primeiro_nome: firstName,
            nome_completo: contactName,
            empresa: business,
            whatsapp_jid: jid,
          },
        });
      }

      return {
        success: true,
        contacts: parsedContacts,
        count: parsedContacts.length,
      };
    } catch (err: any) {
      return {
        success: false,
        contacts: [],
        count: 0,
        error: err?.message || 'Falha ao sincronizar contatos do WhatsApp.',
      };
    }
  },

  /**
   * Fetches real active WhatsApp conversations (chats) with their last messages, pinned status, and unread counts.
   */
  async fetchChats(config: GatewayConfig): Promise<{
    success: boolean;
    chats: WhatsAppChat[];
    count: number;
    error?: string;
  }> {
    if (config.provider === 'simulator') {
      return {
        success: true,
        chats: [],
        count: 0,
      };
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const instance = encodeURIComponent(config.instanceName.trim());
    const trimmedKey = config.apiKey.trim();

    if (!baseUrl) {
      return {
        success: false,
        chats: [],
        count: 0,
        error: 'URL da API não informada.',
      };
    }

    const fetchHelper = async (url: string, method: string = 'GET', payload?: any) => {
      try {
        const proxyRes = await fetch('/api/whatsapp-proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url,
            method,
            apiKey: trimmedKey,
            payload,
          }),
        });
        if (proxyRes.ok) {
          const pData = await proxyRes.json();
          return {
            ok: pData.status >= 200 && pData.status < 300,
            status: pData.status,
            json: async () => {
              try {
                return JSON.parse(pData.text);
              } catch {
                return pData;
              }
            },
          };
        }
      } catch {
        // fallback to direct
      }

      return fetch(url, {
        method,
        headers: {
          'Apikey': trimmedKey,
          'Content-Type': 'application/json',
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
    };

    try {
      let rawChatsList: any[] = [];

      if (config.provider === 'evolution') {
        // Attempt 1: Evolution Node v2 findChats POST with high limit to fetch full list
        let res = await fetchHelper(`${baseUrl}/chat/findChats/${instance}`, 'POST', {
          limit: 100,
          page: 1,
        });

        if (!res.ok || res.status === 404) {
          // Attempt 2: Evolution Node v2 findChats GET with limit
          res = await fetchHelper(`${baseUrl}/chat/findChats/${instance}?limit=100`, 'GET');
        }

        if (!res.ok || res.status === 404) {
          // Attempt 3: Evolution v1 findChats
          res = await fetchHelper(`${baseUrl}/chat/findChats?limit=100`, 'GET');
        }

        if (!res.ok || res.status === 404) {
          // Attempt 4: Evolution-Go / Wuzapi /chat/chats
          res = await fetchHelper(`${baseUrl}/chat/chats?limit=100`, 'GET');
        }

        if (!res.ok || res.status === 404) {
          // Attempt 5: Evolution-Go /user/chats
          res = await fetchHelper(`${baseUrl}/user/chats?limit=100`, 'GET');
        }

        if (!res.ok || res.status === 404) {
          // Attempt 6: Evolution-Go /chat/list
          res = await fetchHelper(`${baseUrl}/chat/list?limit=100`, 'GET');
        }

        if (res.ok) {
          const resData = await res.json();
          if (Array.isArray(resData)) {
            rawChatsList = resData;
          } else if (Array.isArray(resData?.data)) {
            rawChatsList = resData.data;
          } else if (Array.isArray(resData?.chats)) {
            rawChatsList = resData.chats;
          } else if (Array.isArray(resData?.records)) {
            rawChatsList = resData.records;
          }
        }
      } else if (config.provider === 'zapi') {
        const res = await fetchHelper(`${baseUrl}/instances/${instance}/token/${trimmedKey}/chats?limit=100`, 'GET');
        if (res.ok) {
          const data = await res.json();
          rawChatsList = Array.isArray(data) ? data : (data?.data || []);
        }
      } else if (config.provider === 'custom_rest') {
        const res = await fetchHelper(`${baseUrl}/chats?limit=100`, 'GET');
        if (res.ok) {
          const data = await res.json();
          rawChatsList = Array.isArray(data) ? data : (data?.data || []);
        }
      }

      if (!rawChatsList || rawChatsList.length === 0) {
        return {
          success: true,
          chats: [],
          count: 0,
          error: 'Nenhuma conversa ativa encontrada na API.',
        };
      }

      const parsedChats: WhatsAppChat[] = [];
      const seenChatIds = new Set<string>();

      for (const item of rawChatsList) {
        if (!item) continue;
        const rawJid = String(
          item.id || item.jid || item.remoteJid || item.chatId || item.number || item.phone || ''
        );
        if (!rawJid) continue;

        // Skip broadcasts, newsletters, status updates
        if (
          rawJid.includes('status@') ||
          rawJid.includes('@broadcast') ||
          rawJid.includes('@newsletter')
        ) {
          continue;
        }

        const isGroup = rawJid.includes('@g.us') || Boolean(item.isGroup);
        const digits = rawJid.split('@')[0].replace(/\D/g, '');

        const chatId = isGroup ? rawJid : (digits || rawJid);
        if (seenChatIds.has(chatId)) continue;
        seenChatIds.add(chatId);

        // Name
        const name = String(
          item.name ||
          item.pushName ||
          item.subject ||
          item.formattedTitle ||
          item.verifiedName ||
          item.FullName ||
          item.fullName ||
          (isGroup ? 'Grupo WhatsApp' : (digits ? formatDisplayPhone(digits) : rawJid))
        ).trim();

        // Pinned
        const isPinned = Boolean(
          item.isPinned ||
          item.pinned ||
          item.pin ||
          (typeof item.pinTimestamp === 'number' && item.pinTimestamp > 0) ||
          (item.pinnedTimestamp && item.pinnedTimestamp > 0)
        );

        // Muted
        const isMuted = Boolean(
          item.isMuted ||
          item.muted ||
          (item.mute && item.mute > 0) ||
          (item.muteEndTime && item.muteEndTime > 0)
        );

        // Unread
        const unreadCount = Number(item.unreadCount || item.unreadMessages || item.unread || 0);

        // Last Message extraction
        let lastMessageText = '';
        if (typeof item.lastMessage === 'string') {
          lastMessageText = item.lastMessage;
        } else if (item.lastMessage && typeof item.lastMessage === 'object') {
          const msgObj = item.lastMessage.message || item.lastMessage;
          lastMessageText =
            msgObj.conversation ||
            msgObj.extendedTextMessage?.text ||
            msgObj.imageMessage?.caption ||
            msgObj.videoMessage?.caption ||
            msgObj.documentMessage?.title ||
            (msgObj.audioMessage ? '🎤 Mensagem de áudio' : '') ||
            (msgObj.imageMessage ? '📷 Foto' : '') ||
            (msgObj.videoMessage ? '🎥 Vídeo' : '') ||
            (msgObj.stickerMessage ? '🏷️ Figurinha' : '') ||
            item.lastMessage.text ||
            item.lastMsg ||
            '';
        } else if (typeof item.lastMsg === 'string') {
          lastMessageText = item.lastMsg;
        } else if (typeof item.message === 'string') {
          lastMessageText = item.message;
        }

        // Never set "Carregando..." as a fallback last message
        if (!lastMessageText || lastMessageText.toLowerCase() === 'carregando...') {
          lastMessageText = isGroup ? 'Conversa em grupo' : 'Toque para conversar...';
        }

        // Timestamp
        let timestampStr = new Date().toISOString();
        const rawTime =
          item.lastMessageTimestamp ||
          item.conversationTimestamp ||
          item.messageTimestamp ||
          item.lastMessage?.messageTimestamp ||
          item.updatedAt ||
          item.timestamp;

        if (rawTime) {
          if (typeof rawTime === 'number') {
            const ms = rawTime < 1e11 ? rawTime * 1000 : rawTime;
            timestampStr = new Date(ms).toISOString();
          } else if (typeof rawTime === 'string') {
            const d = new Date(rawTime);
            if (!isNaN(d.getTime())) {
              timestampStr = d.toISOString();
            }
          }
        }

        const phoneDisplay = isGroup ? (name || 'Grupo WhatsApp') : (digits ? formatDisplayPhone(digits) : rawJid);

        parsedChats.push({
          id: chatId,
          name: name || phoneDisplay,
          phone: phoneDisplay,
          jid: rawJid,
          lastMessage: lastMessageText,
          lastMessageTimestamp: timestampStr,
          unreadCount: isNaN(unreadCount) ? 0 : unreadCount,
          isGroup,
          isPinned,
          isMuted,
        });
      }

      // Sort: pinned first, then by last message timestamp desc
      parsedChats.sort((a, b) => {
        if (a.isPinned && !b.isPinned) return -1;
        if (!a.isPinned && b.isPinned) return 1;
        const timeA = a.lastMessageTimestamp ? new Date(a.lastMessageTimestamp).getTime() : 0;
        const timeB = b.lastMessageTimestamp ? new Date(b.lastMessageTimestamp).getTime() : 0;
        return timeB - timeA;
      });

      return {
        success: true,
        chats: parsedChats,
        count: parsedChats.length,
      };
    } catch (err: any) {
      return {
        success: false,
        chats: [],
        count: 0,
        error: err?.message || 'Falha ao buscar conversas da API do WhatsApp.',
      };
    }
  },

  /**
   * Fetches real messages for a specific chat from the Gateway API
   */
  async fetchChatMessages(
    config: GatewayConfig,
    phoneOrJid: string
  ): Promise<{
    success: boolean;
    messages: ChatMessage[];
    error?: string;
  }> {
    if (config.provider === 'simulator') {
      return { success: true, messages: [] };
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const instance = encodeURIComponent(config.instanceName.trim());
    const trimmedKey = config.apiKey.trim();
    const cleanDigits = phoneOrJid.replace(/\D/g, '');
    const targetJid = phoneOrJid.includes('@')
      ? phoneOrJid
      : `${cleanDigits}@s.whatsapp.net`;

    const fetchHelper = async (url: string, method: string = 'GET', payload?: any) => {
      try {
        const proxyRes = await fetch('/api/whatsapp-proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url,
            method,
            apiKey: trimmedKey,
            payload,
          }),
        });
        if (proxyRes.ok) {
          const pData = await proxyRes.json();
          return {
            ok: pData.status >= 200 && pData.status < 300,
            status: pData.status,
            json: async () => {
              try {
                return JSON.parse(pData.text);
              } catch {
                return pData;
              }
            },
          };
        }
      } catch {}

      return fetch(url, {
        method,
        headers: {
          'Apikey': trimmedKey,
          'Content-Type': 'application/json',
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
    };

    try {
      let rawMsgs: any[] = [];

      if (config.provider === 'evolution') {
        // Attempt 1: Evolution Node v2 POST /chat/findMessages/{instance}
        let res = await fetchHelper(`${baseUrl}/chat/findMessages/${instance}`, 'POST', {
          where: { key: { remoteJid: targetJid } },
          limit: 50,
        });

        if (!res.ok || res.status === 404) {
          // Attempt 2: Evolution Node v2 GET /chat/findMessages/{instance}?remoteJid=...
          res = await fetchHelper(
            `${baseUrl}/chat/findMessages/${instance}?remoteJid=${encodeURIComponent(targetJid)}&limit=50`,
            'GET'
          );
        }

        if (!res.ok || res.status === 404) {
          // Attempt 3: Evolution-Go /chat/messages?chat=...
          res = await fetchHelper(
            `${baseUrl}/chat/messages?chat=${encodeURIComponent(targetJid)}`,
            'GET'
          );
        }

        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) rawMsgs = data;
          else if (Array.isArray(data?.messages)) rawMsgs = data.messages;
          else if (Array.isArray(data?.data)) rawMsgs = data.data;
          else if (Array.isArray(data?.records)) rawMsgs = data.records;
        }
      }

      const parsedMessages: ChatMessage[] = [];
      for (const m of rawMsgs) {
        if (!m) continue;
        const msgKey = m.key || {};
        const fromMe = Boolean(msgKey.fromMe || m.fromMe);
        const msgId = String(msgKey.id || m.id || `msg_${Date.now()}_${Math.random()}`);

        const msgContent = m.message || m;
        const text = String(
          msgContent.conversation ||
          msgContent.extendedTextMessage?.text ||
          msgContent.imageMessage?.caption ||
          msgContent.videoMessage?.caption ||
          msgContent.documentMessage?.title ||
          (msgContent.audioMessage ? '🎤 Mensagem de áudio' : '') ||
          (msgContent.imageMessage ? '📷 Foto' : '') ||
          (msgContent.videoMessage ? '🎥 Vídeo' : '') ||
          m.text ||
          m.body ||
          ''
        ).trim();

        if (!text) continue;

        let timestampStr = new Date().toISOString();
        const rawTime = m.messageTimestamp || m.timestamp || msgKey.timestamp;
        if (rawTime) {
          const ms = typeof rawTime === 'number' && rawTime < 1e11 ? rawTime * 1000 : Number(rawTime);
          if (!isNaN(ms)) timestampStr = new Date(ms).toISOString();
        }

        parsedMessages.push({
          id: msgId,
          chatId: phoneOrJid,
          sender: fromMe ? 'me' : 'contact',
          text,
          timestamp: timestampStr,
          status: 'read',
        });
      }

      return {
        success: true,
        messages: parsedMessages,
      };
    } catch (err: any) {
      return {
        success: false,
        messages: [],
        error: err?.message || 'Falha ao buscar mensagens.',
      };
    }
  },

  /**
   * Pins or unpins a chat in WhatsApp (Evolution API / Go)
   */
  async setChatPin(config: GatewayConfig, phoneOrJid: string, pin: boolean): Promise<boolean> {
    if (config.provider === 'simulator') return true;
    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const endpoint = pin ? `${baseUrl}/chat/pin` : `${baseUrl}/chat/unpin`;
    const cleanDigits = phoneOrJid.replace(/\D/g, '');
    const jid = phoneOrJid.includes('@') ? phoneOrJid : `${cleanDigits}@s.whatsapp.net`;

    try {
      await fetch('/api/whatsapp-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: endpoint,
          method: 'POST',
          apiKey: config.apiKey,
          payload: { chat: jid },
        }),
      });
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Requests a fresh QR Code from the gateway (triggers connect once with valid events, then polls /instance/qr)
   */
  async requestQrCode(config: GatewayConfig): Promise<GatewayConnectionResult> {
    if (config.provider === 'simulator') {
      return this.checkConnectionState(config);
    }

    try {
      if (config.provider === 'evolution') {
        const baseUrl = config.baseUrl.replace(/\/+$/, '');
        const name = config.instanceName.trim();
        const refusedMsg = 'Chave de API recusada pela Evolution (401/403). Confira a chave da sua instância.';
        const exhaustedMsg =
          'O PostgreSQL do servidor Evolution atingiu o limite de conexões (SQLSTATE 53300). Reinicie o container do PostgreSQL e depois o da Evolution API no Easypanel.';
        const connected = (data: any): GatewayConnectionResult => ({
          status: 'connected',
          phoneNumber: data?.data?.Phone || data?.phone || data?.owner || data?.number || 'WhatsApp Conectado',
          pushName: data?.data?.Name || data?.name || 'WhatsApp Web (Evolution API)',
          platform: 'WhatsApp Web (Evolution API)',
          battery: 100,
        });
        const withQr = (qr: string, pairingCode: string | null): GatewayConnectionResult => ({
          status: 'qr_ready',
          qrCodeBase64: qr,
          pairingCode,
          message: 'QR Code pronto. Aponte a câmera do WhatsApp.',
        });

        // 1) Descobre o tipo de servidor UMA vez (e lembra), em vez de tentar todas as rotas possíveis
        let mode = detectedModes.get(name);
        let status: EvoResponse | null = null;
        if (!mode) {
          const st = await evoCall(`${baseUrl}/instance/status`);
          if (st.status === 401 || st.status === 403) return { status: 'disconnected', message: refusedMsg };
          if (st.error) return { status: 'disconnected', message: st.error };
          if (st.ok) {
            mode = 'go';
            status = st;
          } else if (st.status === 404) {
            const cs = await evoCall(`${baseUrl}/instance/connectionState/${encodeURIComponent(name)}`);
            if (cs.status === 401 || cs.status === 403) return { status: 'disconnected', message: refusedMsg };
            if (cs.ok) {
              mode = 'v2';
              status = cs;
            } else {
              return {
                status: 'disconnected',
                message: `Não encontrei a instância "${name}" nesse servidor. Confira o nome da instância e a chave de API.`,
              };
            }
          } else {
            return { status: 'disconnected', message: `A Evolution respondeu HTTP ${st.status}.` };
          }
          detectedModes.set(name, mode);
        } else {
          status = await evoCall(
            mode === 'go' ? `${baseUrl}/instance/status` : `${baseUrl}/instance/connectionState/${encodeURIComponent(name)}`
          );
          if (status.status === 401 || status.status === 403) return { status: 'disconnected', message: refusedMsg };
          if (status.error) return { status: 'disconnected', message: status.error };
        }

        if (isLoggedIn(status.json)) return connected(status.json);

        // ---------- Evolution API v2: GET /instance/connect/:nome devolve o QR (uma única chamada) ----------
        if (mode === 'v2') {
          const conn = await evoCall(`${baseUrl}/instance/connect/${encodeURIComponent(name)}`);
          if (conn.error) return { status: 'disconnected', message: conn.error };
          const first = extractQr(conn);
          if (first.qr) return withQr(first.qr, first.pairingCode);

          for (let i = 0; i < 3; i++) {
            await sleep(2000);
            const cs = await evoCall(`${baseUrl}/instance/connectionState/${encodeURIComponent(name)}`);
            if (isLoggedIn(cs.json)) return connected(cs.json);
          }
          return { status: 'disconnected', message: 'A Evolution não devolveu o QR Code. Tente "Gerar QR Code" de novo em instantes.' };
        }

        // ---------- Evolution Go ----------
        // Se já existe um QR ativo, usa esse: um novo POST /instance/connect reiniciaria a sessão e invalidaria o QR
        const existing = await evoCall(`${baseUrl}/instance/qr`);
        if (postgresExhausted(existing)) return { status: 'disconnected', message: exhaustedMsg };
        const found = existing.ok ? extractQr(existing) : { qr: null, pairingCode: null };
        if (found.qr) return withQr(found.qr, found.pairingCode);

        // Uma única chamada de conexão (nunca em loop)
        const conn = await evoCall(`${baseUrl}/instance/connect`, 'POST', { subscribe: ['MESSAGE'] });
        if (conn.error) return { status: 'disconnected', message: conn.error };
        if (postgresExhausted(conn)) return { status: 'disconnected', message: exhaustedMsg };

        // Dá um tempo para o WhatsApp responder e consulta o QR (e o login) algumas vezes
        await sleep(2500);
        for (let attempt = 1; attempt <= 6; attempt++) {
          const st = await evoCall(`${baseUrl}/instance/status`);
          if (st.ok && isLoggedIn(st.json)) return connected(st.json);

          const qrRes = await evoCall(`${baseUrl}/instance/qr`);
          if (postgresExhausted(qrRes)) return { status: 'disconnected', message: exhaustedMsg };
          const { qr, pairingCode } = qrRes.ok ? extractQr(qrRes) : { qr: null, pairingCode: null };
          if (qr) return withQr(qr, pairingCode);

          if (attempt < 6) await sleep(2000);
        }
        return {
          status: 'disconnected',
          message: 'O WhatsApp ainda não liberou o QR Code. Aguarde alguns instantes e clique em "Gerar QR Code".',
        };
      }

      return this.checkConnectionState(config);
    } catch (err: any) {
      return {
        status: 'disconnected',
        message: err.message || 'Falha ao solicitar QR Code.',
      };
    }
  },

  /**
   * Request pairing code for phone number (Evolution-Go POST /instance/pair or Evolution v2)
   */
  async requestPairingCode(config: GatewayConfig, phoneNumber: string): Promise<{ success: boolean; pairingCode?: string; error?: string }> {
    if (config.provider === 'simulator') {
      return {
        success: true,
        pairingCode: 'SIMU-LATE',
      };
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const cleanPhone = cleanPhoneNumber(phoneNumber);
    const targetInstance = config.instanceName?.trim();
    const encodedTarget = targetInstance ? encodeURIComponent(targetInstance) : '';
    if (!cleanPhone || cleanPhone.length < 8) {
      return { success: false, error: 'Número de telefone inválido para pareamento.' };
    }

    try {
      if (config.provider === 'evolution') {
        const trimmedKey = config.apiKey.trim();
        const pairCandidates = [
          ...(encodedTarget ? [`${baseUrl}/instance/pair/${encodedTarget}`] : []),
          `${baseUrl}/instance/pair`,
        ];

        for (const pairUrl of pairCandidates) {
          const res = await fetch('/api/whatsapp-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: pairUrl,
              method: 'POST',
              apiKey: trimmedKey,
              payload: { phone: cleanPhone },
            }),
          });

          if (res.ok) {
            const proxyData = await res.json();
            let json: any = {};
            try {
              json = typeof proxyData.text === 'string' ? JSON.parse(proxyData.text) : proxyData;
            } catch {
              json = proxyData;
            }

            const code =
              json?.data?.PairingCode ||
              json?.data?.pairingCode ||
              json?.PairingCode ||
              json?.pairingCode ||
              json?.code ||
              json?.data?.code;

            if (code) {
              return { success: true, pairingCode: String(code) };
            }
            if (json?.error) {
              return { success: false, error: json.error };
            }
          }
        }
      }
      return { success: false, error: 'Não foi possível obter o código de pareamento. Verifique se o servidor está ativo.' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Erro ao solicitar código de pareamento' };
    }
  },

  /**
   * Disconnects / Logs out instance cleanly
   */
  async disconnectInstance(config: GatewayConfig): Promise<boolean> {
    if (config.provider === 'simulator') return true;

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const instance = encodeURIComponent(config.instanceName.trim());

    try {
      if (config.provider === 'evolution') {
        // 1. Try root /instance/logout with DELETE method (Wuzapi / Evolution-Go)
        try {
          const res = await fetch('/api/whatsapp-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: `${baseUrl}/instance/logout`,
              method: 'DELETE',
              apiKey: config.apiKey,
            }),
          });
          if (res.ok) {
            return true;
          }
        } catch {
          // fallback
        }

        // 2. Try root /instance/disconnect with POST method
        try {
          const res = await fetch('/api/whatsapp-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: `${baseUrl}/instance/disconnect`,
              method: 'POST',
              apiKey: config.apiKey,
            }),
          });
          if (res.ok) return true;
        } catch {
          // fallback
        }

        // 3. Fallback for multi-instance Evolution (/instance/logout/:instance)
        try {
          await fetch('/api/whatsapp-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: `${baseUrl}/instance/logout/${instance}`,
              method: 'DELETE',
              apiKey: config.apiKey,
            }),
          });
        } catch {
          // ignore
        }
        return true;
      }
      if (config.provider === 'zapi') {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (config.zapiClientToken) headers['Client-Token'] = config.zapiClientToken;
        await fetch(`${baseUrl}/instances/${instance}/token/${config.apiKey}/disconnect`, {
          method: 'GET',
          headers,
        });
        return true;
      }
      return true;
    } catch {
      return false;
    }
  },
};
