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
import cookieParser from 'cookie-parser';
import router from './portal.routes';
import { reiniciarTopeColectivoDemo } from './colectivo-demo.service';

const post = (axios as any).post as ReturnType<typeof vi.fn>;
const app = express();
app.set('trust proxy', 1);
app.use(cookieParser());
app.use('/api/portal', router);

const VARS = [
  'COLECTIVO_DEMO_ENABLED',
  'COLECTIVO_DEMO_API_URL',
  'COLECTIVO_DEMO_URL',
  'COLECTIVO_DEMO_API_KEY',
  'COLECTIVO_DEMO_CEMPRESA',
  'COLECTIVO_DEMO_CPRODUCTOR',
  'COLECTIVO_DEMO_USUARIOS',
  'COLECTIVO_DEMO_PROVISION_API_KEY',
  'COLECTIVO_DEMO_TOPE_DIA',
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
  reiniciarTopeColectivoDemo();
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

describe('GET /api/portal/demo/colectivo — un usuario por visitante', () => {
  function porVisitante() {
    encender();
    process.env.COLECTIVO_DEMO_USUARIOS = 'por-visitante';
    process.env.COLECTIVO_DEMO_PROVISION_API_KEY = 'clave-provision-larga-456';
  }
  const cookieDe = (r: request.Response) =>
    String((r.headers['set-cookie'] as unknown as string[])?.[0] ?? '');
  const idDe = (r: request.Response) =>
    /nx_colectivo_demo=([0-9a-f]{24})/.exec(cookieDe(r))?.[1] ?? '';

  beforeEach(() => {
    post.mockResolvedValue({ data: { success: true, ticket: 'tk-v' } });
  });

  it('sin cookie: crea un productor propio con la clave de alta y deja la cookie', async () => {
    porVisitante();
    const r = await entrar('?cproductor=DEMO-NEXUS');
    expect(r.status).toBe(302);
    const id = idDe(r);
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(cookieDe(r)).toMatch(/HttpOnly/i);
    expect(post).toHaveBeenCalledWith(
      'https://qa.test/cotizador-colectivo-services/auth/embed-ticket-provision',
      {
        cempresa: 'DEMO',
        cproductor: `DEMO-V-${id}`,
        email: `demo+colectivo-${id}@demo.invalid`,
        nombre: 'Visitante demo',
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-api-key': 'clave-provision-larga-456',
        }),
      }),
    );
    expect(new URL(r.headers.location).searchParams.get('cproductor')).toBe(
      `DEMO-V-${id}`,
    );
  });

  it('dos visitantes sin cookie reciben productores distintos', async () => {
    porVisitante();
    const a = idDe(await entrar());
    const b = idDe(await entrar());
    expect(a).not.toBe(b);
  });

  it('con cookie válida vuelve al mismo productor', async () => {
    porVisitante();
    const id = 'a1b2c3d4e5f6a1b2c3d4e5f6';
    const r = await entrar().set('Cookie', `nx_colectivo_demo=${id}`);
    expect(r.status).toBe(302);
    expect(post.mock.calls[0][1].cproductor).toBe(`DEMO-V-${id}`);
  });

  it('cookie con otro formato se ignora (no deja elegir productor)', async () => {
    porVisitante();
    await entrar().set('Cookie', 'nx_colectivo_demo=DEMO-NEXUS');
    expect(post.mock.calls[0][1].cproductor).toMatch(/^DEMO-V-[0-9a-f]{24}$/);
  });

  it('si el visitante de la cookie ya no entra, crea otro', async () => {
    porVisitante();
    post
      .mockRejectedValueOnce(new Error('401'))
      .mockResolvedValueOnce({ data: { ticket: 'tk-2' } });
    const id = 'a1b2c3d4e5f6a1b2c3d4e5f6';
    const r = await entrar().set('Cookie', `nx_colectivo_demo=${id}`);
    expect(r.status).toBe(302);
    expect(idDe(r)).not.toBe(id);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('tope diario de visitantes nuevos: 503', async () => {
    porVisitante();
    process.env.COLECTIVO_DEMO_TOPE_DIA = '2';
    expect((await entrar()).status).toBe(302);
    expect((await entrar()).status).toBe(302);
    expect((await entrar()).status).toBe(503);
    // Quien ya tiene cookie sigue entrando.
    const r = await entrar().set(
      'Cookie',
      'nx_colectivo_demo=a1b2c3d4e5f6a1b2c3d4e5f6',
    );
    expect(r.status).toBe(302);
  });

  it('sin clave de alta: 503 sin llamar al cotizador', async () => {
    porVisitante();
    delete process.env.COLECTIVO_DEMO_PROVISION_API_KEY;
    expect((await entrar()).status).toBe(503);
    expect(post).not.toHaveBeenCalled();
  });
});
