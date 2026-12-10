/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../config/prisma', async () => {
  const { createFakePrisma } = await import('./test-utils/fake-prisma');
  return { default: createFakePrisma() };
});
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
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
import { createHash } from 'crypto';
import {
  MENSAJE_DATOS_NO_COINCIDEN,
  maskPolizaSesion,
  PROPOSITO_POLIZA,
} from './expedientes.acceso-poliza';

const db = prisma as any;
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/expedientes', router);

let ipSeq = 1;
const nuevaIp = () => `10.1.0.${ipSeq++}`;
const URL = '/api/expedientes/publico/acceso-poliza';
const pedir = (body: Record<string, unknown>, ip = nuevaIp()) =>
  request(app).post(URL).set('X-Forwarded-For', ip).send(body);

async function expediente(data: Record<string, unknown>) {
  return db.mktExpediente.create({
    data: {
      empresaId: 7,
      cnpoliza: `P-${Math.random().toString(36).slice(2, 8)}`,
      producto: 'rcv',
      area: 'canal',
      aseguradoNombre: 'María Pérez',
      aseguradoEmail: 'maria@test.com',
      emitidaEn: new Date(),
      ...data,
    },
  });
}

beforeEach(() => {
  db.$reset();
  process.env.EXPEDIENTES_ENABLED = 'true';
  process.env.EXPEDIENTES_ACCESO_POLIZA = 'true';
  vi.mocked(logger.info).mockClear();
});
afterEach(() => {
  delete process.env.EXPEDIENTES_ACCESO_POLIZA;
  delete process.env.EXPEDIENTES_ENTORNO;
  delete process.env.EXPEDIENTES_OTP_SECRET;
});

describe('acceso sin código: cédula/RIF + póliza o placa (sesión)', () => {
  it('coincide por póliza: sesión opaca solo de ESA póliza, solo hash en la BD, respuesta mínima', async () => {
    const e1 = await expediente({
      aseguradoKey: 'V30001111',
      aseguradoTipoDoc: 'V',
      aseguradoDocumento: '30001111',
      cnpoliza: '18-1-0000123956',
    });
    await expediente({
      aseguradoKey: 'V30001111',
      cnpoliza: '18-1-0000999111',
    });
    const r = await pedir({
      tipoDoc: 'v',
      numeroDoc: '30.001.111',
      poliza: '18-1-0000123956',
    });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual([
      'expiraEn',
      'inactividadMin',
      'sesion',
    ]);
    expect(r.body.data.sesion).toHaveLength(43);
    expect(r.body.data.inactividadMin).toBe(10);
    // Sin lista de pólizas, pendientes, nombre, correo ni cédula.
    expect(JSON.stringify(r.body)).not.toMatch(
      /María|maria@|30001111|123956|polizas|pendientes/,
    );

    const enlace = (await db.mktExpedienteEnlace.findMany({}))[0];
    expect(enlace.proposito).toBe(PROPOSITO_POLIZA);
    expect(enlace.expedienteIds).toEqual([e1.id]);
    // En la BD solo queda el hash del token.
    expect(enlace.tokenHash).toBe(
      createHash('sha256').update(r.body.data.sesion).digest('hex'),
    );
    expect(enlace.tokenHash).not.toBe(r.body.data.sesion);
    expect(enlace.ultimoAccesoEn).toBeInstanceOf(Date);
    const min = (enlace.expiraEn.getTime() - Date.now()) / 60_000;
    expect(min).toBeGreaterThan(28);
    expect(min).toBeLessThanOrEqual(30);

    const ev = (await db.mktExpedienteEvento.findMany({})).find(
      (x: any) => x.tipo === 'acceso_poliza_validado',
    );
    expect(ev.actor).toBe('asegurado_sin_codigo');
    expect(ev.detalle.origen).toBe('sin_codigo');
    expect(ev.detalle.ipHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(ev.detalle)).not.toMatch(/30001111|123956|10\.1\./);
  });

  it('coincide por póliza con formato distinto (sin guiones, minúsculas, ceros)', async () => {
    await expediente({
      aseguradoKey: 'J300022229',
      cnpoliza: '18-1-0000123956',
    });
    const r = await pedir({
      tipoDoc: 'J',
      numeroDoc: '0300022229',
      poliza: '181 0000123956',
    });
    expect(r.status).toBe(200);
  });

  it('coincide por placa en RCV', async () => {
    await expediente({
      aseguradoKey: 'V30003333',
      cnpoliza: '18-1-0000555',
      snapshot: { vehiculo: { placa: 'AB123CD' } },
    });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30003333',
      placa: 'ab-123 cd',
    });
    expect(r.status).toBe(200);
    const ev = (await db.mktExpedienteEvento.findMany({})).find(
      (x: any) => x.tipo === 'acceso_poliza_validado',
    );
    expect(ev.detalle.via).toBe('placa');
  });

  it('la placa no sirve en productos que no son RCV', async () => {
    await expediente({
      producto: 'personas',
      aseguradoKey: 'V30004444',
      snapshot: { vehiculo: { placa: 'AB123CD' } },
    });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30004444',
      placa: 'AB123CD',
    });
    expect(r.status).toBe(422);
  });

  it('mismo 422 y mismo cuerpo: cédula inexistente, póliza ajena, placa ajena y sin pendientes', async () => {
    await expediente({
      aseguradoKey: 'V30005555',
      cnpoliza: 'POL-AAA-111',
      snapshot: { vehiculo: { placa: 'ZZ111AA' } },
    });
    await expediente({
      aseguradoKey: 'V30007777',
      cnpoliza: 'POL-OK-777',
      estadoDocumental: 'completo',
    });
    const casos = [
      { tipoDoc: 'V', numeroDoc: '30005555', poliza: 'POL-ZZZ-901' }, // póliza ajena
      { tipoDoc: 'V', numeroDoc: '90000005', poliza: 'POL-AAA-111' }, // cédula ajena
      { tipoDoc: 'V', numeroDoc: '50000005', poliza: 'NADA-902' }, // inexistente
      { tipoDoc: 'V', numeroDoc: '30005555', placa: 'XX999YY' }, // placa ajena
      { tipoDoc: 'V', numeroDoc: '30007777', poliza: 'POL-OK-777' }, // sin pendientes
    ];
    const respuestas = [];
    for (const c of casos) respuestas.push(await pedir(c));
    for (const r of respuestas) {
      expect(r.status).toBe(422);
      expect(r.body).toEqual(respuestas[0].body);
    }
    expect(respuestas[0].body.message).toBe(MENSAJE_DATOS_NO_COINCIDEN);
    expect(respuestas[0].body.code).toBe('datos_no_coinciden');
    expect(await db.mktExpedienteEnlace.findMany({})).toHaveLength(0);
  });

  it('los fallos quedan como evento solo con hash (sin cédula ni póliza)', async () => {
    await pedir({ tipoDoc: 'V', numeroDoc: '30050505', poliza: 'POL-LOG-903' });
    const ev = (await db.mktExpedienteEvento.findMany({})).find(
      (x: any) => x.tipo === 'acceso_poliza_fallido',
    );
    expect(ev).toBeTruthy();
    expect(ev.expedienteId).toBeNull();
    expect(ev.detalle.docHash).toMatch(/^[0-9a-f]{16}$/);
    expect(ev.detalle.objetivoHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(ev)).not.toMatch(/30050505|POL-LOG/);
  });

  it('sin póliza ni placa, o con las dos: mismo error genérico', async () => {
    const a = await pedir({ tipoDoc: 'V', numeroDoc: '30006666' });
    const b = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30006667',
      poliza: 'POL-DOS-904',
      placa: 'AB123CD',
    });
    for (const r of [a, b]) {
      expect(r.status).toBe(422);
      expect(r.body.message).toBe(MENSAJE_DATOS_NO_COINCIDEN);
    }
  });

  it('la cédula del tomador (snapshot) también vale', async () => {
    await expediente({
      aseguradoKey: 'V10000008',
      cnpoliza: 'POL-TOM-1',
      snapshot: { tomador: { identificacion: 'J-300088880' } },
    });
    const r = await pedir({
      tipoDoc: 'J',
      numeroDoc: '300088880',
      poliza: 'POL-TOM-1',
    });
    expect(r.status).toBe(200);
  });

  it('flag apagado: 404 y estado deshabilitado', async () => {
    delete process.env.EXPEDIENTES_ACCESO_POLIZA;
    await expediente({ aseguradoKey: 'V30009999', cnpoliza: 'POL-OFF-1' });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30009999',
      poliza: 'POL-OFF-1',
    });
    expect(r.status).toBe(404);
    const est = await request(app).get(`${URL}/estado`);
    expect(est.body.data.habilitado).toBe(false);
    process.env.EXPEDIENTES_ACCESO_POLIZA = 'true';
    const est2 = await request(app).get(`${URL}/estado`);
    expect(est2.body.data.habilitado).toBe(true);
  });

  it('429 al sexto fallo por documento aunque cambie la IP', async () => {
    await expediente({ aseguradoKey: 'V30011110', cnpoliza: 'POL-DOC-1' });
    for (let i = 0; i < 5; i++) {
      const r = await pedir({
        tipoDoc: 'V',
        numeroDoc: '30011110',
        poliza: `MAL-DOC-${i}-XYZ`,
      });
      expect(r.status).toBe(422);
    }
    const bloqueado = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30011110',
      poliza: 'POL-DOC-1',
    });
    expect(bloqueado.status).toBe(429);
    expect(bloqueado.body.code).toBe('demasiados_intentos');
  });

  it('429 al sexto fallo por póliza/placa variando la cédula y la IP', async () => {
    await expediente({ aseguradoKey: 'V30012220', cnpoliza: 'POL-OBJ-1' });
    for (let i = 0; i < 5; i++) {
      const r = await pedir({
        tipoDoc: 'V',
        numeroDoc: String(40000000 + i),
        poliza: 'POL-OBJ-1',
      });
      expect(r.status).toBe(422);
    }
    // Aunque ahora venga la cédula correcta desde otra IP, la póliza está bloqueada.
    const r6 = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30012220',
      poliza: 'pol-obj-1',
    });
    expect(r6.status).toBe(429);
    expect(r6.body.code).toBe('demasiados_intentos');
    const bloqueo = (await db.mktExpedienteEvento.findMany({})).find(
      (x: any) => x.tipo === 'acceso_poliza_bloqueado',
    );
    expect(bloqueo).toBeTruthy();
  });

  it('429 por placa aunque se envíe un campo poliza vacío (no salta el límite)', async () => {
    await expediente({
      aseguradoKey: 'V30013330',
      snapshot: { vehiculo: { placa: 'ZQ777XW' } },
    });
    for (let i = 0; i < 5; i++) {
      const r = await pedir({
        tipoDoc: 'V',
        numeroDoc: String(41000000 + i),
        poliza: i % 2 ? ' ' : [],
        placa: 'ZQ777XW',
      });
      expect(r.status).toBe(422);
    }
    const r6 = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30013330',
      poliza: ' ',
      placa: 'zq-777-xw',
    });
    expect(r6.status).toBe(429);
  });

  it('429 por documento aunque se envíe un campo documento de más o ceros a la izquierda', async () => {
    await expediente({ aseguradoKey: 'V30014440', cnpoliza: 'POL-DOC-2' });
    const variantes = ['30014440', '030014440', '0030014440', '30.014.440', '0030014440'];
    for (let i = 0; i < 5; i++) {
      const r = await pedir({
        tipoDoc: 'V',
        numeroDoc: variantes[i],
        documento: String(900000 + i),
        poliza: `MAL-ZERO-${i}-XYZ`,
      });
      expect(r.status).toBe(422);
    }
    const r6 = await pedir({
      tipoDoc: 'V',
      numeroDoc: '00030014440',
      documento: '777777',
      poliza: 'POL-DOC-2',
    });
    expect(r6.status).toBe(429);
  });

  it('429 por IP', async () => {
    const ip = '10.9.9.9';
    let ultimo = 0;
    for (let i = 0; i < 21; i++) {
      const r = await pedir(
        {
          tipoDoc: 'V',
          numeroDoc: String(20000000 + i),
          poliza: `IP-${i}-NADA`,
        },
        ip,
      );
      ultimo = r.status;
    }
    expect(ultimo).toBe(429);
  });

  it('una sola sesión viva por póliza: la anterior se revoca', async () => {
    await expediente({ aseguradoKey: 'V30013330', cnpoliza: 'POL-REV-1' });
    const datos = { tipoDoc: 'V', numeroDoc: '30013330', poliza: 'POL-REV-1' };
    const a = await pedir(datos);
    const b = await pedir(datos);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.data.sesion).not.toBe(b.body.data.sesion);
    const filas = await db.mktExpedienteEnlace.findMany({});
    expect(filas).toHaveLength(2);
    expect(filas.filter((f: any) => f.revocadoEn).length).toBe(1);
    const vieja = await request(app)
      .get('/api/expedientes/publico/sesion/vista')
      .set('X-Expediente-Sesion', a.body.data.sesion);
    expect(vieja.status).toBe(401);
    const nueva = await request(app)
      .get('/api/expedientes/publico/sesion/vista')
      .set('X-Expediente-Sesion', b.body.data.sesion);
    expect(nueva.status).toBe(200);
  });

  it('en producción sin EXPEDIENTES_OTP_SECRET responde 503 y no abre sesión', async () => {
    process.env.EXPEDIENTES_ENTORNO = 'produccion';
    await expediente({ aseguradoKey: 'V30015550', cnpoliza: 'POL-SEC-1' });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30015550',
      poliza: 'POL-SEC-1',
    });
    expect(r.status).toBe(503);
    expect(await db.mktExpedienteEnlace.findMany({})).toHaveLength(0);
    process.env.EXPEDIENTES_OTP_SECRET = 'secreto-de-prueba-largo';
    const ok = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30015550',
      poliza: 'POL-SEC-1',
    });
    expect(ok.status).toBe(200);
  });

  it('máscara de póliza: solo los últimos 4', () => {
    expect(maskPolizaSesion('18-1-0000123956')).toBe('•••• 3956');
    expect(maskPolizaSesion('ab')).toBe('•••• AB');
  });
});
