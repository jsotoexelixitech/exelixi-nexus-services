import 'express-async-errors';
import express from 'express';
import cors from 'cors';
import {
  corsOriginValidator,
  CORS_ALLOWED_HEADERS,
  CORS_ALLOWED_METHODS,
} from './config/cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { enmascararUrl } from './utils/mask-url';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import swaggerUi from 'swagger-ui-express';

import { env } from './config/env';
import { specs } from './config/swagger';

import { errorHandler } from './middlewares/error.middleware';

// Routes
import companyRoutes from './modules/company/company.routes';
import roleRoutes from './modules/role/role.routes';
import authRoutes from './modules/auth/auth.routes';
import userRoutes from './modules/user/user.routes';
import moduleRoutes from './modules/module/module.routes';
import accessRoutes from './modules/access/access.routes';
import flowRoutes from './modules/flow/flow.routes';
import productConfigRoutes from './modules/config/product-config.routes';
import emisionRoutes from './modules/emision/emision.routes';
import funeralSubmissionRoutes from './modules/funeral-submission/funeral-submission.routes';
import portalRoutes from './modules/portal/portal.routes';
import publicLinksRoutes from './modules/public-links/public-links.routes';
import expedientesRoutes from './modules/marketplace-expedientes/expedientes.routes';
import cotizacionesRcRoutes from './modules/cotizaciones-rc/cotizaciones-rc.routes';

import { apiKeyGuard } from './middlewares/apikey.middleware';
import { requestIdMiddleware } from './middlewares/request-id.middleware';
import { requestLogger } from './middlewares/logger.middleware';

const app = express();

// Evitar respuestas 304 (ETag) en endpoints JSON.
// Swagger UI y algunos clientes no siempre reutilizan correctamente el body cacheado.
app.set('etag', false);

// --- Request Context & Correlation ---
// Saltos de proxy confiables (EXPRESS_TRUST_PROXY, def. 1): de esto depende la IP de los límites.
const trustProxyRaw = String(process.env.EXPRESS_TRUST_PROXY ?? '1').trim();
app.set(
  'trust proxy',
  /^[0-9]+$/.test(trustProxyRaw) ? Number(trustProxyRaw) : trustProxyRaw,
);
app.use(requestIdMiddleware);
app.use(requestLogger);

// --- API Documentation (Public) ---
// Colocamos esto antes que cualquier middleware de seguridad o compresión para evitar conflictos con los assets
app.use(
  '/api-docs',
  swaggerUi.serve,
  swaggerUi.setup(specs, {
    swaggerOptions: {
      persistAuthorization: true,
    },
    customSiteTitle: 'Exelixi Nexus API Docs',
  }),
);

// Redirección para evitar duplicidad y problemas de assets
app.use('/api/api-docs', (req, res) => res.redirect('/api-docs'));

// --- Security & Performance Middlewares ---
app.use(
  helmet({
    contentSecurityPolicy: false,
  }),
);
app.use(
  cors({
    origin: corsOriginValidator,
    credentials: true,
    methods: CORS_ALLOWED_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    optionsSuccessStatus: 200, // Compatibilidad para navegadores legacy y algunos clientes HTTP (ej. Angular)
  }),
);
app.use(compression());
app.use(cookieParser());
// Checkout y «emitir como pendiente» del cotizador RC: traen el PDF «Condicionado y anexos» en base64 (hasta 8 MB). Solo con API key.
app.post(
  /^\/api\/cotizaciones-rc\/[A-Za-z0-9-]+\/(checkout|emitir-pendiente)\/?$/,
  apiKeyGuard,
  express.json({ limit: '12mb' }),
);
// Logo de la marca de una empresa: llega en base64 (hasta 1 MB de imagen). Solo con API key.
app.put(
  /^\/api\/companies\/\d+\/marca\/logo\/?$/,
  apiKeyGuard,
  express.json({ limit: '2mb' }),
);
// Guardar una cotización del cotizador RC: se conserva el cuerpo crudo para verificar la firma HMAC del proxy
// (x-cotizador-firma). Solo con API key.
app.post(
  /^\/api\/cotizaciones-rc\/?$/,
  apiKeyGuard,
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody =
        Buffer.from(buf);
    },
  }),
);
// Aprobar / rechazar la revisión técnica de una cotización: igual, cuerpo crudo para la firma HMAC del cotizador.
app.post(
  /^\/api\/cotizaciones-rc\/[A-Za-z0-9-]+\/revision\/(aprobar|rechazar)\/?$/,
  apiKeyGuard,
  express.json({
    limit: '64kb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody =
        Buffer.from(buf);
    },
  }),
);
app.use(express.json({ limit: '1mb' }));
// Sin credenciales en el log: el token del enlace público y ?t= salen enmascarados.
morgan.token('url', (req) =>
  enmascararUrl((req as { originalUrl?: string }).originalUrl || req.url || ''),
);
app.use(morgan('dev'));

// Rate Limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: env.NODE_ENV === 'production' ? 100 : 1000, // Más permisivo en desarrollo
  message: {
    success: false,
    message: 'Demasiadas peticiones, intente más tarde.',
  },
  standardHeaders: true, // Retorna info del límite en los headers `RateLimit-*`
  legacyHeaders: false, // Desactiva los headers `X-RateLimit-*`
});

// --- Public Endpoints ---
app.use('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date(), env: env.NODE_ENV });
});

// --- Public API: verificación de acceso para submódulos externos ---
// No requiere x-api-key. Protegido por firma JWT (TENANT_TOKEN_SECRET) + rate limit propio.
app.use('/api/access', accessRoutes);

// --- Public API: bridge inter-módulo (session/save/done sin API key; start requiere API key) ---
app.use('/api/flow', flowRoutes);

// GET /api/config/:empresaId/:producto/:modulo es público para que los módulos lo lean sin API key.
// PUT/POST tienen apiKeyGuard dentro del router.
app.use('/api/config', productConfigRoutes);

// Solicitudes funerario (revisión técnica) — guards propios en el router
app.use('/api/funeral-submissions', funeralSubmissionRoutes);

// Portal operadores La Mundial — solo JWT Bearer (authenticate en el router)
app.use('/api/portal', portalRoutes);

// Monitor de expedientes Marketplace — sesión del portal + enlace firmado público.
// Apagado por defecto (EXPEDIENTES_ENABLED); sin la variable responde 404.
app.use('/api/expedientes', expedientesRoutes);

// Links directos de emisión (web La Mundial) — sin API key; lista blanca NEXUS_LINKS_DIRECTOS + rate limit propio
app.use('/api/public', publicLinksRoutes);

// Cotizaciones del cotizador RC (vigencia de 15 días para el cliente), pago en línea y emisión pagada — x-api-key en el router;
// el aviso de pago de pagos-api entra con token propio.
app.use('/api/cotizaciones-rc', cotizacionesRcRoutes);

// --- Protected API Routes ---
app.use('/api', apiKeyGuard, limiter);
app.use('/api', (_req, res, next) => {
  // Evitar cache en clientes/proxies y prevenir 304 sin body.
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, proxy-revalidate',
  );
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  // Si algún middleware llegara a setear ETag, lo anulamos para evitar If-None-Match → 304.
  res.removeHeader('ETag');
  next();
});

// --- Routes Registration ---
app.use('/api/auth', authRoutes);
app.use('/api/companies', companyRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/users', userRoutes);
app.use('/api/modules', moduleRoutes);
app.use('/api/emisiones', emisionRoutes);

// --- 404 Handler ---
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Ruta no encontrada: ${req.originalUrl}`,
  });
});

// --- Global Error Handler ---
app.use(errorHandler);

export default app;
