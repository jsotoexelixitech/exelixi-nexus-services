/**
 * Entrada sin login al Cotizador Colectivo para el portal demo público de Nexus (solo QA).
 *
 * GET /api/portal/demo/colectivo pide al cotizador un embed_ticket de un solo uso
 * (POST /auth/embed-ticket con x-api-key) para un productor demo fijo y redirige al
 * front con ?embed_ticket=. El cotizador lo canjea una vez; cada visitante recibe uno nuevo.
 *
 * Así no se abre el embed-sso público del cotizador (EMBED_SSO_PUBLIC_ENABLED) ni se
 * necesita un nexus_token del Nexus de producción.
 *
 * Apagado por defecto (COLECTIVO_DEMO_ENABLED=true para encenderlo). Se niega a
 * funcionar con EXPEDIENTES_ENTORNO=produccion. La identidad sale SOLO de variables de
 * entorno y siempre es un productor (cempresa + cproductor): nunca un correo de staff.
 */
import axios from 'axios';
import { AppError } from '../../utils/app-error';
import { expedientesEsProduccion } from '../marketplace-expedientes/expedientes.env';

/** Espera máxima por el cotizador antes de responder 503. */
const TIMEOUT_MS = 8000;
const CODIGO = /^[\w-]{1,40}$/;

export interface ColectivoDemoConfig {
  apiUrl: string;
  url: string;
  apiKey: string;
  cempresa: string;
  cproductor: string;
}

function env(name: string): string {
  return String(process.env[name] ?? '').trim();
}

export function colectivoDemoHabilitado(): boolean {
  return env('COLECTIVO_DEMO_ENABLED').toLowerCase() === 'true';
}

function malConfigurado(detalle: string): AppError {
  return new AppError(`Demo del Colectivo mal configurado: ${detalle}`, 503);
}

function urlHttp(valor: string): URL | null {
  try {
    const u = new URL(valor);
    return /^https?:$/.test(u.protocol) ? u : null;
  } catch {
    return null;
  }
}

/** Lee y valida la configuración. 404 si está apagado; 503 si está incompleta. */
export function leerConfigColectivoDemo(): ColectivoDemoConfig {
  if (!colectivoDemoHabilitado()) throw new AppError('Ruta no encontrada', 404);
  if (expedientesEsProduccion()) {
    throw malConfigurado('no se permite en producción.');
  }

  const apiUrl = env('COLECTIVO_DEMO_API_URL').replace(/\/+$/, '');
  if (!urlHttp(apiUrl)) {
    throw malConfigurado('defina COLECTIVO_DEMO_API_URL (API del cotizador).');
  }
  const url = env('COLECTIVO_DEMO_URL');
  if (!urlHttp(url)) {
    throw malConfigurado('defina COLECTIVO_DEMO_URL (front del cotizador).');
  }
  const apiKey = env('COLECTIVO_DEMO_API_KEY');
  if (apiKey.length < 16) {
    throw malConfigurado(
      'defina COLECTIVO_DEMO_API_KEY (EMBED_SSO_API_KEY del cotizador).',
    );
  }
  const cempresa = env('COLECTIVO_DEMO_CEMPRESA');
  const cproductor = env('COLECTIVO_DEMO_CPRODUCTOR');
  if (!CODIGO.test(cempresa) || !CODIGO.test(cproductor)) {
    throw malConfigurado(
      'defina COLECTIVO_DEMO_CEMPRESA y COLECTIVO_DEMO_CPRODUCTOR.',
    );
  }
  return { apiUrl, url, apiKey, cempresa, cproductor };
}

/** Pide el ticket al cotizador y arma la URL de entrada. */
export async function crearEntradaColectivoDemo(): Promise<{
  redirectUrl: string;
  cempresa: string;
  cproductor: string;
}> {
  const cfg = leerConfigColectivoDemo();
  let ticket: string;
  try {
    const r = await axios.post(
      `${cfg.apiUrl}/auth/embed-ticket`,
      { cempresa: cfg.cempresa, cproductor: cfg.cproductor },
      {
        headers: {
          'x-api-key': cfg.apiKey,
          'Content-Type': 'application/json',
        },
        timeout: TIMEOUT_MS,
      },
    );
    ticket = String(r.data?.ticket ?? '').trim();
  } catch (error: unknown) {
    const status = axios.isAxiosError(error)
      ? error.response?.status
      : undefined;
    throw new AppError(
      `El cotizador no entregó el ticket (${status ?? 'sin respuesta'}).`,
      503,
    );
  }
  if (!ticket) throw new AppError('El cotizador respondió sin ticket.', 503);

  const destino = new URL(cfg.url);
  destino.searchParams.set('embed_ticket', ticket);
  destino.searchParams.set('cempresa', cfg.cempresa);
  destino.searchParams.set('cproductor', cfg.cproductor);
  return {
    redirectUrl: destino.toString(),
    cempresa: cfg.cempresa,
    cproductor: cfg.cproductor,
  };
}
