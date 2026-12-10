// 8-dic-2026: carga pública rápida (el OCR solo guarda; la IA lee aparte) y sesión corta de la página.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../config/prisma', async () => {
  const { createFakePrisma } = await import('./test-utils/fake-prisma');
  return { default: createFakePrisma() };
});
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../middlewares/auth.middleware', () => ({
  authenticate: (req: any, res: any, next: any) => {
    if (!req.headers.authorization)
      return res.status(401).json({ success: false });
    req.user = { id: 2, email: 'vendedor@test', empresaId: 1, roleId: 2 };
    next();
  },
}));
vi.mock('../portal/portal-admin.middleware', () => ({
  requirePortalAdmin: (_req: any, _res: any, next: any) => next(),
}));

import prisma from '../../config/prisma';
import router from './expedientes.routes';
import { expedientesService as svc } from './expedientes.service';
import { crearSesion, esSesion, leerSesion } from './expedientes.sesion';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/api/expedientes', router);

const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(200, 1),
]);

const LECTURA = {
  extraido: { documento: 'V-11.222.333', nombre: 'LUIS', apellido: 'PEREZ' },
  confianza: 1,
  proveedor: 'test',
};

let fetchMock: ReturnType<typeof vi.fn>;
/** true = OCR anterior: ignora soloGuardar y devuelve la lectura en /documento. */
let ocrViejo: boolean;
let soloGuardarRecibido: (string | null)[];

function respuesta(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function crear(poliza: string, producto = 'personas') {
  const r = await svc.registrarDesdeEmision(
    {
      id: Number(poliza.replace(/\D/g, '')) || 1,
      empresaId: 7,
      polizaNumero: poliza,
      jsonData: { producto },
    },
    {
      expediente: {
        centidad: 'C',
        ccanalalt: '900',
        producto,
        asegurado: {
          tipoDoc: 'V',
          documento: '11222333',
          nombre: 'Luis',
          apellido: 'Pérez',
          email: 'luis@test.com',
        },
        snapshot: {},
      },
    },
  );
  return r!.id;
}

function req(id: number, tipo: string) {
  return db.mktExpedienteRequisito
    ._rows()
    .find((x: any) => x.expedienteId === id && x.tipo === tipo);
}

async function iaAutomatica() {
  process.env.OCR_INTERNAL_URL = 'http://ocr.local';
  process.env.EXPEDIENTE_INTERNAL_KEY = 'clave-interna';
  await svc.updateConfig(
    { validacion: 'automatica', motivo: 'probar' } as any,
    'portal:1',
  );
}

beforeEach(() => {
  db.$reset();
  process.env.EXPEDIENTES_ENABLED = 'true';
  process.env.EXPEDIENTES_PUBLIC_URL = 'https://portal.test/portal-lm';
  process.env.JWT_SECRET = 'secreto-de-prueba';
  delete process.env.EXPEDIENTES_SESION_MINUTOS;
  delete process.env.EXPEDIENTES_CARGA_ESPERA_IA_S;
  delete process.env.OCR_INTERNAL_URL;
  delete process.env.EXPEDIENTE_INTERNAL_KEY;
  ocrViejo = false;
  soloGuardarRecibido = [];
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/internal/expedientes/documento')) {
      const solo = (init?.body as FormData | undefined)?.get('soloGuardar');
      soloGuardarRecibido.push(typeof solo === 'string' ? solo : null);
      return respuesta(200, {
        ok: true,
        ref: 'exp/P-1/cedula.jpg',
        hash: 'h1',
        ocr: ocrViejo || solo !== '1' ? LECTURA : null,
      });
    }
    if (u.includes('/api/internal/expedientes/analizar')) {
      return respuesta(200, { ok: true, hash: 'h1', ocr: LECTURA });
    }
    return respuesta(200, { status: true, data: { sent: true } });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await svc.esperarAnalisisPendientes();
  vi.unstubAllGlobals();
});

describe('sesión corta (funciones puras)', () => {
  const ahora = new Date('2026-12-08T12:00:00Z');
  const enlaceVence = new Date('2026-12-15T12:00:00Z');

  it('se lee la sesión que se firmó y no es un token de link', () => {
    const s = crearSesion(42, enlaceVence, 30, ahora);
    expect(esSesion(s.sesion)).toBe(true);
    expect(s.minutos).toBe(30);
    expect(s.expiraEn.toISOString()).toBe('2026-12-08T12:30:00.000Z');
    const l = leerSesion(s.sesion, new Date('2026-12-08T12:10:00Z'));
    expect(l).toEqual({ ok: true, enlaceId: 42, expiraEn: s.expiraEn });
  });

  it('vencida, alterada o con otro formato no sirve', () => {
    const s = crearSesion(42, enlaceVence, 30, ahora);
    expect(leerSesion(s.sesion, new Date('2026-12-08T12:31:00Z'))).toEqual({
      ok: false,
      motivo: 'vencida',
    });
    const otroId = s.sesion.replace(/^s1\.42\./, 's1.43.');
    expect(leerSesion(otroId, ahora)).toEqual({ ok: false, motivo: 'firma' });
    expect(leerSesion('s1.42.abc', ahora)).toEqual({
      ok: false,
      motivo: 'formato',
    });
  });

  it('nunca dura más que el link', () => {
    const s = crearSesion(1, new Date('2026-12-08T12:05:00Z'), 30, ahora);
    expect(s.minutos).toBe(5);
    expect(s.expiraEn.toISOString()).toBe('2026-12-08T12:05:00.000Z');
  });
});

describe('página pública con sesión', () => {
  it('cambia el link por una sesión y la sesión sirve para ver y cargar', async () => {
    const id = await crear('P-1');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    const s = await request(app)
      .post('/api/expedientes/publico/sesion')
      .send({ token });
    expect(s.status).toBe(200);
    expect(esSesion(s.body.data.sesion)).toBe(true);
    expect(s.body.data.minutos).toBe(30);

    const sesion = encodeURIComponent(s.body.data.sesion);
    const v = await request(app).get(`/api/expedientes/publico/${sesion}`);
    expect(v.status).toBe(200);
    expect(v.body.data.sesionExpiraEn).toBeTruthy();
    expect(v.body.data.pendientes).toContain('cedula');

    const up = await request(app)
      .post(`/api/expedientes/publico/${sesion}/upload`)
      .field('tipo', 'cedula')
      .attach('file', JPG, 'c.jpg');
    expect(up.status).toBe(201);
    expect(req(id, 'cedula').estado).toBe('recibido');
  });

  it('el token del link sigue sirviendo (portal anterior) y sin sesionExpiraEn', async () => {
    const id = await crear('P-2');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    const v = await request(app).get(`/api/expedientes/publico/${token}`);
    expect(v.status).toBe(200);
    expect(v.body.data.sesionExpiraEn).toBeNull();
  });

  it('sesión vencida o alterada → 401 sesion_vencida', async () => {
    const id = await crear('P-3');
    await svc.crearEnlace('V11222333', [id]);
    const enlace = db.mktExpedienteEnlace._rows()[0];
    const vieja = crearSesion(
      enlace.id,
      enlace.expiraEn,
      30,
      new Date(Date.now() - 2 * 60 * 60_000),
    );
    const r = await request(app).get(
      `/api/expedientes/publico/${encodeURIComponent(vieja.sesion)}`,
    );
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('sesion_vencida');
    expect(r.body.message).toMatch(/Por seguridad/);

    const falsa = `s1.${enlace.id}.${Date.now() + 60_000}.${'A'.repeat(43)}`;
    const f = await request(app).get(
      `/api/expedientes/publico/${encodeURIComponent(falsa)}`,
    );
    expect(f.status).toBe(401);
    expect(f.body.code).toBe('sesion_vencida');
  });

  it('el link consumido corta también la sesión abierta (410 enlace_usado)', async () => {
    const id = await crear('P-4');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    const s = await request(app)
      .post('/api/expedientes/publico/sesion')
      .send({ token });
    const sesion = encodeURIComponent(s.body.data.sesion);
    db.mktExpedienteEnlace._rows()[0].usadoEn = new Date();
    const r = await request(app).get(`/api/expedientes/publico/${sesion}`);
    expect(r.status).toBe(410);
    expect(r.body.code).toBe('enlace_usado');
    const otra = await request(app)
      .post('/api/expedientes/publico/sesion')
      .send({ token });
    expect(otra.status).toBe(410);
    expect(otra.body.code).toBe('enlace_usado');
  });

  it('link inválido o vencido al pedir la sesión', async () => {
    const mal = await request(app)
      .post('/api/expedientes/publico/sesion')
      .send({ token: '11222333' });
    expect(mal.status).toBe(404);
    expect(mal.body.code).toBe('enlace_invalido');

    const id = await crear('P-5');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    db.mktExpedienteEnlace._rows()[0].expiraEn = new Date(Date.now() - 1000);
    const r = await request(app)
      .post('/api/expedientes/publico/sesion')
      .send({ token });
    expect(r.status).toBe(410);
    expect(r.body.code).toBe('enlace_vencido');
  });
});

describe('carga pública rápida', () => {
  it('pide al OCR solo guardar; si la IA termina dentro de la espera, responde el resultado', async () => {
    await iaAutomatica();
    const id = await crear('P-6');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    const up = await request(app)
      .post(`/api/expedientes/publico/${token}/upload`)
      .field('tipo', 'cedula')
      .attach('file', JPG, 'c.jpg');
    expect(up.status).toBe(201);
    expect(soloGuardarRecibido).toEqual(['1']);
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/analizar')),
    ).toBe(true);
    expect(up.body.data.estado).toBe('validado');
    expect(up.body.data.enRevision).toBe(false);
    expect(req(id, 'cedula').estado).toBe('validado');
  });

  it('si la IA tarda más que la espera: «recibido, en revisión» y la lectura sigue aparte', async () => {
    await iaAutomatica();
    process.env.EXPEDIENTES_CARGA_ESPERA_IA_S = '0';
    const id = await crear('P-7');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    const up = await request(app)
      .post(`/api/expedientes/publico/${token}/upload`)
      .field('tipo', 'cedula')
      .attach('file', JPG, 'c.jpg');
    expect(up.status).toBe(201);
    expect(up.body.data).toMatchObject({
      estado: 'recibido',
      enRevision: true,
      diagnostico: null,
    });
    await svc.esperarAnalisisPendientes();
    expect(req(id, 'cedula').estado).toBe('validado');
    // El aviso al cliente sale al terminar la lectura (una sola notificación por la carga).
    const avisos = db.mktExpedienteNotificacion
      ._rows()
      .filter((n: any) => n.expedienteId === id);
    expect(avisos).toHaveLength(1);
  });

  it('OCR anterior que ignora soloGuardar: se usa su lectura como siempre', async () => {
    await iaAutomatica();
    ocrViejo = true;
    const id = await crear('P-8');
    const { token } = await svc.crearEnlace('V11222333', [id]);
    const up = await request(app)
      .post(`/api/expedientes/publico/${token}/upload`)
      .field('tipo', 'cedula')
      .attach('file', JPG, 'c.jpg');
    expect(up.body.data.estado).toBe('validado');
    expect(up.body.data.enRevision).toBe(false);
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/analizar')),
    ).toBe(false);
  });

  it('la carga del monitor interno no cambia: espera la lectura en la misma llamada', async () => {
    await iaAutomatica();
    const id = await crear('P-9');
    const r = await request(app)
      .post(`/api/expedientes/${id}/upload`)
      .set({ Authorization: 'Bearer x' })
      .field('tipo', 'cedula')
      .attach('file', JPG, 'c.jpg');
    expect(r.status).toBe(201);
    expect(soloGuardarRecibido).toEqual([null]);
    expect(req(id, 'cedula').estado).toBe('validado');
  });
});
