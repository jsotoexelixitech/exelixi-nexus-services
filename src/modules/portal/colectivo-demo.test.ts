/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../config/env', () => ({
  env: {
    TENANT_TOKEN_SECRET: 'secreto-de-prueba-con-mas-de-32-caracteres',
    JWT_SECRET: 'jwt-de-prueba-123',
    NODE_ENV: 'test',
  },
}));
vi.mock('../../config/prisma', () => ({ default: {} }));
vi.mock('../../utils/crypto', () => ({
  encrypt: (s: string) => s,
  decrypt: (s: string) => s,
}));
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('axios', async (importOriginal) => {
  const real: any = await importOriginal();
  return {
    default: { post: vi.fn(), isAxiosError: real.default.isAxiosError },
  };
});

import axios from 'axios';
import router from './portal.routes';

const post = (axios as any).post as ReturnType<typeof vi.fn>;
const app = express();
app.set('trust proxy', 1);
app.use('/api/portal', router);

const VARS = [
  'COLECTIVO_DEMO_ENABLED',
  'COLECTIVO_DEMO_API_URL',
  'COLECTIVO_DEMO_URL',
  'COLECTIVO_DEMO_API_KEY',
  'COLECTIVO_DEMO_CEMPRESA',
  'COLECTIVO_DEMO_CPRODUCTOR',
  'EXPEDIENTES_ENTORNO',
];

function encender() {
  process.env.COLECTIVO_DEMO_ENABLED = 'true';
  process.env.COLECTIVO_DEMO_API_URL =
    'https://qa.test/cotizador-colectivo-services/';
  process.env.COLECTIVO_DEMO_URL = 'https://qa.test/cotizador/';
  process.env.COLECTIVO_DEMO_API_KEY = 'clave-de-prueba-larga-123';
  process.env.COLECTIVO_DEMO_CEMPRESA = 'DEMO';
  process.env.COLECTIVO_DEMO_CPRODUCTOR = 'DEMO-NEXUS';
}

let ip = 0;
function entrar(query = '') {
  ip += 1;
  return request(app)
    .get(`/api/portal/demo/colectivo${query}`)
    .set('X-Forwarded-For', `10.1.0.${ip}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const v of VARS) delete process.env[v];
});

describe('GET /api/portal/demo/colectivo', () => {
  it('apagado por defecto: 404 sin llamar al cotizador', async () => {
    const r = await entrar();
    expect(r.status).toBe(404);
    expect(post).not.toHaveBeenCalled();
  });

  it('pide el ticket con la clave y la identidad del entorno y redirige', async () => {
    encender();
    post.mockResolvedValue({
      data: { success: true, ticket: 'tk-1', expiresIn: 60 },
    });
    const r = await entrar('?cproductor=OTRO&cempresa=X&email=admin@x.com');
    expect(r.status).toBe(302);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(post).toHaveBeenCalledWith(
      'https://qa.test/cotizador-colectivo-services/auth/embed-ticket',
      { cempresa: 'DEMO', cproductor: 'DEMO-NEXUS' },
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-api-key': 'clave-de-prueba-larga-123',
        }),
      }),
    );
    const destino = new URL(r.headers.location);
    expect(destino.origin + destino.pathname).toBe(
      'https://qa.test/cotizador/',
    );
    expect(destino.searchParams.get('embed_ticket')).toBe('tk-1');
    expect(destino.searchParams.get('cproductor')).toBe('DEMO-NEXUS');
    expect(destino.searchParams.get('email')).toBeNull();
  });

  it('en producción: 503 sin llamar al cotizador', async () => {
    encender();
    process.env.EXPEDIENTES_ENTORNO = 'produccion';
    const r = await entrar();
    expect(r.status).toBe(503);
    expect(post).not.toHaveBeenCalled();
  });

  it('sin clave o sin productor: 503', async () => {
    encender();
    delete process.env.COLECTIVO_DEMO_API_KEY;
    expect((await entrar()).status).toBe(503);
    encender();
    process.env.COLECTIVO_DEMO_CPRODUCTOR = 'a b';
    expect((await entrar()).status).toBe(503);
    expect(post).not.toHaveBeenCalled();
  });

  it('el cotizador rechaza o no responde: 503 sin filtrar el detalle', async () => {
    encender();
    post.mockRejectedValue(
      Object.assign(new Error('401'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    const r = await entrar();
    expect(r.status).toBe(503);
    expect(r.body.message).toBe('El demo no está disponible.');
  });

  it('respuesta sin ticket: 503', async () => {
    encender();
    post.mockResolvedValue({ data: { success: true } });
    expect((await entrar()).status).toBe(503);
  });
});
