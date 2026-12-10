/**
 * URLs firmadas de los archivos del OCR. Solo el OCR conoce FILES_SIGNING_KEY: aquí se le pide
 * la firma (POST {OCR_INTERNAL_URL}/api/internal/expedientes/firmar, x-expediente-key).
 * El ref canónico (sin firma) nunca se modifica; la URL firmada va en un campo aparte.
 * Si el OCR no responde o no está configurado, el resultado es null (nunca lanza).
 */
import { ocrInternalConfig } from '../modules/marketplace-expedientes/expedientes.env';
import logger from './logger';

const MAX_REFS = 200;

/** Ruta relativa a UPLOAD_ROOT: quita origen, prefijo /ocr, /files y query. */
export function refParaFirma(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0];
  s = s.replace(/^\/+/, '').replace(/^ocr\//, '').replace(/^files\//, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    /* se deja tal cual */
  }
  s = s.replace(/^\/+/, '');
  return s || null;
}

function ttlFirmaMin(): number {
  const n = Number(process.env.FILES_FIRMA_TTL_MIN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}

/**
 * Devuelve Map<refOriginal, urlFirmada|null>. Una sola llamada al OCR por lote (máx. 200 únicos).
 */
export async function firmarArchivos(
  refs: Array<string | null | undefined>,
  ttlMin: number = ttlFirmaMin(),
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const porRuta = new Map<string, string[]>();
  for (const r of refs) {
    if (typeof r !== 'string') continue;
    out.set(r, null);
    const ruta = refParaFirma(r);
    if (!ruta) continue;
    porRuta.set(ruta, [...(porRuta.get(ruta) ?? []), r]);
  }
  const cfg = ocrInternalConfig();
  if (!cfg || porRuta.size === 0) return out;
  const rutas = [...porRuta.keys()].slice(0, MAX_REFS);
  try {
    const res = await fetch(`${cfg.url}/api/internal/expedientes/firmar`, {
      method: 'POST',
      headers: {
        'x-expediente-key': cfg.key,
        'content-type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ refs: rutas, ttlMin }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.warn(`firmar archivos OCR: HTTP ${res.status}`);
      return out;
    }
    const body = (await res.json().catch(() => ({}))) as {
      items?: Array<{ ref?: string; url?: string | null }>;
    };
    for (const it of body.items ?? []) {
      if (typeof it?.ref !== 'string' || typeof it.url !== 'string') continue;
      for (const orig of porRuta.get(it.ref) ?? []) out.set(orig, it.url);
    }
  } catch (e) {
    logger.warn(
      `firmar archivos OCR: ${e instanceof Error ? e.message : 'error'}`,
    );
  }
  return out;
}
