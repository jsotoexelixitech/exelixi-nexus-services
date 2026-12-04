/**
 * cotizaciones-rc.routes.ts — cotizaciones del cotizador RC (registro permanente; 15 días de vigencia para el
 * cliente), pago en línea y emisión pagada.
 *
 *   POST  /api/cotizaciones-rc                         → guarda la cotización y devuelve el código (x-api-key +
 *                                                        x-cotizador-origen + x-cotizador-firma: HMAC-SHA256 hex del
 *                                                        cuerpo crudo con COTIZACIONES_RC_SECRET). El JSON queda congelado.
 *   GET   /api/cotizaciones-rc                         → búsqueda del admin: vigentes, vencidas o todo el historial (x-api-key)
 *
 *   Rutas del canal (listado, ?admin=1, PATCH estado, emitir-pendiente): x-cotizador-origen: admin + x-cotizador-ts +
 *   x-cotizador-firma (HMAC de origen, método, ruta y timestamp con COTIZACIONES_RC_SECRET; ventana de 5 min).
 *   GET   /api/cotizaciones-rc/:codigo                 → trae una cotización; 404 no existe, 410 vencida; ?admin=1 también vencidas
 *   PATCH /api/cotizaciones-rc/:codigo/estado          → canal (solo x-cotizador-origen: admin): registra la emisión con
 *                                                        recibo pendiente (x-api-key)
 *   POST  /api/cotizaciones-rc/:codigo/checkout        → manda a pagar: URL del módulo de Pagos; acepta `anexos`
 *                                                        { nombre, base64 } (PDF de condicionado y anexos) y
 *                                                        `representante` { nombre, cedula } (obligatorio si el tomador
 *                                                        es J o G) (x-api-key)
 *   POST  /api/cotizaciones-rc/:codigo/emitir-pendiente → canal (solo x-cotizador-origen: admin): emite sin pago la opción
 *                                                        { opcion, representante? }; el recibo queda pendiente de cobro
 *                                                        (x-api-key)
 *   POST  /api/cotizaciones-rc/:codigo/revision/aprobar → canal (solo x-cotizador-origen: admin + x-cotizador-firma): Técnica
 *                                                        aprueba una cotización en_revision → cotizada { actor }
 *   POST  /api/cotizaciones-rc/:codigo/revision/rechazar → ídem: en_revision → rechazada { actor, motivo } (motivo obligatorio)
 *   POST  /api/cotizaciones-rc/:codigo/reintentar     → reintenta emisión, cobro o correo de la póliza (x-api-key)
 *   POST  /api/cotizaciones-rc/pago-callback/:codigo   → aviso de pagos-api (notifyUrl); token por intento, sin API key
 *
 * La API key la pone el servidor del cotizador (proxy /nexus); nunca llega al navegador.
 */
import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { apiKeyGuard } from '../../middlewares/apikey.middleware';
import { AppError } from '../../utils/app-error';
import logger from '../../utils/logger';
import {
  CABECERA_FIRMA,
  CABECERA_ORIGEN,
  CABECERA_TS,
  aRespuesta,
} from './cotizaciones-rc.domain';
import * as svc from './cotizaciones-rc.service';

const mensajeLimite = {
  success: false,
  message: 'Demasiadas peticiones. Espera un momento y vuelve a intentar.',
};

// El cliente consulta el estado mientras se emite la póliza: margen amplio, todo llega desde el servidor del cotizador.
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: mensajeLimite,
});

const callbackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: mensajeLimite,
  handler: (req, res, _next, options) => {
    logger.warn(
      `[cotizaciones-rc] rate limit del callback de pago — IP: ${req.ip}`,
    );
    res.status(429).json(options.message);
  },
});

const router = Router();

// Aviso de pago: pagos-api no tiene la API key de Nexus; se autentica con el token del intento de checkout.
router.post(
  '/pago-callback/:codigo',
  callbackLimiter,
  async (req: Request, res: Response) => {
    const data = await svc.confirmarPago(
      req.params.codigo,
      req.query.t,
      req.body,
    );
    res.status(data.procesado ? 202 : 200).json({ success: true, data });
  },
);

router.use(limiter, apiKeyGuard);

router.post('/', async (req: Request, res: Response) => {
  // Solo el servidor del cotizador: origen que pone su proxy (el cuerpo no decide el origen) y firma HMAC del cuerpo
  // crudo (lo captura app.ts para esta ruta). Desde el navegador directo no hay firma.
  const origen = svc.verificarFirmaCotizador(
    req.headers[CABECERA_ORIGEN],
    (req as Request & { rawBody?: Buffer }).rawBody,
    req.headers[CABECERA_FIRMA],
  );
  const fila = await svc.crear({ ...(req.body ?? {}), origen });
  res.status(201).json({ success: true, data: aRespuesta(fila) });
});

/** Rutas solo del canal (vista admin del cotizador): el proxy marca el origen y por el link del cliente no las deja pasar. */
function soloCanal(req: Request, mensaje: string): void {
  if (req.headers[CABECERA_ORIGEN] !== 'admin')
    throw new AppError(mensaje, 403);
}

/** Canal + firma de ruta (x-cotizador-ts + x-cotizador-firma): la API key sola no da acceso de admin. */
function soloCanalFirmado(req: Request, mensaje: string): void {
  soloCanal(req, mensaje);
  svc.verificarFirmaRutaCanal(
    req.headers[CABECERA_ORIGEN],
    req.method,
    req.originalUrl,
    req.headers[CABECERA_TS],
    req.headers[CABECERA_FIRMA],
  );
}

router.get('/', async (req: Request, res: Response) => {
  soloCanalFirmado(req, 'El listado de cotizaciones es solo del canal.');
  const filas = await svc.listar(req.query as Record<string, unknown>);
  res.json({ success: true, data: filas.map((f) => aRespuesta(f, false)) });
});

router.get('/:codigo', async (req: Request, res: Response) => {
  if (req.query.admin === '1')
    soloCanalFirmado(req, 'El detalle del historial es solo del canal.');
  // ?admin=1 (detalle del historial): el proxy del cotizador no lo deja pasar por el link del cliente.
  res.json({
    success: true,
    data: aRespuesta(
      await svc.obtener(req.params.codigo, req.query.admin === '1'),
    ),
  });
});

router.patch('/:codigo/estado', async (req: Request, res: Response) => {
  soloCanalFirmado(
    req,
    'Registrar la emisión con recibo pendiente es solo del canal.',
  );
  res.json({
    success: true,
    data: aRespuesta(
      await svc.registrarEmisionPendiente(req.params.codigo, req.body),
    ),
  });
});

router.post('/:codigo/checkout', async (req: Request, res: Response) => {
  res.json({
    success: true,
    data: await svc.crearCheckout(req.params.codigo, req.body),
  });
});

// Emitir sin pago es solo del canal: el proxy del cotizador marca el origen y por el link del cliente ni siquiera
// deja pasar la ruta. Sin la marca de admin no se emite.
router.post(
  '/:codigo/emitir-pendiente',
  async (req: Request, res: Response) => {
    soloCanalFirmado(
      req,
      'Emitir como pendiente es solo del canal: el cliente siempre paga su póliza.',
    );
    res.json({
      success: true,
      data: aRespuesta(await svc.emitirPendiente(req.params.codigo, req.body)),
    });
  },
);

/**
 * Aprobar / rechazar la revisión técnica: solo el servidor del cotizador (origen admin + firma HMAC del cuerpo crudo).
 * Quién es Técnica lo decide ese servidor (COTIZADOR_TECNICA_*) y manda el actor dentro del cuerpo firmado.
 */
for (const accion of ['aprobar', 'rechazar'] as const) {
  router.post(
    `/:codigo/revision/${accion}`,
    async (req: Request, res: Response) => {
      soloCanal(
        req,
        'La revisión técnica se resuelve solo desde el cotizador (área Técnica).',
      );
      svc.verificarFirmaCotizador(
        req.headers[CABECERA_ORIGEN],
        (req as Request & { rawBody?: Buffer }).rawBody,
        req.headers[CABECERA_FIRMA],
      );
      const fila =
        accion === 'aprobar'
          ? await svc.aprobarRevision(req.params.codigo, req.body)
          : await svc.rechazarRevision(req.params.codigo, req.body);
      res.json({ success: true, data: aRespuesta(fila) });
    },
  );
}

router.post('/:codigo/reintentar', async (req: Request, res: Response) => {
  res.json({
    success: true,
    data: aRespuesta(await svc.reintentar(req.params.codigo)),
  });
});

export default router;
