/**
 * flow-session-key.ts — prueba de pertenencia a una sesión del flujo (bridge inter-módulo).
 *
 * El `sid` es el id secuencial de `cotizacion`, así que por sí solo no prueba nada. Al crear la sesión Nexus
 * entrega una clave no adivinable (HMAC del sid con TENANT_TOKEN_SECRET) en las URLs que arma (`&fk=`) y en la
 * respuesta de start/start-from-token. Los módulos la devuelven en la cabecera `x-flow-key` (o `?fk=`) al llamar
 * session/save/done/navigate.
 *
 * FLOW_SESSION_KEY_REQUIRED=true  → sin clave válida: 401/403.
 * (sin la variable)               → compatibilidad con fronts que aún no la mandan: la petición pasa, pero la
 *                                   respuesta nunca incluye tokens; una clave presente e inválida siempre es 403.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import logger from './logger';

export const FLOW_KEY_HEADER = 'x-flow-key';
export const FLOW_KEY_PARAM = 'fk';

export function flowSessionKey(sid: string): string {
  return createHmac('sha256', env.TENANT_TOKEN_SECRET)
    .update(`flow-session:${sid}`)
    .digest('base64url');
}

export function isValidFlowSessionKey(sid: string, key: unknown): boolean {
  if (typeof key !== 'string' || !key) return false;
  const a = Buffer.from(flowSessionKey(sid));
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Query que Nexus agrega a las URLs de los módulos: sid + clave de la sesión. */
export function flowSidQuery(sid: string): string {
  return `&sid=${sid}&${FLOW_KEY_PARAM}=${flowSessionKey(sid)}`;
}

export function flowSessionKeyRequired(): boolean {
  return process.env.FLOW_SESSION_KEY_REQUIRED === 'true';
}

/** Campos de `data` que son credenciales: no salen en una respuesta sin prueba de pertenencia. */
const CAMPOS_TOKEN = ['nexus_token', 'access_token', 'accessUrl'];

export function redactFlowData(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...data };
  for (const k of CAMPOS_TOKEN) delete out[k];
  return out;
}

export type FlowRequest = Request & { flowKeyVerified?: boolean };

/** Guard de /api/flow/{session,save,done,navigate}/:sid. */
export function flowSessionGuard(
  req: FlowRequest,
  res: Response,
  next: NextFunction,
): void {
  const sid = String(req.params.sid ?? '');
  const raw = req.headers[FLOW_KEY_HEADER] ?? req.query[FLOW_KEY_PARAM];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (key) {
    if (!isValidFlowSessionKey(sid, key)) {
      logger.warn(`[flow] clave de sesión inválida sid=${sid} — IP: ${req.ip}`);
      res
        .status(403)
        .json({ success: false, message: 'Clave de sesión inválida.' });
      return;
    }
    req.flowKeyVerified = true;
    next();
    return;
  }
  if (flowSessionKeyRequired()) {
    logger.warn(`[flow] sesión sin clave sid=${sid} — IP: ${req.ip}`);
    res.status(401).json({
      success: false,
      message: 'Se requiere la clave de la sesión (x-flow-key).',
    });
    return;
  }
  req.flowKeyVerified = false;
  next();
}
