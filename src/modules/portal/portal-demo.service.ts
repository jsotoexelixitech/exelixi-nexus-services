/**
 * Pase demo del marketplace (portal demo público de Nexus QA).
 *
 * GET /api/portal/demo acuña un pase portal_sso de un solo uso (mismo generador que
 * sso-delegate target "marketplace") y redirige al portal, que lo canjea en
 * POST /api/portal/sso-session. Cada visitante recibe un pase nuevo.
 *
 * Apagado por defecto (PORTAL_DEMO_ENABLED=true para encenderlo). Solo para QA: se niega
 * a funcionar con EXPEDIENTES_ENTORNO=produccion o si la URL apunta a cierrelmds.
 *
 * La identidad del pase sale SOLO de variables de entorno, nunca de la petición, y siempre
 * es un productor (centidad P, crol 5 u 8): nunca técnico, administrador ni monitor.
 */
import jwt from 'jsonwebtoken';
import { AppError } from '../../utils/app-error';
import { generatePortalSsoToken } from '../../utils/tenant-token';
import { expedientesEsProduccion } from '../marketplace-expedientes/expedientes.env';

/** Roles Sis2000 de productor (los mismos que reconocen Emisión y Pagos). */
const CROL_PRODUCTOR = ['5', '8'];
/** Productor genérico de la casa: no es un productor real. */
const CPRODUCTOR_CASA = '80080';
/** Hosts de producción: el demo nunca redirige ahí. */
const HOSTS_PRODUCCION = ['cierrelmds.exelixitech.com'];

/** Campos de actor Sis2000 que el pase demo fija y que ninguna petición puede cambiar. */
export const CAMPOS_ACTOR_DEMO = [
  'cproductor',
  'canal',
  'ctipocanal',
  'cusuario',
  'ccanalalt_in',
  'cscanalalt_in',
  'ccanalalt',
  'cscanalalt',
  'cgestor_in',
  'cgestor',
  'csubitem',
  'xusuario',
  'xcanal',
  'xlogin',
  'crol',
  'email',
  'centidad',
  'citem',
  'cdepartamento',
] as const;

export interface PortalDemoConfig {
  empresaId: number;
  roleId: number;
  url: string;
  marca: string;
  metadata: Record<string, string>;
}

function env(name: string): string {
  return String(process.env[name] ?? '').trim();
}

function envEntero(name: string): number | null {
  const n = Number(env(name));
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function portalDemoHabilitado(): boolean {
  return env('PORTAL_DEMO_ENABLED').toLowerCase() === 'true';
}

function malConfigurado(detalle: string): AppError {
  return new AppError(`Demo del marketplace mal configurado: ${detalle}`, 503);
}

function parsearUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** URL de entrada del portal: PORTAL_DEMO_URL o, si falta, `${PORTAL_PUBLIC_URL}/sso` (igual que sso-delegate). */
function urlEntrada(): string {
  const directa = env('PORTAL_DEMO_URL');
  if (directa) return directa;
  const publica = env('PORTAL_PUBLIC_URL');
  return publica ? `${publica.replace(/\/+$/, '')}/sso` : '';
}

/**
 * Lee y valida la configuración del demo. Lanza 404 si está apagado y 503 si está
 * encendido pero incompleto o con una identidad que no es de productor.
 */
export function leerConfigDemo(): PortalDemoConfig {
  if (!portalDemoHabilitado()) throw new AppError('Ruta no encontrada', 404);
  if (expedientesEsProduccion()) {
    throw malConfigurado('no se permite en producción.');
  }

  const url = urlEntrada();
  const parsed = parsearUrl(url);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    throw malConfigurado('defina PORTAL_DEMO_URL (o PORTAL_PUBLIC_URL).');
  }
  const host = parsed.hostname.toLowerCase();
  if (HOSTS_PRODUCCION.includes(host)) {
    throw malConfigurado(`la URL apunta a producción (${host}).`);
  }

  const empresaId = envEntero('PORTAL_DEMO_EMPRESA_ID');
  if (!empresaId) throw malConfigurado('defina PORTAL_DEMO_EMPRESA_ID.');

  const roleId = envEntero('PORTAL_DEMO_ROLE_ID');
  if (!roleId) throw malConfigurado('defina PORTAL_DEMO_ROLE_ID.');
  if (roleId === 1) {
    throw malConfigurado('PORTAL_DEMO_ROLE_ID no puede ser el rol 1.');
  }

  const cproductor = env('PORTAL_DEMO_CPRODUCTOR');
  if (!/^\d{1,12}$/.test(cproductor) || cproductor === CPRODUCTOR_CASA) {
    throw malConfigurado(
      'PORTAL_DEMO_CPRODUCTOR debe ser el código de un productor real.',
    );
  }

  const crol = env('PORTAL_DEMO_CROL') || '5';
  if (!CROL_PRODUCTOR.includes(crol)) {
    throw malConfigurado('PORTAL_DEMO_CROL debe ser de productor (5 u 8).');
  }

  const cusuario = env('PORTAL_DEMO_CUSUARIO');
  if (cusuario && (!/^\d{1,12}$/.test(cusuario) || cusuario === '1')) {
    throw malConfigurado('PORTAL_DEMO_CUSUARIO no es válido.');
  }

  const cgestor = env('PORTAL_DEMO_CGESTOR');
  if (cgestor && !/^[\w-]{1,80}$/.test(cgestor)) {
    throw malConfigurado('PORTAL_DEMO_CGESTOR no es válido.');
  }

  const metadata: Record<string, string> = {
    centidad: 'P',
    citem: cproductor,
    cproductor,
    crol,
    xlogin: (env('PORTAL_DEMO_XLOGIN') || 'demo.portal').slice(0, 80),
    xusuario: (env('PORTAL_DEMO_XUSUARIO') || 'Visitante demo').slice(0, 150),
  };
  if (cusuario) metadata.cusuario = cusuario;
  if (cgestor) metadata.csubitem = cgestor;
  const xcanal = env('PORTAL_DEMO_XCANAL');
  if (xcanal) metadata.xcanal = xcanal.slice(0, 150);

  return {
    empresaId,
    roleId,
    url,
    marca: env('PORTAL_DEMO_MARCA') || 'neutra',
    metadata,
  };
}

/** Nombre de rol que el demo no acepta (administrador o técnico). */
export function rolNoPermitidoDemo(nombre: string): boolean {
  const n = nombre.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return /admin|tecnic|monitor|super/.test(n);
}

/**
 * Acuña un pase demo y arma la URL de redirección del portal.
 * Devuelve también los datos para el log (sin el pase).
 */
export function crearPaseDemo(): {
  redirectUrl: string;
  jti: string;
  empresaId: number;
  cproductor: string;
} {
  const cfg = leerConfigDemo();
  const pase = generatePortalSsoToken(cfg.empresaId, cfg.metadata, 'demo');
  const jti = String((jwt.decode(pase) as { jti?: string } | null)?.jti ?? '');
  const destino = new URL(cfg.url);
  destino.searchParams.set('marca', cfg.marca);
  destino.searchParams.set('nexus_token', pase);
  return {
    redirectUrl: destino.toString(),
    jti,
    empresaId: cfg.empresaId,
    cproductor: cfg.metadata.cproductor,
  };
}

/**
 * Sesión demo que pide un módulo por sso-delegate: el actor Sis2000 se reemplaza por el
 * del demo (variables de entorno). Así nadie puede emitir como otro productor ni como
 * técnico enviando su propia metadata con el Bearer público del demo.
 */
export function aplicarIdentidadDemo<T extends Record<string, unknown>>(
  metadata: T,
): T {
  const cfg = leerConfigDemo();
  const out: Record<string, unknown> = { ...metadata };
  for (const campo of CAMPOS_ACTOR_DEMO) delete out[campo];
  return { ...out, ...cfg.metadata } as T;
}
