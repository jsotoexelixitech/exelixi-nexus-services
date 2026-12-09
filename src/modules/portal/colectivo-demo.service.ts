/**
 * Entrada sin login al Cotizador Colectivo para el portal demo público de Nexus (solo QA).
 *
 * GET /api/portal/demo/colectivo pide al cotizador un embed_ticket de un solo uso y
 * redirige al front con ?embed_ticket=. El cotizador lo canjea una vez.
 *
 * Dos modos (COLECTIVO_DEMO_USUARIOS):
 * - `compartido` (por defecto): todos entran como el productor COLECTIVO_DEMO_CPRODUCTOR
 *   (POST /auth/embed-ticket con COLECTIVO_DEMO_API_KEY). Todos ven lo de todos.
 * - `por-visitante`: cada visitante recibe un productor propio `DEMO-V-<id>` que el
 *   cotizador crea en el primer ingreso (POST /auth/embed-ticket-provision con
 *   COLECTIVO_DEMO_PROVISION_API_KEY). El id vive en una cookie de 23 h, así quien vuelve
 *   el mismo día sigue con sus cotizaciones; el cotizador desactiva a los visitantes con
 *   más de 24 h. Tope de visitantes nuevos por día: COLECTIVO_DEMO_TOPE_DIA (500).
 *   Un productor solo ve las cotizaciones que creó, así que un visitante no ve las de otro.
 *
 * Apagado por defecto (COLECTIVO_DEMO_ENABLED=true para encenderlo). Se niega a
 * funcionar con EXPEDIENTES_ENTORNO=produccion. La identidad nunca sale de la petición
 * (salvo el id aleatorio de la cookie) y siempre es un productor: nunca un correo de staff.
 */
import { randomBytes } from 'crypto';
import axios from 'axios';
import { AppError } from '../../utils/app-error';
import { expedientesEsProduccion } from '../marketplace-expedientes/expedientes.env';

/** Espera máxima por el cotizador antes de responder 503. */
const TIMEOUT_MS = 8000;
const CODIGO = /^[\w-]{1,40}$/;
/** Id del visitante: 96 bits al azar en hexadecimal. */
const ID_VISITANTE = /^[0-9a-f]{24}$/;
const TOPE_DIA_POR_DEFECTO = 500;

export const COOKIE_VISITANTE_COLECTIVO = 'nx_colectivo_demo';
/** Menos que las 24 h de la limpieza del cotizador: la cookie vence antes que el usuario. */
export const COOKIE_VISITANTE_MAX_AGE_MS = 23 * 60 * 60 * 1000;

export type ModoUsuariosColectivo = 'compartido' | 'por-visitante';

export interface ColectivoDemoConfig {
  apiUrl: string;
  url: string;
  cempresa: string;
  modo: ModoUsuariosColectivo;
  /** Clave del endpoint que usa el modo (embed-ticket o embed-ticket-provision). */
  apiKey: string;
  /** Solo en modo compartido. */
  cproductor: string;
  topeDia: number;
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
  const cempresa = env('COLECTIVO_DEMO_CEMPRESA');
  if (!CODIGO.test(cempresa)) {
    throw malConfigurado('defina COLECTIVO_DEMO_CEMPRESA.');
  }

  const modoEnv = env('COLECTIVO_DEMO_USUARIOS').toLowerCase() || 'compartido';
  if (modoEnv !== 'compartido' && modoEnv !== 'por-visitante') {
    throw malConfigurado(
      'COLECTIVO_DEMO_USUARIOS debe ser compartido o por-visitante.',
    );
  }
  const modo = modoEnv as ModoUsuariosColectivo;

  const tope = Number(env('COLECTIVO_DEMO_TOPE_DIA') || TOPE_DIA_POR_DEFECTO);
  const topeDia =
    Number.isInteger(tope) && tope > 0 ? tope : TOPE_DIA_POR_DEFECTO;

  if (modo === 'por-visitante') {
    const apiKey = env('COLECTIVO_DEMO_PROVISION_API_KEY');
    if (apiKey.length < 16) {
      throw malConfigurado(
        'defina COLECTIVO_DEMO_PROVISION_API_KEY (EMBED_PROVISION_API_KEY del cotizador).',
      );
    }
    return { apiUrl, url, cempresa, modo, apiKey, cproductor: '', topeDia };
  }

  const apiKey = env('COLECTIVO_DEMO_API_KEY');
  if (apiKey.length < 16) {
    throw malConfigurado(
      'defina COLECTIVO_DEMO_API_KEY (EMBED_SSO_API_KEY del cotizador).',
    );
  }
  const cproductor = env('COLECTIVO_DEMO_CPRODUCTOR');
  if (!CODIGO.test(cproductor)) {
    throw malConfigurado('defina COLECTIVO_DEMO_CPRODUCTOR.');
  }
  return { apiUrl, url, cempresa, modo, apiKey, cproductor, topeDia };
}

// ---------- Tope diario de visitantes nuevos (en memoria del proceso) ----------
let diaTope = '';
let nuevosHoy = 0;

function hoy(): string {
  return new Date().toISOString().slice(0, 10);
}

function reservarVisitanteNuevo(tope: number): boolean {
  const d = hoy();
  if (d !== diaTope) {
    diaTope = d;
    nuevosHoy = 0;
  }
  if (nuevosHoy >= tope) return false;
  nuevosHoy += 1;
  return true;
}

/** Solo pruebas. */
export function reiniciarTopeColectivoDemo(): void {
  diaTope = '';
  nuevosHoy = 0;
}

/** Identidad del cotizador para un id de visitante. */
export function identidadVisitante(id: string): {
  cproductor: string;
  email: string;
} {
  return {
    cproductor: `DEMO-V-${id}`,
    email: `demo+colectivo-${id}@demo.invalid`,
  };
}

async function pedirTicket(
  url: string,
  apiKey: string,
  body: Record<string, string>,
): Promise<string> {
  let ticket: string;
  try {
    const r = await axios.post(url, body, {
      headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
      timeout: TIMEOUT_MS,
    });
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
  return ticket;
}

export interface EntradaColectivoDemo {
  redirectUrl: string;
  cempresa: string;
  cproductor: string;
  /** Modo por visitante: id a guardar en la cookie y si se creó en esta visita. */
  visitante?: { id: string; nuevo: boolean };
}

/**
 * Pide el ticket al cotizador y arma la URL de entrada.
 * @param idCookie id de visitante que trae la cookie (se ignora si no tiene el formato).
 */
export async function crearEntradaColectivoDemo(
  idCookie?: unknown,
): Promise<EntradaColectivoDemo> {
  const cfg = leerConfigColectivoDemo();
  let cproductor = cfg.cproductor;
  let visitante: EntradaColectivoDemo['visitante'];
  let ticket: string;

  if (cfg.modo === 'por-visitante') {
    const previo =
      typeof idCookie === 'string' && ID_VISITANTE.test(idCookie)
        ? idCookie
        : '';
    const entrar = (id: string) => {
      const ident = identidadVisitante(id);
      return pedirTicket(
        `${cfg.apiUrl}/auth/embed-ticket-provision`,
        cfg.apiKey,
        {
          cempresa: cfg.cempresa,
          cproductor: ident.cproductor,
          email: ident.email,
          nombre: 'Visitante demo',
        },
      );
    };
    const nuevo = (): string => {
      if (!reservarVisitanteNuevo(cfg.topeDia)) {
        throw new AppError(
          'Tope diario de visitantes del demo alcanzado.',
          503,
        );
      }
      return randomBytes(12).toString('hex');
    };

    let id = previo || nuevo();
    try {
      ticket = await entrar(id);
    } catch (error) {
      // El visitante de la cookie pudo quedar desactivado por la limpieza: empieza de nuevo.
      if (!previo) throw error;
      id = nuevo();
      ticket = await entrar(id);
    }
    cproductor = identidadVisitante(id).cproductor;
    visitante = { id, nuevo: id !== previo };
  } else {
    ticket = await pedirTicket(`${cfg.apiUrl}/auth/embed-ticket`, cfg.apiKey, {
      cempresa: cfg.cempresa,
      cproductor,
    });
  }

  const destino = new URL(cfg.url);
  destino.searchParams.set('embed_ticket', ticket);
  destino.searchParams.set('cempresa', cfg.cempresa);
  destino.searchParams.set('cproductor', cproductor);
  return {
    redirectUrl: destino.toString(),
    cempresa: cfg.cempresa,
    cproductor,
    ...(visitante && { visitante }),
  };
}
