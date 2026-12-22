/**
 * R-100444: aviso informativo al intermediario (asesor, canal o productor) que emite,
 * cuando la solicitud pasa por mesa técnica. nest-api resuelve el correo y el nombre
 * (Sis2000, solo lectura); aquí solo se arman los identificadores y se llama al endpoint.
 * Nunca se envía al tomador y un fallo jamás corta el flujo de mesa técnica.
 */
import logger from '../../utils/logger';
import { nestMailAccepted } from './nest-mail-result';

export type IntermediaryReviewState = 'en_revision' | 'aprobada' | 'no_aprobada';

export interface IntermediaryIds {
  cgestor?: string;
  ccanalalt?: string;
  cproductor?: string;
  cusuario?: string;
}

export interface IntermediaryNoticeOutcome {
  sent: boolean;
  skipped?: string;
  to?: string;
  error?: string;
}

function nestBaseUrl(): string {
  return (process.env.NEST_API_URL || 'http://127.0.0.1:3002').replace(
    /\/$/,
    '',
  );
}

function nestApiKey(): string {
  return process.env.NEST_API_KEY || process.env.NEST_SERVICE_API_KEY || '';
}

function str(v: unknown): string {
  if (v == null) return '';
  const t = String(v).trim();
  return t;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/**
 * Identificadores de quien emite. Prefiere `snapshot.intermediario` (armado por Emisión con el
 * token verificado) y cae a `snapshot.metadataCanal`. Solo códigos: sin correos ni nombres del cliente.
 */
export function pickIntermediaryIds(snapshot: unknown): IntermediaryIds {
  const s = rec(snapshot);
  const a = rec(s.intermediario);
  const b = rec(s.metadataCanal);
  const pick = (...keys: string[]): string | undefined => {
    for (const src of [a, b]) {
      for (const k of keys) {
        const v = str(src[k]);
        if (v) return v;
      }
    }
    return undefined;
  };
  return {
    cgestor: pick('cgestor', 'cgestor_in'),
    ccanalalt: pick('ccanalalt', 'ccanalalt_in'),
    cproductor: pick('cproductor'),
    cusuario: pick('cusuario'),
  };
}

export async function sendIntermediaryReviewNotice(params: {
  estado: IntermediaryReviewState;
  snapshot: unknown;
  solicitud?: string;
  tomadorNombre?: string;
  planName?: string;
}): Promise<IntermediaryNoticeOutcome> {
  try {
    const ids = pickIntermediaryIds(params.snapshot);
    if (!ids.cgestor && !ids.ccanalalt && !ids.cproductor) {
      logger.warn(
        `[intermediary-notice] sin datos del intermediario en la solicitud ${params.solicitud ?? ''}: no se envía`,
      );
      return { sent: false, skipped: 'sin_intermediario' };
    }
    const apiKey = nestApiKey();
    if (!apiKey) {
      return { sent: false, error: 'NEST_API_KEY no configurada en nexus-api' };
    }
    const productLabel = str(rec(params.snapshot).productLabel);
    const res = await fetch(`${nestBaseUrl()}/api/v1/mail/intermediary-review-notice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        apikey: apiKey,
      },
      body: JSON.stringify({
        estado: params.estado,
        solicitud: params.solicitud,
        tomadorNombre: params.tomadorNombre,
        planName: params.planName,
        productLabel: productLabel || undefined,
        ...ids,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => ({}));
    const inner = rec(rec(body).data ?? body);
    const parsed = nestMailAccepted(res, body);
    const skipped = typeof inner.skipped === 'string' ? inner.skipped : undefined;
    const to = typeof inner.to === 'string' ? inner.to : undefined;
    if (!parsed.sent) {
      logger.warn(
        `[intermediary-notice] ${params.estado} no enviado: ${skipped ?? parsed.error}`,
      );
      return { sent: false, skipped, to, error: parsed.error };
    }
    return { sent: true, to };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`[intermediary-notice] ${msg}`);
    return { sent: false, error: msg };
  }
}
