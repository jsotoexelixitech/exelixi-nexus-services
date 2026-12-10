/**
 * /api/expedientes — Monitor de expedientes Marketplace.
 * Interno: sesión del portal (Bearer, mismo esquema que /api/portal/*).
 * Admin (config, exclusiones, validar, jobs): requirePortalAdmin.
 * Todas las rutas internas exigen además la lista de acceso EXPEDIENTES_USUARIOS
 * (vacía = cerrado en producción; ver expedientes.usuarios.ts). GET /acceso informa si la
 * sesión entra, para que el portal oculte el monitor a quien no está en la lista.
 * Con EXPEDIENTES_ENABLED apagado todas las rutas responden 404.
 * QA con EXPEDIENTES_ACCESO_LIBRE (nunca en producción): sin Authorization, todas las rutas
 * internas entran como administrador ficticio (actor `qa-acceso-libre`). Con sesión real,
 * se usa la sesión real. Las rutas públicas no cambian.
 * Sesión abierta por SSO (Sis2000/SysIP): las rutas que ESCRIBEN configuración (config,
 * OCR por canal, exclusiones) responden 403 (`sinSso`); las lecturas no cambian.
 */
import { NextFunction, Request, Response, Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ZodError } from 'zod';
import { authenticate, AuthRequest } from '../../middlewares/auth.middleware';
import { requirePortalAdmin } from '../portal/portal-admin.middleware';
import { AppError } from '../../utils/app-error';
import { ErrorAcceso } from './expedientes.sesion';
import logger from '../../utils/logger';
import {
  accesoPolizaEnabled,
  expedientesAccesoLibre,
  expedientesEnabled,
  expedientesJobsManualPermitido,
  polizaBloqueoMin,
  publicoMaxMb,
  sesionMaxCargas,
  sesionTopeMin,
  historicoConfig,
  historicoMotivoApagado,
  MENSAJE_OCR_CANAL_SOLO_LECTURA,
  ocrCanalEscrituraHabilitada,
} from './expedientes.env';
import {
  cargaHistoricaCorriendo,
  iniciarVistaPrevia,
  reanudarCargaHistorica,
  reiniciarCargaHistorica,
  vistaHistorico,
} from './expedientes.historico';
import { caracasParts } from './expedientes.domain';
import {
  escribirExcelHistorico,
  historicoExcelQuerySchema,
  historicoListadoQuerySchema,
  listarPolizasHistoricas,
  nombreExcelHistorico,
} from './expedientes.historico-listado';
import { XLSX_CONTENT_TYPE } from './expedientes.excel';
import { revisarHuellas, vistaHuellas } from './expedientes.huellas';
import { ejecutarRifCompartido } from './expedientes.rif-compartido';
import { corregirNombres } from './expedientes.nombres';
import { ejecutarSincronizacionPagos, vistaPagos } from './expedientes.pagos';
import {
  requireListaMonitor,
  requireSinSso,
  sesionPermitida,
} from './expedientes.usuarios';
import { expedientesService as svc } from './expedientes.service';
import {
  actoresQuerySchema,
  cargaHistoricaSchema,
  configUpdateSchema,
  exclusionCreateSchema,
  exclusionesQuerySchema,
  exclusionLoteSchema,
  indicadoresQuerySchema,
  JOBS,
  JobName,
  listQuerySchema,
  observarSchema,
  ocrPorCanalQuerySchema,
  ocrPorCanalUpdateSchema,
  puntosCanalQuerySchema,
  validarSchema,
} from './expedientes.schema';
import {
  empresaOcrPorCanal,
  guardarOcrPorCanal,
  obtenerOcrPorCanal,
  puntosDeCanal,
} from './expedientes.ocr-canal';
import { ejecutarJob } from './expedientes.jobs';
import { leerMultipart } from './expedientes.files';
import {
  accesoPolizaSchema,
  accesoPorPoliza,
  clavesLimiteAcceso,
  normalizarPoliza,
} from './expedientes.acceso-poliza';
import {
  cabecerasPublicas,
  hashAuditoria,
  hashClave,
  MENSAJE_ARCHIVO_NO_VALIDO,
  MENSAJE_DEMASIADOS_INTENTOS,
  MENSAJE_GENERICO_ACCESO,
  sesionDeCabecera,
} from './expedientes.seguridad';
import {
  claveAsegurado,
  CODIGO_MINUTOS,
  CODIGO_REENVIO_SEGUNDOS,
  respuestaSolicitud,
  solicitarCodigo,
  verificarCodigo,
  verificarCodigoSchema,
  verificarIdentidadSchema,
} from './expedientes.acceso';

const router = Router();

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;

export function ok(res: Response, data: unknown, status = 200) {
  res.status(status).json({ status: 'success', success: true, data });
}

function fail(
  res: Response,
  status: number,
  message: string,
  details?: unknown,
  code?: string,
) {
  res.status(status).json({
    status: 'error',
    success: false,
    message,
    // 8-dic: código estable para la página pública (enlace_usado, sesion_vencida…).
    ...(code ? { code } : {}),
    ...(details ? { details } : {}),
  });
}

export function h(fn: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req as AuthRequest, res);
    } catch (err) {
      if (err instanceof ErrorAcceso)
        return fail(res, err.statusCode, err.message, undefined, err.code);
      if (err instanceof AppError)
        return fail(res, err.statusCode, err.message);
      if (err instanceof ZodError) {
        return fail(
          res,
          400,
          'Los datos proporcionados no son válidos.',
          err.errors.map((e) => ({
            field: e.path.join('.'),
            message: e.message,
          })),
        );
      }
      logger.error(
        `[expedientes] ${req.method} ${req.baseUrl}${req.route?.path ?? ''}: ${
          err instanceof Error ? err.message : 'error'
        }`,
      );
      return fail(res, 500, 'Error interno del monitor de expedientes.');
    }
  };
}

export const ACTOR_ACCESO_LIBRE = 'qa-acceso-libre';

type ExpedientesRequest = AuthRequest & { accesoLibre?: boolean };

/**
 * Sesión del portal. En QA con acceso libre, una petición SIN Authorization entra como
 * administrador ficticio; si trae Authorization se valida la sesión real como siempre.
 * Con `lista` (todas las rutas internas), la sesión real debe estar en EXPEDIENTES_USUARIOS.
 */
function sesionBase(lista: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers.authorization && expedientesAccesoLibre()) {
      (req as ExpedientesRequest).accesoLibre = true;
      // Solo método y ruta (ids internos): sin query, sin datos personales.
      logger.info(
        `[expedientes] acceso libre QA sin sesión: ${req.method} ${req.baseUrl}${req.path}`,
      );
      return next();
    }
    return authenticate(req as AuthRequest, res, () =>
      lista ? requireListaMonitor(req as AuthRequest, res, next) : next(),
    );
  };
}

const sesion = sesionBase(true);
const sesionSinLista = sesionBase(false);

function admin(req: Request, res: Response, next: NextFunction) {
  if ((req as ExpedientesRequest).accesoLibre) return next();
  return requirePortalAdmin(req as AuthRequest, res, next);
}

/** Escritura de configuración: no desde una sesión SSO (la pestaña tampoco se muestra). */
function sinSso(req: Request, res: Response, next: NextFunction) {
  if ((req as ExpedientesRequest).accesoLibre) return next();
  return requireSinSso(req as AuthRequest, res, next);
}

export function actorDe(req: AuthRequest): string {
  if ((req as ExpedientesRequest).accesoLibre) return ACTOR_ACCESO_LIBRE;
  const u = req.user;
  return u ? `portal:${u.id}:${u.email ?? ''}`.slice(0, 128) : 'desconocido';
}

function idParam(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError('id inválido.', 400);
  return id;
}

// Apagado por defecto: sin la variable, el módulo no existe (404). La página
// pública recibe 503 para mostrar "servicio no disponible" en vez de "enlace inválido".
router.use((req: Request, res: Response, next: NextFunction) => {
  if (!expedientesEnabled()) {
    return req.path.startsWith('/publico/')
      ? fail(res, 503, 'Servicio no disponible')
      : fail(res, 404, 'Ruta no encontrada');
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const internoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    status: 'error',
    success: false,
    message: 'Demasiadas peticiones.',
  },
});

// ─── Jobs (solo fuera de producción) ───────────────────────────────────────

// QA: correo de prueba con enlace real a un correo de la lista blanca (nunca en producción).
router.post(
  '/:id(\\d+)/enviar-prueba',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    if (!expedientesJobsManualPermitido())
      return fail(res, 404, 'Ruta no encontrada');
    const email = typeof req.body?.email === 'string' ? req.body.email : '';
    return ok(res, await svc.enviarPrueba(idParam(req), email, actorDe(req)));
  }),
);

router.post(
  '/jobs/:job/ejecutar',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    if (!expedientesJobsManualPermitido())
      return fail(res, 404, 'Ruta no encontrada');
    const job = String(req.params.job) as JobName;
    if (!(JOBS as readonly string[]).includes(job)) {
      throw new AppError(`Tarea desconocida. Use: ${JOBS.join(', ')}.`, 400);
    }
    const forzar = req.body?.forzar === true || req.query.forzar === 'true';
    const r = await ejecutarJob(job, {
      origen: 'manual',
      forzar,
      actor: actorDe(req),
    });
    return ok(res, r);
  }),
);

// ─── Carga histórica 2026 (tabla liviana; nunca crea expedientes ni correos) ─

/** Resumen por mes y origen + estado de la carga. Solo cifras: sin datos personales. */
router.get(
  '/historico',
  internoLimiter,
  sesion,
  h(async (_req, res) => ok(res, await vistaHistorico())),
);

/** Listado paginado de las pólizas cargadas + resumen con los mismos filtros (solo lectura). */
router.get(
  '/historico/polizas',
  internoLimiter,
  sesion,
  h(async (req, res) => {
    const q = historicoListadoQuerySchema.parse(req.query);
    return ok(res, await listarPolizasHistoricas(q));
  }),
);

/** Excel (hoja Detalle + hoja Resumen) con los mismos filtros; por streaming, sin cargar todo. */
router.get(
  '/historico/polizas/excel',
  internoLimiter,
  sesion,
  async (req, res) => {
    try {
      const q = historicoExcelQuerySchema.parse(req.query);
      const fecha = caracasParts(new Date()).fecha;
      res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${nombreExcelHistorico(fecha)}"`,
      );
      res.setHeader('Cache-Control', 'no-store');
      await escribirExcelHistorico(res, q);
    } catch (err) {
      if (res.headersSent) {
        logger.error(
          `[expedientes] excel histórico: ${err instanceof Error ? err.message : 'error'}`,
        );
        return void res.destroy();
      }
      res.removeHeader('Content-Disposition');
      if (err instanceof ZodError)
        return fail(res, 400, 'Los datos proporcionados no son válidos.');
      logger.error(
        `[expedientes] excel histórico: ${err instanceof Error ? err.message : 'error'}`,
      );
      return fail(res, 500, 'Error interno del monitor de expedientes.');
    }
  },
);

/**
 * Admin: vista_previa (cuenta sin escribir, en segundo plano; el resultado sale en GET /historico),
 * ejecutar (una tanda ahora, en segundo plano, respetando la ventana nocturna salvo prueba fuera de
 * producción), reanudar (tras «detenida») o reiniciar (recorrer de nuevo sin borrar filas).
 */
router.post(
  '/historico/carga',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const { body } = cargaHistoricaSchema.parse({ body: req.body ?? {} });
    if (!historicoConfig())
      return fail(
        res,
        409,
        historicoMotivoApagado() ?? 'Carga histórica apagada',
      );
    const actor = actorDe(req);
    if (body.modo === 'vista_previa') {
      const r = iniciarVistaPrevia({
        maxPaginas: body.maxPaginas,
        muestraOcr: body.muestraOcr,
        desdeInicio: body.desdeInicio === true,
        actor,
      });
      return ok(res, r, 202);
    }
    if (body.modo === 'ejecutar') {
      if (cargaHistoricaCorriendo())
        return fail(res, 409, 'La carga histórica ya está corriendo.');
      const ignorarVentana =
        body.ignorarVentana === true && expedientesJobsManualPermitido();
      const ahora = new Date();
      const clave = `${caracasParts(ahora).fecha}~manual~${ahora.getTime()}`;
      void ejecutarJob('carga_historica', {
        origen: 'manual',
        actor,
        clave,
        historico: { ignorarVentana },
      }).catch((err) =>
        logger.error(
          `[expedientes] carga histórica manual: ${err instanceof Error ? err.message : 'error'}`,
        ),
      );
      return ok(res, { iniciada: true, clave, ignorarVentana }, 202);
    }
    return ok(
      res,
      body.modo === 'reanudar'
        ? await reanudarCargaHistorica(actor)
        : await reiniciarCargaHistorica(actor),
    );
  }),
);

// ─── Estado de pago vs Sis2000 (solo pendiente → pagada; nunca correos) ────

/** Estado de la sincronización y último resumen. Solo cifras. */
router.get(
  '/pagos',
  internoLimiter,
  sesion,
  h(async (_req, res) => ok(res, await vistaPagos())),
);

/**
 * Admin: `vistaPrevia` (por defecto true) consulta y cuenta sin escribir; con `vistaPrevia:false`
 * marca como pagadas las cobradas en Sis2000.
 */
router.post(
  '/pagos',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const vp = req.body?.vistaPrevia;
    if (vp !== undefined && typeof vp !== 'boolean')
      throw new AppError('vistaPrevia debe ser true o false.', 400);
    const r = await ejecutarSincronizacionPagos({
      vistaPrevia: vp !== false,
      origen: 'manual',
      actor: actorDe(req),
    });
    if ('omitido' in r) return fail(res, 409, r.motivo);
    return ok(res, r);
  }),
);

// ─── Archivo cambiado después de analizarse (huella sha256 vía OCR; solo aviso, sin correos) ────

/** Estado de la revisión y último resumen. Solo cifras. */
router.get(
  '/huellas',
  internoLimiter,
  sesion,
  h(async (_req, res) => ok(res, await vistaHuellas())),
);

/**
 * Admin: `vistaPrevia` (por defecto true) consulta y cuenta sin escribir; con `vistaPrevia:false`
 * marca el aviso en los documentos cuyo archivo guardado hoy no es el analizado. No cambia estados.
 */
router.post(
  '/huellas',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const vp = req.body?.vistaPrevia;
    if (vp !== undefined && typeof vp !== 'boolean')
      throw new AppError('vistaPrevia debe ser true o false.', 400);
    const r = await revisarHuellas({
      vistaPrevia: vp !== false,
      origen: 'manual',
      actor: actorDe(req),
    });
    if ('omitido' in r) return fail(res, 409, r.motivo);
    return ok(res, r);
  }),
);
/**
 * Admin: RIF de la empresa tomadora ya validado en otra póliza cubre las demás de esa empresa.
 * `vistaPrevia` (por defecto true) cuenta sin escribir. Solo el RIF jurídico; sin correos ni IA.
 */
router.post(
  '/rif-compartido',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const vp = req.body?.vistaPrevia;
    if (vp !== undefined && typeof vp !== 'boolean')
      throw new AppError('vistaPrevia debe ser true o false.', 400);
    if (!expedientesEnabled())
      return fail(res, 409, 'EXPEDIENTES_ENABLED apagado');
    const r = await ejecutarRifCompartido(svc, {
      vistaPrevia: vp !== false,
      actor: actorDe(req),
    });
    if ('omitido' in r) return fail(res, 409, r.motivo);
    return ok(res, r);
  }),
);

/**
 * Admin: corrige nombre y apellido mal guardados desde Sis2000 (solo lectura en nest-api) para una
 * lista corta de pólizas. `vistaPrevia` (por defecto true) propone sin escribir. Si corregir cambiaría
 * el documento o la clave del asegurado, queda «requiere decisión» y no se aplica.
 */
router.post(
  '/nombres',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const vp = req.body?.vistaPrevia;
    if (vp !== undefined && typeof vp !== 'boolean')
      throw new AppError('vistaPrevia debe ser true o false.', 400);
    const polizas = req.body?.polizas;
    if (!Array.isArray(polizas) || polizas.some((p) => typeof p !== 'string'))
      throw new AppError('polizas debe ser una lista de textos.', 400);
    const empresaId = req.body?.empresaId;
    if (empresaId !== undefined && !Number.isInteger(empresaId))
      throw new AppError('empresaId debe ser un número entero.', 400);
    return ok(
      res,
      await corregirNombres({
        polizas,
        vistaPrevia: vp !== false,
        actor: actorDe(req),
        empresaId,
      }),
    );
  }),
);

// ─── Acceso (el portal decide si muestra el monitor) ───────────────────────

router.get(
  '/acceso',
  internoLimiter,
  sesionSinLista,
  h(async (req, res) => {
    const libre = (req as ExpedientesRequest).accesoLibre === true;
    return ok(res, {
      acceso: libre || sesionPermitida(req.user),
      ocrPorCanalEscritura: ocrCanalEscrituraHabilitada(),
    });
  }),
);

// ─── Lectura (sesión del portal en la lista EXPEDIENTES_USUARIOS) ──────────

router.get(
  '/',
  internoLimiter,
  sesion,
  h(async (req, res) => {
    const q = listQuerySchema.parse(req.query);
    return ok(res, await svc.listar(q));
  }),
);

router.get(
  '/indicadores',
  internoLimiter,
  sesion,
  h(async (req, res) => {
    const q = indicadoresQuerySchema.parse(req.query);
    return ok(res, await svc.indicadores(q));
  }),
);

router.get(
  '/:id(\\d+)',
  internoLimiter,
  sesion,
  h(async (req, res) => ok(res, await svc.detalle(idParam(req)))),
);

// ─── Configuración (admin; cada cambio con motivo y auditoría) ────────────

router.get(
  '/config',
  internoLimiter,
  sesion,
  admin,
  h(async (_req, res) => ok(res, await svc.getConfigConCambios())),
);

router.put(
  '/config',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const body = configUpdateSchema.shape.body.parse(req.body ?? {});
    return ok(
      res,
      await svc.updateConfig(
        body as Parameters<typeof svc.updateConfig>[0],
        actorDe(req),
      ),
    );
  }),
);

// ─── OCR por canal (admin; misma config que el parametrizador del OCR) ─────

function empresaOcrDe(req: AuthRequest): number {
  return empresaOcrPorCanal(
    (req as ExpedientesRequest).accesoLibre === true,
    req.user?.empresaId,
  );
}

router.get(
  '/ocr-por-canal',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    const q = ocrPorCanalQuerySchema.parse(req.query);
    const vista = await obtenerOcrPorCanal(empresaOcrDe(req), q.producto);
    return ok(res, {
      ...vista,
      escrituraHabilitada: ocrCanalEscrituraHabilitada(),
    });
  }),
);

/** Puntos de comercialización de un canal (solo lectura; siguen la config del canal). */
router.get(
  '/ocr-por-canal/puntos',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    const q = puntosCanalQuerySchema.parse(req.query);
    return ok(res, await puntosDeCanal(q));
  }),
);

router.put(
  '/ocr-por-canal',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    // Cambia si el OCR es obligatorio en la emisión: solo con la variable explícita.
    if (!ocrCanalEscrituraHabilitada())
      return fail(res, 403, MENSAJE_OCR_CANAL_SOLO_LECTURA);
    const body = ocrPorCanalUpdateSchema.parse(req.body ?? {});
    return ok(
      res,
      await guardarOcrPorCanal(empresaOcrDe(req), body, actorDe(req)),
    );
  }),
);

// ─── Exclusiones «No enviar correos» (admin; no cambian el estado) ─────────

router.get(
  '/exclusiones',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    const q = exclusionesQuerySchema.parse(req.query);
    return ok(res, await svc.listarExclusiones(q.todas === 'true', q.alcance));
  }),
);

router.post(
  '/exclusiones',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const body = exclusionCreateSchema.shape.body.parse(req.body ?? {});
    return ok(res, await svc.crearExclusion(body, actorDe(req)), 201);
  }),
);

/** Selección múltiple: { alcance, motivo, valores[] } → una exclusión por valor. */
router.post(
  '/exclusiones/lote',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const body = exclusionLoteSchema.shape.body.parse(req.body ?? {});
    return ok(res, await svc.crearExclusionesLote(body, actorDe(req)), 201);
  }),
);

/** Valores para elegir en exclusiones: canal | gestor | intermediario (sin Sis2000). */
router.get(
  '/actores',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    const q = actoresQuerySchema.parse(req.query);
    return ok(res, await svc.actores(q.tipo, q.q));
  }),
);

router.delete(
  '/exclusiones/:id(\\d+)',
  internoLimiter,
  sesion,
  admin,
  sinSso,
  h(async (req, res) => {
    const motivoRaw = req.body?.motivo ?? req.query.motivo;
    const motivo =
      typeof motivoRaw === 'string' ? motivoRaw.trim().slice(0, 500) : '';
    return ok(
      res,
      await svc.eliminarExclusion(
        idParam(req),
        actorDe(req),
        motivo || undefined,
      ),
    );
  }),
);

// ─── Validación manual (admin; excepción auditada que prevalece sobre la IA) ─

router.post(
  '/:id(\\d+)/requisitos/:tipo/validar',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    const { body } = validarSchema.parse({ body: req.body ?? {} });
    return ok(
      res,
      await svc.validarManual(
        idParam(req),
        String(req.params.tipo),
        'validar',
        actorDe(req),
        body.motivo || undefined,
      ),
    );
  }),
);

router.post(
  '/:id(\\d+)/requisitos/:tipo/observar',
  internoLimiter,
  sesion,
  admin,
  h(async (req, res) => {
    const { body } = observarSchema.parse({ body: req.body ?? {} });
    return ok(
      res,
      await svc.validarManual(
        idParam(req),
        String(req.params.tipo),
        'observar',
        actorDe(req),
        body.motivo,
      ),
    );
  }),
);

// ─── Cargas ────────────────────────────────────────────────────────────────

const TIPO_RE = /^[a-z_]{2,32}$/;

function tipoCampo(fields: Record<string, string>): string {
  const tipo = String(fields.tipo ?? '').trim();
  if (!TIPO_RE.test(tipo))
    throw new AppError('Indique el tipo de documento.', 400);
  return tipo;
}

const cargaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    status: 'error',
    success: false,
    message: 'Demasiadas cargas. Espere un minuto.',
  },
});

/** Carga del vendedor autenticado desde el detalle (multipart file, tipo). */
router.post(
  '/:id(\\d+)/upload',
  cargaLimiter,
  sesion,
  h(async (req, res) => {
    const id = idParam(req);
    const { file, fields } = await leerMultipart(req);
    const tipo = tipoCampo(fields);
    return ok(res, await svc.cargarVendedor(id, tipo, file, actorDe(req)), 201);
  }),
);

// ─── Público: enlace firmado del asegurado (sin sesión) ───────────────────

const publicoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    status: 'error',
    success: false,
    message: 'Demasiadas peticiones.',
  },
});

const publicoCargaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    status: 'error',
    success: false,
    message: 'Demasiadas cargas. Espere un minuto.',
  },
});

// ─── Público: acceso por cédula + código al correo registrado ─────────────

const QUINCE_MIN = 15 * 60 * 1000;
const MSG_ESPERA = {
  status: 'error',
  success: false,
  message: 'Demasiados intentos. Espere unos minutos e intente de nuevo.',
};

/** Clave por documento (no por IP): frena el reparto del ataque entre muchas IP. */
function claveDocumento(req: Request): string {
  const b = (req.body ?? {}) as Record<string, unknown>;
  return `doc:${claveAsegurado(b.tipoDoc, b.documento ?? b.numeroDoc) ?? 'invalido'}`;
}

// Todo lo público: sin caché, sin referrer, sin indexar.
router.use('/publico', cabecerasPublicas);

const verificarIpLimiter = rateLimit({
  windowMs: QUINCE_MIN,
  max: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: MSG_ESPERA,
});

const verificarDocLimiter = rateLimit({
  windowMs: QUINCE_MIN,
  max: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: claveDocumento,
  message: MSG_ESPERA,
});

const codigoIpLimiter = rateLimit({
  windowMs: QUINCE_MIN,
  max: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: MSG_ESPERA,
});

const codigoDocLimiter = rateLimit({
  windowMs: QUINCE_MIN,
  max: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: claveDocumento,
  message: MSG_ESPERA,
});

/**
 * Envía el código solo si el documento es de un asegurado con documentos pendientes y correo;
 * si no, responde el motivo (no es asegurado, nada pendiente, sin correo) para no prometer un
 * código que no va a llegar. Los límites por IP y por documento frenan el barrido de cédulas.
 */
router.post(
  '/publico/verificar',
  verificarIpLimiter,
  verificarDocLimiter,
  h(async (req, res) => {
    const body = verificarIdentidadSchema.parse(req.body ?? {});
    const solicitud = await solicitarCodigo(body.tipoDoc, body.documento).catch(
      (err) => {
        logger.warn(
          `[expedientes] acceso por cédula: envío fallido: ${err instanceof Error ? err.message : 'error'}`,
        );
        return { resultado: 'error' as const };
      },
    );
    const { mensaje } = respuestaSolicitud(solicitud);
    return ok(res, {
      mensaje,
      vigenciaMinutos: CODIGO_MINUTOS,
      reenvioSegundos: CODIGO_REENVIO_SEGUNDOS,
    });
  }),
);

/** Código válido → token de un enlace `carga_documental` de 60 minutos. */
router.post(
  '/publico/verificar-codigo',
  codigoIpLimiter,
  codigoDocLimiter,
  h(async (req, res) => {
    const body = verificarCodigoSchema.parse(req.body ?? {});
    return ok(
      res,
      await verificarCodigo(body.tipoDoc, body.documento, body.codigo),
    );
  }),
);

/**
 * 8-dic: el link del correo (o el de verificar-codigo) → sesión corta para la página. La página
 * guarda solo la sesión y quita el token de la barra de direcciones.
 */
router.post(
  '/publico/sesion',
  publicoLimiter,
  h(async (req, res) => {
    const token = String((req.body ?? {}).token ?? '').trim();
    return ok(res, await svc.abrirSesion(token));
  }),
);

// ─── Público: acceso sin código (cédula/RIF + póliza o placa) ──────────────

const MSG_POLIZA_BLOQUEO = {
  status: 'error',
  success: false,
  message: MENSAJE_DEMASIADOS_INTENTOS,
  code: 'demasiados_intentos',
};

/** Límite que además deja rastro (solo hash) cuando bloquea. */
function limitePoliza(opts: {
  windowMs: number;
  max: number;
  skipSuccessfulRequests?: boolean;
  keyGenerator?: (req: Request) => string;
  tipo: string;
}) {
  return rateLimit({
    windowMs: opts.windowMs,
    max: opts.max,
    skipSuccessfulRequests: opts.skipSuccessfulRequests,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...(opts.keyGenerator ? { keyGenerator: opts.keyGenerator } : {}),
    handler: (req, res) => {
      logger.warn(
        `[expedientes] acceso por póliza: bloqueado (${opts.tipo}) ip=${hashAuditoria(`ip|${req.ip ?? ''}`)}`,
      );
      void svc
        .evento(null, 'acceso_poliza_bloqueado', 'asegurado_sin_codigo', {
          limite: opts.tipo,
          ipHash: hashAuditoria(`ip|${req.ip ?? ''}`),
        })
        .catch(() => undefined);
      res.status(429).json(MSG_POLIZA_BLOQUEO);
    },
  });
}

/** Claves de los límites del acceso por póliza, calculadas del cuerpo validado. */
function clavesAcceso(req: Request) {
  return clavesLimiteAcceso(req.body);
}

/** Clave por póliza/placa: hash, para no guardar el dato en memoria y frenar el barrido de cédulas. */
function clavePoliza(req: Request): string {
  const c = clavesAcceso(req);
  return c && c.objetivo
    ? `p:${hashAuditoria(`obj|${c.objetivo}`)}`
    : `p:sin:${ipKeyGenerator(req.ip ?? '')}`;
}

/** Clave por documento normalizado (sin ceros a la izquierda); cuerpo inválido cae a la IP. */
function claveDocPoliza(req: Request): string {
  const c = clavesAcceso(req);
  return c ? `doc:${c.doc}` : `doc:sin:${ipKeyGenerator(req.ip ?? '')}`;
}

const polizaIpLimiter = limitePoliza({
  windowMs: QUINCE_MIN,
  max: 20,
  tipo: 'ip',
});
const polizaDocLimiter = limitePoliza({
  windowMs: QUINCE_MIN,
  max: 10,
  keyGenerator: (req) => `poliza:${claveDocPoliza(req)}`,
  tipo: 'documento',
});
/** Solo cuentan los intentos fallidos (respuesta >= 400) por documento. */
const polizaFallosLimiter = limitePoliza({
  windowMs: QUINCE_MIN,
  max: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `fallo:${claveDocPoliza(req)}`,
  tipo: 'fallos_documento',
});
/** Fallos por póliza/placa aunque cambien la cédula y la IP; el bloqueo es la ventana misma. */
const polizaObjetivoLimiter = limitePoliza({
  windowMs: polizaBloqueoMin() * 60_000,
  max: 5,
  skipSuccessfulRequests: true,
  keyGenerator: clavePoliza,
  tipo: 'fallos_poliza',
});

/** Para que el portal sepa si ofrece la opción (flag apagado = la oculta). */
router.get(
  '/publico/acceso-poliza/estado',
  publicoLimiter,
  h(async (_req, res) => ok(res, { habilitado: accesoPolizaEnabled() })),
);

/**
 * Cédula/RIF + póliza o placa → sesión corta (vence a los 10 min sin actividad, tope 30) limitada
 * a esa póliza. Todo desacierto, incluido «sin pendientes», responde el mismo 422.
 */
router.post(
  '/publico/acceso-poliza',
  (_req, res, next) => {
    if (!accesoPolizaEnabled()) {
      res
        .status(404)
        .json({ status: 'error', success: false, message: 'No disponible.' });
      return;
    }
    next();
  },
  polizaIpLimiter,
  polizaDocLimiter,
  polizaFallosLimiter,
  polizaObjetivoLimiter,
  h(async (req, res) => {
    const body = accesoPolizaSchema.safeParse(req.body ?? {});
    if (!body.success)
      throw new ErrorAcceso(MENSAJE_GENERICO_ACCESO, 422, 'datos_no_coinciden');
    return ok(res, await accesoPorPoliza(body.data, { ip: req.ip }));
  }),
);

// ─── Público: uso de la sesión por póliza (credencial SOLO en la cabecera) ──

/** Cargas por sesión durante su vida: la clave es el hash de la sesión, la ventana el tope. */
const sesionCargasLimiter = rateLimit({
  windowMs: sesionTopeMin() * 60_000,
  max: sesionMaxCargas(),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `sesion:${hashClave(sesionDeCabecera(req))}`,
  handler: (_req, res) => {
    res.status(429).json(MSG_POLIZA_BLOQUEO);
  },
});

router.get(
  '/publico/sesion/vista',
  publicoLimiter,
  h(async (req, res) => {
    const ctx = await svc.resolverSesionHeader(sesionDeCabecera(req), req.ip);
    return ok(res, await svc.vistaSesionPoliza(ctx));
  }),
);

router.post(
  '/publico/sesion/upload',
  publicoCargaLimiter,
  sesionCargasLimiter,
  h(async (req, res) => {
    // Sesión inválida/vencida se rechaza antes de leer el archivo.
    const ctx = await svc.resolverSesionHeader(sesionDeCabecera(req), req.ip);
    let leido: Awaited<ReturnType<typeof leerMultipart>>;
    try {
      leido = await leerMultipart(req, {
        maxBytes: publicoMaxMb() * 1024 * 1024,
      });
    } catch (err) {
      if (err instanceof AppError && [400, 413, 415].includes(err.statusCode))
        throw new ErrorAcceso(
          MENSAJE_ARCHIVO_NO_VALIDO,
          err.statusCode,
          'archivo_no_valido',
        );
      throw err;
    }
    const tipo = tipoCampo(leido.fields);
    return ok(res, await svc.cargaSesionPoliza(ctx, tipo, leido.file, req.ip));
  }),
);

router.post(
  '/publico/sesion/cerrar',
  publicoLimiter,
  h(async (req, res) => {
    await svc.cerrarSesionPoliza(sesionDeCabecera(req), req.ip);
    res.status(204).end();
  }),
);

/** Solo nombre, póliza enmascarada y requisitos pendientes/recibidos. */
router.get(
  '/publico/:token',
  publicoLimiter,
  h(async (req, res) =>
    ok(res, await svc.vistaPublica(String(req.params.token))),
  ),
);

router.post(
  '/publico/:token/upload',
  publicoCargaLimiter,
  h(async (req, res) => {
    const token = String(req.params.token);
    // Sesión o enlace inválido/vencido/usado se rechaza antes de leer el archivo.
    await svc.resolverAcceso(token);
    const { file, fields } = await leerMultipart(req);
    const tipo = tipoCampo(fields);
    const poliza = fields.poliza ? String(fields.poliza).trim() : undefined;
    return ok(res, await svc.cargaPublica(token, tipo, poliza, file), 201);
  }),
);

export default router;
