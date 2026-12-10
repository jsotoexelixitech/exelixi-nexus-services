/**
 * Sesión corta de la página pública de carga (8-dic-2026).
 *
 * El link del correo vive días (EXPEDIENTES_LINK_DIAS) y se comparte con puntos de venta en la
 * calle. La página lo cambia por una sesión de minutos (EXPEDIENTES_SESION_MINUTOS) y lo quita de
 * la barra de direcciones; si la página queda abierta, la sesión vence y hay que volver a abrir
 * el link (que da una sesión nueva mientras siga vigente).
 *
 * Sin tabla nueva: la sesión es `s1.<enlaceId>.<expiraMs>.<firma>` con HMAC-SHA256 del secreto
 * del servidor. Cada uso vuelve a validar el enlace en la base (revocado, usado o vencido corta
 * también las sesiones abiertas). Nunca dura más que el enlace.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { AppError } from '../../utils/app-error';

export type CodigoAcceso =
  | 'enlace_invalido'
  | 'enlace_usado'
  | 'enlace_vencido'
  | 'enlace_revocado'
  | 'sesion_vencida'
  | 'datos_no_coinciden'
  | 'tipo_no_pendiente'
  | 'archivo_no_valido'
  | 'demasiados_intentos';

/** Error del acceso público con `code` estable para el portal (el texto puede cambiar). */
export class ErrorAcceso extends AppError {
  constructor(
    message: string,
    statusCode: number,
    public readonly code: CodigoAcceso,
  ) {
    super(message, statusCode);
  }
}

export const MENSAJE_SESION_VENCIDA =
  'Por seguridad, la página se cerró. Abra de nuevo el enlace que le enviamos.';

const RE_SESION = /^s1\.(\d{1,12})\.(\d{10,13})\.([A-Za-z0-9_-]{43})$/;

let secretoDelProceso: string | null = null;

function secreto(): string {
  const env = String(
    process.env.EXPEDIENTES_OTP_SECRET || process.env.JWT_SECRET || '',
  ).trim();
  if (env) return env;
  // Sin secreto configurado: uno aleatorio por proceso (las sesiones caen al reiniciar), nunca uno
  // fijo escrito en el código.
  secretoDelProceso ??= randomBytes(32).toString('hex');
  return secretoDelProceso;
}

function firma(enlaceId: number, expiraMs: number): string {
  return createHmac('sha256', secreto())
    .update(`sesion|s1|${enlaceId}|${expiraMs}`, 'utf8')
    .digest('base64url');
}

/** ¿Es una sesión (y no el token del link)? El token del link nunca lleva puntos. */
export function esSesion(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('s1.');
}

export function crearSesion(
  enlaceId: number,
  enlaceExpiraEn: Date,
  minutos: number,
  ahora: Date = new Date(),
): { sesion: string; expiraEn: Date; minutos: number } {
  const expiraMs = Math.min(
    ahora.getTime() + minutos * 60_000,
    enlaceExpiraEn.getTime(),
  );
  return {
    sesion: `s1.${enlaceId}.${expiraMs}.${firma(enlaceId, expiraMs)}`,
    expiraEn: new Date(expiraMs),
    minutos: Math.max(0, Math.ceil((expiraMs - ahora.getTime()) / 60_000)),
  };
}

export type LecturaSesion =
  | { ok: true; enlaceId: number; expiraEn: Date }
  | { ok: false; motivo: 'formato' | 'firma' | 'vencida' };

export function leerSesion(
  sesion: string,
  ahora: Date = new Date(),
): LecturaSesion {
  const m = RE_SESION.exec(sesion);
  if (!m) return { ok: false, motivo: 'formato' };
  const enlaceId = Number(m[1]);
  const expiraMs = Number(m[2]);
  const esperada = Buffer.from(firma(enlaceId, expiraMs), 'utf8');
  const recibida = Buffer.from(m[3], 'utf8');
  if (
    esperada.length !== recibida.length ||
    !timingSafeEqual(esperada, recibida)
  ) {
    return { ok: false, motivo: 'firma' };
  }
  if (expiraMs <= ahora.getTime()) return { ok: false, motivo: 'vencida' };
  return { ok: true, enlaceId, expiraEn: new Date(expiraMs) };
}
