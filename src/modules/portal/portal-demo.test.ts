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
vi.mock('../../config/prisma', () => ({
  default: {
    empresa: { findUnique: vi.fn() },
    usuario: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    usuarioPortalPerfil: { upsert: vi.fn() },
    role: { findUnique: vi.fn() },
  },
}));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(async () => 'hash') } }));
vi.mock('../../utils/crypto', () => ({
  encrypt: (s: string) => s,
  decrypt: (s: string) => s,
}));
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import jwt from 'jsonwebtoken';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import router from './portal.routes';
import {
  aplicarIdentidadDemo,
  rolNoPermitidoDemo,
} from './portal-demo.service';
import { startPortalSsoSession } from './portal-sso-session.service';
import {
  generatePortalSsoToken,
  verifyPortalSsoToken,
} from '../../utils/tenant-token';
import { sesionPermitida } from '../marketplace-expedientes/expedientes.usuarios';
import { AuthController } from '../auth/auth.controller';

const db = prisma as any;
const log = logger as any;
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/portal', router);

const VARS = [
  'PORTAL_INVITADO_ENABLED',
  'PORTAL_DEMO_ENABLED',
  'PORTAL_DEMO_URL',
  'PORTAL_DEMO_MARCA',
  'PORTAL_DEMO_EMPRESA_ID',
  'PORTAL_DEMO_ROLE_ID',
  'PORTAL_DEMO_CPRODUCTOR',
  'PORTAL_DEMO_CGESTOR',
  'PORTAL_DEMO_CROL',
  'PORTAL_DEMO_CUSUARIO',
  'PORTAL_DEMO_XLOGIN',
  'PORTAL_DEMO_XUSUARIO',
  'PORTAL_DEMO_XCANAL',
  'PORTAL_PUBLIC_URL',
  'PORTAL_SIS2000_ROLE_ID',
  'EXPEDIENTES_ENTORNO',
  'EXPEDIENTES_USUARIOS',
];

function encenderDemo() {
  process.env.PORTAL_DEMO_ENABLED = 'true';
  process.env.PORTAL_DEMO_URL = 'https://nexusqa.test/portal-lm/sso';
  process.env.PORTAL_DEMO_EMPRESA_ID = '14';
  process.env.PORTAL_DEMO_ROLE_ID = '9';
  process.env.PORTAL_DEMO_CPRODUCTOR = '348';
  process.env.PORTAL_DEMO_CGESTOR = '348-342';
}

/** Cada prueba usa una IP propia: el limitador de /sso-session no se arrastra entre pruebas. */
let ip = 0;
function demo(query = '') {
  ip += 1;
  return request(app)
    .get(`/api/portal/demo${query}`)
    .set('X-Forwarded-For', `10.0.0.${ip}`);
}

function paseDe(location: string) {
  return new URL(location).searchParams.get('nexus_token')!;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const v of VARS) delete process.env[v];
  db.empresa.findUnique.mockResolvedValue({
    id: 14,
    nombre: 'Demo',
    activo: true,
  });
  db.usuario.findUnique.mockResolvedValue(null);
  db.usuario.create.mockImplementation(async ({ data }: any) => ({
    id: 21,
    activo: true,
    ...data,
  }));
  db.usuario.update.mockImplementation(async ({ where, data }: any) => ({
    id: where.id,
    activo: true,
    email: 'sso.demo.demo.portal.p348.348-342@sis2000.portal',
    ...data,
  }));
  db.role.findUnique.mockResolvedValue({ id: 9, nombre: 'Productor demo' });
});

describe('GET /api/portal/demo', () => {
  it('apagado por defecto: 404 y no acuña pase', async () => {
    const r = await demo();
    expect(r.status).toBe(404);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('PORTAL_DEMO_ENABLED distinto de true: 404', async () => {
    encenderDemo();
    process.env.PORTAL_DEMO_ENABLED = '1';
    expect((await demo()).status).toBe(404);
  });

  it('encendido: 302 al portal con marca=neutra y un pase demo de productor', async () => {
    encenderDemo();
    const r = await demo();
    expect(r.status).toBe(302);
    expect(r.headers['cache-control']).toBe('no-store');
    const url = new URL(r.headers.location);
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://nexusqa.test/portal-lm/sso',
    );
    expect(url.searchParams.get('marca')).toBe('neutra');
    const pase = verifyPortalSsoToken(paseDe(r.headers.location));
    expect(pase.destino).toBe('demo');
    expect(pase.empresaId).toBe(14);
    expect(pase.metadata).toEqual({
      centidad: 'P',
      citem: '348',
      cproductor: '348',
      csubitem: '348-342',
      crol: '5',
      xlogin: 'demo.portal',
      xusuario: 'Visitante demo',
    });
    expect(log.info.mock.calls[0][0]).toMatch(
      /^\[portal-demo\] pase entregado empresa=14 productor=348 jti=[0-9a-f-]{36} ip=/,
    );
    expect(log.info.mock.calls[0][0]).not.toContain(paseDe(r.headers.location));
  });

  it('cada visita recibe un pase distinto', async () => {
    encenderDemo();
    const a = verifyPortalSsoToken(paseDe((await demo()).headers.location));
    const b = verifyPortalSsoToken(paseDe((await demo()).headers.location));
    expect(a.jti).not.toBe(b.jti);
  });

  it('la identidad no se toma de la petición', async () => {
    encenderDemo();
    const r = await demo(
      '?cproductor=999&crol=1&empresaId=7&marca=lamundial&nexus_token=x',
    );
    const url = new URL(r.headers.location);
    expect(url.searchParams.getAll('marca')).toEqual(['neutra']);
    expect(url.searchParams.getAll('nexus_token')).toHaveLength(1);
    const pase = verifyPortalSsoToken(paseDe(r.headers.location));
    expect(pase.empresaId).toBe(14);
    expect(pase.metadata.cproductor).toBe('348');
    expect(pase.metadata.crol).toBe('5');
  });

  it('sin PORTAL_DEMO_URL usa PORTAL_PUBLIC_URL/sso como sso-delegate', async () => {
    encenderDemo();
    delete process.env.PORTAL_DEMO_URL;
    process.env.PORTAL_PUBLIC_URL = 'https://nexusqa.test/portal-lm/';
    const r = await demo();
    expect(r.headers.location).toMatch(
      /^https:\/\/nexusqa\.test\/portal-lm\/sso\?marca=neutra&nexus_token=/,
    );
  });

  it.each([
    ['producción declarada', { EXPEDIENTES_ENTORNO: 'produccion' }],
    [
      'URL de producción (cierrelmds)',
      { PORTAL_DEMO_URL: 'https://cierrelmds.exelixitech.com/portal-lm/sso' },
    ],
    ['sin URL', { PORTAL_DEMO_URL: '' }],
    ['sin empresa', { PORTAL_DEMO_EMPRESA_ID: '' }],
    ['sin rol', { PORTAL_DEMO_ROLE_ID: '' }],
    ['rol 1', { PORTAL_DEMO_ROLE_ID: '1' }],
    ['sin productor', { PORTAL_DEMO_CPRODUCTOR: '' }],
    ['productor de la casa', { PORTAL_DEMO_CPRODUCTOR: '80080' }],
    ['crol administrador', { PORTAL_DEMO_CROL: '1' }],
    ['crol técnico', { PORTAL_DEMO_CROL: '3' }],
    ['cusuario 1', { PORTAL_DEMO_CUSUARIO: '1' }],
  ])('mal configurado (%s): 503 genérico, sin pase', async (_n, vars) => {
    encenderDemo();
    Object.assign(process.env, vars);
    const r = await demo();
    expect(r.status).toBe(503);
    expect(r.body.message).toBe('El demo no está disponible.');
    expect(r.headers.location).toBeUndefined();
    expect(log.error).toHaveBeenCalled();
  });

  it('limita la tasa (límite compartido con /sso-session: 30 por minuto por IP)', async () => {
    encenderDemo();
    const agent = () =>
      request(app).get('/api/portal/demo').set('X-Forwarded-For', '10.9.9.9');
    for (let i = 0; i < 30; i++) expect((await agent()).status).toBe(302);
    expect((await agent()).status).toBe(429);
  });
});

describe('canje del pase demo (POST /api/portal/sso-session)', () => {
  it('crea el usuario espejo con PORTAL_DEMO_ROLE_ID, correo sso.demo.* y JWT demo', async () => {
    encenderDemo();
    process.env.PORTAL_SIS2000_ROLE_ID = '1';
    const s = await startPortalSsoSession(
      paseDe((await demo()).headers.location),
    );
    const data = db.usuario.create.mock.calls[0][0].data;
    expect(data.roleId).toBe(9);
    expect(data.empresaId).toBe(14);
    expect(data.email).toBe('sso.demo.demo.portal.p348.348-342@sis2000.portal');
    expect(db.usuarioPortalPerfil.upsert.mock.calls[0][0].create).toMatchObject(
      { centidad: 'P', citem: '348', cproductor: '348', cgestor: '348-342' },
    );
    const claims = jwt.decode(s.token) as any;
    expect(claims.demo).toBe(true);
    expect(claims.roleId).toBe(9);
    expect(s.user).toMatchObject({ demo: true, crol: '5' });
  });

  it('usuario espejo existente: el rol y la empresa vuelven a los de la configuración', async () => {
    encenderDemo();
    db.usuario.findUnique.mockResolvedValue({
      id: 30,
      activo: true,
      roleId: 1,
    });
    await startPortalSsoSession(paseDe((await demo()).headers.location));
    expect(db.usuario.update.mock.calls[0][0].data).toMatchObject({
      roleId: 9,
      empresaId: 14,
    });
  });

  it('el pase demo es de un solo uso', async () => {
    encenderDemo();
    const pase = paseDe((await demo()).headers.location);
    await startPortalSsoSession(pase);
    await expect(startPortalSsoSession(pase)).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it.each(['Administrador', 'Técnico', 'Monitor expedientes', 'SuperAdmin'])(
    'rol «%s»: 503 y no crea usuario',
    async (nombre) => {
      encenderDemo();
      db.role.findUnique.mockResolvedValue({ id: 9, nombre });
      await expect(
        startPortalSsoSession(paseDe((await demo()).headers.location)),
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(db.usuario.create).not.toHaveBeenCalled();
    },
  );

  it('demo apagado después de acuñar el pase: no abre sesión', async () => {
    encenderDemo();
    const pase = paseDe((await demo()).headers.location);
    delete process.env.PORTAL_DEMO_ENABLED;
    await expect(startPortalSsoSession(pase)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('pase demo de otra empresa: 401', async () => {
    encenderDemo();
    const pase = generatePortalSsoToken(7, { cproductor: '348' }, 'demo');
    await expect(startPortalSsoSession(pase)).rejects.toMatchObject({
      statusCode: 401,
    });
  });
});

describe('la sesión demo no ve el monitor ni cambia de actor', () => {
  const demoUser = {
    id: 21,
    email: 'sso.demo.demo.portal.p348@sis2000.portal',
    empresaId: 14,
    roleId: 9,
    sisXlogin: 'demo.portal',
    demo: true,
  };

  it('monitor: false aunque EXPEDIENTES_USUARIOS sea «*» o incluya su login', () => {
    process.env.EXPEDIENTES_USUARIOS = '*';
    expect(sesionPermitida(demoUser)).toBe(false);
    process.env.EXPEDIENTES_USUARIOS = 'demo.portal';
    expect(sesionPermitida(demoUser)).toBe(false);
    expect(sesionPermitida({ ...demoUser, demo: undefined })).toBe(true);
  });

  it('aplicarIdentidadDemo reemplaza el actor que envía el cliente', () => {
    encenderDemo();
    const out = aplicarIdentidadDemo({
      cproductor: '999',
      crol: '1',
      cusuario: '1',
      ccanalalt_in: '77',
      centidad: 'C',
      email: 'jefe@lamundial.test',
      product: 'rcv',
      cramo: 18,
    });
    expect(out).toEqual({
      product: 'rcv',
      cramo: 18,
      centidad: 'P',
      citem: '348',
      cproductor: '348',
      csubitem: '348-342',
      crol: '5',
      xlogin: 'demo.portal',
      xusuario: 'Visitante demo',
    });
  });

  it('sso-delegate con Bearer demo y el demo apagado: 403', async () => {
    const token = jwt.sign(demoUser, 'jwt-de-prueba-123');
    process.env.JWT_SECRET = 'jwt-de-prueba-123';
    const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
    await new AuthController().ssoDelegate(
      {
        body: { target: 'ocr', cproductor: '999' },
        headers: { authorization: `Bearer ${token}` },
      } as any,
      res,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].message).toBe(
      'El acceso demo no está disponible.',
    );
  });

  it.each([
    ['Administrador', true],
    ['Técnico suscripción', true],
    ['Productor', false],
    ['Demo productores', false],
  ])('rolNoPermitidoDemo(%s) = %s', (nombre, esperado) => {
    expect(rolNoPermitidoDemo(nombre)).toBe(esperado);
  });
});

describe('POST /api/portal/invitado (marca neutra sin login)', () => {
  /** Invitado en el 120: sin PORTAL_DEMO_ENABLED ni URL de demo; portal en cierrelmds. */
  function encenderInvitado() {
    process.env.PORTAL_INVITADO_ENABLED = 'true';
    process.env.PORTAL_PUBLIC_URL = 'https://cierrelmds.exelixitech.com/portal-lm';
    process.env.PORTAL_DEMO_EMPRESA_ID = '14';
    process.env.PORTAL_DEMO_ROLE_ID = '9';
    process.env.PORTAL_DEMO_CPRODUCTOR = '348';
    process.env.PORTAL_DEMO_CGESTOR = '348-342';
  }

  function invitado(body: Record<string, unknown> = {}) {
    ip += 1;
    return request(app)
      .post('/api/portal/invitado')
      .set('X-Forwarded-For', `10.1.0.${ip}`)
      .send(body);
  }

  it('apagado por defecto: 404 y no acuña pase', async () => {
    const r = await invitado();
    expect(r.status).toBe(404);
    expect(r.body.data).toBeUndefined();
    expect(log.info).not.toHaveBeenCalled();
  });

  it('el demo encendido no enciende el invitado', async () => {
    encenderDemo();
    expect((await invitado()).status).toBe(404);
  });

  it('encendido: 200 con un pase demo de productor, aun con el portal en cierrelmds', async () => {
    encenderInvitado();
    const r = await invitado({ cproductor: '999', crol: '1', empresaId: 7 });
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const pase = verifyPortalSsoToken(r.body.data.nexus_token);
    expect(pase.destino).toBe('demo');
    expect(pase.empresaId).toBe(14);
    expect(pase.metadata).toMatchObject({ cproductor: '348', crol: '5', centidad: 'P' });
    expect(log.info.mock.calls[0][0]).toMatch(/^\[portal-invitado\] pase entregado empresa=14 productor=348 /);
    expect(log.info.mock.calls[0][0]).not.toContain(r.body.data.nexus_token);
  });

  it('el pase se canjea una sola vez con el rol del demo', async () => {
    encenderInvitado();
    const pase = (await invitado()).body.data.nexus_token;
    const s = await startPortalSsoSession(pase);
    expect(db.usuario.create.mock.calls[0][0].data.roleId).toBe(9);
    expect(s.user).toMatchObject({ demo: true });
    await expect(startPortalSsoSession(pase)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('invitado apagado tras acuñar el pase: no abre sesión', async () => {
    encenderInvitado();
    const pase = (await invitado()).body.data.nexus_token;
    delete process.env.PORTAL_INVITADO_ENABLED;
    await expect(startPortalSsoSession(pase)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('aplicarIdentidadDemo fija el actor con el invitado encendido', () => {
    encenderInvitado();
    expect(aplicarIdentidadDemo({ cproductor: '999', crol: '1' })).toMatchObject({
      cproductor: '348',
      crol: '5',
    });
  });

  it.each([
    ['producción declarada', { EXPEDIENTES_ENTORNO: 'produccion' }],
    ['portal de producción', { PORTAL_PUBLIC_URL: 'https://marketplace.exelixitech.com/' }],
    ['Nexus de producción', { PORTAL_PUBLIC_URL: 'https://nexus-api.exelixitech.com/portal' }],
    ['producción con punto final', { PORTAL_PUBLIC_URL: 'https://marketplace.exelixitech.com./' }],
    ['sin PORTAL_PUBLIC_URL', { PORTAL_PUBLIC_URL: '' }],
    ['PORTAL_PUBLIC_URL sin esquema', { PORTAL_PUBLIC_URL: 'marketplace.exelixitech.com' }],
    ['sin empresa', { PORTAL_DEMO_EMPRESA_ID: '' }],
    ['rol 1', { PORTAL_DEMO_ROLE_ID: '1' }],
    ['productor de la casa', { PORTAL_DEMO_CPRODUCTOR: '80080' }],
    ['crol técnico', { PORTAL_DEMO_CROL: '3' }],
  ])('mal configurado (%s): 503 genérico, sin pase', async (_n, vars) => {
    encenderInvitado();
    Object.assign(process.env, vars);
    const r = await invitado();
    expect(r.status).toBe(503);
    expect(r.body.message).toBe('El acceso invitado no está disponible.');
    expect(r.body.data).toBeUndefined();
    expect(log.error).toHaveBeenCalled();
  });
});
