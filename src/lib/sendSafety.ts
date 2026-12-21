import { AntiBanSettings, Campaign, CampaignLogItem, ChatMessage, Contact } from '../types';

/**
 * Regras de segurança do envio em massa: limites de volume, aquecimento, horário permitido,
 * parada automática por falhas e lista de quem pediu para sair.
 * Tudo aqui é função pura (sem tela e sem rede) para poder ser testada.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------
// Histórico de envios
// ---------------------------------------------------------------------------
type LogLike = Pick<CampaignLogItem, 'id' | 'status' | 'timestamp'>;

/** Junta os envios de todas as campanhas com os da campanha em andamento (sem contar duas vezes). */
export function collectSendLogs(campaigns: Pick<Campaign, 'logs'>[], activeLogs: LogLike[] = []): LogLike[] {
  const byId = new Map<string, LogLike>();
  for (const c of campaigns) for (const l of c.logs || []) byId.set(l.id, l);
  for (const l of activeLogs) byId.set(l.id, l);
  return [...byId.values()];
}

/** Tentativas (sucesso ou falha) feitas dentro da janela. Falhas também contam: o servidor do WhatsApp as vê. */
function attemptTimes(logs: LogLike[], now: number, windowMs: number): number[] {
  return logs
    .filter((l) => l.status === 'success' || l.status === 'failed')
    .map((l) => new Date(l.timestamp).getTime())
    .filter((t) => Number.isFinite(t) && t <= now && now - t < windowMs)
    .sort((a, b) => a - b);
}

export const countSends = (logs: LogLike[], now: number, windowMs: number) => attemptTimes(logs, now, windowMs).length;

// ---------------------------------------------------------------------------
// Aquecimento: o limite diário começa baixo e dobra a cada dia desde o primeiro envio
// ---------------------------------------------------------------------------
export const WARMUP_BASE = 20;

export function effectiveDailyCap(
  settings: Pick<AntiBanSettings, 'dailyLimit' | 'warmupEnabled'>,
  logs: LogLike[],
  now: number
): { cap: number; warmupDay: number; limitedByWarmup: boolean } {
  const times = logs
    .filter((l) => l.status === 'success' || l.status === 'failed')
    .map((l) => new Date(l.timestamp).getTime())
    .filter((t) => Number.isFinite(t) && t <= now);
  const first = times.length ? Math.min(...times) : now;
  const warmupDay = Math.floor((now - first) / DAY_MS);

  if (!settings.warmupEnabled) return { cap: settings.dailyLimit, warmupDay, limitedByWarmup: false };
  const warm = WARMUP_BASE * 2 ** Math.min(warmupDay, 12);
  return { cap: Math.min(settings.dailyLimit, warm), warmupDay, limitedByWarmup: warm < settings.dailyLimit };
}

// ---------------------------------------------------------------------------
// Horário permitido
// ---------------------------------------------------------------------------
const toMinutes = (hhmm: string): number => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
};

export function isWithinWindow(
  settings: Pick<AntiBanSettings, 'sendWindowEnabled' | 'sendWindowStart' | 'sendWindowEnd'>,
  now: Date
): { ok: boolean; nextOpen?: Date } {
  if (!settings.sendWindowEnabled) return { ok: true };
  const start = toMinutes(settings.sendWindowStart);
  const end = toMinutes(settings.sendWindowEnd);
  if (start === end) return { ok: true }; // 24 h
  const m = now.getHours() * 60 + now.getMinutes();
  const ok = start < end ? m >= start && m < end : m >= start || m < end; // aceita janela que vira a meia-noite
  if (ok) return { ok: true };

  const next = new Date(now);
  next.setHours(Math.floor(start / 60), start % 60, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return { ok: false, nextOpen: next };
}

const formatWhen = (d: Date, now: Date) => {
  const sameDay = d.toDateString() === now.toDateString();
  return d.toLocaleString('pt-BR', sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};

// ---------------------------------------------------------------------------
// Pode enviar agora?
// ---------------------------------------------------------------------------
export interface SendGate {
  ok: boolean;
  /** window/daily: a campanha deve ser pausada. hourly: espera curta (no máximo 1 h) e continua. */
  kind?: 'window' | 'daily' | 'hourly';
  waitSeconds?: number;
  message?: string;
}

export function checkSendGate(settings: AntiBanSettings, logs: LogLike[], nowMs: number = Date.now()): SendGate {
  const now = new Date(nowMs);

  const win = isWithinWindow(settings, now);
  if (!win.ok && win.nextOpen) {
    return {
      ok: false,
      kind: 'window',
      waitSeconds: Math.max(1, Math.ceil((win.nextOpen.getTime() - nowMs) / 1000)),
      message: `Fora do horário permitido de envio (${settings.sendWindowStart} às ${settings.sendWindowEnd}). Pode voltar a enviar às ${formatWhen(win.nextOpen, now)}.`,
    };
  }

  const { cap, warmupDay, limitedByWarmup } = effectiveDailyCap(settings, logs, nowMs);
  const day = attemptTimes(logs, nowMs, DAY_MS);
  if (day.length >= cap) {
    const frees = new Date(day[0] + DAY_MS);
    return {
      ok: false,
      kind: 'daily',
      waitSeconds: Math.max(1, Math.ceil((frees.getTime() - nowMs) / 1000)),
      message: `Limite de ${cap} mensagens em 24 h atingido${limitedByWarmup ? ` (aquecimento do número: dia ${warmupDay + 1})` : ''}. O próximo envio fica liberado às ${formatWhen(frees, now)}.`,
    };
  }

  const hour = attemptTimes(logs, nowMs, HOUR_MS);
  if (hour.length >= settings.hourlyLimit) {
    const frees = new Date(hour[0] + HOUR_MS);
    return {
      ok: false,
      kind: 'hourly',
      waitSeconds: Math.max(1, Math.ceil((frees.getTime() - nowMs) / 1000)),
      message: `Limite de ${settings.hourlyLimit} mensagens por hora atingido. Continua sozinho às ${formatWhen(frees, now)}.`,
    };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Falhas seguidas (sinal de que o WhatsApp caiu ou o número foi limitado)
// ---------------------------------------------------------------------------
/** Erro que é só do número de destino (não tem WhatsApp / inválido): não indica problema na conexão. */
export function isInvalidNumberError(error?: string | null): boolean {
  if (!error) return false;
  return /not registered|not on whatsapp|n[aã]o (est[aá] )?(registrad|cadastrad)|invalid (number|jid|phone)|n[uú]mero inv[aá]lido|exists"?\s*:\s*false/i.test(error);
}

/**
 * Falhas seguidas no fim do histórico. Falhas só do número (sem WhatsApp) são ignoradas: não contam
 * nem interrompem a sequência, porque o envio seguinte mostra se a conexão está mesmo com problema.
 */
export function consecutiveFailures(logs: Pick<CampaignLogItem, 'status' | 'error'>[]): number {
  let n = 0;
  for (let i = logs.length - 1; i >= 0 && logs[i].status === 'failed'; i--) {
    if (!isInvalidNumberError(logs[i].error)) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Quem pediu para sair
// ---------------------------------------------------------------------------
export const OPT_OUT_KEY = 'optout_em';

export const isOptedOut = (c: Pick<Contact, 'customData'>): boolean => Boolean(c.customData?.[OPT_OUT_KEY]);

export function withOptOut<T extends Pick<Contact, 'customData'>>(c: T, out: boolean, when: Date = new Date()): T {
  const data = { ...(c.customData || {}) };
  if (out) data[OPT_OUT_KEY] = when.toISOString();
  else delete data[OPT_OUT_KEY];
  return { ...c, customData: data };
}

const normalizeText = (t: string) =>
  t
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// A mensagem INTEIRA precisa ser um destes pedidos (evita marcar quem só escreveu "não quero saber disso agora")
const OPT_OUT_PHRASES = new Set([
  'sair', 'parar', 'pare', 'stop', 'cancelar', 'cancela', 'descadastrar', 'remover', 'remova',
  'me remova', 'me remove', 'quero sair', 'quero parar', 'nao quero', 'nao quero mais',
  'nao tenho interesse', 'sem interesse',
]);

export const isOptOutMessage = (text: string) => OPT_OUT_PHRASES.has(normalizeText(text));

/** Os 8 últimos dígitos identificam o telefone mesmo com/sem DDI e com/sem o nono dígito. */
const phoneKey = (v: string) => v.replace(/\D/g, '').slice(-8);

/** Contatos (por id) cuja conversa tem uma mensagem recebida pedindo para sair. */
export function detectOptOutIds(contacts: Contact[], messagesByChat: Record<string, ChatMessage[]>): string[] {
  const requested = new Set<string>();
  for (const [chatId, msgs] of Object.entries(messagesByChat || {})) {
    if (chatId.includes('@g.us')) continue; // grupos não
    if ((msgs || []).some((m) => m.sender === 'contact' && isOptOutMessage(m.text || ''))) {
      const key = phoneKey(chatId);
      if (key.length === 8) requested.add(key);
    }
  }
  if (requested.size === 0) return [];
  return contacts.filter((c) => !isOptedOut(c) && requested.has(phoneKey(c.phone))).map((c) => c.id);
}

/** Contatos (por id) cujos telefones aparecem em um texto colado (um número por linha, vírgula etc.). */
export function matchContactsByPhones(contacts: Contact[], pasted: string): string[] {
  const keys = new Set(
    pasted
      .split(/[\n,;]+/)
      .map((p) => phoneKey(p))
      .filter((k) => k.length === 8)
  );
  return contacts.filter((c) => keys.has(phoneKey(c.phone))).map((c) => c.id);
}
