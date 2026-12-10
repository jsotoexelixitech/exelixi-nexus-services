/**
 * Piezas de seguridad del acceso público sin código: hash de auditoría (nunca cédula, placa,
 * póliza ni IP en claro), cabeceras de no-caché/no-referrer y la cabecera de la credencial.
 */
import { createHash, createHmac, randomBytes } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

/** Cabecera donde viaja la sesión del acceso sin código: nunca en la URL ni en el cuerpo. */
export const HEADER_SESION = 'x-expediente-sesion';

export const MENSAJE_GENERICO_ACCESO =
  'No encontramos documentos pendientes con los datos indicados. Verifique su cédula o RIF y su número de póliza o placa.';
export const MENSAJE_SESION_TERMINADA =
  'Su sesión terminó. Para continuar, ingrese de nuevo su cédula o RIF y su número de póliza o placa.';
export const MENSAJE_DEMASIADOS_INTENTOS =
  'Demasiados intentos. Espere unos minutos e intente de nuevo.';
export const MENSAJE_TIPO_NO_PENDIENTE =
  'Ese documento ya fue recibido o no es necesario enviarlo.';
export const MENSAJE_ARCHIVO_NO_VALIDO =
  'No pudimos recibir el archivo. Use una foto o un PDF legible de hasta 10 MB.';
export const MENSAJE_MOTIVO_GENERICO =
  'El documento requiere ser enviado nuevamente.';

let secretoDelProceso: string | null = null;

/** Secreto de los hash: EXPEDIENTES_OTP_SECRET; sin él, uno aleatorio por proceso (solo no-prod). */
function secreto(): string {
  const env = String(process.env.EXPEDIENTES_OTP_SECRET ?? '').trim();
  if (env) return env;
  secretoDelProceso ??= randomBytes(32).toString('hex');
  return secretoDelProceso;
}

/** HMAC-SHA256 truncado a 16 caracteres: correlaciona intentos sin guardar el dato. */
export function hashAuditoria(valor: unknown): string {
  return createHmac('sha256', secreto())
    .update(String(valor ?? ''), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/** Hash simple del token de sesión (clave del limitador de cargas; no sale de memoria). */
export function hashClave(valor: unknown): string {
  return createHash('sha256')
    .update(String(valor ?? ''), 'utf8')
    .digest('hex');
}

/** Sin caché, sin referrer, sin indexar: las respuestas públicas llevan datos del asegurado. */
export function cabecerasPublicas(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}

/** Credencial de la sesión desde la cabecera (nunca de la URL). */
export function sesionDeCabecera(req: Request): string {
  const v = req.headers[HEADER_SESION];
  return (Array.isArray(v) ? v[0] : (v ?? '')).toString().trim();
}
