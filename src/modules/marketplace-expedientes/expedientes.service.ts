/**
 * Monitor de expedientes Marketplace. La fuente de pólizas es la tabla `emision`
 * (feed que ya llega a Nexus); aquí solo vive lo que el feed no trae.
 */
import type {
  MktExpediente,
  MktExpedienteEnlace,
  MktExpedienteExclusion,
  MktExpedienteRequisito,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import prisma from '../../config/prisma';
import { marcaArchivoCambiado } from './expedientes.huellas';
import {
  ejecutarRifCompartido,
  rifCompartidoActivo,
} from './expedientes.rif-compartido';
import {
  catalogoCanales,
  gestorCanalEnCache,
  nombresActoresEnCache,
} from './expedientes.canales';
import {
  actorDeCotizacion,
  DatosCotizacion,
  datosDeCotizacion,
  elegirCotizacion,
  EnlaceCotizacion,
} from './expedientes.cotizacion';
import logger from '../../utils/logger';
import { AppError } from '../../utils/app-error';
import {
  ALCANCES_EXCLUSION,
  AlcanceExclusion,
  AreaExpediente,
  aseguradoKey,
  areaDesdeVendedor,
  areasEnAlcance,
  areaVisible,
  canalDeExpediente,
  grupoArea,
  productorDeExpediente,
  SIN_IDENTIFICAR,
  textoEmisor,
  calcularEstadoDocumental,
  emailValido,
  ESTADO_DESCARTADA,
  esPendiente,
  esTipoActor,
  ExpedientesConfig,
  maskEmail,
  maskPoliza,
  recortarDestinatarios,
  mergeConfig,
  normalizarCodigoActor,
  normalizarEstadoPago,
  normalizarProducto,
  proximoEnvio,
  requisitoLabel,
  requisitoLabelDe,
  exigenciaRequisito,
  estadoSinFila,
  REQUISITOS_CONDICIONALES,
  MOTIVO_NO_APLICA_PREVIO,
  requisitosAplicables,
  separarIdentificacion,
  TipoActor,
  valorActor,
} from './expedientes.domain';
import {
  esperaIaCargaMs,
  expedientesEnabled,
  linkDias,
  ocrInternalConfig,
  ocrTimeoutMs,
  publicBaseUrl,
  sesionInactividadMin,
  sesionPublicaMinutos,
} from './expedientes.env';
import {
  hashAuditoria,
  MENSAJE_MOTIVO_GENERICO,
  MENSAJE_SESION_TERMINADA,
  MENSAJE_TIPO_NO_PENDIENTE,
} from './expedientes.seguridad';
import {
  crearSesion,
  ErrorAcceso,
  esSesion,
  leerSesion,
  MENSAJE_SESION_VENCIDA,
} from './expedientes.sesion';
import {
  analizarEnOcr,
  ArchivoCargado,
  enviarDocumentoAlOcr,
  formatoTokenValido,
  generarToken,
  hashToken,
  localizarEnOcr,
  OcrAnalisisError,
  OcrDocumentoResultado,
  OcrLectura,
  OcrNoConfiguradoError,
  OcrRechazoError,
} from './expedientes.files';
import {
  ColaConcurrencia,
  conDatosModificados,
  ContextoPoliza,
  contextoPoliza,
  Diagnostico,
  diagnosticar,
  diagnosticoCorto,
  diagnosticoErrorTecnico,
  diagnosticoVigente,
  esperaReintentoMs,
  fueOtroTipoDeDocumento,
  leyoRifDelTomador,
  tomadorJuridico,
  archivoEsDeLaPoliza,
  lecturasDelArchivo,
  maskDocumento as maskDocumentoIa,
  numerosLeidos,
  estadoPorDiagnostico,
  huellaPoliza,
  MotivoAnalisis,
  motivoAnalisis,
  motivoParaAsegurado,
  ocrLeidoDe,
  VERSION_COMPARADOR,
} from './expedientes.ia';
import {
  correoCompleto,
  correoObservado,
  correoRecibido,
  correoSolicitudInicial,
  DocumentoCorreo,
  entregarCorreo,
  estadoDocCorreo,
} from './expedientes.mail';
import {
  expedientePayloadSchema,
  ExpedientePayload,
  ListQuery,
} from './expedientes.schema';
import {
  calcularKpis,
  clasificacionOcr,
  rankingPorEmisor,
} from './expedientes.kpis';
import { desgloseIncompletos } from './expedientes.categorias';
import { contarPendientesCanal } from './expedientes.relleno-canal';
import { firmarArchivos } from '../../utils/files-firmados';
import {
  contactosDeWizard,
  correosDe,
  correosDelSnapshot,
  unirCorreos,
} from './expedientes.correos';

const CONFIG_KEY = 'global';

/** Validación automática con IA: no más de 2 análisis OCR a la vez (cargas con prioridad). */
export const colaIa = new ColaConcurrencia(2);

export interface ResumenRevisionIa {
  omitido: string | null;
  revisados: number;
  analizados: number;
  sinCambios: number;
  validados: number;
  observados: number;
  erroresTecnicos: number;
  motivos: Record<string, number>;
  /** v12: documentos marcados como sobrescritos en esta pasada. */
  sobrescritos?: number;
}

/** El OCR no encontró el archivo en la ruta guardada (404 ARCHIVO_NO_ENCONTRADO). */
function esArchivoNoEncontrado(err: unknown): boolean {
  return (
    err instanceof OcrAnalisisError &&
    (err.status === 404 || err.code === 'ARCHIVO_NO_ENCONTRADO')
  );
}

function mensajeErrorOcr(err: unknown): string {
  if (err instanceof OcrAnalisisError) return err.message;
  if (err instanceof OcrNoConfiguradoError) return 'OCR no configurado.';
  const name = (err as { name?: string })?.name;
  if (name === 'TimeoutError' || name === 'AbortError')
    return `el OCR no respondió en ${Math.round(ocrTimeoutMs() / 1000)} s.`;
  return 'OCR no disponible.';
}

/**
 * Cédula o RIF en el mismo documento: patrimoniales (igual que la emisión) y personas: con tomador
 * J/G/C su documento de identidad es el RIF (v4); con tomador V/E vale su RIF personal si el número
 * es el de su cédula y el nombre es compatible (v5; lo decide el comparador). v8: también RCV
 * (tomador J contra su RIF; V/E su RIF personal con el mismo número).
 */
function aceptaRifEn(producto: string, tipo: string): boolean {
  if (tipo !== 'cedula') return false;
  return (
    producto === 'patrimonial' || producto === 'personas' || producto === 'rcv'
  );
}

/**
 * Comparador desde el que el RIF vale en la cédula del producto: la relectura de un «parece ser un
 * RIF» se hace una sola vez (con un diagnóstico anterior a esa versión), no en cada subida.
 */
function versionRifEn(producto: string): number {
  return producto === 'rcv' ? 8 : 5;
}

type Exp = MktExpediente;
type Req = MktExpedienteRequisito;

/** v12: documentos de identidad de una persona (los que se pueden pisar entre emisiones). */
const TIPOS_DOC_PERSONA = [
  'cedula',
  'cedula_titular',
  'cedula_beneficiario',
  'rif',
  'pasaporte',
];

/** v12: motivo del documento sobrescrito por el de otra persona. */
export const MOTIVO_SOBRESCRITO = 'Documento sobrescrito: pedirlo de nuevo.';

/** v12: ruta comparable de un archivo (sin host, sin /ocr, sin /files/ y decodificada). */
export function claveArchivo(ref: string): string {
  let s = ref.trim();
  try {
    if (/^https?:\/\//i.test(s)) s = new URL(s).pathname;
  } catch {
    /* se usa tal cual */
  }
  const i = s.indexOf('/files/');
  if (i >= 0) s = s.slice(i + '/files/'.length);
  try {
    s = decodeURIComponent(s);
  } catch {
    /* se usa tal cual */
  }
  return s.replace(/^\/+/, '').toLowerCase();
}

/** v12: el archivo vive en {cédula o RIF}/pendiente/ (compartida entre emisiones del mismo tomador). */
function enPendiente(ref: string): boolean {
  return /(^|\/)pendiente\//.test(claveArchivo(ref));
}

export interface EmisionFuente {
  id: number;
  empresaId: number;
  polizaNumero: string;
  jsonData?: unknown;
  createdAt?: Date | null;
}

export interface RegistroEmisionExtra {
  expediente?: unknown;
  jsonData?: Record<string, unknown> | null;
  cnrecibo?: string | null;
  tomadorNombre?: string | null;
  tomadorIdentificacion?: string | null;
  producto?: string | null;
  planNombre?: string | null;
  monto?: number | null;
}

function str(v: unknown): string | undefined {
  const s = v == null ? '' : String(v).trim();
  return s ? s : undefined;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** Claves de un JSON que pueden traer la cédula / RIF del titular o del tomador. */
const RE_CLAVE_CEDULA = /(cedula|documento|identificacion|^rif|rif$|^ci$)/i;

/**
 * Cédulas candidatas (solo dígitos, 5-12) para buscar el expediente en el OCR: valores sueltos
 * y claves tipo cedula / documento / identificacion / rif del JSON (hasta 3 niveles). Un RIF
 * natural (V-12345678-9) aporta también la cédula sin el dígito verificador.
 */
export function cedulasCandidatas(
  valores: unknown[],
  ...jsons: unknown[]
): string[] {
  const out: string[] = [];
  const agregar = (v: unknown) => {
    if (typeof v !== 'string' && typeof v !== 'number') return;
    const s = String(v).trim();
    const d = s.replace(/\D/g, '');
    if (d.length < 5 || d.length > 12) return;
    if (!out.includes(d)) out.push(d);
    const rif =
      d.length >= 9
        ? /^[VEJPG]-?(\d{8,9})-?\d$/i.exec(s.replace(/[.\s]/g, ''))
        : null;
    if (rif && !out.includes(rif[1])) out.push(rif[1]);
  };
  for (const v of valores) agregar(v);
  const recorrer = (o: unknown, nivel: number) => {
    if (nivel > 3 || !o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (k === 'expediente' || k === 'documents' || k === 'documentos')
        continue;
      if (v && typeof v === 'object') recorrer(v, nivel + 1);
      else if (RE_CLAVE_CEDULA.test(k)) agregar(v);
    }
  };
  for (const j of jsons) recorrer(j, 0);
  return out.slice(0, 10);
}

/** Documentos del OCR → requisitos: la cédula puede venir como cédula del titular o pasaporte. */
export function documentosDesdeOcr(
  docs: Record<string, string>,
): Record<string, { recibido: true; ref: string }> {
  const out: Record<string, { recibido: true; ref: string }> = {};
  for (const [tipo, ref] of Object.entries(docs))
    out[tipo] = { recibido: true, ref };
  const cedula = docs.cedula ?? docs.cedula_titular ?? docs.pasaporte;
  if (cedula && !out.cedula) out.cedula = { recibido: true, ref: cedula };
  return out;
}

/** v7: resultado de completar área y «emitida por» desde la cotización. */
export interface ResumenActoresCotizacion {
  revisados: number;
  actualizados: number;
  sinCotizacion: number;
  ambiguas: number;
  otroProducto: number;
  sinDatos: number;
}

/** Quién vendió, desde la sesión guardada en la mesa técnica (metadataCanal del SSO). */
function vendedorDeSnapshot(snap: Record<string, unknown>) {
  const fuentes = [
    rec(snap.metadataCanal),
    rec(rec(snap.data).metadataCanal),
    rec(snap.nexusMetadata),
  ];
  const pick = (...keys: string[]) => {
    for (const k of keys)
      for (const f of fuentes) {
        const v = str(f[k]);
        if (v) return v;
      }
    return undefined;
  };
  const out: Record<string, string> = {};
  const campos: [string, string[], number][] = [
    ['centidad', ['centidad'], 1],
    ['citem', ['citem'], 32],
    ['cgestor', ['cgestor', 'cgestor_in'], 50],
    ['ccanalalt', ['ccanalalt', 'ccanalalt_in'], 32],
    ['cusuario', ['cusuario'], 32],
    ['xlogin', ['xlogin', 'login'], 100],
    ['cproductor', ['cproductor'], 32],
  ];
  for (const [campo, keys, max] of campos) {
    const v = pick(...keys);
    if (v) out[campo] = campo === 'centidad' ? v.toUpperCase() : v;
    if (out[campo]) out[campo] = out[campo].slice(0, max);
  }
  return out;
}

export function primerNombre(e: Pick<Exp, 'aseguradoNombre'>): string {
  const n = String(e.aseguradoNombre ?? '').trim();
  return n ? n.split(/\s+/)[0] : 'cliente';
}

/**
 * Documentos del asegurado para el correo, solo de sus propias pólizas. El motivo de
 * «envíalo de nuevo» es el mismo que ve en la página pública (nunca el resumen de la IA).
 * `recienRecibido`: el tipo que acaba de cargar se muestra «Recibido» en vez de «En revisión».
 */
export function documentosCorreo(
  exps: Exp[],
  reqs: Map<number, Req[]>,
  config: ExpedientesConfig,
  recienRecibido?: string,
): DocumentoCorreo[] {
  const varias = exps.length > 1;
  const out: DocumentoCorreo[] = [];
  for (const e of exps) {
    const porTipo = new Map((reqs.get(e.id) ?? []).map((r) => [r.tipo, r]));
    for (const tipo of requisitosAplicables(e.producto, config)) {
      const r = porTipo.get(tipo);
      let estado = estadoDocCorreo(r?.estado ?? estadoSinFila(tipo));
      if (!estado) continue;
      if (estado === 'en_revision' && recienRecibido === tipo)
        estado = 'recibido';
      const diag = r ? diagnosticoVigente(r) : null;
      const motivo =
        estado === 'corregir'
          ? diag && r?.decision === 'ia'
            ? motivoParaAsegurado(diag)
            : (r?.motivo ?? '')
          : '';
      out.push({
        nombre: requisitoLabelDe(tipo, e),
        estado,
        ...(motivo ? { motivo } : {}),
        ...(varias ? { poliza: e.cnpoliza } : {}),
      });
    }
  }
  return out;
}

export function polizaOResumen(exps: Pick<Exp, 'cnpoliza'>[]): string {
  if (exps.length === 1) return `N° ${exps[0].cnpoliza}`;
  return `de tus ${exps.length} pólizas`;
}

/** Área visible: el gestor se muestra como canal (C). */
const AREA_CODIGO: Record<string, string> = {
  canal: 'C',
  gestor: 'C',
  productor: 'P',
};

/**
 * Filtro de área: acepta C/P (centidad del SSO) o el nombre. Los gestores trabajan para los
 * canales: G / gestor es el mismo filtro que canal (incluye las pólizas con area = gestor).
 */
export function areaDesdeFiltro(v: string): string {
  const s = v.trim().toUpperCase();
  if (s === 'C' || s.startsWith('CANAL')) return 'canal';
  if (s === 'G' || s.startsWith('GESTOR')) return 'canal';
  if (s === 'P' || s.startsWith('PRODUCTOR')) return 'productor';
  if (s.startsWith('DESCONOCID')) return 'desconocida';
  return '__ninguna__';
}

/** Rango de días desde/hasta (AAAA-MM-DD, hora Caracas, hasta inclusive); null sin fechas. */
function rangoEmitida(
  desde?: string,
  hasta?: string,
): { gte?: Date; lt?: Date } | null {
  if (!desde && !hasta) return null;
  return {
    ...(desde ? { gte: new Date(`${desde}T04:00:00.000Z`) } : {}),
    ...(hasta
      ? {
          lt: new Date(
            new Date(`${hasta}T04:00:00.000Z`).getTime() + 86_400_000,
          ),
        }
      : {}),
  };
}

type ExpExcluible = Pick<
  Exp,
  'id' | 'empresaId' | 'cnpoliza' | 'aseguradoKey'
> &
  Partial<
    Pick<Exp, 'centidad' | 'citem' | 'cgestor' | 'ccanalalt' | 'cproductor'>
  >;

function aplicaExclusion(e: ExpExcluible, x: MktExpedienteExclusion): boolean {
  if (!x.activo) return false;
  if (x.alcance === 'poliza') {
    if (x.expedienteId != null) return x.expedienteId === e.id;
    return (
      x.cnpoliza === e.cnpoliza &&
      (x.empresaId == null || x.empresaId === e.empresaId)
    );
  }
  if (x.alcance === 'asegurado')
    return !!x.aseguradoKey && x.aseguradoKey === e.aseguradoKey;
  if (esTipoActor(x.alcance)) {
    const v = normalizarCodigoActor(x.valor);
    if (!v) return false;
    // Canal: también las pólizas de sus gestores (gestor → canal por el catálogo de nest-api).
    if (x.alcance === 'canal')
      return (
        v !== SIN_IDENTIFICAR &&
        v === canalDeExpediente(e, gestorCanalEnCache())
      );
    return v === valorActor(e, x.alcance);
  }
  return false;
}

/** Exclusiones activas que alcanzan a la póliza, de la más específica a la más general. */
export function exclusionesQueAplican(
  e: ExpExcluible,
  exclusiones: MktExpedienteExclusion[],
): MktExpedienteExclusion[] {
  const orden = (a: string) =>
    (ALCANCES_EXCLUSION as readonly string[]).indexOf(a);
  return exclusiones
    .filter((x) => aplicaExclusion(e, x))
    .sort((a, b) => orden(a.alcance) - orden(b.alcance));
}

/** Asegurado, póliza, canal, gestor o intermediario: cualquier exclusión activa detiene el envío. */
export function estaExcluido(
  e: ExpExcluible,
  exclusiones: MktExpedienteExclusion[],
): boolean {
  return exclusiones.some((x) => aplicaExclusion(e, x));
}

/** Texto corto del valor excluido (el correo del asegurado va enmascarado). */
function valorExclusion(x: MktExpedienteExclusion): string {
  if (x.alcance === 'poliza') return x.cnpoliza ?? '';
  if (x.alcance === 'asegurado') {
    const k = x.aseguradoKey ?? '';
    return k.startsWith('mail:') ? (maskEmail(k.slice(5)) ?? '') : k;
  }
  return x.valor ?? '';
}

const ETIQUETA_ACTOR: Record<TipoActor, string> = {
  canal: 'canal',
  gestor: 'gestor',
  intermediario: 'intermediario',
};

/** Exclusión tal como la ve la pantalla de configuración. */
export function exclusionDto(x: MktExpedienteExclusion) {
  const asegurado =
    x.alcance === 'asegurado' && x.aseguradoKey ? valorExclusion(x) : null;
  return {
    id: x.id,
    alcance: x.alcance,
    valor: valorExclusion(x),
    expedienteId: x.expedienteId,
    empresaId: x.empresaId,
    cnpoliza: x.cnpoliza,
    asegurado,
    motivo: x.motivo,
    actor: x.creadoPor,
    creadoPor: x.creadoPor,
    activo: x.activo,
    createdAt: x.createdAt,
    eliminadoPor: x.eliminadoPor,
    eliminadoEn: x.eliminadoEn,
  };
}

/** Nombre del actor si la emisión lo dejó en el snapshot (no se consulta Sis2000). */
export function nombreActorDeSnapshot(
  snapshot: unknown,
  tipo: TipoActor,
): string | null {
  const s = rec(snapshot);
  const claves: Record<TipoActor, string[]> = {
    canal: ['canal', 'canalAlterno', 'xcanal', 'xcanalalt', 'canalNombre'],
    gestor: ['gestor', 'xgestor', 'gestorNombre'],
    intermediario: [
      'intermediario',
      'productor',
      'xproductor',
      'productorNombre',
      'intermediarioNombre',
    ],
  };
  for (const k of claves[tipo]) {
    const v = s[k];
    // `canal`/`gestor` sueltos pueden ser el código: solo se aceptan como objeto con nombre.
    const esCampoNombre = k.startsWith('x') || k.endsWith('Nombre');
    const nombre =
      typeof v === 'string'
        ? esCampoNombre
          ? str(v)
          : undefined
        : (str(rec(v).nombre) ?? str(rec(v).xnombre));
    if (nombre) return nombre.slice(0, 150);
  }
  return null;
}

export class ExpedientesService {
  /** Requisitos en análisis ahora mismo (evita analizar dos veces el mismo). */
  private readonly enAnalisis = new Set<number>();
  /** Análisis programados en segundo plano (creación del expediente). */
  private readonly pendientesIa = new Set<Promise<unknown>>();

  // ─── Configuración ──────────────────────────────────────────────────────

  async getConfig(): Promise<ExpedientesConfig> {
    const row = await prisma.mktExpedienteConfig.findUnique({
      where: { clave: CONFIG_KEY },
    });
    return mergeConfig(row?.valor);
  }

  async updateConfig(
    patch: Partial<ExpedientesConfig> & { motivo: string },
    actor: string,
  ): Promise<ExpedientesConfig> {
    const { motivo, ...cambios } = patch;
    const anterior = await this.getConfig();
    const nuevo = mergeConfig({
      ...anterior,
      ...cambios,
      alcance: { ...anterior.alcance, ...(cambios.alcance ?? {}) },
      requisitosPorProducto: {
        ...anterior.requisitosPorProducto,
        ...(cambios.requisitosPorProducto ?? {}),
      },
    });
    const existe = await prisma.mktExpedienteConfig.findUnique({
      where: { clave: CONFIG_KEY },
    });
    if (existe) {
      await prisma.mktExpedienteConfig.update({
        where: { clave: CONFIG_KEY },
        data: {
          valor: nuevo as unknown as Prisma.InputJsonValue,
          actualizadoPor: actor,
        },
      });
    } else {
      await prisma.mktExpedienteConfig.create({
        data: {
          clave: CONFIG_KEY,
          valor: nuevo as unknown as Prisma.InputJsonValue,
          actualizadoPor: actor,
        },
      });
    }
    await this.evento(null, 'config_actualizada', actor, {
      anterior,
      nuevo,
      motivo,
    });
    return nuevo;
  }

  // ─── Auditoría ──────────────────────────────────────────────────────────

  async evento(
    expedienteId: number | null,
    tipo: string,
    actor: string,
    detalle?: Record<string, unknown>,
  ): Promise<void> {
    await prisma.mktExpedienteEvento.create({
      data: {
        expedienteId,
        tipo,
        actor: actor.slice(0, 128),
        detalle: (detalle ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  async eventoTecnico(
    detalle: Record<string, unknown>,
    expedienteId: number | null = null,
  ) {
    try {
      await this.evento(expedienteId, 'error_tecnico', 'sistema', detalle);
    } catch (err) {
      logger.error(
        `[expedientes] no se pudo registrar evento técnico: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // ─── Creación / actualización desde la emisión (idempotente) ───────────

  /**
   * Crea o actualiza el expediente de una emisión (empresa + cnpoliza).
   * No toca la tabla `emision`. Con EXPEDIENTES_ENABLED apagado no hace nada.
   */
  async registrarDesdeEmision(
    emision: EmisionFuente,
    extra: RegistroEmisionExtra = {},
    origen: 'emision' | 'conciliacion' | 'conciliacion_ocr' = 'emision',
  ): Promise<{ id: number; creado: boolean } | null> {
    if (!expedientesEnabled()) return null;
    const cnpoliza = String(emision.polizaNumero ?? '').trim();
    if (!emision.empresaId || !cnpoliza) return null;

    const jd = { ...rec(emision.jsonData), ...rec(extra.jsonData) };
    const rawPayload = extra.expediente ?? jd.expediente;
    let payload: ExpedientePayload = {};
    if (rawPayload != null) {
      const parsed = expedientePayloadSchema.safeParse(rawPayload);
      if (parsed.success) payload = parsed.data;
      else
        logger.warn(
          `[expedientes] campo expediente inválido en póliza de empresa ${emision.empresaId}; se usa el registro sin él`,
        );
    }

    const config = await this.getConfig();
    const datos = await this.construirDatos(emision, extra, jd, payload);

    let exp = await prisma.mktExpediente.findUnique({
      where: { empresaId_cnpoliza: { empresaId: emision.empresaId, cnpoliza } },
    });
    let creado = false;
    if (!exp) {
      try {
        exp = await prisma.mktExpediente.create({
          data: {
            ...datos,
            empresaId: emision.empresaId,
            cnpoliza,
            emisionId: emision.id ?? null,
            emitidaEn: emision.createdAt ?? new Date(),
            origen,
          },
        });
        creado = true;
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') throw err;
        exp = await prisma.mktExpediente.findUnique({
          where: {
            empresaId_cnpoliza: { empresaId: emision.empresaId, cnpoliza },
          },
        });
        if (!exp) throw err;
      }
    }

    if (creado) {
      await this.evento(exp.id, 'expediente_creado', origen, {
        area: exp.area,
        producto: exp.producto,
        cproducto: payload.cproducto ?? null,
        estadoPago: exp.estadoPago,
        conDatosExpediente: rawPayload != null,
        infoDocumental: exp.infoDocumental,
      });
    } else {
      const cambios = this.fusionar(exp, datos, emision, payload);
      if (Object.keys(cambios).length) {
        exp = await prisma.mktExpediente.update({
          where: { id: exp.id },
          data: cambios,
        });
        if (cambios.infoDocumental === true) {
          // Ahora sí se conocen los documentos: "sin_informacion" pasa a "faltante".
          await prisma.mktExpedienteRequisito.updateMany({
            where: { expedienteId: exp.id, estado: 'sin_informacion' },
            data: { estado: 'faltante' },
          });
        }
        await this.evento(exp.id, 'expediente_actualizado', origen, {
          campos: Object.keys(cambios),
        });
      }
    }

    await this.asegurarRequisitos(exp, config);
    if (payload.documentos) {
      await this.aplicarDocumentosEmision(
        exp,
        payload.documentos,
        config,
        origen === 'conciliacion_ocr' ? 'conciliacion_ocr' : 'emision',
      );
    }
    if (!exp.infoDocumental) await this.cruzarMesaTecnica(exp, config);
    await this.recalcularEstado(exp.id, config);
    // Validación automática de lo recibido (incluye los documentos del wizard), sin esperar.
    this.programarAnalisis(exp.id);
    return { id: exp.id, creado };
  }

  /**
   * Personas sin documentos en el wizard: si la mesa técnica guardó el snapshot con
   * `documents`, se usa para saber qué se recibió (lo demás pasa a faltante).
   */
  async cruzarMesaTecnica(
    exp: Exp,
    config: ExpedientesConfig,
  ): Promise<boolean> {
    let documents: Record<string, unknown> | null = null;
    try {
      const sub = await prisma.funeralSubmission.findFirst({
        where: { empresaId: exp.empresaId, cnpoliza: exp.cnpoliza },
        orderBy: { createdAt: 'desc' },
      });
      const snap = rec(sub?.snapshotJson);
      const docs = snap.documents ?? rec(snap.data).documents;
      if (docs && typeof docs === 'object' && !Array.isArray(docs)) {
        documents = docs as Record<string, unknown>;
      }
    } catch {
      return false;
    }
    if (!documents) return false;
    await prisma.mktExpediente.update({
      where: { id: exp.id },
      data: {
        infoDocumental: true,
        ...(exp.estadoDocumental === ESTADO_DESCARTADA
          ? { estadoDocumental: 'incompleto' }
          : {}),
      },
    });
    await prisma.mktExpedienteRequisito.updateMany({
      where: { expedienteId: exp.id, estado: 'sin_informacion' },
      data: { estado: 'faltante' },
    });
    const aplicables = new Set(requisitosAplicables(exp.producto, config));
    for (const [tipo, raw] of Object.entries(documents)) {
      if (!aplicables.has(tipo)) continue;
      const d = rec(raw);
      const url = str(rec(d.file).url) ?? str(d.url) ?? str(d.ref);
      if (d.status !== 'done' && !url) continue;
      const r = await prisma.mktExpedienteRequisito.findUnique({
        where: { expedienteId_tipo: { expedienteId: exp.id, tipo } },
      });
      // v12: también lo no exigido (no_aplica): si la mesa técnica tiene el archivo, se revisa.
      if (!r || (r.estado !== 'faltante' && r.estado !== 'no_aplica')) continue;
      await prisma.mktExpedienteRequisito.update({
        where: { id: r.id },
        data: {
          estado: 'recibido',
          motivo: null,
          origen: 'mesa_tecnica',
          ref: url ?? null,
          recibidoEn: new Date(),
        },
      });
      await this.evento(exp.id, 'documento_recibido', 'mesa_tecnica', {
        tipo,
        origen: 'mesa_tecnica',
      });
    }
    return true;
  }

  private async construirDatos(
    emision: EmisionFuente,
    extra: RegistroEmisionExtra,
    jd: Record<string, unknown>,
    p: ExpedientePayload,
  ) {
    const aseg = rec(p.asegurado);
    const idTomador = separarIdentificacion(
      str(extra.tomadorIdentificacion) ?? str(jd.tomadorIdentificacion),
    );
    const tipoDoc =
      str(aseg.tipoDoc)?.toUpperCase() ?? idTomador.tipoDoc ?? null;
    const documento =
      (str(aseg.documento)
        ? String(aseg.documento).replace(/\D/g, '')
        : undefined) ||
      idTomador.documento ||
      null;
    const nombreTomador = str(extra.tomadorNombre) ?? str(jd.tomadorNombre);
    const nombre = str(aseg.nombre) ?? nombreTomador ?? null;
    const apellido = str(aseg.apellido) ?? null;
    const emailRaw = str(aseg.email)?.toLowerCase() ?? null;
    const email = emailRaw && emailValido(emailRaw) ? emailRaw : null;

    const centidadP = str(p.centidad)?.toUpperCase() ?? null;
    let vendedor = {
      centidad: centidadP,
      citem:
        str(p.citem) ??
        (centidadP === 'P' ? (str(p.cproductor) ?? null) : null) ??
        null,
      cgestor: str(p.cgestor) ?? null,
      ccanalalt: str(p.ccanalalt) ?? null,
      cusuario: str(p.cusuario) ?? null,
      xlogin: str(p.xlogin) ?? null,
      // Intermediario de la póliza (también en ventas de canal o gestor).
      cproductor: str(p.cproductor) ?? null,
    };
    if (!vendedor.centidad && vendedor.cusuario) {
      const perfil = await this.vendedorDesdePerfil(vendedor.cusuario);
      vendedor = {
        ...vendedor,
        ...perfil,
        cproductor: vendedor.cproductor ?? perfil.cproductor ?? null,
      };
    }
    const area: AreaExpediente = areaDesdeVendedor(vendedor);

    const producto = normalizarProducto(
      str(extra.producto) ?? str(jd.producto),
      str(p.producto),
    );
    const cramoRaw = p.cramo ?? Number(jd.cramo);
    // v1.3: lo que el OCR leyó al emitir, por requisito (snapshot.ocrLeido[tipo], sin migración).
    const ocrLeido = ocrLeidoDe(
      Object.fromEntries(
        Object.entries(p.documentos ?? {}).map(([t, d]) => [t, d?.ocrLeido]),
      ),
    );
    const snapshot = {
      ...(p.snapshot ??
        ({
          tomador: {
            nombre: nombreTomador ?? null,
            identificacion: str(jd.tomadorIdentificacion) ?? null,
          },
          plan: str(extra.planNombre) ?? str(jd.planNombre) ?? null,
          prima: extra.monto ?? (jd.monto != null ? Number(jd.monto) : null),
        } as Record<string, unknown>)),
      // v12: producto de La Mundial (Viajero 25/26: la cédula del titular es opcional).
      ...(str(p.cproducto) ? { cproducto: str(p.cproducto) } : {}),
      ...(ocrLeido ? { ocrLeido } : {}),
      // v1.4: tomador y asegurado/titular (sin migración). Sin el campo, se resuelve al enviar.
      ...(Array.isArray(p.correos)
        ? { correos: unirCorreos([email, ...p.correos]) }
        : {}),
    };

    return {
      // Sin campo `expediente` (registros viejos) o personas sin documentos en el
      // wizard: no se sabe qué falta → requisitos "sin_informacion", no incompleto.
      infoDocumental:
        Object.keys(p).length > 0 && p.documentosEnWizard !== false,
      cnrecibo: str(extra.cnrecibo) ?? str(jd.cnrecibo) ?? null,
      producto,
      cramo: Number.isFinite(cramoRaw) ? Number(cramoRaw) : null,
      area,
      ...vendedor,
      estadoPago: normalizarEstadoPago(p.estadoPago, jd.estadoPago),
      aseguradoKey: aseguradoKey({ tipoDoc, documento, email }),
      aseguradoTipoDoc: tipoDoc,
      aseguradoDocumento: documento,
      aseguradoNombre: nombre,
      aseguradoApellido: apellido,
      aseguradoEmail: email,
      aseguradoTelefono: str(aseg.telefono) ?? null,
      snapshot: snapshot as Prisma.InputJsonValue,
      carpetaExpediente: str(p.carpetaExpediente) ?? null,
    };
  }

  /** Área desde el perfil del portal cuando la emisión no trae centidad. */
  private async vendedorDesdePerfil(
    cusuario: string,
  ): Promise<
    Partial<
      Record<
        'centidad' | 'citem' | 'cgestor' | 'ccanalalt' | 'cproductor',
        string | null
      >
    >
  > {
    try {
      const perfil = await prisma.usuarioPortalPerfil.findFirst({
        where: { cusuario },
      });
      if (!perfil) return {};
      return {
        centidad: perfil.centidad?.toUpperCase() ?? null,
        citem: perfil.citem ?? null,
        cgestor: perfil.cgestor ?? null,
        ccanalalt: perfil.ccanalaltIn ?? null,
        cproductor: perfil.cproductor ?? null,
      };
    } catch {
      return {};
    }
  }

  /** Solo completa lo vacío; el estado de pago se actualiza si la emisión lo informa. */
  private fusionar(
    exp: Exp,
    datos: Awaited<ReturnType<ExpedientesService['construirDatos']>>,
    emision: EmisionFuente,
    p: ExpedientePayload,
  ): Prisma.MktExpedienteUpdateInput {
    const out: Record<string, unknown> = {};
    const llenar = [
      'cnrecibo',
      'cramo',
      'centidad',
      'citem',
      'cgestor',
      'ccanalalt',
      'cusuario',
      'xlogin',
      'cproductor',
      'aseguradoTipoDoc',
      'aseguradoDocumento',
      'aseguradoNombre',
      'aseguradoApellido',
      'aseguradoEmail',
      'aseguradoTelefono',
      'carpetaExpediente',
    ] as const;
    for (const k of llenar) {
      if ((exp[k] == null || exp[k] === '') && datos[k] != null)
        out[k] = datos[k];
    }
    if (exp.emisionId == null && emision.id) out.emisionId = emision.id;
    if (exp.area === 'desconocida' && datos.area !== 'desconocida')
      out.area = datos.area;
    if (!exp.aseguradoKey && datos.aseguradoKey)
      out.aseguradoKey = datos.aseguradoKey;
    // v1.3: un reenvío sin `ocrLeido` no borra lo que el OCR leyó al emitir.
    const ocrNuevo = rec(rec(datos.snapshot).ocrLeido);
    const hayOcrNuevo = Object.keys(ocrNuevo).length > 0;
    // v1.4: los correos se acumulan (un reenvío no borra los ya conocidos).
    const correosNuevos = correosDelSnapshot(datos.snapshot);
    const correosPrevios = correosDelSnapshot(exp.snapshot);
    const correos =
      correosNuevos || correosPrevios
        ? unirCorreos([...(correosPrevios ?? []), ...(correosNuevos ?? [])])
        : null;
    const hayCorreosNuevos =
      !!correosNuevos &&
      correosNuevos.some((c) => !(correosPrevios ?? []).includes(c));
    if (p.snapshot || hayOcrNuevo || hayCorreosNuevos) {
      const base = p.snapshot ? rec(datos.snapshot) : rec(exp.snapshot);
      const ocrLeido = hayOcrNuevo ? ocrNuevo : rec(rec(exp.snapshot).ocrLeido);
      out.snapshot = {
        ...base,
        ...(Object.keys(ocrLeido).length ? { ocrLeido } : {}),
        ...(correos ? { correos } : {}),
      };
    }
    if (p.producto && exp.producto !== datos.producto)
      out.producto = datos.producto;
    // Un aviso posterior con «pendiente» no devuelve a pendiente una póliza ya cobrada (sync con Sis2000).
    if (
      p.estadoPago &&
      exp.estadoPago !== datos.estadoPago &&
      !(
        (exp.estadoPago === 'pagada' || exp.estadoPago === 'anulada') &&
        datos.estadoPago === 'pendiente'
      )
    )
      out.estadoPago = datos.estadoPago;
    if (!exp.infoDocumental && datos.infoDocumental) {
      out.infoDocumental = true;
      // Llegaron datos del expediente: una descartada vuelve al monitor.
      if (exp.estadoDocumental === ESTADO_DESCARTADA)
        out.estadoDocumental = 'incompleto';
    }
    return out as Prisma.MktExpedienteUpdateInput;
  }

  /**
   * Crea las filas de los requisitos aplicables que falten. v12 (personas): la cédula del titular
   * depende de la póliza (`exigenciaRequisito`): si no se exige queda no_aplica con el motivo, y en un
   * expediente que ya tenía requisitos (registrado antes de separar los documentos por persona) queda
   * no_aplica sin pedirse ni enviar correos. Si la exigencia cambia (p. ej. llegan los datos del
   * titular), el requisito sin archivo ni decisión pasa entre faltante y no_aplica; los anteriores a
   * v12 no se tocan.
   */
  private async asegurarRequisitos(exp: Exp, config: ExpedientesConfig) {
    const aplicables = requisitosAplicables(exp.producto, config);
    const existentes = await prisma.mktExpedienteRequisito.findMany({
      where: { expedienteId: exp.id },
    });
    const previo = existentes.length > 0;
    const sinArchivo = exp.infoDocumental ? 'faltante' : 'sin_informacion';
    for (const tipo of aplicables) {
      const condicional = REQUISITOS_CONDICIONALES.has(tipo);
      const exigencia = exigenciaRequisito(tipo, exp);
      const fila = existentes.find((r) => r.tipo === tipo);
      if (fila) {
        if (
          !condicional ||
          fila.ref ||
          fila.decision ||
          fila.motivo === MOTIVO_NO_APLICA_PREVIO
        )
          continue;
        const estado = exigencia.exigido ? sinArchivo : 'no_aplica';
        if (
          fila.estado === estado ||
          !['faltante', 'sin_informacion', 'no_aplica'].includes(fila.estado)
        )
          continue;
        await prisma.mktExpedienteRequisito.update({
          where: { id: fila.id },
          data: {
            estado,
            motivo: exigencia.exigido ? null : exigencia.motivo,
          },
        });
        continue;
      }
      const noAplica = condicional && (previo || !exigencia.exigido);
      try {
        await prisma.mktExpedienteRequisito.create({
          data: {
            expedienteId: exp.id,
            tipo,
            estado: noAplica ? 'no_aplica' : sinArchivo,
            ...(noAplica
              ? {
                  motivo: previo ? MOTIVO_NO_APLICA_PREVIO : exigencia.motivo,
                }
              : {}),
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') throw err;
      }
    }
  }

  /**
   * Documentos ya recibidos en la emisión: faltante → recibido (nunca validado). v12: también lo
   * no exigido (no_aplica): si la emisión trae el archivo, se revisa.
   */
  private async aplicarDocumentosEmision(
    exp: Exp,
    documentos: NonNullable<ExpedientePayload['documentos']>,
    config: ExpedientesConfig,
    origenDoc: 'emision' | 'conciliacion_ocr' = 'emision',
  ) {
    const aplicables = new Set(requisitosAplicables(exp.producto, config));
    for (const [tipo, d] of Object.entries(documentos)) {
      if (!aplicables.has(tipo) || !d?.recibido) continue;
      const r = await prisma.mktExpedienteRequisito.findUnique({
        where: { expedienteId_tipo: { expedienteId: exp.id, tipo } },
      });
      if (
        !r ||
        !['faltante', 'sin_informacion', 'no_aplica'].includes(r.estado)
      )
        continue;
      await prisma.mktExpedienteRequisito.update({
        where: { id: r.id },
        data: {
          estado: 'recibido',
          motivo: null,
          origen: origenDoc,
          ref: d.ref ?? d.url ?? null,
          recibidoEn: new Date(),
        },
      });
      await this.evento(exp.id, 'documento_recibido', origenDoc, {
        tipo,
        origen: origenDoc,
      });
    }
  }

  /** Recalcula estado documental. Devuelve si quedó completo en este paso. */
  async recalcularEstado(
    expedienteId: number,
    config?: ExpedientesConfig,
  ): Promise<{ estado: string; completadoAhora: boolean }> {
    const cfg = config ?? (await this.getConfig());
    const exp = await prisma.mktExpediente.findUnique({
      where: { id: expedienteId },
    });
    if (!exp) throw new AppError('Expediente no encontrado.', 404);
    // Descartada (no pasó por el OCR): solo sale de ahí si llegan datos del expediente.
    if (exp.estadoDocumental === ESTADO_DESCARTADA) {
      return { estado: ESTADO_DESCARTADA, completadoAhora: false };
    }
    await this.asegurarRequisitos(exp, cfg);
    const reqs = await prisma.mktExpedienteRequisito.findMany({
      where: { expedienteId },
    });
    const estado = calcularEstadoDocumental(
      requisitosAplicables(exp.producto, cfg),
      reqs,
    );
    if (estado === exp.estadoDocumental) {
      return { estado, completadoAhora: false };
    }
    await prisma.mktExpediente.update({
      where: { id: exp.id },
      data: {
        estadoDocumental: estado,
        completadoEn: estado === 'completo' ? new Date() : null,
      },
    });
    await this.evento(exp.id, 'estado_documental', 'sistema', {
      anterior: exp.estadoDocumental,
      nuevo: estado,
    });
    return { estado, completadoAhora: estado === 'completo' };
  }

  /**
   * Póliza registrada sin datos del expediente: busca en el OCR lo que se guardó al emitir.
   * - Con rastro (carpeta de la póliza o {cédula}/pendiente): expediente con esos documentos como
   *   recibidos, infoDocumental = true y origen `conciliacion_ocr` (la IA los valida después).
   * - Sin rastro: no pasó por el OCR → `descartada` (fila conservada, fuera del monitor).
   * - OCR sin respuesta: 'sin_respuesta', no se descarta nada (se reintenta en la próxima corrida).
   * `existente`: expediente `sin_informacion` ya creado que se reprocesa.
   */
  private async conciliarConOcr(
    e: EmisionFuente,
    existente: Exp | null,
  ): Promise<'expediente' | 'descartada' | 'sin_respuesta'> {
    const cnpoliza = String(e.polizaNumero ?? '').trim();
    const jd = rec(e.jsonData);
    let snap: Record<string, unknown> = {};
    let tomadorRif: string | null = null;
    try {
      const sub = await prisma.funeralSubmission.findFirst({
        where: { empresaId: e.empresaId, cnpoliza },
        orderBy: { createdAt: 'desc' },
      });
      snap = rec(sub?.snapshotJson);
      tomadorRif = sub?.tomadorRif ?? null;
    } catch {
      /* sin mesa técnica */
    }
    const cedulas = cedulasCandidatas(
      [existente?.aseguradoDocumento, jd.tomadorIdentificacion, tomadorRif],
      jd,
      rec(snap.tomador),
      rec(rec(snap.data).tomador),
    );
    let loc;
    try {
      loc = await localizarEnOcr({
        cnpoliza,
        cnrecibo: existente?.cnrecibo ?? str(jd.cnrecibo) ?? null,
        cedulas,
        empresaId: e.empresaId,
      });
    } catch (err) {
      await this.eventoTecnico(
        {
          etapa: 'conciliacion_ocr',
          emisionId: e.id ?? null,
          error: err instanceof Error ? err.message.slice(0, 300) : 'error',
        },
        existente?.id ?? null,
      );
      return 'sin_respuesta';
    }

    if (!loc.ubicacion) {
      await this.descartar(e, existente);
      return 'descartada';
    }
    const payload = {
      ...vendedorDeSnapshot(snap),
      documentos: documentosDesdeOcr(loc.documentos),
      ...(loc.ubicacion === 'poliza' && loc.carpeta
        ? { carpetaExpediente: loc.carpeta }
        : {}),
    };
    const r = await this.registrarDesdeEmision(
      e,
      { expediente: payload },
      'conciliacion_ocr',
    );
    if (r && existente) {
      await prisma.mktExpediente.update({
        where: { id: r.id },
        data: { origen: 'conciliacion_ocr' },
      });
    }
    if (r) {
      await this.evento(r.id, 'expediente_conciliado_ocr', 'conciliacion', {
        ubicacion: loc.ubicacion,
        documentos: Object.keys(loc.documentos),
      });
    }
    return 'expediente';
  }

  /** Sin rastro en el OCR: estado `descartada`. Nunca borra filas. */
  private async descartar(e: EmisionFuente, existente: Exp | null) {
    if (existente) {
      if (existente.estadoDocumental === ESTADO_DESCARTADA) return;
      await prisma.mktExpediente.update({
        where: { id: existente.id },
        data: { estadoDocumental: ESTADO_DESCARTADA, completadoEn: null },
      });
      await this.evento(existente.id, 'expediente_descartado', 'conciliacion', {
        anterior: existente.estadoDocumental,
        motivo: 'sin_rastro_ocr',
      });
      return;
    }
    if (!expedientesEnabled()) return;
    const cnpoliza = String(e.polizaNumero ?? '').trim();
    const jd = rec(e.jsonData);
    const datos = await this.construirDatos(e, {}, jd, {});
    try {
      const exp = await prisma.mktExpediente.create({
        data: {
          ...datos,
          infoDocumental: false,
          estadoDocumental: ESTADO_DESCARTADA,
          empresaId: e.empresaId,
          cnpoliza,
          emisionId: e.id ?? null,
          emitidaEn: e.createdAt ?? new Date(),
          origen: 'conciliacion',
        },
      });
      await this.evento(exp.id, 'expediente_descartado', 'conciliacion', {
        motivo: 'sin_rastro_ocr',
      });
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err;
    }
  }

  /**
   * Conciliación: expediente para toda fila de `emision` que no lo tenga. Las que no traen el
   * bloque `expediente` se buscan en el OCR (ver conciliarConOcr); las `sin_informacion` que ya
   * existían se reprocesan igual. Si el OCR no responde, no se descarta nada en esta corrida.
   */
  async conciliar(): Promise<{
    revisadas: number;
    creadas: number;
    errores: number;
    ocr: {
      conExpediente: number;
      descartadas: number;
      reprocesadas: number;
      sinRespuesta: number;
    };
    noCubiertos: { producto: string; motivo: string }[];
    /** v7: área y «emitida por» completados desde la cotización del wizard. */
    actoresCotizacion: ResumenActoresCotizacion;
  }> {
    const existentes = await prisma.mktExpediente.findMany({
      select: { empresaId: true, cnpoliza: true },
    });
    const claves = new Set(
      existentes.map((e) => `${e.empresaId}|${e.cnpoliza}`),
    );
    let revisadas = 0;
    let creadas = 0;
    let errores = 0;
    const ocr = {
      conExpediente: 0,
      descartadas: 0,
      reprocesadas: 0,
      sinRespuesta: 0,
    };
    // Tras la primera falla técnica del OCR no se le vuelve a llamar en esta corrida.
    let ocrCaido = false;
    const conOcr = async (e: EmisionFuente, existente: Exp | null) => {
      if (ocrCaido) {
        ocr.sinRespuesta++;
        return 'sin_respuesta' as const;
      }
      const r = await this.conciliarConOcr(e, existente);
      if (r === 'sin_respuesta') {
        ocrCaido = true;
        ocr.sinRespuesta++;
      } else if (r === 'descartada') ocr.descartadas++;
      else ocr.conExpediente++;
      return r;
    };
    let cursor = 0;
    for (;;) {
      const lote = await prisma.emision.findMany({
        where: { id: { gt: cursor } },
        orderBy: { id: 'asc' },
        take: 500,
        select: {
          id: true,
          empresaId: true,
          polizaNumero: true,
          jsonData: true,
          createdAt: true,
        },
      });
      if (!lote.length) break;
      for (const e of lote) {
        cursor = e.id;
        revisadas++;
        if (claves.has(`${e.empresaId}|${String(e.polizaNumero).trim()}`))
          continue;
        try {
          const conBloque = rec(e.jsonData).expediente != null;
          const viaOcr = conBloque ? null : await conOcr(e, null);
          if (viaOcr === 'expediente' || viaOcr === 'descartada') {
            if (viaOcr === 'expediente') creadas++;
          } else {
            // Con bloque `expediente`, o el OCR no respondió: registro de siempre
            // (sin datos → sin_informacion, se reprocesa en la próxima corrida).
            const r = await this.registrarDesdeEmision(e, {}, 'conciliacion');
            if (r?.creado) creadas++;
          }
          claves.add(`${e.empresaId}|${String(e.polizaNumero).trim()}`);
        } catch (err) {
          errores++;
          await this.eventoTecnico({
            etapa: 'conciliacion',
            emisionId: e.id,
            error: err instanceof Error ? err.message.slice(0, 300) : 'error',
          });
        }
      }
      if (lote.length < 500) break;
    }

    // Expedientes `sin_informacion` ya creados (antes del monitor o con el OCR caído).
    const sinInfo = ocrCaido
      ? []
      : await prisma.mktExpediente.findMany({
          where: {
            infoDocumental: false,
            estadoDocumental: 'sin_informacion',
          },
          orderBy: { id: 'asc' },
        });
    for (const x of sinInfo) {
      if (ocrCaido) break;
      try {
        const em = x.emisionId
          ? await prisma.emision.findUnique({ where: { id: x.emisionId } })
          : null;
        const fuente: EmisionFuente = {
          id: em?.id ?? (null as unknown as number),
          empresaId: x.empresaId,
          polizaNumero: x.cnpoliza,
          jsonData: em?.jsonData ?? {},
          createdAt: x.emitidaEn,
        };
        const r = await conOcr(fuente, x);
        if (r !== 'sin_respuesta') ocr.reprocesadas++;
      } catch (err) {
        errores++;
        await this.eventoTecnico(
          {
            etapa: 'conciliacion_ocr',
            error: err instanceof Error ? err.message.slice(0, 300) : 'error',
          },
          x.id,
        );
      }
    }

    // v7: área y «emitida por» desde la cotización cuando hoy están vacíos (sin correos; no toca
    // los requisitos ni lo validado).
    let actoresCotizacion: ResumenActoresCotizacion = {
      revisados: 0,
      actualizados: 0,
      sinCotizacion: 0,
      ambiguas: 0,
      otroProducto: 0,
      sinDatos: 0,
    };
    try {
      actoresCotizacion = await this.completarActoresDesdeCotizacion();
    } catch (err) {
      errores++;
      await this.eventoTecnico({
        etapa: 'actores_cotizacion',
        error: err instanceof Error ? err.message.slice(0, 300) : 'error',
      });
    }

    return {
      revisadas,
      creadas,
      errores,
      ocr,
      actoresCotizacion,
      // Patrimonial no registra en POST /api/emisiones: no llega al feed.
      noCubiertos: [
        {
          producto: 'patrimonial',
          motivo: 'La emisión patrimonial no registra la póliza en Nexus.',
        },
      ],
    };
  }

  /**
   * v7: cotización del wizard de la póliza: la única con `policy.cnpoliza` (o `policy.number`)
   * igual al cnpoliza en la empresa. Solo lectura. Varias → ambigua (no se usa ninguna).
   */
  async cotizacionDe(
    exp: Pick<Exp, 'empresaId' | 'cnpoliza' | 'producto'>,
  ): Promise<EnlaceCotizacion> {
    const cnpoliza = String(exp.cnpoliza ?? '').trim();
    if (!cnpoliza) return { estado: 'sin_cotizacion' };
    const candidatas = await prisma.cotizacion.findMany({
      where: {
        empresaId: exp.empresaId,
        OR: [
          { jsonData: { path: ['policy', 'cnpoliza'], equals: cnpoliza } },
          { jsonData: { path: ['policy', 'number'], equals: cnpoliza } },
        ],
      },
      select: { id: true, jsonData: true },
      orderBy: { id: 'asc' },
      take: 5,
    });
    return elegirCotizacion(candidatas, { cnpoliza, producto: exp.producto });
  }

  /**
   * v7: expedientes sin área (desconocida): completa área y quién emitió (centidad, citem, cgestor,
   * ccanalalt, cusuario, xlogin, cproductor) desde la metadata del SSO guardada en la cotización.
   * Solo llena lo vacío; no toca requisitos, estados ni envía correos. Idempotente: corre en cada
   * conciliación (los ya completados dejan de ser «desconocida»).
   */
  async completarActoresDesdeCotizacion(): Promise<ResumenActoresCotizacion> {
    const r: ResumenActoresCotizacion = {
      revisados: 0,
      actualizados: 0,
      sinCotizacion: 0,
      ambiguas: 0,
      otroProducto: 0,
      sinDatos: 0,
    };
    const exps = await prisma.mktExpediente.findMany({
      where: { area: 'desconocida', producto: { in: ['rcv', 'personas'] } },
      orderBy: { id: 'asc' },
    });
    const campos = [
      'centidad',
      'citem',
      'cgestor',
      'ccanalalt',
      'cusuario',
      'xlogin',
      'cproductor',
    ] as const;
    for (const exp of exps) {
      r.revisados++;
      const enlace = await this.cotizacionDe(exp);
      if (enlace.estado !== 'unica') {
        if (enlace.estado === 'ambigua') r.ambiguas++;
        else if (enlace.estado === 'otro_producto') r.otroProducto++;
        else r.sinCotizacion++;
        continue;
      }
      let vendedor: Partial<Record<(typeof campos)[number], string | null>> =
        actorDeCotizacion(enlace.jsonData);
      if (!vendedor.centidad && vendedor.cusuario) {
        const perfil = await this.vendedorDesdePerfil(vendedor.cusuario);
        vendedor = {
          ...vendedor,
          ...perfil,
          cproductor: vendedor.cproductor ?? perfil.cproductor ?? null,
        };
      }
      const area = areaDesdeVendedor(vendedor);
      const cambios: Record<string, unknown> = {};
      for (const k of campos) {
        const v = vendedor[k];
        if ((exp[k] == null || exp[k] === '') && v) cambios[k] = v;
      }
      if (area !== 'desconocida') cambios.area = area;
      if (!Object.keys(cambios).length) {
        r.sinDatos++;
        continue;
      }
      await prisma.mktExpediente.update({
        where: { id: exp.id },
        data: cambios as Prisma.MktExpedienteUpdateInput,
      });
      await this.evento(exp.id, 'expediente_actualizado', 'conciliacion', {
        campos: Object.keys(cambios),
        fuente: 'cotizacion',
      });
      r.actualizados++;
    }
    return r;
  }

  /** Requisitos "sin_informacion": reintenta el cruce con la mesa técnica. */
  async cruzarSinInformacion(config: ExpedientesConfig): Promise<number> {
    const exps = await prisma.mktExpediente.findMany({
      where: { infoDocumental: false, estadoDocumental: 'sin_informacion' },
    });
    let cruzados = 0;
    for (const e of exps) {
      if (await this.cruzarMesaTecnica(e, config)) {
        cruzados++;
        await this.recalcularEstado(e.id, config);
      }
    }
    return cruzados;
  }

  // ─── Lectura ────────────────────────────────────────────────────────────

  private whereLista(q: Partial<ListQuery>, config: ExpedientesConfig) {
    const areas = areasEnAlcance(config.alcance) as string[];
    const area = q.area ? areaDesdeFiltro(q.area) : null;
    // Canal incluye las pólizas de gestores (trabajan para los canales).
    const delFiltro = area === 'canal' ? ['canal', 'gestor'] : [area];
    const where: Prisma.MktExpedienteWhereInput = {
      area: { in: area ? areas.filter((a) => delFiltro.includes(a)) : areas },
      // Descartadas (no pasaron por el OCR): fuera de la bandeja, indicadores y KPI.
      estadoDocumental: { not: ESTADO_DESCARTADA },
    };
    if (q.estadoDoc) where.estadoDocumental = q.estadoDoc;
    if (q.estadoPago) where.estadoPago = q.estadoPago;
    if (q.producto) where.producto = q.producto;
    const rango = rangoEmitida(q.desde, q.hasta);
    if (rango) where.emitidaEn = rango;
    const and: Prisma.MktExpedienteWhereInput[] = [];
    if (q.q) {
      const t = q.q;
      and.push({
        OR: [
          { cnpoliza: { contains: t, mode: 'insensitive' } },
          { aseguradoDocumento: { contains: t.replace(/\D/g, '') || t } },
          { aseguradoNombre: { contains: t, mode: 'insensitive' } },
          { aseguradoApellido: { contains: t, mode: 'insensitive' } },
        ],
      });
    }
    if (q.vendedor) {
      const v = q.vendedor;
      and.push({
        OR: [
          { xlogin: { contains: v, mode: 'insensitive' } },
          { cusuario: v },
          { citem: v },
          { cgestor: v },
          { ccanalalt: v },
          { cproductor: v },
        ],
      });
    }
    if (and.length) where.AND = and;
    return where;
  }

  private async requisitosDe(ids: number[]): Promise<Map<number, Req[]>> {
    const map = new Map<number, Req[]>();
    if (!ids.length) return map;
    const reqs = await prisma.mktExpedienteRequisito.findMany({
      where: { expedienteId: { in: ids } },
    });
    for (const r of reqs) {
      const list = map.get(r.expedienteId) ?? [];
      list.push(r);
      map.set(r.expedienteId, list);
    }
    return map;
  }

  async exclusionesActivas(): Promise<MktExpedienteExclusion[]> {
    const lista = await prisma.mktExpedienteExclusion.findMany({
      where: { activo: true },
      orderBy: { createdAt: 'desc' },
    });
    // La exclusión por canal alcanza a sus gestores: deja el catálogo en caché (nunca lanza).
    if (lista.some((x) => x.alcance === 'canal')) await catalogoCanales();
    return lista;
  }

  toItem(
    e: Exp,
    reqs: Req[],
    exclusiones: MktExpedienteExclusion[],
    config: ExpedientesConfig,
  ) {
    const aplicables = requisitosAplicables(e.producto, config);
    const porTipo = new Map(reqs.map((r) => [r.tipo, r]));
    // «Emitida por»: solo Canales y Productores. Canal: «Nombre (canal 27)»; gestor: su canal con
    // el número del gestor, «Nombre (canal 27-749)»; gestor de productor: «Nombre (productor N) ·
    // gestor M»; productor: «Productor N». Nunca un login, correo ni usuario (12-nov-2026).
    const ccanal = String(e.ccanalalt ?? '').trim();
    const nombres = nombresActoresEnCache();
    const emisor = textoEmisor(e, nombres, {
      canal: nombreActorDeSnapshot(e.snapshot, 'canal'),
      productor: nombreActorDeSnapshot(e.snapshot, 'intermediario'),
    });
    const canalResuelto = emisor.canal ?? (ccanal || null);
    const canalNombre = canalResuelto
      ? (nombres?.canal?.get(normalizarCodigoActor(canalResuelto) ?? '') ??
        null)
      : null;
    const vendedor = emisor.texto ?? 'Pendiente de identificar canal';
    const noEnviarPor = exclusionesQueAplican(e, exclusiones);
    return {
      id: e.id,
      empresaId: e.empresaId,
      cnpoliza: e.cnpoliza,
      cnrecibo: e.cnrecibo,
      producto: e.producto,
      // Grupo visible resuelto (un gestor de productor cuenta en Productores).
      area: emisor.grupo ?? areaVisible(e.area),
      areaCodigo:
        (emisor.grupo ? AREA_CODIGO[emisor.grupo] : AREA_CODIGO[e.area]) ??
        null,
      vendedor,
      vendedorDetalle: {
        centidad: e.centidad,
        citem: e.citem,
        cgestor: e.cgestor,
        ccanalalt: e.ccanalalt,
        canalNombre,
        /** Póliza de canal cuyo canal no se pudo resolver (para contarlas). */
        canalSinIdentificar: emisor.canalSinIdentificar,
        cusuario: e.cusuario,
        xlogin: e.xlogin,
        cproductor: valorActor(e, 'intermediario'),
      },
      asegurado: {
        documento: e.aseguradoDocumento
          ? `${e.aseguradoTipoDoc ?? ''}${e.aseguradoTipoDoc ? '-' : ''}${e.aseguradoDocumento}`
          : null,
        nombre:
          [e.aseguradoNombre, e.aseguradoApellido].filter(Boolean).join(' ') ||
          null,
        emailMasked: maskEmail(e.aseguradoEmail),
      },
      estadoPago: e.estadoPago,
      estadoDocumental: e.estadoDocumental,
      requisitos: aplicables.map((tipo) => {
        const r = porTipo.get(tipo);
        const estado = r?.estado ?? estadoSinFila(tipo, e.infoDocumental);
        return {
          tipo,
          // v12: en personas, «RIF del tomador» / «Cédula del tomador» y «Cédula del titular».
          label: requisitoLabelDe(tipo, e),
          estado,
          motivo: r?.motivo ?? null,
          ref: r?.ref ?? null,
          /** Bandeja: solo resultado y resumen de la IA (del archivo actual). */
          diagnostico: r ? diagnosticoCorto(diagnosticoVigente(r)) : null,
          /** Quién validó u observó: 'ia' o el usuario (manual). */
          actor:
            estado === 'validado' || estado === 'observado'
              ? (r?.validadoPor ?? null)
              : null,
          validadoPor: r?.validadoPor ?? null,
          decision: r?.decision ?? null,
          /** 24-nov: el archivo guardado hoy no es el que se analizó (solo aviso; no cambia el estado). */
          archivoCambiado: r
            ? marcaArchivoCambiado(r)
              ? { ...marcaArchivoCambiado(r), validadoEn: r.validadoEn ?? null }
              : null
            : null,
        };
      }),
      intentos: e.intentos,
      ultimoEnvio: e.ultimoEnvio,
      proximoEnvio:
        e.estadoDocumental === 'completo' || e.cadenciaAgotada
          ? null
          : proximoEnvio(
              e.emitidaEn,
              config.cadenciaDias,
              e.etapaEnviada,
              config.horaDiaria,
            ),
      noEnviar: noEnviarPor.length > 0,
      /** Por qué no se envía: la exclusión más específica primero (p. ej. canal 45). */
      noEnviarPor: noEnviarPor.map((x) => ({
        id: x.id,
        alcance: x.alcance,
        valor: valorExclusion(x),
        motivo: x.motivo,
      })),
      sinCorreo: !emailValido(e.aseguradoEmail),
      cambiosDetectados: e.cambiosDetectados,
      /** v1.3: algún documento con datos cambiados en el formulario respecto al OCR al emitir. */
      datosModificados: aplicables.some((tipo) => {
        const r = porTipo.get(tipo);
        return !!r && conDatosModificados(r);
      }),
      emitidaEn: e.emitidaEn,
    };
  }

  /**
   * Expedientes con algún documento errado (observado: no coincide, ilegible o sin certeza). v12:
   * también los de un documento sobrescrito (cuentan en «Con errores»).
   */
  private async idsConErrores(): Promise<number[]> {
    const rows = await prisma.mktExpedienteRequisito.findMany({
      where: { estado: { in: ['observado', 'sobrescrito'] } },
      select: { expedienteId: true },
    });
    return Array.from(new Set(rows.map((r) => r.expedienteId)));
  }

  /** v12: expedientes con un documento sobrescrito por el de otra persona. */
  private async idsSobrescritos(): Promise<number[]> {
    const rows = await prisma.mktExpedienteRequisito.findMany({
      where: { estado: 'sobrescrito' },
      select: { expedienteId: true },
    });
    return Array.from(new Set(rows.map((r) => r.expedienteId)));
  }

  /** 24-nov: expedientes con un documento cuyo archivo guardado hoy ya no es el analizado. */
  private async idsArchivoCambiado(): Promise<number[]> {
    const rows = await prisma.mktExpedienteRequisito.findMany({
      where: { estado: { in: ['validado', 'observado'] }, ref: { not: null } },
      select: {
        expedienteId: true,
        diagnostico: true,
        analisisRef: true,
        ref: true,
      },
    });
    return Array.from(
      new Set(
        rows.filter((r) => marcaArchivoCambiado(r)).map((r) => r.expedienteId),
      ),
    );
  }

  /** v1.3: expedientes con datos cambiados en el formulario (observado `datos_modificados`). */
  private async idsDatosModificados(): Promise<number[]> {
    const rows = await prisma.mktExpedienteRequisito.findMany({
      where: { estado: 'observado' },
      select: {
        expedienteId: true,
        estado: true,
        diagnostico: true,
        analisisRef: true,
        ref: true,
      },
    });
    return Array.from(
      new Set(
        rows.filter((r) => conDatosModificados(r)).map((r) => r.expedienteId),
      ),
    );
  }

  /**
   * Ids de un canal concreto del ranking (incluye gestores y puntos de comercialización de ese
   * canal, resueltos igual que en los KPI) o de un productor. SIN_IDENTIFICAR = sin canal resoluble.
   */
  private async idsDeActor(
    where: Prisma.MktExpedienteWhereInput,
    canal?: string,
    productor?: string,
  ): Promise<number[]> {
    const rows = await prisma.mktExpediente.findMany({
      where,
      select: {
        id: true,
        area: true,
        centidad: true,
        citem: true,
        cgestor: true,
        ccanalalt: true,
        cproductor: true,
      },
    });
    const cod = normalizarCodigoActor(canal ?? productor);
    if (!cod) return [];
    if (productor) {
      return rows
        .filter(
          (r) =>
            grupoArea(r.area) === 'productor' &&
            productorDeExpediente(r) === cod,
        )
        .map((r) => r.id);
    }
    const canales = rows.filter((r) => grupoArea(r.area) === 'canal');
    const necesitaCatalogo = canales.some(
      (r) =>
        canalDeExpediente(r) === SIN_IDENTIFICAR &&
        !!(r.cgestor || r.centidad === 'G'),
    );
    const catalogo = necesitaCatalogo ? await catalogoCanales() : null;
    return canales
      .filter((r) => canalDeExpediente(r, catalogo?.gestorCanal) === cod)
      .map((r) => r.id);
  }

  async listar(q: ListQuery) {
    const config = await this.getConfig();
    const where = this.whereLista(q, config);
    let ids: number[] | null = null;
    if (q.conErrores) ids = await this.idsConErrores();
    if (q.datosModificados) {
      const dm = await this.idsDatosModificados();
      ids = ids ? ids.filter((i) => dm.includes(i)) : dm;
    }
    if (q.sobrescritos) {
      const so = await this.idsSobrescritos();
      ids = ids ? ids.filter((i) => so.includes(i)) : so;
    }
    if (q.archivoCambiado) {
      const ac = await this.idsArchivoCambiado();
      ids = ids ? ids.filter((i) => ac.includes(i)) : ac;
    }
    if (q.canal || q.productor) {
      const delActor = await this.idsDeActor(where, q.canal, q.productor);
      ids = ids ? ids.filter((i) => delActor.includes(i)) : delActor;
    }
    if (ids) where.id = { in: ids };
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 25;
    const exclusiones = await this.exclusionesActivas();

    // agrupar=asegurado: la misma lista plana, ordenada por asegurado.
    const orderBy: Prisma.MktExpedienteOrderByWithRelationInput[] =
      q.agrupar === 'asegurado'
        ? [{ aseguradoKey: 'asc' }, { emitidaEn: 'desc' }]
        : [{ emitidaEn: 'desc' }];
    const [total, exps] = await Promise.all([
      prisma.mktExpediente.count({ where }),
      prisma.mktExpediente.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const reqs = await this.requisitosDe(exps.map((e) => e.id));
    // Nombres de canal para «emitida por» (caché 10 min; si nest-api no responde, queda el código).
    await catalogoCanales();
    return {
      items: exps.map((e) =>
        this.toItem(e, reqs.get(e.id) ?? [], exclusiones, config),
      ),
      total,
      page,
      pageSize,
      agrupar: q.agrupar ?? 'poliza',
    };
  }

  async indicadores(q: Pick<ListQuery, 'area' | 'desde' | 'hasta'>) {
    const config = await this.getConfig();
    const where = this.whereLista(q, config);
    const exps = await prisma.mktExpediente.findMany({ where });
    const reqs = await this.requisitosDe(exps.map((e) => e.id));
    const exclusiones = await this.exclusionesActivas();
    const conEstado = (e: Exp, estado: string) =>
      (reqs.get(e.id) ?? []).some((r) => r.estado === estado);
    const automatica = config.validacion === 'automatica';
    const noEnviar = exps.filter((e) => estaExcluido(e, exclusiones)).length;
    /** Documento recibido con archivo que la IA analiza (la decisión manual no se toca). */
    const enIa = (r: Req) =>
      r.estado === 'recibido' && !!r.ref && r.decision !== 'manual';
    const errorTecnico = (r: Req) =>
      diagnosticoVigente(r)?.resultado === 'error_tecnico';
    const rango = rangoEmitida(q.desde, q.hasta);
    const [descartadas, emisionesNexus] = await Promise.all([
      prisma.mktExpediente.count({
        where: { ...where, estadoDocumental: ESTADO_DESCARTADA },
      }),
      prisma.emision.count({ where: rango ? { createdAt: rango } : {} }),
    ]);
    // Grupo visible resuelto: canal, productor (incluye gestores de productor) o sin canal.
    await catalogoCanales();
    const nombres = nombresActoresEnCache();
    const porArea = { canales: 0, productores: 0, sinDatos: 0 };
    // «Emitida por» igual que la bandeja (toItem): textoEmisor con el catálogo y el snapshot.
    const emisores = new Map<number, ReturnType<typeof textoEmisor>>();
    for (const e of exps) {
      const em = textoEmisor(e, nombres, {
        canal: nombreActorDeSnapshot(e.snapshot, 'canal'),
        productor: nombreActorDeSnapshot(e.snapshot, 'intermediario'),
      });
      emisores.set(e.id, em);
      const g = em.grupo;
      if (g === 'canal') porArea.canales++;
      else if (g === 'productor') porArea.productores++;
      else porArea.sinDatos++;
    }
    return {
      /** Modo de validación (el portal no muestra «Por validar» en automática). */
      validacion: config.validacion,
      total: exps.length,
      /** Descartadas (no pasaron por el OCR) con los mismos filtros de fecha y área: fuera del total. */
      descartadas,
      /**
       * Filas de `emision` creadas en el mismo rango de fechas (hora Caracas; el monitor usa la
       * misma fecha como `emitidaEn`), de todas las empresas como el monitor. No filtra área: la
       * emisión no la guarda. Sin filtro de área: total + descartadas ≈ emisionesNexus.
       */
      emisionesNexus,
      /** El mismo `total` por grupo visible: canal (incluye gestores), productor o sin canal identificado. */
      porArea,
      /** Sin canal ni productor identificado (deben ser 0; el relleno de canal las corrige). */
      pendientesCanal: porArea.sinDatos,
      /**
       * Por quién emitió («Emitida por», el mismo texto de la bandeja): emitidas, completas,
       * incompletas y % incompletas. Sin canal ni productor: «Emisor sin identificar». Orden:
       * incompletas y luego total; tope MAX_RANKING filas.
       */
      porEmisor: rankingPorEmisor(
        exps,
        (e) =>
          emisores.get(e.id) ?? {
            texto: null,
            grupo: null,
            canal: null,
          },
      ),
      /**
       * Pasaron por el OCR (en el monitor: completas + incompletas + sin información) frente a las
       * que no pasaron (descartadas), con los mismos filtros de área y fechas.
       */
      ocr: clasificacionOcr(exps.length, descartadas),
      completos: exps.filter((e) => e.estadoDocumental === 'completo').length,
      incompletos: exps.filter((e) => e.estadoDocumental === 'incompleto')
        .length,
      /**
       * Por qué siguen incompletos: cada incompleto en UNA sola categoría (por prioridad), así
       * la suma es `incompletos`. Los contadores sueltos de abajo (conErrores, noLeidos…) cuentan
       * «con algún documento en X» y se pisan; el resumen usa este desglose.
       */
      desglose: desgloseIncompletos(exps, (e) => reqs.get(e.id) ?? [], config),
      /** Sin datos documentales (registros viejos o personas sin wizard): no son incompletos. */
      sinInformacion: exps.filter(
        (e) => e.estadoDocumental === 'sin_informacion',
      ).length,
      pagadas: exps.filter((e) => e.estadoPago === 'pagada').length,
      pendientesPago: exps.filter((e) => e.estadoPago === 'pendiente').length,
      /** Recibo anulado en Sis2000 (no póliza anulada): fuera de pendientes de pago. */
      reciboAnulado: exps.filter((e) => e.estadoPago === 'anulada').length,
      porValidar: exps.filter((e) => conEstado(e, 'recibido')).length,
      observados: exps.filter((e) => conEstado(e, 'observado')).length,
      /** Completos en los que la IA validó todos los documentos (sin intervención manual). */
      validadosIa: exps.filter(
        (e) =>
          e.estadoDocumental === 'completo' &&
          requisitosAplicables(e.producto, config).every((t) => {
            const r = (reqs.get(e.id) ?? []).find((x) => x.tipo === t);
            // v12: lo que no se exige en la póliza (no_aplica) no cuenta.
            return (
              (r?.estado ?? estadoSinFila(t)) === 'no_aplica' ||
              r?.validadoPor === 'ia'
            );
          }),
      ).length,
      /** Con algún documento errado (no coincide, ilegible o sin certeza): observado. */
      conErrores: exps.filter((e) => conEstado(e, 'observado')).length,
      /** v12: con un documento sobrescrito por el de otra persona (hay que pedirlo de nuevo). */
      sobrescritos: exps.filter((e) => conEstado(e, 'sobrescrito')).length,
      /** 24-nov: con un documento cuyo archivo guardado hoy ya no es el analizado. */
      archivoCambiado: exps.filter((e) =>
        (reqs.get(e.id) ?? []).some(
          (r) =>
            requisitosAplicables(e.producto, config).includes(r.tipo) &&
            !!marcaArchivoCambiado(r),
        ),
      ).length,
      /** v1.3: con datos cambiados en el formulario respecto a lo que leyó el OCR al emitir. */
      datosModificados: exps.filter((e) =>
        (reqs.get(e.id) ?? []).some(
          (r) =>
            requisitosAplicables(e.producto, config).includes(r.tipo) &&
            conDatosModificados(r),
        ),
      ).length,
      /** Con documentos recibidos que la IA aún no resuelve (sin contar los de error técnico). */
      analizando: automatica
        ? exps.filter((e) =>
            (reqs.get(e.id) ?? []).some((r) => enIa(r) && !errorTecnico(r)),
          ).length
        : 0,
      /** Con algún documento recibido que el OCR no pudo leer (error técnico; se reintenta solo). */
      noLeidos: automatica
        ? exps.filter((e) =>
            (reqs.get(e.id) ?? []).some((r) => enIa(r) && errorTecnico(r)),
          ).length
        : 0,
      sinCorreo: exps.filter((e) => !emailValido(e.aseguradoEmail)).length,
      noEnviar,
      intentos: exps.reduce((a, e) => a + e.intentos, 0),
      recuperados: exps.filter(
        (e) => e.estadoDocumental === 'completo' && e.intentos > 0,
      ).length,
      aseguradosUnicos: new Set(
        exps.map((e) => e.aseguradoKey ?? `exp:${e.id}`),
      ).size,
      /** v1.4: KPI agregados (mismo filtro); `null` = sin dato. */
      kpis: await calcularKpis({
        where,
        ids: exps.map((e) => e.id),
        noEnviar,
        hasta: q.hasta,
      }),
    };
  }

  async detalle(id: number) {
    const config = await this.getConfig();
    const e = await prisma.mktExpediente.findUnique({ where: { id } });
    if (!e) throw new AppError('Expediente no encontrado.', 404);
    const [reqs, eventos, notificaciones, exclusiones] = await Promise.all([
      prisma.mktExpedienteRequisito.findMany({ where: { expedienteId: id } }),
      prisma.mktExpedienteEvento.findMany({
        where: { expedienteId: id },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      prisma.mktExpedienteNotificacion.findMany({
        where: { expedienteId: id },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.exclusionesActivas(),
    ]);
    await catalogoCanales();
    const item = this.toItem(e, reqs, exclusiones, config);
    const texto = (v: unknown) => (typeof v === 'string' ? v : null);
    /** URL firmada (TTL corto) por ref; null si el OCR no responde. El ref canónico no cambia. */
    const firmas = await firmarArchivos(reqs.map((r) => r.ref));
    return {
      ...item,
      validacion: config.validacion,
      documentos: Object.fromEntries(
        reqs
          .filter((r) => r.ref)
          .map((r) => [
            r.tipo,
            {
              ref: r.ref,
              recibido: r.estado !== 'faltante',
              urlFirmada: firmas.get(r.ref as string) ?? null,
            },
          ]),
      ),
      requisitos: item.requisitos.map((r) => {
        const row = reqs.find((x) => x.tipo === r.tipo);
        return {
          ...r,
          origen: row?.origen ?? null,
          tieneArchivo: !!row?.ref,
          urlFirmada: row?.ref ? (firmas.get(row.ref) ?? null) : null,
          recibidoEn: row?.recibidoEn ?? null,
          validadoEn: row?.validadoEn ?? null,
          validadoPor: row?.validadoPor ?? null,
          /** Detalle: diagnóstico completo de la IA (campo por campo) del archivo actual. */
          diagnostico: row ? diagnosticoVigente(row) : null,
          analisis: row
            ? {
                intentos: row.analisisIntentos ?? 0,
                proximoAnalisis: row.proximoAnalisis ?? null,
                archivoHash: row.archivoHash ?? null,
              }
            : null,
        };
      }),
      exclusiones: exclusionesQueAplican(e, exclusiones).map((x) => ({
        id: x.id,
        alcance: x.alcance,
        valor: valorExclusion(x),
        motivo: x.motivo,
        creadoPor: x.creadoPor,
        createdAt: x.createdAt,
      })),
      eventos: eventos.map((ev) => {
        const d = rec(ev.detalle);
        return {
          id: ev.id,
          tipo: ev.tipo,
          actor: ev.actor,
          motivo: texto(d.motivo),
          requisito: texto(d.tipo),
          detalle: ev.detalle,
          fecha: ev.createdAt,
          createdAt: ev.createdAt,
        };
      }),
      notificaciones: notificaciones.map((n) => ({
        id: n.id,
        tipo: n.tipo,
        etapa: n.etapa,
        canal: 'correo',
        estado: n.resultado,
        resultado: n.resultado,
        destinoMasked: n.destinatarioMasked,
        error: n.error,
        fecha: n.createdAt,
        createdAt: n.createdAt,
      })),
      cambios: eventos
        .filter((ev) => ev.tipo === 'cambio_detectado')
        .flatMap((ev) => {
          const d = rec(ev.detalle);
          const lista = Array.isArray(d.cambios) ? d.cambios : [d];
          return lista.map((c) => {
            const x = rec(c);
            return {
              id: ev.id,
              campo: String(x.campo ?? ''),
              anterior: x.anterior ?? null,
              nuevo: x.nuevo ?? null,
              origen: texto(x.origen) ?? 'sis2000',
              fecha: ev.createdAt,
              createdAt: ev.createdAt,
            };
          });
        }),
    };
  }

  // ─── Validación manual (administrador) ─────────────────────────────────

  /**
   * Validar u observar a mano. Con validación automática es la excepción del administrador:
   * queda auditada (actor, motivo y lo que había dicho la IA) y prevalece sobre la IA, que no
   * vuelve a tocar ese requisito salvo que llegue un archivo nuevo.
   */
  async validarManual(
    id: number,
    tipo: string,
    accion: 'validar' | 'observar',
    actor: string,
    motivo?: string,
  ) {
    const config = await this.getConfig();
    const motivoTxt = motivo?.trim() ? motivo.trim().slice(0, 500) : null;
    const exp = await prisma.mktExpediente.findUnique({ where: { id } });
    if (!exp) throw new AppError('Expediente no encontrado.', 404);
    if (!requisitosAplicables(exp.producto, config).includes(tipo)) {
      throw new AppError('El requisito no aplica a este expediente.', 400);
    }
    await this.asegurarRequisitos(exp, config);
    const r = await prisma.mktExpedienteRequisito.findUnique({
      where: { expedienteId_tipo: { expedienteId: id, tipo } },
    });
    if (!r) throw new AppError('Requisito no encontrado.', 404);

    // Lo que había dicho la IA (si decidió ella), para la auditoría de la excepción.
    const ia =
      r.decision === 'ia' ? diagnosticoCorto(diagnosticoVigente(r)) : null;
    const auditoria = {
      tipo,
      anterior: r.estado,
      manual: true,
      validacion: config.validacion,
      sobreIa: !!ia,
      ia: ia ? { resultado: ia.resultado, resumen: ia.resumen } : null,
    };
    if (accion === 'validar') {
      // v12: también el sobrescrito (el analista revisó el archivo y es de esta póliza).
      if (!['recibido', 'observado', 'sobrescrito'].includes(r.estado)) {
        throw new AppError('Solo se valida un documento recibido.', 409);
      }
      await prisma.mktExpedienteRequisito.update({
        where: { id: r.id },
        data: {
          estado: 'validado',
          motivo: null,
          validadoEn: new Date(),
          validadoPor: actor,
          decision: 'manual',
          proximoAnalisis: null,
        },
      });
      await this.evento(id, 'requisito_validado', actor, {
        ...auditoria,
        motivo: motivoTxt,
      });
    } else {
      if (['faltante', 'sin_informacion', 'no_aplica'].includes(r.estado)) {
        throw new AppError('No hay documento recibido para observar.', 409);
      }
      await prisma.mktExpedienteRequisito.update({
        where: { id: r.id },
        data: {
          estado: 'observado',
          motivo: motivoTxt,
          validadoEn: null,
          validadoPor: actor,
          decision: 'manual',
          proximoAnalisis: null,
        },
      });
      await this.evento(id, 'requisito_observado', actor, {
        ...auditoria,
        motivo: motivoTxt,
      });
    }
    const { estado, completadoAhora } = await this.recalcularEstado(id, config);
    const actualizado = await prisma.mktExpediente.findUnique({
      where: { id },
    });
    if (actualizado) {
      if (completadoAhora) void this.notificarEvento(actualizado, 'completo');
      else if (accion === 'observar')
        void this.notificarEvento(actualizado, 'observado', {
          tipo,
          motivo: motivoTxt ?? '',
        });
    }
    return {
      id,
      tipo,
      estado: accion === 'validar' ? 'validado' : 'observado',
      estadoDocumental: estado,
      actor,
      decision: 'manual',
    };
  }

  // ─── Cargas (vendedor y página pública) ────────────────────────────────

  /**
   * Reenvía el archivo al OCR (que lo guarda) y actualiza el requisito.
   * Sin OCR configurado → recibido + evento técnico. Recibir nunca valida solo.
   */
  async cargarDocumento(params: {
    expedientes: Exp[];
    tipo: string;
    file: ArchivoCargado;
    origen: 'vendedor' | 'publico';
    actor: string;
    /**
     * 8-dic (carga pública): el OCR solo guarda el archivo y la lectura con IA va aparte. La
     * respuesta la espera hasta esperaIaCargaMs(); si no terminó, vuelve «recibido, en revisión»
     * y la lectura sigue en segundo plano (el aviso al cliente sale al terminar). Antes la página
     * esperaba la lectura entera (hasta minutos) y el navegador cortaba con «sin conexión»
     * aunque el documento sí llegaba.
     */
    analizarDespues?: boolean;
  }) {
    const {
      expedientes,
      tipo,
      file,
      origen,
      actor,
      analizarDespues = false,
    } = params;
    if (!expedientes.length)
      throw new AppError('No hay pólizas para este documento.', 409);
    const config = await this.getConfig();
    const principal = expedientes[0];

    let ocrRes: OcrDocumentoResultado | null = null;
    let ocrDisponible = true;
    const empresaNombre = await prisma.empresa
      .findUnique({
        where: { id: principal.empresaId },
        select: { nombre: true },
      })
      .then((emp) => emp?.nombre ?? null)
      .catch(() => null);
    try {
      const enviar = () =>
        enviarDocumentoAlOcr({
          file,
          tipo,
          cnpoliza: principal.cnpoliza,
          cnrecibo: principal.cnrecibo,
          documento: principal.aseguradoDocumento,
          empresaId: principal.empresaId,
          empresaNombre,
          aceptaRif: aceptaRifEn(principal.producto, tipo),
          soloGuardar: analizarDespues,
        });
      // La lectura OCR cuenta en el tope de análisis simultáneos; la carga va primero en la cola.
      // Solo guardar no usa IA: no hace fila detrás de las lecturas en curso.
      ocrRes = analizarDespues
        ? await enviar()
        : await colaIa.ejecutar(enviar, true);
    } catch (err) {
      if (err instanceof OcrNoConfiguradoError) {
        ocrDisponible = false;
        await this.eventoTecnico(
          { etapa: 'carga', motivo: 'ocr_no_configurado', tipo },
          principal.id,
        );
      } else if (err instanceof OcrRechazoError) {
        // 400/413/422 del OCR: el archivo es el problema, no el servicio.
        throw new AppError(err.message, err.status);
      } else {
        await this.eventoTecnico(
          {
            etapa: 'carga',
            motivo: 'ocr_error',
            tipo,
            error: err instanceof Error ? err.message.slice(0, 300) : 'error',
          },
          principal.id,
        );
        throw new AppError(
          'No se pudo guardar el documento. Intente de nuevo.',
          502,
        );
      }
    }

    const resultados: {
      expedienteId: number;
      tipo: string;
      estado: string;
      motivo: string | null;
      diagnostico: Diagnostico | null;
      /** La lectura con IA sigue en segundo plano (carga pública). */
      enRevision?: boolean;
    }[] = [];
    const ref = ocrRes?.ref ?? null;
    // Un OCR anterior ignora soloGuardar y devuelve la lectura: se usa como siempre.
    const leerDespues =
      analizarDespues &&
      ocrDisponible &&
      !!ref &&
      !ocrRes?.ocr &&
      this.iaActiva(config);
    const porLeer: number[] = [];
    for (const exp of expedientes) {
      await this.asegurarRequisitos(exp, config);
      const r = await prisma.mktExpedienteRequisito.findUnique({
        where: { expedienteId_tipo: { expedienteId: exp.id, tipo } },
      });
      if (!r) continue;

      // Archivo nuevo: queda recibido y sin decisión previa (ni de la IA ni manual).
      const recibido = await prisma.mktExpedienteRequisito.update({
        where: { id: r.id },
        data: {
          estado: 'recibido',
          motivo: null,
          origen,
          ref,
          ocrDatos: (ocrRes?.ocr?.extraido ?? undefined) as
            | Prisma.InputJsonValue
            | undefined,
          ocrConfianza:
            ocrRes?.ocr?.confianza != null &&
            Number.isFinite(Number(ocrRes.ocr.confianza))
              ? Number(ocrRes.ocr.confianza)
              : null,
          recibidoEn: new Date(),
          validadoEn: null,
          validadoPor: null,
          decision: null,
          analisisIntentos: 0,
          proximoAnalisis: null,
        },
      });
      await this.evento(exp.id, 'documento_recibido', actor, {
        tipo,
        origen,
        ocr: ocrDisponible,
        ubicacion: ocrRes?.ubicacion ?? null,
        tamanoKb: Math.round(file.size / 1024),
      });

      let estado = 'recibido';
      let motivo: string | null = null;
      let diagnostico: Diagnostico | null = null;
      let completadoAhora = false;
      if (leerDespues) {
        // Se lee después (analizarCargaGuardada): el aviso al cliente sale cuando termina.
        await this.recalcularEstado(exp.id, config);
        porLeer.push(exp.id);
        resultados.push({
          expedienteId: exp.id,
          tipo,
          estado,
          motivo,
          diagnostico,
          enRevision: true,
        });
        continue;
      }
      if (ocrDisponible && ref && this.iaActiva(config)) {
        // La lectura ya la hizo la carga: se compara contra la póliza sin otra llamada al OCR.
        const ctx = await this.contextoDe(exp);
        const diag = diagnosticar(tipo, ocrRes?.ocr, ctx, {
          motivoAnalisis: 'carga',
        });
        const res = await this.aplicarDiagnostico(exp, recibido, diag, {
          ref,
          hash: ocrRes?.hash ?? null,
          lectura: ocrRes?.ocr ?? null,
          ctx,
          config,
          carga: true,
        });
        if (res) {
          estado = res.estado;
          motivo = res.motivo;
          diagnostico = res.diagnostico;
          completadoAhora = res.completadoAhora;
        }
      } else {
        ({ completadoAhora } = await this.recalcularEstado(exp.id, config));
      }
      resultados.push({
        expedienteId: exp.id,
        tipo,
        estado,
        motivo,
        diagnostico,
      });

      const actualizado = await prisma.mktExpediente.findUnique({
        where: { id: exp.id },
      });
      if (actualizado) {
        if (completadoAhora) void this.notificarEvento(actualizado, 'completo');
        else if (estado === 'observado')
          void this.notificarEvento(actualizado, 'observado', {
            tipo,
            // Al asegurado nunca el resumen de la IA (trae datos de la póliza).
            motivo: diagnostico
              ? motivoParaAsegurado(diagnostico)
              : (motivo ?? ''),
          });
        else void this.notificarEvento(actualizado, 'recibido', { tipo });
      }
    }

    if (porLeer.length) {
      // Todas las lecturas arrancan ya; la respuesta espera como mucho esperaIaCargaMs().
      const lecturas = porLeer.map((id) =>
        this.analizarCargaGuardada(id, tipo, config),
      );
      const espera = esperaIaCargaMs();
      const EN_REVISION = Symbol('en_revision');
      let reloj: NodeJS.Timeout | undefined;
      const tope = new Promise<typeof EN_REVISION>((resolve) => {
        reloj = setTimeout(() => resolve(EN_REVISION), espera);
        reloj.unref?.();
      });
      // 0 = nunca espera: responde ya «en revisión».
      const listos =
        espera > 0
          ? await Promise.all(lecturas.map((l) => Promise.race([l, tope])))
          : lecturas.map(() => EN_REVISION);
      if (reloj) clearTimeout(reloj);
      listos.forEach((res, i) => {
        const fila = resultados.find((r) => r.expedienteId === porLeer[i]);
        if (!fila || !res || typeof res === 'symbol') return;
        fila.estado = res.estado;
        fila.motivo = res.motivo;
        fila.diagnostico = res.diagnostico;
        fila.enRevision = false;
      });
    }
    return resultados;
  }

  /**
   * 8-dic: lectura con IA de un documento de la carga pública que ya quedó guardado. Corre aparte
   * de la respuesta (cuenta en el tope de la cola de IA y en esperarAnalisisPendientes) y, al
   * terminar, avisa al cliente igual que la carga: completo, observado (con enlace nuevo) o
   * recibido. Si Nexus se reinicia antes, la revisión diaria lo lee igual (motivo «nuevo»).
   */
  private analizarCargaGuardada(
    expedienteId: number,
    tipo: string,
    config: ExpedientesConfig,
  ): Promise<{
    estado: string;
    motivo: string | null;
    diagnostico: Diagnostico | null;
  } | null> {
    const trabajo = (async () => {
      const exp = await prisma.mktExpediente.findUnique({
        where: { id: expedienteId },
      });
      const r = await prisma.mktExpedienteRequisito.findUnique({
        where: { expedienteId_tipo: { expedienteId, tipo } },
      });
      if (!exp || !r || r.estado !== 'recibido' || !r.ref) return null;
      const ctx = await this.contextoDe(exp);
      const res = await this.analizarRequisito(exp, r, 'nuevo', ctx, config);
      const actualizado = await prisma.mktExpediente.findUnique({
        where: { id: expedienteId },
      });
      if (actualizado) {
        if (res?.completadoAhora)
          void this.notificarEvento(actualizado, 'completo');
        else if (res?.estado === 'observado')
          void this.notificarEvento(actualizado, 'observado', {
            tipo,
            // Al asegurado nunca el resumen de la IA (trae datos de la póliza).
            motivo: res.diagnostico
              ? motivoParaAsegurado(res.diagnostico)
              : (res.motivo ?? ''),
          });
        else void this.notificarEvento(actualizado, 'recibido', { tipo });
      }
      return res
        ? {
            estado: res.estado,
            motivo: res.motivo,
            diagnostico: res.diagnostico,
          }
        : null;
    })().catch((err: unknown) => {
      logger.warn(
        `[expedientes] lectura de la carga pública del expediente ${expedienteId} falló: ${
          err instanceof Error ? err.message : 'error'
        }`,
      );
      return null;
    });
    const seguimiento: Promise<unknown> = trabajo.finally(() => {
      this.pendientesIa.delete(seguimiento);
    });
    this.pendientesIa.add(seguimiento);
    return trabajo;
  }

  // ─── Validación automática con IA ───────────────────────────────────────

  /** La IA corre con validación automática y el OCR interno configurado. */
  iaActiva(config: ExpedientesConfig): boolean {
    return config.validacion === 'automatica' && !!ocrInternalConfig();
  }

  /** Analiza en segundo plano lo recibido de un expediente (al crearlo o actualizarlo). */
  programarAnalisis(expedienteId: number): void {
    if (!expedientesEnabled() || !ocrInternalConfig()) return;
    const p: Promise<unknown> = new Promise<void>((resolve) =>
      setImmediate(resolve),
    )
      .then(() => this.revisarConIa({ expedienteIds: [expedienteId] }))
      .catch((err: unknown) => {
        logger.warn(
          `[expedientes] validación IA del expediente ${expedienteId} falló: ${
            err instanceof Error ? err.message : 'error'
          }`,
        );
      })
      .finally(() => {
        this.pendientesIa.delete(p);
      });
    this.pendientesIa.add(p);
  }

  /** Pruebas y apagado ordenado: espera los análisis en segundo plano. */
  async esperarAnalisisPendientes(): Promise<void> {
    while (this.pendientesIa.size) {
      await Promise.allSettled(Array.from(this.pendientesIa));
    }
    await colaIa.vacia();
  }

  /**
   * Revisión de la IA: analiza todo requisito recibido con archivo (incluidos los del wizard de
   * emisión y los reintentos por error técnico vencidos) y, en modo completo, vuelve a comparar
   * lo decidido por la IA si cambió el archivo o los datos de la póliza. Sin cambios no llama al OCR.
   * Nunca toca decisiones manuales. Máximo 2 análisis simultáneos (colaIa).
   */
  async revisarConIa(
    opts: {
      modo?: 'completo' | 'recibidos';
      expedienteIds?: number[];
      ahora?: Date;
    } = {},
  ): Promise<ResumenRevisionIa> {
    const resumen: ResumenRevisionIa = {
      omitido: null,
      revisados: 0,
      analizados: 0,
      sinCambios: 0,
      validados: 0,
      observados: 0,
      erroresTecnicos: 0,
      motivos: {},
    };
    if (!expedientesEnabled()) return { ...resumen, omitido: 'apagado' };
    const config = await this.getConfig();
    if (config.validacion !== 'automatica')
      return { ...resumen, omitido: 'validacion_manual' };
    if (!ocrInternalConfig())
      return { ...resumen, omitido: 'ocr_no_configurado' };
    const ahora = opts.ahora ?? new Date();
    // v12: antes de analizar, los documentos sobrescritos (no se vuelven a leer ni se piden por correo).
    if (opts.modo !== 'recibidos' && !opts.expedienteIds) {
      try {
        const s = await this.detectarSobrescritos();
        if (s.marcados) resumen.sobrescritos = s.marcados;
      } catch (err) {
        logger.warn(
          `[expedientes] detección de sobrescritos: ${err instanceof Error ? err.message : 'error'}`,
        );
      }
    }

    // 24-nov: el RIF de la empresa tomadora ya validado en otra póliza cubre las demás (apagado por defecto).
    if (opts.modo !== 'recibidos' && !opts.expedienteIds && rifCompartidoActivo()) {
      try {
        await ejecutarRifCompartido(this, { vistaPrevia: false });
      } catch (err) {
        logger.warn(
          `[expedientes] RIF compartido: ${err instanceof Error ? err.message : 'error'}`,
        );
      }
    }

    const estados: Prisma.MktExpedienteRequisitoWhereInput =
      opts.modo === 'recibidos'
        ? { estado: 'recibido' }
        : {
            OR: [
              { estado: 'recibido' },
              { decision: 'ia', estado: { in: ['validado', 'observado'] } },
            ],
          };
    const reqs = await prisma.mktExpedienteRequisito.findMany({
      where: {
        ...estados,
        ref: { not: null },
        ...(opts.expedienteIds
          ? { expedienteId: { in: opts.expedienteIds } }
          : {}),
      },
      orderBy: { id: 'asc' },
    });
    if (!reqs.length) return resumen;
    const exps = await prisma.mktExpediente.findMany({
      where: {
        id: { in: Array.from(new Set(reqs.map((r) => r.expedienteId))) },
        area: { in: areasEnAlcance(config.alcance) },
      },
    });
    const porId = new Map(exps.map((e) => [e.id, e]));

    const trabajos: Promise<void>[] = [];
    const contextos = new Map<number, ContextoPoliza>();
    for (const r of reqs) {
      const exp = porId.get(r.expedienteId);
      if (!exp || !requisitosAplicables(exp.producto, config).includes(r.tipo))
        continue;
      resumen.revisados++;
      let ctx = contextos.get(exp.id);
      if (!ctx) {
        ctx = await this.contextoDe(exp);
        contextos.set(exp.id, ctx);
      }
      const motivo = motivoAnalisis(r, huellaPoliza(ctx), ahora);
      if (!motivo) {
        resumen.sinCambios++;
        continue;
      }
      resumen.motivos[motivo] = (resumen.motivos[motivo] ?? 0) + 1;
      trabajos.push(
        this.analizarRequisito(exp, r, motivo, ctx, config).then((res) => {
          if (!res) return;
          resumen.analizados++;
          if (res.diagnostico.resultado === 'error_tecnico')
            resumen.erroresTecnicos++;
          else if (res.estado === 'validado') resumen.validados++;
          else if (res.estado === 'observado') resumen.observados++;
        }),
      );
    }
    await Promise.all(trabajos);
    return resumen;
  }

  private async analizarRequisito(
    exp: Exp,
    r: Req,
    motivo: MotivoAnalisis,
    ctx: ContextoPoliza,
    config: ExpedientesConfig,
  ) {
    if (!r.ref || this.enAnalisis.has(r.id)) return null;
    this.enAnalisis.add(r.id);
    try {
      let diag: Diagnostico;
      let refActual = r.ref;
      let hash: string | null = r.archivoHash ?? null;
      let lectura: OcrLectura | null | undefined;
      const aceptaRif = aceptaRifEn(exp.producto, r.tipo);
      // v4/v5: el OCR lo rechazó por «parece ser un RIF» y ahora el RIF vale (personas con tomador
      // J o V/E): sin datos leídos que comparar, se vuelve a leer UNA vez el mismo archivo aceptando
      // RIF; después queda con el comparador vigente y no se repite.
      // v8: RCV también, solo los rechazos que mencionan el RIF y una sola vez por producto.
      const previoRif = rec(r.diagnostico);
      const releerConRif =
        motivo === 'cambio_comparador' &&
        aceptaRif &&
        (!r.ocrDatos || typeof r.ocrDatos !== 'object') &&
        fueOtroTipoDeDocumento(r.diagnostico) &&
        Number(previoRif.comparador ?? 1) < versionRifEn(exp.producto) &&
        (exp.producto !== 'rcv' || /RIF/.test(String(previoRif.resumen ?? '')));
      // v10: certificado rechazado como «documento no reconocido» (p. ej. Certificado de Origen de un
      // vehículo nuevo, que el OCR ahora acepta): se vuelve a leer UNA vez el mismo archivo.
      const releerCertificado =
        motivo === 'cambio_comparador' &&
        r.tipo === 'certificado' &&
        (!r.ocrDatos || typeof r.ocrDatos !== 'object') &&
        fueOtroTipoDeDocumento(r.diagnostico) &&
        Number(previoRif.comparador ?? 1) < 10 &&
        /no reconocido/i.test(String(previoRif.resumen ?? ''));
      // v11: personas con tomador empresa: si lo leído del documento del tomador no trae su RIF (p. ej.
      // PDF con el RIF en la página 1 y la cédula del titular en la 2), se vuelve a leer UNA vez el
      // mismo archivo (después queda con el comparador vigente y no se repite).
      // v12: igual, una sola vez más con el comparador 12 si lo leído tampoco trae documentos
      // adicionales (lectura anterior al OCR de varios documentos por archivo), salvo que el archivo
      // lo compartan otros requisitos (archivo pisado de pendiente/: no se gasta IA en él).
      const releerTomadorJ =
        motivo === 'cambio_comparador' &&
        exp.producto === 'personas' &&
        r.tipo === 'cedula' &&
        !!tomadorJuridico(ctx) &&
        !!r.ocrDatos &&
        typeof r.ocrDatos === 'object' &&
        !leyoRifDelTomador(rec(r.ocrDatos)) &&
        lecturasDelArchivo(rec(r.ocrDatos)).length < 2 &&
        Number(previoRif.comparador ?? 1) < 12 &&
        !(await this.archivoCompartido(r));
      if (
        (motivo === 'cambio_poliza' || motivo === 'cambio_comparador') &&
        r.analisisRef === r.ref &&
        !releerConRif &&
        !releerCertificado &&
        !releerTomadorJ
      ) {
        // Mismo archivo: se compara de nuevo lo ya leído, sin otra llamada al OCR.
        if (!r.ocrDatos || typeof r.ocrDatos !== 'object') {
          // Ilegible o de otro tipo: no hay datos que comparar; solo se marca como revisado.
          await prisma.mktExpedienteRequisito.update({
            where: { id: r.id },
            data: {
              huellaPoliza: huellaPoliza(ctx),
              diagnostico: {
                ...rec(r.diagnostico),
                comparador: VERSION_COMPARADOR,
              } as Prisma.InputJsonValue,
            },
          });
          return null;
        }
        const previo = rec(r.diagnostico);
        diag = diagnosticar(
          r.tipo,
          {
            extraido: r.ocrDatos,
            confianza: r.ocrConfianza,
            proveedor: str(previo.proveedor) ?? null,
            modelo: str(previo.modelo) ?? null,
            modelos: previo.modelos,
          },
          ctx,
          { motivoAnalisis: motivo },
        );
      } else {
        const analizar = (ref: string) =>
          colaIa.ejecutar(() =>
            analizarEnOcr({
              ref,
              tipo: r.tipo,
              aceptaRif,
            }),
          );
        try {
          let res;
          try {
            res = await analizar(refActual);
          } catch (err) {
            // Ruta vieja de {cédula}/pendiente/: se busca dónde quedó y se analiza ahí.
            const nueva = esArchivoNoEncontrado(err)
              ? await this.reubicarRef(exp, r)
              : null;
            if (!nueva) throw err;
            refActual = nueva;
            res = await analizar(refActual);
          }
          hash = res.hash;
          lectura = res.ocr;
          diag = diagnosticar(r.tipo, res.ocr, ctx, { motivoAnalisis: motivo });
        } catch (err) {
          diag = diagnosticoErrorTecnico(r.tipo, mensajeErrorOcr(err), {
            motivoAnalisis: motivo,
          });
        }
      }
      const res = await this.aplicarDiagnostico(exp, r, diag, {
        ref: refActual,
        hash,
        lectura,
        ctx,
        config,
      });
      // v12: el mismo archivo puede cubrir el documento de la otra persona (p. ej. RIF + cédula del
      // titular en un PDF, o la cédula del titular cargada como documento del tomador).
      if (
        res &&
        exp.producto === 'personas' &&
        diag.resultado !== 'error_tecnico'
      ) {
        const usada = lectura !== undefined ? lectura : null;
        await this.cubrirConMismoArchivo(
          exp,
          r,
          {
            ref: refActual,
            hash,
            extraido: usada ? usada.extraido : r.ocrDatos,
            confianza: usada ? usada.confianza : r.ocrConfianza,
            proveedor: diag.proveedor,
          },
          ctx,
          config,
        );
      }
      return res;
    } finally {
      this.enAnalisis.delete(r.id);
    }
  }

  /**
   * v12: ¿otra póliza usa el mismo archivo (la misma ruta de pendiente/ o la misma huella)? Solo
   * lectura.
   */
  private async archivoCompartido(r: Req): Promise<boolean> {
    if (!r.ref) return false;
    const mismo = [
      ...(enPendiente(r.ref) ? [{ ref: r.ref }] : []),
      ...(r.archivoHash ? [{ archivoHash: r.archivoHash }] : []),
    ];
    if (!mismo.length) return false;
    const otros = await prisma.mktExpedienteRequisito.count({
      where: {
        id: { not: r.id },
        expedienteId: { not: r.expedienteId },
        OR: mismo,
      },
    });
    return otros > 0;
  }

  /**
   * v12 (personas): si el archivo analizado trae el documento de otra persona de la póliza cuyo
   * requisito no tiene archivo (faltante, o no_aplica por ser un expediente anterior a v12), ese
   * requisito queda validado con el mismo archivo, sin otra llamada al OCR. Solo si la comparación
   * con su persona coincide (confianza alta); si no, no se toca. Nunca toca decisiones manuales ni
   * lo que no se exige por la póliza (titular = tomador, Viajero).
   */
  private async cubrirConMismoArchivo(
    exp: Exp,
    origen: Req,
    archivo: {
      ref: string;
      hash: string | null;
      extraido: unknown;
      confianza: unknown;
      proveedor: string | null;
    },
    ctx: ContextoPoliza,
    config: ExpedientesConfig,
  ): Promise<void> {
    const lecturas = lecturasDelArchivo(rec(archivo.extraido)).filter(
      (l) => numerosLeidos(l).length > 0,
    );
    if (!lecturas.length) return;
    const aplicables = requisitosAplicables(exp.producto, config).filter(
      (t) => t !== origen.tipo && TIPOS_DOC_PERSONA.includes(t),
    );
    if (!aplicables.length) return;
    await this.asegurarRequisitos(exp, config);
    const filas = await prisma.mktExpedienteRequisito.findMany({
      where: { expedienteId: exp.id, tipo: { in: aplicables } },
    });
    let cubiertos = 0;
    for (const fila of filas) {
      const cubrible =
        !fila.ref &&
        fila.decision !== 'manual' &&
        (fila.estado === 'faltante' ||
          fila.estado === 'sin_informacion' ||
          (fila.estado === 'no_aplica' &&
            fila.motivo === MOTIVO_NO_APLICA_PREVIO));
      if (!cubrible) continue;
      for (const l of lecturas) {
        const d = diagnosticar(
          fila.tipo,
          {
            extraido: l,
            confianza: archivo.confianza as number | null,
            proveedor: archivo.proveedor,
          },
          ctx,
        );
        if (d.resultado !== 'coincide') continue;
        d.resumen = `${d.resumen} Tomado del mismo archivo que ${requisitoLabelDe(origen.tipo, exp).toLowerCase()}.`;
        const ahora = new Date();
        const upd = await prisma.mktExpedienteRequisito.updateMany({
          where: { id: fila.id, ref: null, estado: fila.estado },
          data: {
            estado: 'validado',
            motivo: null,
            origen: origen.origen ?? null,
            ref: archivo.ref,
            analisisRef: archivo.ref,
            archivoHash: archivo.hash,
            ocrDatos: l as Prisma.InputJsonValue,
            ocrConfianza: Number.isFinite(Number(archivo.confianza))
              ? Number(archivo.confianza)
              : null,
            recibidoEn: ahora,
            validadoEn: ahora,
            validadoPor: 'ia',
            decision: 'ia',
            huellaPoliza: huellaPoliza(ctx),
            analisisIntentos: 0,
            proximoAnalisis: null,
            diagnostico: d as unknown as Prisma.InputJsonValue,
          },
        });
        if (!upd.count) break;
        cubiertos++;
        await this.evento(exp.id, 'requisito_validado', 'ia', {
          tipo: fila.tipo,
          anterior: fila.estado,
          nuevo: 'validado',
          mismoArchivoQue: origen.tipo,
          resultado: d.resultado,
          diagnostico: d,
        });
        break;
      }
    }
    if (cubiertos) await this.recalcularEstado(exp.id, config);
  }

  /**
   * v12: documentos sobrescritos. Antes del arreglo del OCR del 23-nov (45577da),
   * `{empresa}/{cédula o RIF}/pendiente/` usaba nombres fijos (cedula.pdf): la emisión de un empleado
   * pisaba el archivo de otro del mismo tomador y varios expedientes quedaron apuntando al mismo
   * archivo. Un requisito cuyo archivo (misma ruta de pendiente/ o misma huella) comparten
   * expedientes de titulares distintos, y cuya lectura no es de nadie de su póliza, queda
   * «sobrescrito»: hay que pedirlo de nuevo. No llama al OCR (usa lo ya leído de ese archivo en
   * cualquiera de los expedientes), no envía correos ni toca decisiones manuales. Las pólizas del
   * dueño real del archivo no se marcan. v13: también saca de «validado» lo que la IA validó con
   * el archivo de otra persona.
   */
  async detectarSobrescritos(): Promise<{ grupos: number; marcados: number }> {
    const filas = await prisma.mktExpedienteRequisito.findMany({
      where: {
        tipo: { in: TIPOS_DOC_PERSONA },
        ref: { not: null },
        estado: { in: ['recibido', 'observado', 'validado'] },
      },
      select: {
        id: true,
        expedienteId: true,
        ref: true,
        archivoHash: true,
      },
    });
    // Grupos por ruta de pendiente/ y por huella del archivo.
    const grupos = new Map<string, typeof filas>();
    const agregar = (k: string, f: (typeof filas)[number]) => {
      const g = grupos.get(k) ?? [];
      g.push(f);
      grupos.set(k, g);
    };
    for (const f of filas) {
      if (f.ref && enPendiente(f.ref)) agregar(`ref:${claveArchivo(f.ref)}`, f);
      if (f.archivoHash) agregar(`hash:${f.archivoHash}`, f);
    }
    const compartidos = [...grupos.values()].filter(
      (g) => new Set(g.map((f) => f.expedienteId)).size > 1,
    );
    if (!compartidos.length) return { grupos: 0, marcados: 0 };
    const expIds = [
      ...new Set(compartidos.flatMap((g) => g.map((f) => f.expedienteId))),
    ];
    const exps = new Map(
      (
        await prisma.mktExpediente.findMany({ where: { id: { in: expIds } } })
      ).map((e) => [e.id, e]),
    );
    const titular = (id: number) => {
      const e = exps.get(id);
      return e?.aseguradoKey ?? e?.aseguradoDocumento ?? `exp:${id}`;
    };
    let gruposConTitulares = 0;
    let marcados = 0;
    const revisados = new Set<number>();
    const contextos = new Map<number, ContextoPoliza>();
    for (const g of compartidos) {
      if (new Set(g.map((f) => titular(f.expedienteId))).size < 2) continue;
      gruposConTitulares++;
      const reqs = await prisma.mktExpedienteRequisito.findMany({
        where: { id: { in: g.map((f) => f.id) } },
      });
      // Lo ya leído de ese archivo en cualquiera de los expedientes (es el mismo archivo).
      const filaLeida = reqs.find(
        (r) =>
          r.ocrDatos &&
          typeof r.ocrDatos === 'object' &&
          numerosLeidos(rec(r.ocrDatos)).length > 0,
      );
      const leido = filaLeida?.ocrDatos;
      for (const r of reqs) {
        if (revisados.has(r.id)) continue;
        if (r.decision === 'manual') continue;
        // v13: también lo que la IA dejó VALIDADO con el archivo de otra persona (7-7-7000003109 y
        // 9-7-7000002320 quedaron validadas con la cédula de un tercero): una cédula ajena nunca
        // queda validada. Lo validado a mano no se toca.
        const validadoIa = r.estado === 'validado' && r.decision === 'ia';
        if (r.estado !== 'recibido' && r.estado !== 'observado' && !validadoIa)
          continue;
        const propio =
          r.ocrDatos &&
          typeof r.ocrDatos === 'object' &&
          r.analisisRef === r.ref &&
          numerosLeidos(rec(r.ocrDatos)).length > 0
            ? r.ocrDatos
            : null;
        // v13: una fila VALIDADA sin lectura propia no se juzga con la de otra fila salvo que sea
        // exactamente el mismo archivo (misma huella): en pendiente/ la ruta coincide pero cada una
        // se validó con su archivo, antes de que otra emisión lo reemplazara.
        if (
          validadoIa &&
          !propio &&
          (!r.archivoHash || r.archivoHash !== filaLeida?.archivoHash)
        )
          continue;
        const lectura = rec(propio ?? leido);
        const exp = exps.get(r.expedienteId);
        if (!exp || !Object.keys(lectura).length) continue;
        let ctx = contextos.get(exp.id);
        if (!ctx) {
          ctx = await this.contextoDe(exp);
          contextos.set(exp.id, ctx);
        }
        revisados.add(r.id);
        if (archivoEsDeLaPoliza(lectura, ctx) !== false) continue;
        const nums = numerosLeidos(lectura);
        const motivo = `${MOTIVO_SOBRESCRITO} El archivo guardado es el documento de otra persona (${maskDocumentoIa(typeof lectura.tipoDoc === 'string' ? lectura.tipoDoc : null, nums[0]) ?? 'sin número'}), que no es de esta póliza: otra emisión del mismo tomador lo reemplazó.`;
        const upd = await prisma.mktExpedienteRequisito.updateMany({
          where: {
            id: r.id,
            estado: r.estado,
            ref: r.ref,
            decision: r.decision,
          },
          data: {
            estado: 'sobrescrito',
            motivo,
            validadoEn: null,
            validadoPor: 'ia',
            decision: 'ia',
            proximoAnalisis: null,
          },
        });
        if (!upd.count) continue;
        marcados++;
        await this.evento(exp.id, 'documento_sobrescrito', 'ia', {
          tipo: r.tipo,
          anterior: r.estado,
          nuevo: 'sobrescrito',
          motivo,
          compartidoCon: g.filter((f) => f.id !== r.id).length,
        });
        await this.recalcularEstado(exp.id);
      }
    }
    if (marcados)
      logger.info(
        `[expedientes] documentos sobrescritos: ${marcados} marcados en ${gruposConTitulares} archivos compartidos`,
      );
    return { grupos: gruposConTitulares, marcados };
  }

  /**
   * Contexto de la póliza para la IA. v4: en personas suma las personas de la solicitud en la mesa
   * técnica (titular, asegurados) y del jsonData de la emisión, que el snapshot del expediente no
   * trae cuando la póliza llegó sin bloque `expediente` (conciliación). Solo lectura; si falla, se
   * compara con lo del expediente como antes.
   */
  async contextoDe(exp: Exp): Promise<ContextoPoliza> {
    // v7: la cotización del wizard (solo si es la única con ese cnpoliza), fuera de la huella.
    let cotizacion: DatosCotizacion | null = null;
    if (exp.producto === 'rcv' || exp.producto === 'personas') {
      try {
        const enlace = await this.cotizacionDe(exp);
        if (enlace.estado === 'unica')
          cotizacion = datosDeCotizacion(enlace.jsonData, exp.producto);
        else if (enlace.estado !== 'sin_cotizacion')
          logger.info(
            `[expedientes] cotización no usada (${enlace.estado}) en expediente ${exp.id}`,
          );
      } catch {
        /* sin cotización: se compara como antes */
      }
    }
    if (exp.producto !== 'personas') return contextoPoliza(exp, [], cotizacion);
    const fuentes: unknown[] = [];
    try {
      const sub = await prisma.funeralSubmission.findFirst({
        where: { empresaId: exp.empresaId, cnpoliza: exp.cnpoliza },
        orderBy: { createdAt: 'desc' },
      });
      if (sub?.snapshotJson) fuentes.push(sub.snapshotJson);
    } catch {
      /* sin mesa técnica */
    }
    try {
      if (exp.emisionId) {
        const em = await prisma.emision.findUnique({
          where: { id: exp.emisionId },
          select: { jsonData: true },
        });
        if (em?.jsonData) fuentes.push(em.jsonData);
      }
    } catch {
      /* sin emisión */
    }
    return contextoPoliza(exp, fuentes, cotizacion);
  }

  /**
   * La mesa técnica guarda la ruta de {cédula}/pendiente/ y, al emitir, el OCR mueve esa carpeta a la
   * de la póliza: la ruta queda vieja aunque el archivo exista. Se pregunta al OCR dónde quedó
   * (solo lectura) y se actualiza la ruta del requisito. Nunca mueve ni borra archivos.
   * Solo para rutas de pendiente; devuelve la ruta nueva o null.
   */
  private async reubicarRef(exp: Exp, r: Req): Promise<string | null> {
    if (!r.ref || !/(^|\/)pendiente\//.test(r.ref)) return null;
    try {
      const loc = await localizarEnOcr({
        cnpoliza: exp.cnpoliza,
        cnrecibo: exp.cnrecibo,
        cedulas: cedulasCandidatas([exp.aseguradoDocumento]),
        empresaId: exp.empresaId,
      });
      const nueva = documentosDesdeOcr(loc.documentos)[r.tipo]?.ref;
      if (!nueva || nueva === r.ref) return null;
      const upd = await prisma.mktExpedienteRequisito.updateMany({
        where: { id: r.id, ref: r.ref },
        data: { ref: nueva },
      });
      if (!upd.count) return null;
      await this.evento(exp.id, 'documento_reubicado', 'ia', {
        tipo: r.tipo,
        ubicacion: loc.ubicacion,
      });
      return nueva;
    } catch {
      return null;
    }
  }

  /**
   * Guarda el diagnóstico y aplica el estado: coincide → validado (actor ia);
   * no_coincide/ilegible → observado con el resumen; sin_certeza → observado «Revisar»;
   * error_tecnico → recibido con reintento en espera creciente. Cada análisis queda como
   * evento de auditoría con el diagnóstico.
   */
  private async aplicarDiagnostico(
    exp: Exp,
    antes: Req,
    diag: Diagnostico,
    d: {
      ref: string;
      hash: string | null;
      /** undefined = no hubo lectura nueva (se conserva la guardada). */
      lectura?: OcrLectura | null;
      ctx: ContextoPoliza;
      config: ExpedientesConfig;
      carga?: boolean;
    },
  ): Promise<{
    estado: string;
    motivo: string | null;
    completadoAhora: boolean;
    diagnostico: Diagnostico;
  } | null> {
    const r = await prisma.mktExpedienteRequisito.findUnique({
      where: { id: antes.id },
    });
    // Llegó otro archivo o el administrador decidió mientras se analizaba: manda lo nuevo.
    if (!r || r.ref !== d.ref) return null;
    if (!d.carga && r.decision === 'manual') return null;

    const ahora = new Date();
    const data: Prisma.MktExpedienteRequisitoUpdateInput = {
      huellaPoliza: huellaPoliza(d.ctx),
      analisisRef: d.ref,
      archivoHash:
        d.hash ?? (r.analisisRef === d.ref ? (r.archivoHash ?? null) : null),
    };
    let estado: string;
    let motivo: string | null;
    if (diag.resultado === 'error_tecnico') {
      const previo = diagnosticoVigente(r);
      const intento =
        (previo?.resultado === 'error_tecnico' ? r.analisisIntentos : 0) + 1;
      const proximo = new Date(ahora.getTime() + esperaReintentoMs(intento));
      diag.intento = intento;
      diag.proximoIntento = proximo.toISOString();
      diag.resumen = `${diag.resumen} Se reintentará automáticamente.`;
      estado = 'recibido';
      motivo = null;
      Object.assign(data, {
        estado,
        motivo,
        validadoEn: null,
        validadoPor: null,
        decision: null,
        analisisIntentos: intento,
        proximoAnalisis: proximo,
      });
    } else {
      ({ estado, motivo } = estadoPorDiagnostico(diag));
      Object.assign(data, {
        estado,
        motivo,
        validadoEn: estado === 'validado' ? ahora : null,
        validadoPor: 'ia',
        decision: 'ia',
        analisisIntentos: 0,
        proximoAnalisis: null,
      });
      if (d.lectura !== undefined) {
        const conf = Number(d.lectura?.confianza);
        data.ocrDatos = (d.lectura?.extraido ?? undefined) as
          | Prisma.InputJsonValue
          | undefined;
        data.ocrConfianza = Number.isFinite(conf) ? conf : null;
      }
    }
    data.diagnostico = diag as unknown as Prisma.InputJsonValue;
    await prisma.mktExpedienteRequisito.update({ where: { id: r.id }, data });

    const tipoEvento =
      estado === r.estado
        ? 'analisis_ia'
        : estado === 'validado'
          ? 'requisito_validado'
          : estado === 'observado'
            ? 'requisito_observado'
            : 'analisis_ia';
    await this.evento(exp.id, tipoEvento, 'ia', {
      tipo: r.tipo,
      anterior: r.estado,
      nuevo: estado,
      motivo,
      resultado: diag.resultado,
      motivoAnalisis: diag.motivoAnalisis ?? null,
      diagnostico: diag,
    });
    const { completadoAhora } = await this.recalcularEstado(exp.id, d.config);
    return { estado, motivo, completadoAhora, diagnostico: diag };
  }

  async cargarVendedor(
    id: number,
    tipo: string,
    file: ArchivoCargado,
    actor: string,
  ) {
    const config = await this.getConfig();
    const exp = await prisma.mktExpediente.findUnique({ where: { id } });
    if (!exp) throw new AppError('Expediente no encontrado.', 404);
    if (!requisitosAplicables(exp.producto, config).includes(tipo)) {
      throw new AppError('El requisito no aplica a este expediente.', 400);
    }
    const r = await prisma.mktExpedienteRequisito.findUnique({
      where: { expedienteId_tipo: { expedienteId: id, tipo } },
    });
    // Lo validado con el RIF compartido de la empresa no impide cargar un RIF propio.
    if (r?.estado === 'validado' && r.validadoPor !== 'rif_compartido') {
      throw new AppError('Ese documento ya está validado.', 409);
    }
    const [res] = await this.cargarDocumento({
      expedientes: [exp],
      tipo,
      file,
      origen: 'vendedor',
      actor,
    });
    return res;
  }

  // ─── Enlace del asegurado ───────────────────────────────────────────────

  async crearEnlace(
    aseguradoKeyValue: string | null,
    expedienteIds: number[],
    /** Vigencia corta en minutos (acceso por cédula); sin ella, EXPEDIENTES_LINK_DIAS. */
    opts: { minutos?: number; proposito?: string } = {},
  ) {
    const { token, hash } = generarToken();
    const expiraEn = new Date(
      Date.now() +
        (opts.minutos ? opts.minutos * 60_000 : linkDias() * 86_400_000),
    );
    await prisma.mktExpedienteEnlace.create({
      data: {
        tokenHash: hash,
        proposito: opts.proposito ?? 'carga_documental',
        aseguradoKey: aseguradoKeyValue,
        expedienteIds: expedienteIds as unknown as Prisma.InputJsonValue,
        expiraEn,
      },
    });
    const base = publicBaseUrl();
    return {
      url: base ? `${base}/expediente?t=${token}` : null,
      expiraEn,
      token,
    };
  }

  /**
   * Enlace `carga_documental` vigente o error con `code` para el portal. Lo usan el link y la
   * sesión corta: revocar, consumir o vencer el link corta también las sesiones abiertas.
   */
  private enlaceVigente(
    enlace: MktExpedienteEnlace | null,
  ): MktExpedienteEnlace {
    // El acceso por póliza NO usa este camino: su sesión viaja en cabecera (resolverSesionHeader).
    if (!enlace || enlace.proposito !== 'carga_documental') {
      throw new ErrorAcceso('Enlace no válido.', 404, 'enlace_invalido');
    }
    if (enlace.revocadoEn)
      throw new ErrorAcceso(
        'Este enlace ya no es válido.',
        410,
        'enlace_revocado',
      );
    if (enlace.usadoEn)
      throw new ErrorAcceso(
        'Este enlace ya fue utilizado. Ya recibimos sus documentos.',
        410,
        'enlace_usado',
      );
    if (enlace.expiraEn.getTime() <= Date.now())
      throw new ErrorAcceso(
        'Este enlace venció. Revise el correo más reciente.',
        410,
        'enlace_vencido',
      );
    return enlace;
  }

  /** Token → enlace vigente y expedientes del MISMO asegurado. */
  async resolverEnlace(token: string) {
    if (!formatoTokenValido(token)) {
      throw new ErrorAcceso('Enlace no válido.', 404, 'enlace_invalido');
    }
    const hallado = await prisma.mktExpedienteEnlace.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    // La sesión del acceso por póliza solo vale en la cabecera X-Expediente-Sesion, nunca en la ruta.
    if (hallado?.proposito === 'carga_documental_poliza') {
      throw new ErrorAcceso(MENSAJE_SESION_TERMINADA, 401, 'sesion_vencida');
    }
    const enlace = this.enlaceVigente(hallado);
    return { enlace, expedientes: await this.expedientesDelEnlace(enlace) };
  }

  /**
   * 8-dic: credencial de la página pública = sesión corta (lo normal) o el token del link (portal
   * anterior). La sesión vencida o con firma inválida pide volver a abrir el link.
   */
  async resolverAcceso(credencial: string) {
    if (!esSesion(credencial)) {
      return { ...(await this.resolverEnlace(credencial)), sesionExpiraEn: null };
    }
    const s = leerSesion(credencial);
    if (!s.ok) throw new ErrorAcceso(MENSAJE_SESION_VENCIDA, 401, 'sesion_vencida');
    const enlace = this.enlaceVigente(
      await prisma.mktExpedienteEnlace.findUnique({
        where: { id: s.enlaceId },
      }),
    );
    return {
      enlace,
      expedientes: await this.expedientesDelEnlace(enlace),
      sesionExpiraEn: s.expiraEn,
    };
  }

  /** 8-dic: link vigente → sesión corta para la página (EXPEDIENTES_SESION_MINUTOS). */
  async abrirSesion(token: string) {
    const { enlace } = await this.resolverEnlace(token);
    const sesion = crearSesion(enlace.id, enlace.expiraEn, sesionPublicaMinutos());
    await prisma.mktExpedienteEnlace.update({
      where: { id: enlace.id },
      data: { ultimoAccesoEn: new Date() },
    });
    return sesion;
  }

  // ─── Sesión del acceso sin código (cabecera X-Expediente-Sesion) ────────

  /**
   * Sesión por póliza → enlace vigente + sus expedientes. Vence a los EXPEDIENTES_SESION_INACTIVIDAD_MIN
   * sin actividad (medida al INICIO de la petición: una subida lenta no la corta a mitad) o al tope
   * absoluto; cada uso válido la renueva. Un solo error (401 sesion_vencida) para no existe, vencida,
   * inactiva, revocada o ya usada.
   */
  async resolverSesionHeader(token: string, ip?: string) {
    const terminada = () =>
      new ErrorAcceso(MENSAJE_SESION_TERMINADA, 401, 'sesion_vencida');
    if (!formatoTokenValido(token)) throw terminada();
    const enlace = await prisma.mktExpedienteEnlace.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    if (!enlace || enlace.proposito !== 'carga_documental_poliza')
      throw terminada();
    if (enlace.revocadoEn || enlace.usadoEn) throw terminada();
    const ahora = Date.now();
    const ultimo = (enlace.ultimoAccesoEn ?? enlace.createdAt).getTime();
    if (
      enlace.expiraEn.getTime() <= ahora ||
      ahora - ultimo > sesionInactividadMin() * 60_000
    ) {
      // Se cierra una vez: las siguientes peticiones caen en «revocada» sin más eventos.
      await prisma.mktExpedienteEnlace
        .update({
          where: { id: enlace.id },
          data: { revocadoEn: new Date(ahora) },
        })
        .catch(() => undefined);
      await this.eventoSesion(enlace, 'sesion_vencida', ip);
      throw terminada();
    }
    await prisma.mktExpedienteEnlace.update({
      where: { id: enlace.id },
      data: { ultimoAccesoEn: new Date(ahora), accesos: { increment: 1 } },
    });
    return { enlace, expedientes: await this.expedientesDelEnlace(enlace) };
  }

  private async eventoSesion(
    enlace: MktExpedienteEnlace,
    tipo: string,
    ip?: string,
    extra: Record<string, unknown> = {},
  ) {
    const ids = Array.isArray(enlace.expedienteIds)
      ? enlace.expedienteIds.map(Number).filter((n) => Number.isInteger(n))
      : [];
    await this.evento(ids[0] ?? null, tipo, 'asegurado_sin_codigo', {
      enlaceId: enlace.id,
      ipHash: hashAuditoria(`ip|${ip ?? ''}`),
      ...extra,
    }).catch(() => undefined);
  }

  /** Cierre voluntario: revoca la sesión. Idempotente y sin distinguir casos. */
  async cerrarSesionPoliza(token: string, ip?: string): Promise<void> {
    if (!formatoTokenValido(token)) return;
    const enlace = await prisma.mktExpedienteEnlace.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    if (
      !enlace ||
      enlace.proposito !== 'carga_documental_poliza' ||
      enlace.revocadoEn
    )
      return;
    await prisma.mktExpedienteEnlace.update({
      where: { id: enlace.id },
      data: { revocadoEn: new Date() },
    });
    await this.eventoSesion(enlace, 'sesion_cerrada', ip);
  }

  /**
   * Vista mínima de la sesión por póliza: primer nombre, póliza enmascarada y, por documento,
   * solo tipo, etiqueta y estado (pendiente | observado | recibido). Nunca nombre completo,
   * número de póliza, datos del vehículo ni el motivo escrito por un operador.
   */
  async vistaSesionPoliza(ctx: {
    enlace: MktExpedienteEnlace;
    expedientes: Exp[];
  }) {
    const config = await this.getConfig();
    const { enlace, expedientes } = ctx;
    const reqs = await this.requisitosDe(expedientes.map((e) => e.id));
    const prioridad: Record<string, number> = {
      observado: 3,
      pendiente: 2,
      recibido: 1,
    };
    type Item = {
      tipo: string;
      label: string;
      estado: 'pendiente' | 'observado' | 'recibido';
      motivo?: string;
    };
    const agregados = new Map<string, Item>();
    for (const e of expedientes) {
      const filas = reqs.get(e.id) ?? [];
      for (const tipo of requisitosAplicables(e.producto, config)) {
        const r = filas.find((x) => x.tipo === tipo);
        const guardado = r?.estado ?? estadoSinFila(tipo);
        if (guardado === 'sin_informacion' || guardado === 'no_aplica')
          continue;
        const estado: Item['estado'] =
          guardado === 'observado'
            ? 'observado'
            : guardado === 'recibido' || guardado === 'validado'
              ? 'recibido'
              : 'pendiente';
        const diag = r ? diagnosticoVigente(r) : null;
        const item: Item = { tipo, label: requisitoLabelDe(tipo, e), estado };
        if (estado === 'observado') {
          // Solo la lectura de la IA; lo escrito a mano por un operador no sale tal cual.
          item.motivo =
            diag && r?.decision === 'ia'
              ? motivoParaAsegurado(diag)
              : MENSAJE_MOTIVO_GENERICO;
        }
        const prev = agregados.get(tipo);
        if (!prev || prioridad[estado] > prioridad[prev.estado])
          agregados.set(tipo, item);
      }
    }
    const t = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const mascaras = [
      ...new Set(
        expedientes.map((e) => `•••• ${t(e.cnpoliza).slice(-4)}`.trim()),
      ),
    ];
    return {
      primerNombre: expedientes[0] ? primerNombre(expedientes[0]) : null,
      polizaMascara: mascaras.join(', ') || null,
      producto: expedientes[0]?.producto ?? null,
      requisitos: [...agregados.values()],
      expiraEn: enlace.expiraEn,
      inactividadMin: sesionInactividadMin(),
    };
  }

  /** Carga con la sesión por póliza. Respuesta mínima: nunca el veredicto de la IA. */
  async cargaSesionPoliza(
    ctx: { enlace: MktExpedienteEnlace; expedientes: Exp[] },
    tipo: string,
    file: ArchivoCargado,
    ip?: string,
  ) {
    const r = await this.cargaPublicaCon(
      ctx.enlace,
      ctx.expedientes,
      tipo,
      undefined,
      file,
    ).catch((err: unknown) => {
      if (err instanceof AppError && err.statusCode === 409)
        throw new ErrorAcceso(
          MENSAJE_TIPO_NO_PENDIENTE,
          409,
          'tipo_no_pendiente',
        );
      throw err;
    });
    await this.eventoSesion(ctx.enlace, 'sesion_carga', ip, { tipo });
    return {
      ok: true,
      tipo,
      estado: 'recibido' as const,
      quedan: r.tiposPendientes.length,
    };
  }

  private async expedientesDelEnlace(enlace: MktExpedienteEnlace) {
    const ids = (
      Array.isArray(enlace.expedienteIds) ? enlace.expedienteIds : []
    )
      .map(Number)
      .filter((n) => Number.isInteger(n));
    const exps = ids.length
      ? await prisma.mktExpediente.findMany({ where: { id: { in: ids } } })
      : [];
    const propios = exps
      .filter(
        (e) => !enlace.aseguradoKey || e.aseguradoKey === enlace.aseguradoKey,
      )
      .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    return propios;
  }

  async vistaPublica(token: string) {
    const config = await this.getConfig();
    const { enlace, expedientes, sesionExpiraEn } =
      await this.resolverAcceso(token);
    await prisma.mktExpedienteEnlace.update({
      where: { id: enlace.id },
      data: { ultimoAccesoEn: new Date(), accesos: { increment: 1 } },
    });
    const reqs = await this.requisitosDe(expedientes.map((e) => e.id));
    // Mismo vocabulario que el monitor; "sin_informacion" no se muestra.
    const prioridad: Record<string, number> = {
      observado: 4,
      faltante: 3,
      recibido: 2,
      validado: 1,
    };
    const polizas = expedientes.map((e, i) => {
      const porTipo = new Map((reqs.get(e.id) ?? []).map((r) => [r.tipo, r]));
      return {
        ref: i + 1,
        polizaMasked: maskPoliza(e.cnpoliza),
        producto: e.producto,
        requisitos: requisitosAplicables(e.producto, config)
          .map((tipo) => {
            const r = porTipo.get(tipo);
            // v12: el documento sobrescrito se le muestra al asegurado como por enviar (puede
            // cargarlo de nuevo); lo que no se exige (no_aplica) no se muestra.
            const guardado = r?.estado ?? estadoSinFila(tipo);
            const estado = guardado === 'sobrescrito' ? 'faltante' : guardado;
            // Solo el resultado de la IA: nunca el resumen ni datos de la póliza.
            const diag = r ? diagnosticoVigente(r) : null;
            const deIa = !!diag && r?.decision === 'ia';
            return {
              tipo,
              label: requisitoLabelDe(tipo, e),
              estado,
              motivo:
                estado === 'observado'
                  ? deIa
                    ? motivoParaAsegurado(diag)
                    : (r?.motivo ?? null)
                  : null,
              diagnostico:
                diag && guardado !== 'sobrescrito'
                  ? { resultado: diag.resultado }
                  : null,
            };
          })
          .filter(
            (r) => r.estado !== 'sin_informacion' && r.estado !== 'no_aplica',
          ),
      };
    });
    const agregados = new Map<
      string,
      (typeof polizas)[number]['requisitos'][number]
    >();
    for (const p of polizas) {
      for (const r of p.requisitos) {
        const prev = agregados.get(r.tipo);
        if (!prev || (prioridad[r.estado] ?? 0) > (prioridad[prev.estado] ?? 0))
          agregados.set(r.tipo, r);
      }
    }
    const requisitos = Array.from(agregados.values());
    return {
      nombre: expedientes[0] ? primerNombre(expedientes[0]) : null,
      polizaMasked: polizas.map((p) => p.polizaMasked).join(', ') || null,
      requisitos,
      pendientes: requisitos
        .filter((r) => esPendiente(r.estado))
        .map((r) => r.tipo),
      polizas,
      expiraEn: enlace.expiraEn,
      sesionExpiraEn,
    };
  }

  async cargaPublica(
    token: string,
    tipo: string,
    polizaRef: string | undefined,
    file: ArchivoCargado,
  ) {
    const { enlace, expedientes } = await this.resolverAcceso(token);
    return this.cargaPublicaCon(enlace, expedientes, tipo, polizaRef, file);
  }

  private async cargaPublicaCon(
    enlace: MktExpedienteEnlace,
    expedientes: Exp[],
    tipo: string,
    polizaRef: string | undefined,
    file: ArchivoCargado,
  ) {
    const config = await this.getConfig();
    const reqs = await this.requisitosDe(expedientes.map((e) => e.id));
    // v12: el sobrescrito también se puede cargar de nuevo (sin fila, el condicional no aplica).
    const pendienteEn = (e: Exp) => {
      if (!requisitosAplicables(e.producto, config).includes(tipo))
        return false;
      const estado =
        (reqs.get(e.id) ?? []).find((r) => r.tipo === tipo)?.estado ??
        estadoSinFila(tipo);
      return esPendiente(estado) || estado === 'sobrescrito';
    };

    let destino: Exp[];
    if (polizaRef) {
      const idx = Number(polizaRef) - 1;
      const e = expedientes[idx];
      if (!e) throw new AppError('Póliza no válida para este enlace.', 400);
      destino = pendienteEn(e) ? [e] : [];
    } else {
      destino = expedientes.filter(pendienteEn);
      // El certificado es por vehículo: sin `poliza`, va a la primera pendiente.
      if (tipo === 'certificado' && destino.length > 1) destino = [destino[0]];
    }
    if (!destino.length) {
      throw new AppError('Ese documento no está pendiente.', 409);
    }
    const resultados = await this.cargarDocumento({
      expedientes: destino,
      tipo,
      file,
      origen: 'publico',
      actor:
        enlace.proposito === 'carga_documental_poliza'
          ? 'asegurado_sin_codigo'
          : 'asegurado',
      analizarDespues: true,
    });

    // Enlace consumido cuando ya no queda nada pendiente.
    const reqsDespues = await this.requisitosDe(expedientes.map((e) => e.id));
    const quedan = expedientes.some((e) =>
      requisitosAplicables(e.producto, config).some((t) =>
        esPendiente(
          (reqsDespues.get(e.id) ?? []).find((r) => r.tipo === t)?.estado ??
            estadoSinFila(t),
        ),
      ),
    );
    if (!quedan) {
      await prisma.mktExpedienteEnlace.update({
        where: { id: enlace.id },
        data: { usadoEn: new Date() },
      });
    }
    const observado = resultados.find((r) => r.estado === 'observado');
    return {
      tipo,
      estado: observado
        ? 'observado'
        : resultados.length && resultados.every((r) => r.estado === 'validado')
          ? 'validado'
          : 'recibido',
      // Al asegurado nunca el resumen de la IA (trae datos de la póliza).
      motivo: observado
        ? observado.diagnostico
          ? motivoParaAsegurado(observado.diagnostico)
          : observado.motivo
        : null,
      diagnostico: observado?.diagnostico
        ? { resultado: observado.diagnostico.resultado }
        : resultados[0]?.diagnostico
          ? { resultado: resultados[0].diagnostico.resultado }
          : null,
      enlaceConsumido: !quedan,
      /** Tipos de documento que siguen pendientes en la sesión. */
      tiposPendientes: [
        ...new Set(
          expedientes.flatMap((e) =>
            requisitosAplicables(e.producto, config).filter((t) =>
              esPendiente(
                (reqsDespues.get(e.id) ?? []).find((r) => r.tipo === t)?.estado ??
                  estadoSinFila(t),
              ),
            ),
          ),
        ),
      ],
      // La IA lo revisa después; si sale observado, el cliente recibe un correo con enlace nuevo.
      enRevision: resultados.some((r) => r.enRevision === true),
    };
  }

  // ─── Correos por evento (3, 4 y 5) ─────────────────────────────────────

  /**
   * v1.4: destinatarios de los avisos al cliente (tomador y asegurado/titular). Expediente anterior
   * sin `snapshot.correos`: busca el correo del tomador en la cotización del wizard (solo lectura) y,
   * con `persistir`, deja el resultado en el snapshot para no volver a buscarlo. Nunca lanza: ante
   * cualquier fallo, el correo de siempre.
   */
  async correosDestino(
    exp: Pick<
      Exp,
      | 'id'
      | 'empresaId'
      | 'cnpoliza'
      | 'producto'
      | 'aseguradoEmail'
      | 'aseguradoKey'
      | 'snapshot'
    >,
    opts: { persistir?: boolean } = {},
  ): Promise<string[]> {
    const r = await this.resolverCorreos(exp, opts);
    return r.correos;
  }

  /**
   * Relleno de correos (idempotente): `snapshot.correos` ya presente → nada que hacer. Si no, busca en
   * la cotización del wizard y en la mesa técnica (solo lectura). Con `persistir` y algo encontrado:
   * guarda `snapshot.correos`, completa `aseguradoEmail` si estaba vacío o inválido (misma regla de
   * Emisión: titular o, si no, tomador) y `aseguradoKey` si no tenía. Nunca lanza.
   */
  async resolverCorreos(
    exp: Pick<
      Exp,
      | 'id'
      | 'empresaId'
      | 'cnpoliza'
      | 'producto'
      | 'aseguradoEmail'
      | 'aseguradoKey'
      | 'snapshot'
    >,
    opts: { persistir?: boolean } = {},
  ): Promise<{
    correos: string[];
    origen: 'snapshot' | 'recuperado' | 'columna' | 'ninguno';
  }> {
    if (correosDelSnapshot(exp.snapshot) != null) {
      const correos = correosDe(exp);
      return { correos, origen: correos.length ? 'snapshot' : 'ninguno' };
    }
    let principal: string | null = null;
    let encontrados: string[] = [];
    try {
      const enlace = await this.cotizacionDe(exp);
      if (enlace.estado === 'unica') {
        const c = contactosDeWizard(enlace.jsonData);
        principal = c.principal;
        encontrados = c.correos;
      }
    } catch {
      /* sin cotización */
    }
    try {
      const sub = await prisma.funeralSubmission.findFirst({
        where: { empresaId: exp.empresaId, cnpoliza: exp.cnpoliza },
        orderBy: { createdAt: 'desc' },
        select: { snapshotJson: true },
      });
      if (sub?.snapshotJson) {
        const c = contactosDeWizard(sub.snapshotJson);
        principal = principal ?? c.principal;
        encontrados = unirCorreos([...encontrados, ...c.correos]);
      }
    } catch {
      /* sin mesa técnica */
    }
    const actualValido = emailValido(exp.aseguradoEmail)
      ? String(exp.aseguradoEmail).trim().toLowerCase()
      : null;
    const correos = unirCorreos([actualValido ?? principal, ...encontrados]);
    if (!encontrados.length)
      return { correos, origen: correos.length ? 'columna' : 'ninguno' };
    if (opts.persistir !== false) {
      try {
        const actual = await prisma.mktExpediente.findUnique({
          where: { id: exp.id },
          select: { snapshot: true, aseguradoEmail: true, aseguradoKey: true },
        });
        if (actual && correosDelSnapshot(actual.snapshot) == null) {
          const nuevoPrincipal = emailValido(actual.aseguradoEmail)
            ? null
            : (principal ?? correos[0] ?? null);
          await prisma.mktExpediente.update({
            where: { id: exp.id },
            data: {
              snapshot: {
                ...rec(actual.snapshot),
                correos,
              } as Prisma.InputJsonValue,
              ...(nuevoPrincipal ? { aseguradoEmail: nuevoPrincipal } : {}),
              ...(!actual.aseguradoKey && nuevoPrincipal
                ? { aseguradoKey: `mail:${nuevoPrincipal}` }
                : {}),
            },
          });
          await this.evento(exp.id, 'correos_recuperados', 'sistema', {
            cantidad: correos.length,
            principalCompletado: !!nuevoPrincipal,
          });
        }
      } catch {
        /* solo relleno: se vuelve a intentar en el próximo envío */
      }
    }
    return {
      correos,
      origen: encontrados.some((c) => c !== actualValido)
        ? 'recuperado'
        : 'columna',
    };
  }

  /**
   * Relleno de correos de los expedientes del monitor (no descartados) que aún no tienen
   * `snapshot.correos`. Vista previa por defecto (no escribe). Idempotente. Solo cifras.
   */
  async rellenarCorreos(opts: { ejecutar?: boolean } = {}) {
    const exps = await prisma.mktExpediente.findMany({
      where: { estadoDocumental: { not: ESTADO_DESCARTADA } },
      select: {
        id: true,
        empresaId: true,
        cnpoliza: true,
        producto: true,
        estadoDocumental: true,
        aseguradoEmail: true,
        aseguradoKey: true,
        snapshot: true,
      },
    });
    const r = {
      modo: opts.ejecutar ? 'ejecucion' : 'vista_previa',
      revisados: exps.length,
      yaResueltos: 0,
      conCorreoAntes: 0,
      recuperados: 0,
      sinCorreo: 0,
      incompletos: { conCorreoAntes: 0, conCorreoDespues: 0, sinCorreo: 0 },
    };
    for (const e of exps) {
      const antes = emailValido(e.aseguradoEmail);
      if (antes) r.conCorreoAntes++;
      const inc = e.estadoDocumental === 'incompleto';
      if (inc && antes) r.incompletos.conCorreoAntes++;
      const x = await this.resolverCorreos(e, {
        persistir: opts.ejecutar === true,
      });
      if (x.origen === 'snapshot') r.yaResueltos++;
      else if (x.origen === 'recuperado') r.recuperados++;
      if (!x.correos.length) {
        r.sinCorreo++;
        if (inc) r.incompletos.sinCorreo++;
      } else if (inc) r.incompletos.conCorreoDespues++;
    }
    return r;
  }

  /** mnot_destinatario es VARCHAR(200): con muchos destinatarios se recorta (ver recortarDestinatarios). */
  async registrarNotificacion(data: {
    expedienteId: number | null;
    aseguradoKey?: string | null;
    tipo: string;
    etapa?: number | null;
    resultado: string;
    destinatarioMasked?: string | null;
    error?: string | null;
    lote?: string | null;
  }) {
    await prisma.mktExpedienteNotificacion.create({
      data: {
        expedienteId: data.expedienteId,
        aseguradoKey: data.aseguradoKey ?? null,
        tipo: data.tipo,
        etapa: data.etapa ?? null,
        resultado: data.resultado,
        destinatarioMasked: recortarDestinatarios(data.destinatarioMasked),
        proveedor: 'nest-mail',
        error: data.error ?? null,
        lote: data.lote ?? null,
      },
    });
  }

  async notificarEvento(
    exp: Exp,
    tipo: 'observado' | 'recibido' | 'completo',
    extra: { tipo?: string; motivo?: string } = {},
  ): Promise<void> {
    try {
      const exclusiones = await this.exclusionesActivas();
      if (estaExcluido(exp, exclusiones)) {
        await this.registrarNotificacion({
          expedienteId: exp.id,
          aseguradoKey: exp.aseguradoKey,
          tipo,
          resultado: 'excluido',
        });
        return;
      }
      const nombre = primerNombre(exp);
      const [config, reqs, correos] = await Promise.all([
        this.getConfig(),
        this.requisitosDe([exp.id]),
        this.correosDestino(exp),
      ]);
      const documentos = documentosCorreo(
        [exp],
        reqs,
        config,
        tipo === 'recibido' ? extra.tipo : undefined,
      );
      const base = { nombre, polizas: [exp.cnpoliza], documentos };
      let content;
      if (tipo === 'completo') {
        content = correoCompleto({ ...base, enlace: null });
      } else if (tipo === 'recibido') {
        content = correoRecibido({
          ...base,
          enlace: null,
          documento: requisitoLabel(extra.tipo ?? ''),
        });
      } else {
        const link = correos.length
          ? await this.crearEnlace(exp.aseguradoKey, [exp.id])
          : null;
        const motivo = extra.motivo || 'el documento no se pudo verificar';
        content = correoObservado({
          ...base,
          // El motivo del evento manda sobre el guardado (es el de esta revisión).
          documentos: documentos.map((d) =>
            d.estado === 'corregir' &&
            d.nombre === requisitoLabel(extra.tipo ?? '')
              ? { ...d, motivo }
              : d,
          ),
          documento: requisitoLabel(extra.tipo ?? ''),
          motivo,
          enlace: link?.url ?? null,
        });
      }
      // v1.4: tomador y asegurado/titular en una sola entrega.
      const r = await entregarCorreo(correos, nombre, content);
      await this.registrarNotificacion({
        expedienteId: exp.id,
        aseguradoKey: exp.aseguradoKey,
        tipo,
        resultado: r.resultado,
        destinatarioMasked: r.destinatarioMasked,
        error: r.error,
      });
    } catch (err) {
      logger.warn(
        `[expedientes] aviso ${tipo} expediente ${exp.id} no registrado: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * QA: envía la solicitud de documentos de un expediente, con un enlace real a la página del
   * asegurado, a un correo que no es el de la póliza (para mostrar el flujo). La ruta solo existe
   * fuera de producción y entregarCorreo sigue exigiendo la lista blanca. No suma intentos ni
   * avanza la cadencia; queda como notificación tipo 'prueba' y evento de auditoría.
   */
  async enviarPrueba(id: number, email: string, actor: string) {
    const destino = String(email ?? '')
      .trim()
      .toLowerCase();
    if (!emailValido(destino))
      throw new AppError('Indique un correo válido.', 400);
    const exp = await prisma.mktExpediente.findUnique({ where: { id } });
    if (!exp) throw new AppError('Expediente no encontrado.', 404);
    const [config, reqs] = await Promise.all([
      this.getConfig(),
      prisma.mktExpedienteRequisito.findMany({ where: { expedienteId: id } }),
    ]);
    const link = await this.crearEnlace(exp.aseguradoKey, [exp.id]);
    const nombre = primerNombre(exp);
    const base = correoSolicitudInicial({
      nombre,
      polizas: [exp.cnpoliza],
      documentos: documentosCorreo([exp], new Map([[exp.id, reqs]]), config),
      enlace: link.url,
    });
    const content = { ...base, subject: `[Prueba QA] ${base.subject}` };
    const r = await entregarCorreo([destino], nombre, content);
    await this.registrarNotificacion({
      expedienteId: exp.id,
      aseguradoKey: exp.aseguradoKey,
      tipo: 'prueba',
      resultado: r.resultado,
      destinatarioMasked: r.destinatarioMasked,
      error: r.error ?? null,
    });
    await this.evento(exp.id, 'envio_prueba', actor, {
      resultado: r.resultado,
      destinatario: r.destinatarioMasked,
    });
    return {
      resultado: r.resultado,
      destinatario: r.destinatarioMasked,
      enlace: link.url,
      expiraEn: link.expiraEn,
    };
  }

  // ─── Exclusiones («No enviar correos») ─────────────────────────────────

  async crearExclusion(
    body: {
      alcance: AlcanceExclusion;
      motivo: string;
      expedienteId?: number;
      cnpoliza?: string;
      empresaId?: number;
      documento?: string;
      tipoDoc?: string;
      /**
       * documento (asegurado), cnpoliza (póliza) o código de canal (ccanalalt),
       * gestor (cgestor) o intermediario (cproductor), según el alcance.
       */
      valor?: string;
      /** Acción de selección múltiple a la que pertenece (auditoría). */
      lote?: string;
    },
    actor: string,
  ) {
    let exp: Exp | null = null;
    if (body.expedienteId != null) {
      exp = await prisma.mktExpediente.findUnique({
        where: { id: body.expedienteId },
      });
      if (!exp) throw new AppError('Expediente no encontrado.', 404);
    }
    if (esTipoActor(body.alcance)) {
      return this.crearExclusionActor(body.alcance, body, exp, actor);
    }
    const documento =
      body.alcance === 'asegurado' ? (body.documento ?? body.valor) : undefined;
    const cnpolizaBody =
      body.alcance === 'poliza' ? (body.cnpoliza ?? body.valor) : undefined;
    const id = separarIdentificacion(documento);
    const key =
      body.alcance === 'asegurado'
        ? (exp?.aseguradoKey ??
          aseguradoKey({
            tipoDoc: body.tipoDoc ?? id.tipoDoc ?? 'V',
            documento: id.documento,
          }))
        : null;
    if (body.alcance === 'poliza' && !exp && !cnpolizaBody) {
      throw new AppError('Indique la póliza.', 400);
    }
    if (body.alcance === 'asegurado' && !key) {
      throw new AppError(
        'El expediente no tiene asegurado identificable.',
        400,
      );
    }
    const x = await prisma.mktExpedienteExclusion.create({
      data: {
        alcance: body.alcance,
        motivo: body.motivo,
        creadoPor: actor,
        expedienteId: body.alcance === 'poliza' ? (exp?.id ?? null) : null,
        empresaId:
          body.alcance === 'poliza'
            ? (exp?.empresaId ?? body.empresaId ?? null)
            : null,
        cnpoliza:
          body.alcance === 'poliza'
            ? (exp?.cnpoliza ?? cnpolizaBody?.trim() ?? null)
            : null,
        aseguradoKey: key,
      },
    });
    await this.evento(exp?.id ?? null, 'exclusion_creada', actor, {
      exclusionId: x.id,
      alcance: x.alcance,
      motivo: x.motivo,
      ...(body.lote ? { lote: body.lote } : {}),
    });
    return x;
  }

  /** Canal, gestor o intermediario: alcanza a todas sus pólizas, presentes y futuras. */
  private async crearExclusionActor(
    tipo: TipoActor,
    body: { motivo: string; valor?: string; lote?: string },
    exp: Exp | null,
    actor: string,
  ) {
    let valor =
      normalizarCodigoActor(body.valor) ?? (exp ? valorActor(exp, tipo) : null);
    // Póliza de un gestor sin código de canal: el canal sale del catálogo de nest-api.
    if (!valor && exp && tipo === 'canal') {
      const canal = canalDeExpediente(
        exp,
        (await catalogoCanales())?.gestorCanal,
      );
      valor = canal === SIN_IDENTIFICAR ? null : canal;
    }
    if (!valor) {
      throw new AppError(
        exp
          ? `La póliza no tiene ${ETIQUETA_ACTOR[tipo]} registrado.`
          : `Indique el código del ${ETIQUETA_ACTOR[tipo]}.`,
        400,
      );
    }
    const x = await prisma.mktExpedienteExclusion.create({
      data: {
        alcance: tipo,
        valor,
        motivo: body.motivo,
        creadoPor: actor,
      },
    });
    await this.evento(exp?.id ?? null, 'exclusion_creada', actor, {
      exclusionId: x.id,
      alcance: x.alcance,
      valor,
      motivo: x.motivo,
      ...(body.lote ? { lote: body.lote } : {}),
    });
    return x;
  }

  /** Clave para no repetir una exclusión activa del mismo alcance y valor. */
  private claveExclusion(
    alcance: AlcanceExclusion,
    valor: string,
  ): string | null {
    if (esTipoActor(alcance)) return normalizarCodigoActor(valor);
    if (alcance === 'poliza') return str(valor) ?? null;
    const id = separarIdentificacion(valor);
    return aseguradoKey({
      tipoDoc: id.tipoDoc ?? 'V',
      documento: id.documento,
    });
  }

  private claveDeExclusion(x: MktExpedienteExclusion): string | null {
    if (esTipoActor(x.alcance)) return normalizarCodigoActor(x.valor);
    if (x.alcance === 'poliza') return x.cnpoliza;
    return x.aseguradoKey;
  }

  /**
   * Selección múltiple: un motivo común y una exclusión propia por valor (auditada y
   * reactivable por separado). Los valores repetidos o ya excluidos se informan, no se duplican.
   */
  async crearExclusionesLote(
    body: {
      alcance: AlcanceExclusion;
      motivo: string;
      valores: string[];
      empresaId?: number;
    },
    actor: string,
  ) {
    const lote = randomUUID();
    const activas = (await this.exclusionesActivas()).filter(
      (x) =>
        x.alcance === body.alcance &&
        (body.alcance !== 'poliza' ||
          x.empresaId == null ||
          x.empresaId === (body.empresaId ?? null)),
    );
    const yaActivas = new Set(activas.map((x) => this.claveDeExclusion(x)));
    const vistas = new Set<string>();
    const creadas: ReturnType<typeof exclusionDto>[] = [];
    const omitidas: { valor: string; motivo: string }[] = [];
    for (const valor of body.valores) {
      const clave = this.claveExclusion(body.alcance, valor);
      if (!clave) {
        omitidas.push({ valor, motivo: 'Valor no válido.' });
        continue;
      }
      if (vistas.has(clave)) continue;
      vistas.add(clave);
      if (yaActivas.has(clave)) {
        omitidas.push({ valor, motivo: 'Ya estaba excluido.' });
        continue;
      }
      try {
        const x = await this.crearExclusion(
          {
            alcance: body.alcance,
            motivo: body.motivo,
            valor,
            empresaId: body.empresaId,
            lote,
          },
          actor,
        );
        creadas.push(exclusionDto(x));
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        omitidas.push({ valor, motivo: err.message });
      }
    }
    return { lote, alcance: body.alcance, creadas, omitidas };
  }

  /**
   * Canales, gestores o intermediarios presentes en los expedientes guardados (sin
   * consultar Sis2000), con el nombre si la emisión lo dejó y el número de pólizas.
   */
  async actores(tipo: TipoActor, q?: string) {
    const exps = await prisma.mktExpediente.findMany({
      select: {
        id: true,
        centidad: true,
        citem: true,
        cgestor: true,
        ccanalalt: true,
        cproductor: true,
        snapshot: true,
      },
    });
    const excluidos = new Map(
      (await this.exclusionesActivas())
        .filter((x) => x.alcance === tipo)
        .map((x) => [normalizarCodigoActor(x.valor), x.id]),
    );
    const porValor = new Map<
      string,
      { nombre: string | null; polizas: number }
    >();
    // Canal: la póliza de un gestor cuenta en su canal; nombres y canales sin pólizas
    // salen del catálogo de nest-api (macanalalt activos).
    const catalogo = tipo === 'canal' ? await catalogoCanales() : null;
    for (const e of exps) {
      const valor =
        tipo === 'canal'
          ? canalDeExpediente(e, catalogo?.gestorCanal)
          : valorActor(e, tipo);
      if (!valor || valor === SIN_IDENTIFICAR) continue;
      const a = porValor.get(valor) ?? { nombre: null, polizas: 0 };
      a.polizas++;
      a.nombre =
        catalogo?.nombres.get(valor) ??
        a.nombre ??
        nombreActorDeSnapshot(e.snapshot, tipo);
      porValor.set(valor, a);
    }
    for (const [cod, nombre] of catalogo?.nombres ?? []) {
      if (!porValor.has(cod)) porValor.set(cod, { nombre, polizas: 0 });
    }
    const t = (q ?? '').trim().toLowerCase();
    return Array.from(porValor, ([valor, a]) => ({
      tipo,
      valor,
      nombre: a.nombre,
      polizas: a.polizas,
      excluido: excluidos.has(valor),
      exclusionId: excluidos.get(valor) ?? null,
    }))
      .filter(
        (a) =>
          !t ||
          a.valor.toLowerCase().includes(t) ||
          (a.nombre ?? '').toLowerCase().includes(t),
      )
      .sort((a, b) => b.polizas - a.polizas || a.valor.localeCompare(b.valor));
  }

  async eliminarExclusion(id: number, actor: string, motivo?: string) {
    const x = await prisma.mktExpedienteExclusion.findUnique({ where: { id } });
    if (!x || !x.activo) throw new AppError('Exclusión no encontrada.', 404);
    const upd = await prisma.mktExpedienteExclusion.update({
      where: { id },
      data: {
        activo: false,
        eliminadoPor: actor,
        eliminadoEn: new Date(),
        motivoEliminacion: motivo ?? null,
      },
    });
    await this.evento(x.expedienteId ?? null, 'exclusion_eliminada', actor, {
      exclusionId: id,
      alcance: x.alcance,
      ...(esTipoActor(x.alcance) ? { valor: x.valor } : {}),
      motivo: motivo ?? null,
    });
    return upd;
  }

  async listarExclusiones(
    incluirInactivas = false,
    alcance?: AlcanceExclusion,
  ) {
    const rows = await prisma.mktExpedienteExclusion.findMany({
      where: {
        ...(incluirInactivas ? {} : { activo: true }),
        ...(alcance ? { alcance } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    return rows.map(exclusionDto);
  }

  /** Configuración + historial de cambios (uno por campo cambiado). */
  async getConfigConCambios() {
    const config = await this.getConfig();
    const eventos = await prisma.mktExpedienteEvento.findMany({
      where: { expedienteId: null, tipo: 'config_actualizada' },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const cambios = eventos.flatMap((ev) => {
      const d = rec(ev.detalle);
      const anterior = rec(d.anterior);
      const nuevo = rec(d.nuevo);
      const campos = Object.keys(nuevo).filter(
        (k) => JSON.stringify(anterior[k]) !== JSON.stringify(nuevo[k]),
      );
      return campos.map((campo) => ({
        id: `${ev.id}-${campo}`,
        campo,
        anterior: anterior[campo] ?? null,
        nuevo: nuevo[campo] ?? null,
        actor: ev.actor,
        motivo: typeof d.motivo === 'string' ? d.motivo : null,
        fecha: ev.createdAt,
        createdAt: ev.createdAt,
      }));
    });
    // Contador para el equipo: pólizas sin canal ni productor identificado (solo el número).
    let pendientesCanal: { pendientes: number; polizas: string[] } | null =
      null;
    try {
      pendientesCanal = await contarPendientesCanal();
    } catch {
      pendientesCanal = null;
    }
    return { ...config, cambios, pendientesCanal };
  }
}

export const expedientesService = new ExpedientesService();
