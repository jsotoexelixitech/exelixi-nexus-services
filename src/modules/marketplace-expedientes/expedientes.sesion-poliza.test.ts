// Sesión del acceso sin código: credencial solo en cabecera, vencimiento por inactividad y tope,
// vista mínima, subidas acotadas y cierre.
/* eslint-disable @typescript-eslint/no-explicit-any */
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
  authenticate: (_req: any, res: any) =>
    res.status(401).json({ success: false }),
}));
vi.mock('../portal/portal-admin.middleware', () => ({
  requirePortalAdmin: (_req: any, res: any) =>
    res.status(403).json({ success: false }),
}));

import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import router from './expedientes.routes';
import { expedientesService as svc } from './expedientes.service';
import { enmascararUrl } from '../../utils/mask-url';

const db = prisma as any;
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/expedientes', router);

const BASE = '/api/expedientes/publico';
const HDR = 'X-Expediente-Sesion';
const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(200, 1),
]);
let docActual = '';
const lectura = () => ({
  extraido: {
    documento: `V-${docActual}`,
    nombre: 'LUIS ALBERTO',
    apellido: 'PEREZ GOMEZ',
  },
  confianza: 1,
  proveedor: 'test',
});

let ipSeq = 1;
const nuevaIp = () => `10.2.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
let polSeq = 7000;
let docSeq = 11000000;

/** Expediente de personas listo para el acceso; devuelve sus datos de acceso. */
async function crear() {
  const poliza = `SES-${polSeq++}-A`;
  const documento = String(docSeq++);
  docActual = documento;
  const r = await svc.registrarDesdeEmision(
    {
      id: polSeq,
      empresaId: 7,
      polizaNumero: poliza,
      jsonData: { producto: 'personas' },
    },
    {
      expediente: {
        centidad: 'C',
        ccanalalt: '900',
        producto: 'personas',
        asegurado: {
          tipoDoc: 'V',
          documento,
          nombre: 'Luis Alberto',
          apellido: 'Pérez Gómez',
          email: 'luis@test.com',
        },
        snapshot: {},
      },
    },
  );
  return { id: r!.id, poliza, documento };
}

async function abrir(c: { poliza: string; documento: string }) {
  const r = await request(app)
    .post(`${BASE}/acceso-poliza`)
    .set('X-Forwarded-For', nuevaIp())
    .send({ tipoDoc: 'V', numeroDoc: c.documento, poliza: c.poliza });
  expect(r.status).toBe(200);
  return r.body.data.sesion as string;
}

const vista = (sesion?: string) => {
  const r = request(app).get(`${BASE}/sesion/vista`);
  return sesion ? r.set(HDR, sesion) : r;
};
const subir = (sesion: string, tipo: string, buf: Buffer, nombre: string) =>
  request(app)
    .post(`${BASE}/sesion/upload`)
    .set(HDR, sesion)
    .set('X-Forwarded-For', nuevaIp())
    .field('tipo', tipo)
    .attach('file', buf, nombre);

const enlaces = () => db.mktExpedienteEnlace._rows();

beforeEach(() => {
  db.$reset();
  process.env.EXPEDIENTES_ENABLED = 'true';
  process.env.EXPEDIENTES_ACCESO_POLIZA = 'true';
  process.env.EXPEDIENTES_PUBLIC_URL = 'https://portal.test/portal-lm';
  process.env.OCR_INTERNAL_URL = 'http://ocr.local';
  process.env.EXPEDIENTE_INTERNAL_KEY = 'clave-interna';
  delete process.env.EXPEDIENTES_SESION_INACTIVIDAD_MIN;
  vi.mocked(logger.info).mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      const body = u.includes('/api/internal/expedientes/')
        ? { ok: true, ref: 'exp/x/cedula.jpg', hash: 'h1', ocr: lectura() }
        : { status: true, data: { sent: true } };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});
afterEach(async () => {
  await svc.esperarAnalisisPendientes();
  vi.unstubAllGlobals();
  delete process.env.EXPEDIENTES_ACCESO_POLIZA;
});

describe('credencial: solo en la cabecera', () => {
  it('sin cabecera, con basura o con el token en la URL: 401 sesion_vencida', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    for (const r of [
      await vista(),
      await vista('x'.repeat(43)),
      await request(app).get(`${BASE}/sesion/vista?t=${sesion}`),
      await request(app).get(`${BASE}/${sesion}`),
      await request(app)
        .post(`${BASE}/${sesion}/upload`)
        .field('tipo', 'cedula')
        .attach('file', JPG, 'c.jpg'),
      await request(app).post(`${BASE}/sesion`).send({ token: sesion }),
    ]) {
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('sesion_vencida');
    }
  });

  it('las respuestas públicas llevan no-store y no-referrer', async () => {
    const c = await crear();
    const r = await vista(await abrir(c));
    expect(r.headers['cache-control']).toMatch(/no-store/);
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['x-robots-tag']).toMatch(/noindex/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('vista mínima', () => {
  it('solo primer nombre, póliza enmascarada y tipo/etiqueta/estado de la póliza que coincidió', async () => {
    const c = await crear();
    await crear(); // otra póliza de otro asegurado: no debe aparecer
    const r = await vista(await abrir(c));
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.primerNombre).toBe('Luis');
    expect(d.polizaMascara).toMatch(/^•••• [A-Z0-9]{4}$/);
    expect(d.polizaMascara).toBe(
      `•••• ${c.poliza.replace(/-/g, '').slice(-4)}`,
    );
    expect(d.requisitos.length).toBeGreaterThan(0);
    for (const q of d.requisitos) {
      expect(['tipo', 'label', 'estado', 'motivo'].sort()).toEqual(
        expect.arrayContaining(Object.keys(q).sort()),
      );
      expect(['pendiente', 'observado', 'recibido']).toContain(q.estado);
    }
    const txt = JSON.stringify(r.body);
    expect(txt).not.toMatch(
      /Pérez|Gómez|Alberto|luis@|SES-|polizas|pendientes/,
    );
    expect(txt).not.toContain(c.documento);
  });

  it('el motivo manual de un operador llega genérico', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    const fila = db.mktExpedienteRequisito
      ._rows()
      .find((x: any) => x.expedienteId === c.id && x.tipo === 'cedula');
    Object.assign(fila, {
      estado: 'observado',
      decision: 'manual',
      motivo: 'Llamar a Pedro al 0414-0000000, cédula borrosa',
    });
    const r = await vista(sesion);
    const ced = r.body.data.requisitos.find((q: any) => q.tipo === 'cedula');
    expect(ced.estado).toBe('observado');
    expect(ced.motivo).toBe('El documento requiere ser enviado nuevamente.');
    expect(JSON.stringify(r.body)).not.toMatch(/Pedro|0414/);
  });
});

describe('vencimiento por inactividad y por tope', () => {
  const ajustar = async (sesion: string, cambios: Record<string, Date>) => {
    const f = enlaces().find(
      (x: any) => x.proposito === 'carga_documental_poliza',
    );
    Object.assign(f, cambios);
    return sesion;
  };
  const hace = (min: number) => new Date(Date.now() - min * 60_000);

  it('a los 9 min sin actividad vale y renueva; a los 11 min da 401 y queda cerrada', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    await ajustar(sesion, { ultimoAccesoEn: hace(9) });
    expect((await vista(sesion)).status).toBe(200);
    const f = enlaces()[0];
    expect(Date.now() - f.ultimoAccesoEn.getTime()).toBeLessThan(5_000);

    await ajustar(sesion, { ultimoAccesoEn: hace(11) });
    const venc = await vista(sesion);
    expect(venc.status).toBe(401);
    expect(venc.body.code).toBe('sesion_vencida');
    expect(enlaces()[0].revocadoEn).toBeInstanceOf(Date);
    // Con actividad nueva ya no revive: hay que volver a ingresar.
    await ajustar(sesion, { ultimoAccesoEn: new Date() });
    expect((await vista(sesion)).status).toBe(401);
    const ev = db.mktExpedienteEvento
      ._rows()
      .filter((x: any) => x.tipo === 'sesion_vencida');
    expect(ev).toHaveLength(1);
  });

  it('con actividad continua corta igual al llegar al tope', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    await ajustar(sesion, {
      expiraEn: new Date(Date.now() - 1000),
      ultimoAccesoEn: new Date(),
    });
    expect((await vista(sesion)).status).toBe(401);
  });

  it('revocada o ya usada: 401', async () => {
    const a = await abrir(await crear());
    enlaces()[0].revocadoEn = new Date();
    expect((await vista(a)).status).toBe(401);
    const b = await abrir(await crear());
    enlaces()[1].usadoEn = new Date();
    expect((await vista(b)).status).toBe(401);
  });

  it('la inactividad es configurable (5-15)', async () => {
    process.env.EXPEDIENTES_SESION_INACTIVIDAD_MIN = '5';
    const sesion = await abrir(await crear());
    await ajustar(sesion, { ultimoAccesoEn: hace(6) });
    expect((await vista(sesion)).status).toBe(401);
    delete process.env.EXPEDIENTES_SESION_INACTIVIDAD_MIN;
  });
});

describe('subidas con la sesión', () => {
  it('sube un documento, responde mínimo y renueva; el tipo ya recibido da 409', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    const antes = (await vista(sesion)).body.data.requisitos.filter(
      (q: any) => q.estado === 'pendiente',
    ).length;
    const up = await subir(sesion, 'cedula', JPG, 'c.jpg');
    expect(up.status).toBe(200);
    expect(up.body.data).toEqual({
      ok: true,
      tipo: 'cedula',
      estado: 'recibido',
      quedan: antes - 1,
    });
    const fila = db.mktExpedienteRequisito
      ._rows()
      .find((x: any) => x.expedienteId === c.id && x.tipo === 'cedula');
    expect(fila.estado).not.toBe('faltante');
    const ev = db.mktExpedienteEvento
      ._rows()
      .find((x: any) => x.tipo === 'sesion_carga');
    expect(ev.detalle.tipo).toBe('cedula');
    expect(JSON.stringify(ev.detalle)).not.toContain(sesion);
  });

  it('un tipo que no aplica a la póliza da 409 tipo_no_pendiente', async () => {
    const sesion = await abrir(await crear());
    const otra = await subir(sesion, 'certificado', JPG, 'c.jpg');
    expect(otra.status).toBe(409);
    expect(otra.body.code).toBe('tipo_no_pendiente');
  });

  it('un .pdf con bytes de texto da 415 archivo_no_valido', async () => {
    const sesion = await abrir(await crear());
    const r = await subir(
      sesion,
      'cedula',
      Buffer.from('esto no es un pdf, es texto plano'),
      'falso.pdf',
    );
    expect(r.status).toBe(415);
    expect(r.body.code).toBe('archivo_no_valido');
  });

  it('más de 10 MB da 413', async () => {
    const sesion = await abrir(await crear());
    const grande = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(10 * 1024 * 1024 + 512 * 1024, 1),
    ]);
    const r = await subir(sesion, 'cedula', grande, 'g.jpg');
    expect(r.status).toBe(413);
    expect(r.body.code).toBe('archivo_no_valido');
  });

  it('sin sesión vigente no se lee el archivo: 401', async () => {
    const r = await subir('y'.repeat(43), 'cedula', JPG, 'c.jpg');
    expect(r.status).toBe(401);
  });

  it('la carga número 11 de una sesión da 429', async () => {
    const sesion = await abrir(await crear());
    let ultimo = 0;
    for (let i = 0; i < 11; i++) {
      // Tipo inexistente: responde 4xx pero cuenta contra el tope de la sesión.
      const r = await subir(sesion, 'tipo_que_no_existe', JPG, 'c.jpg');
      ultimo = r.status;
    }
    expect(ultimo).toBe(429);
  });
});

describe('cierre y fin natural', () => {
  it('cerrar da 204, revoca y después la sesión da 401; es idempotente', async () => {
    const sesion = await abrir(await crear());
    const r = await request(app).post(`${BASE}/sesion/cerrar`).set(HDR, sesion);
    expect(r.status).toBe(204);
    expect(enlaces()[0].revocadoEn).toBeInstanceOf(Date);
    expect((await vista(sesion)).status).toBe(401);
    const otra = await request(app)
      .post(`${BASE}/sesion/cerrar`)
      .set(HDR, sesion);
    expect(otra.status).toBe(204);
    const sin = await request(app).post(`${BASE}/sesion/cerrar`);
    expect(sin.status).toBe(204);
    expect(
      db.mktExpedienteEvento
        ._rows()
        .filter((x: any) => x.tipo === 'sesion_cerrada'),
    ).toHaveLength(1);
  });

  it('al no quedar pendientes la sesión se marca usada', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    const tipos = (await vista(sesion)).body.data.requisitos
      .filter((q: any) => q.estado === 'pendiente')
      .map((q: any) => q.tipo);
    let ultima: any;
    for (const t of tipos) ultima = await subir(sesion, t, JPG, `${t}.jpg`);
    expect(ultima.body.data.quedan).toBe(0);
    expect(enlaces()[0].usadoEn).toBeInstanceOf(Date);
    expect((await vista(sesion)).status).toBe(401);
  });
});

describe('logs sin credenciales', () => {
  it('enmascara el token de la ruta y ?t=', () => {
    const t = 'A'.repeat(43);
    expect(enmascararUrl(`/api/expedientes/publico/${t}`)).toBe(
      '/api/expedientes/publico/:token',
    );
    expect(enmascararUrl(`/api/expedientes/publico/${t}/upload`)).toBe(
      '/api/expedientes/publico/:token/upload',
    );
    expect(enmascararUrl(`/expediente?t=${t}&x=1`)).toBe(
      '/expediente?t=***&x=1',
    );
    expect(enmascararUrl('/api/expedientes/publico/sesion/vista')).toBe(
      '/api/expedientes/publico/sesion/vista',
    );
  });

  it('enmascara la sesión s1.<id>.<ms>.<firma> del flujo con código (lleva puntos)', () => {
    const s1 = `s1.123.1765000000000.${'B'.repeat(43)}`;
    expect(enmascararUrl(`/api/expedientes/publico/${s1}`)).toBe(
      '/api/expedientes/publico/:token',
    );
    expect(enmascararUrl(`/api/expedientes/publico/${s1}/upload`)).toBe(
      '/api/expedientes/publico/:token/upload',
    );
  });

  it('la vista respeta los requisitos propios del expediente (snapshot), igual que la subida', async () => {
    const c = await crear();
    await db.mktExpediente.update({
      where: { id: c.id },
      data: { snapshot: { integracion: { requisitos: ['cedula', 'certificado_medico'] } } },
    });
    const r = await vista(await abrir(c));
    expect(r.status).toBe(200);
    expect(r.body.data.requisitos.map((q: any) => q.tipo)).toEqual(['cedula', 'certificado_medico']);
  });

  it('el servidor no escribe la sesión ni la cédula en el logger', async () => {
    const c = await crear();
    const sesion = await abrir(c);
    await vista(sesion);
    const todo = JSON.stringify([
      ...vi.mocked(logger.info).mock.calls,
      ...vi.mocked(logger.warn).mock.calls,
      ...vi.mocked(logger.error).mock.calls,
    ]);
    expect(todo).not.toContain(sesion);
    expect(todo).not.toContain(c.documento);
    expect(todo).not.toContain(c.poliza);
  });
});
