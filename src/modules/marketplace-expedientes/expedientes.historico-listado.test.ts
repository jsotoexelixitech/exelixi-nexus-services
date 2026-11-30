/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Histórico 2026: listado paginado, filtros, resumen agregado y Excel por streaming
 * (/api/expedientes/historico/polizas). Solo lectura; sin datos personales.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import ExcelJS from 'exceljs';

vi.mock('../../config/prisma', async () => {
  const { createFakePrisma } = await import('./test-utils/fake-prisma');
  return { default: createFakePrisma() };
});
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../middlewares/auth.middleware', () => ({
  authenticate: (req: any, res: any, next: any) => {
    if (!req.headers.authorization)
      return res.status(401).json({ success: false });
    req.user = { id: 1, email: 'op@test', empresaId: 1, roleId: 1 };
    next();
  },
}));
vi.mock('../portal/portal-admin.middleware', () => ({
  requirePortalAdmin: (_req: any, res: any) =>
    res.status(403).json({ success: false }),
}));

import prisma from '../../config/prisma';
import router from './expedientes.routes';
import {
  historicoListadoQuerySchema,
  listarPolizasHistoricas,
  whereHistorico,
} from './expedientes.historico-listado';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/api/expedientes', router);
const AUTH = { Authorization: 'Bearer x' };

let n = 0;
async function sembrar(o: Record<string, any> = {}) {
  n++;
  await db.mktPolizaHistorica.create({
    data: {
      cnpoliza: `5-1-${String(n).padStart(10, '0')}`,
      cramo: 5,
      cprog: 'RCV',
      origen: 'nest_api',
      fingreso: new Date(
        `2026-01-${String((n % 28) + 1).padStart(2, '0')}T10:00:00Z`,
      ),
      mes: '2026-01',
      resultado: 'no_paso_ocr',
      ccanalalt: null,
      cproductor: null,
      ...o,
    },
  });
}

beforeEach(async () => {
  db.$reset();
  n = 0;
  process.env.EXPEDIENTES_ENABLED = 'true';
  await sembrar({
    resultado: 'paso_ocr',
    mes: '2026-01',
    ccanalalt: '7',
    expedienteId: 44,
  });
  await sembrar({ resultado: 'no_paso_ocr', mes: '2026-01', origen: 'nexus' });
  await sembrar({
    resultado: 'paso_ocr',
    mes: '2026-02',
    fingreso: new Date('2026-02-10T10:00:00Z'),
    cramo: 18,
    origen: 'marketplace_sysip',
    cproductor: '321',
  });
  await sembrar({
    resultado: 'error',
    mes: '2026-02',
    fingreso: new Date('2026-02-12T10:00:00Z'),
    cramo: 18,
  });
});

describe('filtros', () => {
  it('valida mes, origen y tamaño de página', () => {
    expect(() =>
      historicoListadoQuerySchema.parse({ mes: '2026-13' }),
    ).toThrow();
    expect(() =>
      historicoListadoQuerySchema.parse({ origen: 'otro' }),
    ).toThrow();
    expect(() =>
      historicoListadoQuerySchema.parse({ pageSize: '500' }),
    ).toThrow();
    const v = historicoListadoQuerySchema.parse({ ramo: '18', page: '2' });
    expect(v).toMatchObject({ ramo: 18, page: 2, pageSize: 25, orden: 'desc' });
  });

  it('arma el where solo con lo que viene', () => {
    expect(whereHistorico({ orden: 'desc' })).toEqual({});
    expect(
      whereHistorico({ orden: 'asc', mes: '2026-02', q: '5-1', canal: '7' }),
    ).toEqual({
      mes: '2026-02',
      cnpoliza: { contains: '5-1' },
      ccanalalt: '7',
    });
  });
});

describe('GET /historico/polizas', () => {
  it('exige sesión', async () => {
    const r = await request(app).get('/api/expedientes/historico/polizas');
    expect(r.status).toBe(401);
  });

  it('lista ordenado por fecha (más reciente primero) con resumen', async () => {
    const r = await request(app)
      .get('/api/expedientes/historico/polizas')
      .set(AUTH);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.total).toBe(4);
    expect(d.items.map((i: any) => i.mes)).toEqual([
      '2026-02',
      '2026-02',
      '2026-01',
      '2026-01',
    ]);
    expect(d.items[0].fechaIngreso > d.items[1].fechaIngreso).toBe(true);
    expect(d.resumen.totales).toMatchObject({
      total: 4,
      pasoOcr: 2,
      noPasoOcr: 1,
      errores: 1,
    });
    expect(d.resumen.totales.pctPasoOcr).toBeCloseTo(2 / 3);
    expect(d.resumen.porMes.map((m: any) => m.mes)).toEqual([
      '2026-01',
      '2026-02',
    ]);
    expect(d.resumen.porOrigen.map((o: any) => o.origen)).toEqual([
      'nexus',
      'nest_api',
      'marketplace_sysip',
    ]);
    expect(d.resumen.porRamo.find((x: any) => x.ramo === 18).total).toBe(2);
    expect(d.resumen.porEmisor.find((e: any) => e.canal === '7').pasoOcr).toBe(
      1,
    );
    const conExp = d.items.find((i: any) => i.expedienteId === 44);
    expect(conExp.canal).toEqual({ codigo: '7', nombre: null });
    expect(JSON.stringify(d)).not.toMatch(/correo|telefono|asegurado/i);
  });

  it('filtra por resultado, ramo, mes, origen y búsqueda; el resumen sigue los filtros', async () => {
    const get = (qs: string) =>
      request(app).get(`/api/expedientes/historico/polizas?${qs}`).set(AUTH);
    let d = (await get('resultado=paso_ocr')).body.data;
    expect(d.total).toBe(2);
    expect(d.resumen.totales.total).toBe(2);
    d = (await get('ramo=18&mes=2026-02')).body.data;
    expect(d.total).toBe(2);
    d = (await get('q=0000000001')).body.data;
    expect(d.total).toBe(1);
    d = (await get('origen=nexus')).body.data;
    expect(d.items).toHaveLength(1);
    d = (await get('productor=321')).body.data;
    expect(d.total).toBe(1);
  });

  it('pagina en base de datos y respeta el orden ascendente', async () => {
    const d = await listarPolizasHistoricas(
      historicoListadoQuerySchema.parse({
        pageSize: '2',
        page: '2',
        orden: 'asc',
      }),
    );
    expect(d.total).toBe(4);
    expect(d.items).toHaveLength(2);
    expect(d.items[0].mes).toBe('2026-02');
  });

  it('rechaza filtros inválidos con 400', async () => {
    const r = await request(app)
      .get('/api/expedientes/historico/polizas?mes=hoy')
      .set(AUTH);
    expect(r.status).toBe(400);
  });
});

describe('GET /historico/polizas/excel', () => {
  const binario = (res: any, cb: any) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  it('devuelve un xlsx con hoja Detalle y hoja Resumen', async () => {
    const r = await request(app)
      .get('/api/expedientes/historico/polizas/excel?resultado=paso_ocr')
      .set(AUTH)
      .buffer(true)
      .parse(binario);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('spreadsheetml');
    expect(r.headers['content-disposition']).toMatch(
      /historico-polizas-\d{4}-\d{2}-\d{2}\.xlsx/,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body as any);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Detalle', 'Resumen']);
    const det = wb.getWorksheet('Detalle')!;
    expect(det.rowCount).toBe(3);
    expect(det.getRow(1).getCell(1).value).toBe('Póliza');
    expect(det.getRow(1).font?.bold).toBe(true);
    expect(det.getRow(2).getCell(7).value).toBe('Pasó por el OCR');
    const res = wb.getWorksheet('Resumen')!;
    const textos: string[] = [];
    res.eachRow((row) =>
      textos.push(
        `${row.getCell(1).value ?? ''}=${row.getCell(2).value ?? ''}`,
      ),
    );
    expect(textos.join('|')).toContain('Por mes');
    expect(textos.join('|')).toContain('Resultado OCR: Pasó por el OCR');
  });

  it('exige sesión y valida filtros antes de escribir', async () => {
    const sin = await request(app).get(
      '/api/expedientes/historico/polizas/excel',
    );
    expect(sin.status).toBe(401);
    const mal = await request(app)
      .get('/api/expedientes/historico/polizas/excel?mes=x')
      .set(AUTH);
    expect(mal.status).toBe(400);
  });
});
