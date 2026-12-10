/**
 * Enlace firmado del asegurado, carga multipart (sin dependencias nuevas) y
 * reenvío del archivo al endpoint interno del OCR, que es quien lo guarda.
 */
import { createHash, randomBytes } from 'crypto';
import { Readable, Transform } from 'stream';
import type { Request } from 'express';
import { AppError } from '../../utils/app-error';
import { ocrInternalConfig, ocrTimeoutMs } from './expedientes.env';

// ─── Token del enlace ───────────────────────────────────────────────────────

/** 32 bytes aleatorios en base64url (43 caracteres). Solo se guarda el hash. */
export function generarToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Una cédula, un número de póliza o cualquier texto corto nunca pasa este filtro. */
export function formatoTokenValido(token: unknown): token is string {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

// ─── Archivos ───────────────────────────────────────────────────────────────

export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export interface ArchivoCargado {
  buffer: Buffer;
  filename: string;
  mimetype: 'image/jpeg' | 'image/png' | 'image/heic' | 'application/pdf';
  size: number;
}

/** Extensión del archivo según el tipo detectado por sus primeros bytes. */
const EXTENSION_POR_TIPO: Record<ArchivoCargado['mimetype'], string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/heic': '.heic',
  'application/pdf': '.pdf',
};

const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1',
]);

/** Tipo real por firma (no se confía en el nombre ni en el content-type). */
export function detectarTipoArchivo(
  buf: Buffer,
): ArchivoCargado['mimetype'] | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === '%PDF')
    return 'application/pdf';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1').toLowerCase();
    if (HEIC_BRANDS.has(brand)) return 'image/heic';
  }
  return null;
}

/**
 * Lee multipart/form-data con el parser nativo de Node (undici), con tope de
 * tamaño en el flujo. Devuelve el campo `file` y los campos de texto.
 */
export async function leerMultipart(
  req: Request,
  opts: { maxBytes?: number } = {},
): Promise<{ file: ArchivoCargado; fields: Record<string, string> }> {
  const ctype = String(req.headers['content-type'] ?? '');
  if (!ctype.toLowerCase().startsWith('multipart/form-data')) {
    throw new AppError('Envíe el archivo como multipart/form-data.', 400);
  }
  const maxFile = opts.maxBytes ?? MAX_FILE_BYTES;
  const maxBody = maxFile + 1024 * 1024;
  const maxMb = Math.round(maxFile / (1024 * 1024));
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBody) {
    throw new AppError(`El archivo supera el máximo de ${maxMb} MB.`, 413);
  }

  let total = 0;
  let excedido = false;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      if (total > maxBody) {
        excedido = true;
        cb(new Error('limite'));
        return;
      }
      cb(null, chunk);
    },
  });
  const body = Readable.toWeb(req.pipe(limiter)) as unknown as ReadableStream;

  let form: FormData;
  try {
    const webReq = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-type': ctype },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    form = await webReq.formData();
  } catch {
    if (excedido)
      throw new AppError(`El archivo supera el máximo de ${maxMb} MB.`, 413);
    throw new AppError('No se pudo leer el archivo enviado.', 400);
  }

  const fields: Record<string, string> = {};
  let file: File | null = null;
  form.forEach((value, key) => {
    if (typeof value === 'string') {
      if (value.length <= 200) fields[key] = value;
    } else if (key === 'file' && !file) {
      file = value as File;
    }
  });
  if (!file) throw new AppError('Falta el archivo (campo file).', 400);
  const f = file as File;
  if (f.size === 0) throw new AppError('El archivo está vacío.', 400);
  if (f.size > maxFile) {
    throw new AppError(`El archivo supera el máximo de ${maxMb} MB.`, 413);
  }
  const buffer = Buffer.from(await f.arrayBuffer());
  const mimetype = detectarTipoArchivo(buffer);
  if (!mimetype) {
    throw new AppError('Formato no permitido. Use JPG, PNG, HEIC o PDF.', 415);
  }
  // La extensión sale del tipo DETECTADO por contenido, nunca de la que manda el cliente:
  // un «cedula.html» que empiece con %PDF no puede quedar servido como HTML por el OCR.
  const nombreBase =
    String(f.name || 'documento')
      .replace(/\.[^.]*$/, '')
      .replace(/[^\w\- ]/g, '_')
      .slice(0, 110) || 'documento';
  const filename = `${nombreBase}${EXTENSION_POR_TIPO[mimetype]}`;
  return { file: { buffer, filename, mimetype, size: buffer.length }, fields };
}

// ─── OCR interno ────────────────────────────────────────────────────────────

export interface OcrLectura {
  extraido?: Record<string, unknown>;
  /** 0 | 0.5 | 1 */
  confianza?: number;
  motivo?: string;
  proveedor?: string;
  /** 'tecnica' = sin lectura real (se reintenta); 'tipo_documento' = no es el documento pedido. */
  falla?: string;
  /** Auditoría (OCR v1.3): modelo de Gemini que leyó y los intentados en la cadena. */
  modelo?: string;
  modelos?: { modelo: string; resultado: string }[];
}

export interface OcrDocumentoResultado {
  ref: string | null;
  /** SHA-256 del archivo guardado (OCR v1.2; null si el OCR aún no lo envía). */
  hash?: string | null;
  /** 'poliza' = carpeta de la póliza; 'pendiente' = carpeta temporal del OCR. */
  ubicacion: string | null;
  ocr: OcrLectura | null;
}

export class OcrNoConfiguradoError extends Error {
  constructor() {
    super('OCR_INTERNAL_URL / EXPEDIENTE_INTERNAL_KEY no configurados');
  }
}

/** 400 / 413 / 422 del OCR: el archivo es el problema (se informa al usuario). */
export class OcrRechazoError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function mensajeOcr(body: Record<string, unknown>, fallback: string): string {
  const m = body.message ?? body.error;
  return typeof m === 'string' && m.trim() ? m.trim().slice(0, 200) : fallback;
}

/**
 * POST {OCR_INTERNAL_URL}/api/internal/expedientes/documento
 * multipart: file, tipo, cnpoliza, cnrecibo, documento, empresaId, empresaNombre?
 * header x-expediente-key. Responde { ok, ref, ubicacion, ocr: { extraido, confianza, motivo?, proveedor } }.
 * Errores: 401 / 503 (sin clave) = técnicos; 400 / 413 / 422 = archivo rechazado.
 * La lectura con el modelo pro puede tardar minutos: timeout EXPEDIENTES_OCR_TIMEOUT_MS (240 s).
 */
export async function enviarDocumentoAlOcr(params: {
  file: ArchivoCargado;
  tipo: string;
  cnpoliza: string;
  cnrecibo?: string | null;
  documento?: string | null;
  empresaId: number;
  empresaNombre?: string | null;
  /** Cédula o RIF en el mismo documento (patrimoniales). */
  aceptaRif?: boolean;
  /**
   * 8-dic: solo guardar el archivo, sin leerlo con IA (la lectura va después con /analizar). Un
   * OCR anterior ignora el campo y lo lee como siempre (responde `ocr`).
   */
  soloGuardar?: boolean;
}): Promise<OcrDocumentoResultado> {
  const cfg = ocrInternalConfig();
  if (!cfg) throw new OcrNoConfiguradoError();
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(params.file.buffer)], {
      type: params.file.mimetype,
    }),
    params.file.filename,
  );
  form.append('tipo', params.tipo);
  form.append('cnpoliza', params.cnpoliza);
  form.append('cnrecibo', params.cnrecibo ?? '');
  form.append('documento', params.documento ?? '');
  form.append('empresaId', String(params.empresaId));
  if (params.empresaNombre) form.append('empresaNombre', params.empresaNombre);
  if (params.aceptaRif) form.append('aceptaRif', '1');
  if (params.soloGuardar) form.append('soloGuardar', '1');

  const res = await fetch(`${cfg.url}/api/internal/expedientes/documento`, {
    method: 'POST',
    headers: { 'x-expediente-key': cfg.key, Accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(ocrTimeoutMs()),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 413) {
    throw new OcrRechazoError(413, 'El archivo supera el máximo de 25 MB.');
  }
  if (res.status === 400 || res.status === 422) {
    throw new OcrRechazoError(
      res.status,
      mensajeOcr(body, 'El documento no es válido. Intente con otra imagen.'),
    );
  }
  if (!res.ok || body.ok === false) {
    throw new Error(`OCR respondió HTTP ${res.status}`);
  }
  const ocr =
    body.ocr && typeof body.ocr === 'object'
      ? (body.ocr as OcrDocumentoResultado['ocr'])
      : null;
  return {
    ref: typeof body.ref === 'string' ? body.ref : null,
    hash: typeof body.hash === 'string' ? body.hash : null,
    ubicacion: typeof body.ubicacion === 'string' ? body.ubicacion : null,
    ocr,
  };
}

/** Error del análisis de un documento ya guardado (técnico: se reintenta con espera creciente). */
export class OcrAnalisisError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

export interface OcrAnalisisResultado {
  ref: string;
  hash: string | null;
  ocr: OcrLectura | null;
}

/**
 * Validación automática con IA: POST {OCR_INTERNAL_URL}/api/internal/expedientes/analizar
 * JSON { ref, tipo, aceptaRif? } con x-expediente-key. El OCR lee el archivo YA guardado en
 * EXPEDIENTES_ROOT/ref (sin copiarlo ni moverlo) y responde { ok, ref, hash, ocr }.
 * Timeout EXPEDIENTES_OCR_TIMEOUT_MS (240 s) por llamada. Cualquier respuesta no 200 es error
 * técnico (OcrAnalisisError).
 */
export async function analizarEnOcr(params: {
  ref: string;
  tipo: string;
  aceptaRif?: boolean;
}): Promise<OcrAnalisisResultado> {
  const cfg = ocrInternalConfig();
  if (!cfg) throw new OcrNoConfiguradoError();
  const res = await fetch(`${cfg.url}/api/internal/expedientes/analizar`, {
    method: 'POST',
    headers: {
      'x-expediente-key': cfg.key,
      'content-type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      ref: params.ref,
      tipo: params.tipo,
      ...(params.aceptaRif ? { aceptaRif: true } : {}),
    }),
    signal: AbortSignal.timeout(ocrTimeoutMs()),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok !== true) {
    throw new OcrAnalisisError(
      res.status,
      typeof body.code === 'string' ? body.code.slice(0, 64) : null,
      mensajeOcr(body, `OCR respondió HTTP ${res.status}`),
    );
  }
  return {
    ref: params.ref,
    hash: typeof body.hash === 'string' ? body.hash.slice(0, 64) : null,
    ocr:
      body.ocr && typeof body.ocr === 'object'
        ? (body.ocr as OcrLectura)
        : null,
  };
}

export interface OcrLocalizacion {
  /** 'poliza' = carpeta de la póliza; 'pendiente' = carpeta temporal de la cédula; null = sin rastro. */
  ubicacion: 'poliza' | 'pendiente' | null;
  /** Carpeta relativa a EXPEDIENTES_ROOT. */
  carpeta: string | null;
  /** Clave del documento (cedula, licencia…) → ref relativo a EXPEDIENTES_ROOT. */
  documentos: Record<string, string>;
}

/**
 * Conciliación de pólizas sin datos del expediente: POST {OCR_INTERNAL_URL}/api/internal/expedientes/localizar
 * JSON { cnpoliza, cnrecibo?, cedulas, empresaId } con x-expediente-key. Solo lectura en el OCR.
 * Cualquier respuesta no 200 (o sin OCR configurado) lanza: el llamador no descarta nada y reintenta.
 */
export async function localizarEnOcr(params: {
  cnpoliza: string;
  cnrecibo?: string | null;
  cedulas: string[];
  empresaId: number;
}): Promise<OcrLocalizacion> {
  const cfg = ocrInternalConfig();
  if (!cfg) throw new OcrNoConfiguradoError();
  const res = await fetch(`${cfg.url}/api/internal/expedientes/localizar`, {
    method: 'POST',
    headers: {
      'x-expediente-key': cfg.key,
      'content-type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      cnpoliza: params.cnpoliza,
      cnrecibo: params.cnrecibo ?? '',
      cedulas: params.cedulas,
      empresaId: String(params.empresaId),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok !== true) {
    throw new OcrAnalisisError(
      res.status,
      typeof body.code === 'string' ? body.code.slice(0, 64) : null,
      mensajeOcr(body, `OCR respondió HTTP ${res.status}`),
    );
  }
  const ubicacion =
    body.ubicacion === 'poliza' || body.ubicacion === 'pendiente'
      ? body.ubicacion
      : null;
  const documentos: Record<string, string> = {};
  const raw =
    body.documentos && typeof body.documentos === 'object'
      ? (body.documentos as Record<string, unknown>)
      : {};
  for (const [clave, ref] of Object.entries(raw)) {
    if (/^[a-z_]{2,32}$/.test(clave) && typeof ref === 'string' && ref.trim())
      documentos[clave] = ref.trim().slice(0, 500);
  }
  return {
    ubicacion,
    carpeta:
      ubicacion && typeof body.carpeta === 'string'
        ? body.carpeta.slice(0, 500)
        : null,
    documentos,
  };
}

export interface HuellaArchivo {
  existe: boolean;
  hash: string | null;
}

/** Máximo de rutas por llamada a la ruta de huellas del OCR. */
export const MAX_HUELLAS_OCR = 100;

/**
 * Huellas sha256 de archivos YA guardados: POST {OCR_INTERNAL_URL}/api/internal/expedientes/huellas
 * JSON { refs } (hasta 100). Solo lectura y sin IA. Devuelve ref -> { existe, hash }. Cualquier
 * respuesta no 200 es error (el llamador no cambia nada y reintenta después).
 */
export async function huellasEnOcr(
  refs: string[],
): Promise<Map<string, HuellaArchivo>> {
  const cfg = ocrInternalConfig();
  if (!cfg) throw new OcrNoConfiguradoError();
  if (refs.length === 0) return new Map();
  if (refs.length > MAX_HUELLAS_OCR)
    throw new Error(`Máximo ${MAX_HUELLAS_OCR} rutas por consulta de huellas.`);
  const res = await fetch(`${cfg.url}/api/internal/expedientes/huellas`, {
    method: 'POST',
    headers: {
      'x-expediente-key': cfg.key,
      'content-type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ refs }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok !== true || !Array.isArray(body.resultados)) {
    throw new Error(`OCR (huellas) respondió HTTP ${res.status}`);
  }
  const out = new Map<string, HuellaArchivo>();
  for (const raw of body.resultados as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.ref !== 'string') continue;
    const hash = typeof r.hash === 'string' ? r.hash.slice(0, 64) : null;
    out.set(r.ref, { existe: r.existe === true && !!hash, hash });
  }
  return out;
}
