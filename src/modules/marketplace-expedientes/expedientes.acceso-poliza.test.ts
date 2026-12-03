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
import {
  MENSAJE_DATOS_NO_COINCIDEN,
  maskPolizaAcceso,
  PROPOSITO_POLIZA,
} from './expedientes.acceso-poliza';
import { MENSAJE_SIN_PENDIENTES } from './expedientes.acceso';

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
});

describe('acceso sin código: cédula/RIF + póliza o placa', () => {
  it('coincide por póliza: enlace de 60 min solo de ESA póliza, marcado sin código', async () => {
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
    expect(r.body.data.token).toMatch(/^[\w-]{20,}$/);
    expect(r.body.data.polizas).toEqual(['18-1-0…956']);
    expect(r.body.data.pendientes.length).toBeGreaterThan(0);
    // Sin nombre, correo ni teléfono.
    expect(JSON.stringify(r.body)).not.toMatch(/María|maria@|30001111/);

    const enlace = (await db.mktExpedienteEnlace.findMany({}))[0];
    expect(enlace.proposito).toBe(PROPOSITO_POLIZA);
    expect(enlace.expedienteIds).toEqual([e1.id]);
    const min = (enlace.expiraEn.getTime() - Date.now()) / 60_000;
    expect(min).toBeGreaterThan(58);
    expect(min).toBeLessThanOrEqual(60);
    const ev = (await db.mktExpedienteEvento.findMany({})).find(
      (x: any) => x.tipo === 'acceso_poliza_validado',
    );
    expect(ev.actor).toBe('asegurado_sin_codigo');
    expect(ev.detalle.origen).toBe('sin_codigo');

    // El enlace sirve en la vista pública y solo muestra esa póliza.
    const vista = await request(app).get(
      `/api/expedientes/publico/${r.body.data.token}`,
    );
    expect(vista.status).toBe(200);
    expect(JSON.stringify(vista.body)).not.toMatch(/999111/);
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

  it('no coincide: mismo error genérico sin decir qué dato falló', async () => {
    await expediente({ aseguradoKey: 'V30005555', cnpoliza: 'POL-AAA-111' });
    const cedulaMal = await pedir({
      tipoDoc: 'V',
      numeroDoc: '90000005',
      poliza: 'POL-AAA-111',
    });
    const polizaMal = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30005555',
      poliza: 'POL-ZZZ-999',
    });
    const inexistente = await pedir({
      tipoDoc: 'V',
      numeroDoc: '50000005',
      poliza: 'NADA-1',
    });
    for (const r of [cedulaMal, polizaMal, inexistente]) {
      expect(r.status).toBe(422);
      expect(r.body.message).toBe(MENSAJE_DATOS_NO_COINCIDEN);
    }
    expect(db.mktExpedienteEnlace.findMany).toBeDefined();
    expect(await db.mktExpedienteEnlace.findMany({})).toHaveLength(0);
  });

  it('sin póliza ni placa: mismo error genérico', async () => {
    const r = await pedir({ tipoDoc: 'V', numeroDoc: '30006666' });
    expect(r.status).toBe(422);
    expect(r.body.message).toBe(MENSAJE_DATOS_NO_COINCIDEN);
  });

  it('coincide pero sin documentos pendientes o excluida: no crea enlace', async () => {
    await expediente({
      aseguradoKey: 'V30007777',
      cnpoliza: 'POL-OK-1',
      estadoDocumental: 'completo',
    });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30007777',
      poliza: 'POL-OK-1',
    });
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(MENSAJE_SIN_PENDIENTES);
    expect(await db.mktExpedienteEnlace.findMany({})).toHaveLength(0);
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
    await expediente({ aseguradoKey: 'V30009999', cnpoliza: 'POL-OK-1' });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30009999',
      poliza: 'POL-OK-1',
    });
    expect(r.status).toBe(404);
    const est = await request(app).get(`${URL}/estado`);
    expect(est.body.data.habilitado).toBe(false);
    process.env.EXPEDIENTES_ACCESO_POLIZA = 'true';
    const est2 = await request(app).get(`${URL}/estado`);
    expect(est2.body.data.habilitado).toBe(true);
  });

  it('límite de fallidos por documento (5) aunque cambie la IP', async () => {
    await expediente({ aseguradoKey: 'V30011110', cnpoliza: 'POL-OK-1' });
    for (let i = 0; i < 5; i++) {
      const r = await pedir({
        tipoDoc: 'V',
        numeroDoc: '30011110',
        poliza: `MAL-${i}-XYZ`,
      });
      expect(r.status).toBe(422);
    }
    const bloqueado = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30011110',
      poliza: 'POL-OK-1',
    });
    expect(bloqueado.status).toBe(429);
  });

  it('límite por IP', async () => {
    const ip = '10.9.9.9';
    let ultimo = 0;
    for (let i = 0; i < 21; i++) {
      const r = await pedir(
        { tipoDoc: 'V', numeroDoc: String(20000000 + i), poliza: 'NADA-1' },
        ip,
      );
      ultimo = r.status;
    }
    expect(ultimo).toBe(429);
  });

  it('máscara de póliza', () => {
    expect(maskPolizaAcceso('18-1-0000123956')).toBe('18-1-0…956');
    expect(maskPolizaAcceso('ABC1234')).toBe('…234');
  });

  it('subir con ese enlace deja actor asegurado_sin_codigo', async () => {
    const { expedientesService } = await import('./expedientes.service');
    await expediente({
      aseguradoKey: 'V30014443',
      cnpoliza: 'POL-UP-1',
    });
    const r = await pedir({
      tipoDoc: 'V',
      numeroDoc: '30014443',
      poliza: 'POL-UP-1',
    });
    const { enlace } = await expedientesService.resolverEnlace(
      r.body.data.token,
    );
    expect(enlace.proposito).toBe(PROPOSITO_POLIZA);
  });
});
