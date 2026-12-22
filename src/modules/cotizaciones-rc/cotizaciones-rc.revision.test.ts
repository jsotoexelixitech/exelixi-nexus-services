import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// Antes de importar la app: config/env valida las variables al cargarse.
vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/test';
  process.env.JWT_SECRET = 'jwt-secret-de-prueba';
  process.env.API_KEY = 'api-key-de-prueba-con-mas-de-20-chars';
  process.env.ENCRYPTION_KEY = '12345678901234567890123456789012';
  process.env.TENANT_TOKEN_SECRET =
    'test-tenant-secret-con-al-menos-32-caracteres!!';
  process.env.COTIZACIONES_RC_EMPRESA_ID = '5';
  process.env.COTIZACIONES_RC_MODULO_GROUP_ID = '1';
  process.env.COTIZACIONES_RC_NOTIFY_BASE_URL = 'https://nexus.test/nexus-api';
  process.env.COTIZACIONES_RC_SECRET =
    'secreto-compartido-del-cotizador-de-pruebas-32+';
});

vi.mock('bcrypt', () => {
  const api = {
    hash: vi.fn(),
    compare: vi.fn(),
    hashSync: vi.fn(),
    compareSync: vi.fn(),
  };
  return { default: api, ...api };
});
vi.mock('../../config/prisma', () => ({ default: {} }));
vi.mock('./cotizaciones-rc.repo');
vi.mock('./cotizaciones-rc.nest', async (orig) => ({
  ...(await orig<typeof import('./cotizaciones-rc.nest')>()),
  tasaBcv: vi.fn(),
  enviarCorreo: vi.fn(),
}));
vi.mock('../flow/flow.service', () => ({
  startCheckoutLink: vi.fn(),
  startFlow: vi.fn(),
  startFlowFromToken: vi.fn(),
  getSession: vi.fn(),
  saveSession: vi.fn(),
  advanceSession: vi.fn(),
  navigateSession: vi.fn(),
}));

import app from '../../app';
import * as repo from './cotizaciones-rc.repo';
import * as nest from './cotizaciones-rc.nest';
import {
  armarCorreoRevision,
  correosRevision,
  decidirRevision,
  firmarCuerpo,
  textoFirmaRuta,
  sumaDeCotizacion,
  umbralesRevision,
  validarCotizacionNueva,
  verificarOpcionPagable,
  type FilaCotizacion,
} from './cotizaciones-rc.domain';

const KEY = { 'x-api-key': process.env.API_KEY as string };
const SECRETO = process.env.COTIZACIONES_RC_SECRET as string;
const CODIGO = 'RCG-2026-000123-7KQ4';
const alt = (opcion: string, limite: number) => ({
  opcion,
  limite,
  prima: 100,
});
const datos = (limites: number[], elegida?: string) => ({
  tomador: { nombre: 'ACME C.A.', correo: 'a@acme.com' },
  moneda: 'USD',
  ...(elegida ? { opcionElegida: elegida } : {}),
  alternativas: limites.map((l, i) => alt(['I', 'II', 'III'][i], l)),
});
const revisionEn = (extra: object = {}) => ({
  requerida: true,
  suma: 2_000_000,
  desde: 1_000_000,
  maxima: 4_000_000,
  solicitadaEn: '2026-12-01T00:00:00.000Z',
  ...extra,
});
const fila = (x: Partial<FilaCotizacion> = {}): FilaCotizacion => ({
  id: 1,
  codigo: CODIGO,
  producto: 'rcg',
  estado: 'en_revision',
  origen: 'admin',
  tomadorNombre: 'ACME C.A.',
  tomadorDocumento: '123',
  tomadorCorreo: 'a@acme.com',
  moneda: 'USD',
  opcion: null,
  datos: datos([2_000_000, 3_000_000], 'I'),
  pago: null,
  poliza: null,
  error: null,
  correoPoliza: null,
  revision: revisionEn(),
  expiraEn: new Date(Date.now() + 86_400_000),
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: null,
  ...x,
});
const firmado = (ruta: string, body: unknown, origen = 'admin') => {
  const crudo = JSON.stringify(body);
  return request(app)
    .post(ruta)
    .set(KEY)
    .set('content-type', 'application/json')
    .set('x-cotizador-origen', origen)
    .set('x-cotizador-firma', firmarCuerpo(SECRETO, crudo))
    .send(crudo);
};
const actor = { cusuario: '77', login: 'tecnico1', nombre: 'Ana Técnica' };

beforeEach(() => {
  vi.resetAllMocks();
  delete process.env.COTIZACIONES_RC_REVISION_DESDE;
  delete process.env.COTIZACIONES_RC_SUMA_MAXIMA;
  delete process.env.COTIZACIONES_RC_REVISION_CORREOS;
});
afterEach(() => vi.restoreAllMocks());

/** Cabeceras del canal como las manda el proxy del cotizador: origen admin + firma de método, ruta y timestamp. */
const canal = (metodo: string, ruta: string, ts = String(Date.now())) => ({
  ...KEY,
  'x-cotizador-origen': 'admin',
  'x-cotizador-ts': ts,
  'x-cotizador-firma': firmarCuerpo(
    SECRETO,
    textoFirmaRuta('admin', metodo, ruta, ts),
  ),
});

describe('revisión técnica · dominio', () => {
  it('umbrales por defecto y configurables; valores inválidos vuelven al defecto', () => {
    expect(umbralesRevision({})).toEqual({
      desde: 1_000_000,
      maxima: 4_000_000,
    });
    expect(
      umbralesRevision({
        COTIZACIONES_RC_REVISION_DESDE: '500000',
        COTIZACIONES_RC_SUMA_MAXIMA: '2000000',
      }),
    ).toEqual({ desde: 500_000, maxima: 2_000_000 });
    expect(
      umbralesRevision({
        COTIZACIONES_RC_REVISION_DESDE: '9000000',
        COTIZACIONES_RC_SUMA_MAXIMA: '2000000',
      }),
    ).toEqual({ desde: 1_000_000, maxima: 4_000_000 });
    expect(umbralesRevision({ COTIZACIONES_RC_SUMA_MAXIMA: 'x' }).maxima).toBe(
      4_000_000,
    );
  });

  it('suma = límite de la opción elegida o, sin elegida, la mayor', () => {
    expect(sumaDeCotizacion(datos([500_000, 1_500_000], 'I'))).toBe(500_000);
    expect(sumaDeCotizacion(datos([500_000, 1_500_000]))).toBe(1_500_000);
    expect(sumaDeCotizacion(datos([500_000, 1_500_000], 'X'))).toBe(1_500_000);
  });

  it('hasta 1.000.000 es cotizada; por encima, en_revision; sobre 4.000.000 no cotiza', () => {
    expect(decidirRevision(datos([1_000_000], 'I')).estado).toBe('cotizada');
    const r = decidirRevision(datos([1_000_001], 'I'));
    expect(r.estado).toBe('en_revision');
    expect(r.revision).toMatchObject({ requerida: true, suma: 1_000_001 });
    expect(decidirRevision(datos([4_000_000], 'I')).estado).toBe('en_revision');
    expect(() => decidirRevision(datos([4_000_001], 'I'))).toThrow(/máximo/);
  });

  it('validarCotizacionNueva trae el estado y la revisión', () => {
    const n = validarCotizacionNueva({
      producto: 'rcg',
      datos: datos([2_000_000], 'I'),
    });
    expect(n.estado).toBe('en_revision');
    expect(n.revision.requerida).toBe(true);
  });

  it('verificarOpcionPagable: sin revisión guardada (anterior) no se toca; con ella exige aprobación', () => {
    const o = { opcion: 'I' as const, limite: 2_000_000, prima: 1 };
    expect(() => verificarOpcionPagable(o, null, 'USD')).not.toThrow();
    expect(() => verificarOpcionPagable(o, revisionEn(), 'USD')).toThrow(
      /Técnica/,
    );
    expect(() =>
      verificarOpcionPagable(
        o,
        revisionEn({ resolucion: { estado: 'aprobada' } }),
        'USD',
      ),
    ).not.toThrow();
    expect(() =>
      verificarOpcionPagable({ ...o, limite: 5_000_000 }, revisionEn(), 'USD'),
    ).toThrow(/máxima/);
    expect(() =>
      verificarOpcionPagable({ ...o, limite: 900_000 }, revisionEn(), 'USD'),
    ).not.toThrow();
  });

  it('Bs.: se compara en dólares con la tasa; sin tasa queda en revisión', () => {
    const bs = (limite: number) => ({
      ...datos([limite], 'I'),
      moneda: 'Bs.',
    });
    expect(decidirRevision(bs(50_000_000), undefined, 100).estado).toBe(
      'cotizada',
    );
    const r = decidirRevision(bs(200_000_000), undefined, 100);
    expect(r.estado).toBe('en_revision');
    expect(r.revision).toMatchObject({ sumaUsd: 2_000_000, tasa: 100 });
    expect(() => decidirRevision(bs(500_000_000), undefined, 100)).toThrow(
      /máximo/,
    );
    const sin = decidirRevision(bs(1_000), undefined, null);
    expect(sin.estado).toBe('en_revision');
    expect(sin.revision.tasa).toBeNull();
    const o = { opcion: 'I' as const, limite: 50_000_000, prima: 1 };
    expect(() =>
      verificarOpcionPagable(o, { ...revisionEn(), tasa: 100 }, 'Bs.'),
    ).not.toThrow();
    expect(() =>
      verificarOpcionPagable(o, { ...revisionEn(), tasa: null }, 'Bs.'),
    ).toThrow(/Técnica/);
  });

  it('correos de aviso: vacía = ninguno; limpia, valida y quita duplicados', () => {
    expect(correosRevision({})).toEqual([]);
    expect(
      correosRevision({
        COTIZACIONES_RC_REVISION_CORREOS:
          'Tec@LM.com; tec@lm.com, malo, otro@lm.com',
      }),
    ).toEqual(['tec@lm.com', 'otro@lm.com']);
  });
});

describe('revisión técnica · rutas', () => {
  it('al guardar una cotización sobre el umbral avisa a Técnica por correo', async () => {
    process.env.COTIZACIONES_RC_REVISION_CORREOS = 'tec@lm.com,otro@lm.com';
    vi.mocked(repo.crear).mockImplementation(async (c) =>
      fila({ estado: c.estado, revision: c.revision }),
    );
    vi.mocked(nest.enviarCorreo).mockResolvedValue({ sent: true });
    const res = await firmado('/api/cotizaciones-rc', {
      producto: 'rcg',
      datos: datos([2_000_000], 'I'),
    });
    expect(res.status).toBe(201);
    expect(res.body.data.estado).toBe('en_revision');
    expect(res.body.data.revision).toMatchObject({ requerida: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(nest.enviarCorreo).toHaveBeenCalledTimes(2);
    expect(vi.mocked(nest.enviarCorreo).mock.calls[0][0]).toMatchObject({
      to: 'tec@lm.com',
    });
  });

  it('sin lista de correos no envía nada; bajo el umbral tampoco', async () => {
    vi.mocked(repo.crear).mockImplementation(async (c) =>
      fila({ estado: c.estado, revision: c.revision }),
    );
    await firmado('/api/cotizaciones-rc', {
      producto: 'rcg',
      datos: datos([2_000_000], 'I'),
    });
    process.env.COTIZACIONES_RC_REVISION_CORREOS = 'tec@lm.com';
    const ok = await firmado('/api/cotizaciones-rc', {
      producto: 'rcg',
      datos: datos([900_000], 'I'),
    });
    expect(ok.body.data.estado).toBe('cotizada');
    await new Promise((r) => setTimeout(r, 20));
    expect(nest.enviarCorreo).not.toHaveBeenCalled();
  });

  it('rechaza con 400 una cotización sobre el máximo', async () => {
    const res = await firmado('/api/cotizaciones-rc', {
      producto: 'rcg',
      datos: datos([4_000_001], 'I'),
    });
    expect(res.status).toBe(400);
    expect(repo.crear).not.toHaveBeenCalled();
  });

  it('en revisión o rechazada no se puede pagar ni emitir como pendiente', async () => {
    for (const estado of ['en_revision', 'rechazada']) {
      vi.mocked(repo.porCodigo).mockResolvedValue(fila({ estado }));
      const pago = await request(app)
        .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
        .set(KEY)
        .send({ opcion: 'I', returnUrl: 'https://x.test/' });
      expect(pago.status).toBe(409);
      const emitir = await request(app)
        .post(`/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`)
        .set(canal('POST', `/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`))
        .send({ opcion: 'I' });
      expect(emitir.status).toBe(409);
    }
    expect(repo.guardarCheckout).not.toHaveBeenCalled();
    expect(repo.reclamarEmisionCanal).not.toHaveBeenCalled();
  });

  it('aprobada (cotizada) pero con otra opción sobre el máximo: no se paga', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({
        estado: 'cotizada',
        datos: datos([2_000_000, 5_000_000], 'I'),
        revision: revisionEn({ resolucion: { estado: 'aprobada' } }),
      }),
    );
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({ opcion: 'II', returnUrl: 'https://x.test/' });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/máxima/);
  });

  it('aprobar: exige origen admin y firma; pasa a cotizada y avisa al tomador', async () => {
    const ruta = `/api/cotizaciones-rc/${CODIGO}/revision/aprobar`;
    const sinOrigen = await firmado(ruta, { actor }, 'cliente');
    expect(sinOrigen.status).toBe(403);
    const sinFirma = await request(app)
      .post(ruta)
      .set({ ...KEY, 'x-cotizador-origen': 'admin' })
      .send({ actor });
    expect(sinFirma.status).toBe(403);
    expect(repo.resolverRevision).not.toHaveBeenCalled();

    vi.mocked(repo.porCodigo)
      .mockResolvedValueOnce(fila())
      .mockResolvedValueOnce(fila({ estado: 'cotizada' }));
    vi.mocked(repo.resolverRevision).mockResolvedValue(true);
    vi.mocked(nest.enviarCorreo).mockResolvedValue({ sent: true });
    const res = await firmado(ruta, { actor });
    expect(res.status).toBe(200);
    const [codigo, estado, revision] = vi.mocked(repo.resolverRevision).mock
      .calls[0] as [string, string, { resolucion: Record<string, unknown> }];
    expect(codigo).toBe(CODIGO);
    expect(estado).toBe('cotizada');
    expect(revision.resolucion).toMatchObject({
      estado: 'aprobada',
      por: { login: 'tecnico1', nombre: 'Ana Técnica' },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(nest.enviarCorreo).toHaveBeenCalledTimes(1);
    expect(vi.mocked(nest.enviarCorreo).mock.calls[0][0]).toMatchObject({
      to: 'a@acme.com',
    });
  });

  it('rechazar: motivo obligatorio; guarda quién y cuándo', async () => {
    const ruta = `/api/cotizaciones-rc/${CODIGO}/revision/rechazar`;
    vi.mocked(repo.porCodigo).mockResolvedValue(fila());
    vi.mocked(repo.resolverRevision).mockResolvedValue(true);
    expect((await firmado(ruta, { actor })).status).toBe(400);
    expect((await firmado(ruta, { actor, motivo: '  ' })).status).toBe(400);
    expect(repo.resolverRevision).not.toHaveBeenCalled();
    const res = await firmado(ruta, {
      actor,
      motivo: 'Riesgo fuera de apetito',
    });
    expect(res.status).toBe(200);
    const [, estado, revision] = vi.mocked(repo.resolverRevision).mock
      .calls[0] as [
      string,
      string,
      { resolucion: { en: string; motivo: string } },
    ];
    expect(estado).toBe('rechazada');
    expect(revision.resolucion.motivo).toBe('Riesgo fuera de apetito');
    expect(Date.parse(revision.resolucion.en)).not.toBeNaN();
    expect(nest.enviarCorreo).not.toHaveBeenCalled();
  });

  it('solo se resuelve una cotización en_revision y con actor', async () => {
    const ruta = `/api/cotizaciones-rc/${CODIGO}/revision/aprobar`;
    vi.mocked(repo.porCodigo).mockResolvedValue(fila({ estado: 'cotizada' }));
    expect((await firmado(ruta, { actor })).status).toBe(409);
    vi.mocked(repo.porCodigo).mockResolvedValue(fila());
    expect((await firmado(ruta, {})).status).toBe(400);
    vi.mocked(repo.resolverRevision).mockResolvedValue(false);
    expect((await firmado(ruta, { actor })).status).toBe(409);
  });

  describe('actividad restringida (mesa técnica)', () => {
    const conMesa = { ...datos([50_000, 100_000], 'I'), mesaTecnica: true };
    const mesaCotizada = (x: Partial<FilaCotizacion> = {}) =>
      fila({
        estado: 'cotizada',
        datos: conMesa,
        revision: revisionEn({ requerida: false }),
        ...x,
      });

  it('nace en_revision por actividad aunque la suma sea baja; sin la marca, cotizada', () => {
    const r = decidirRevision(conMesa);
    expect(r.estado).toBe('en_revision');
    expect(r.revision).toMatchObject({ requerida: true, motivo: 'actividad' });
    expect(decidirRevision(datos([50_000], 'I')).estado).toBe('cotizada');
    expect(validarCotizacionNueva({ producto: 'rcg', datos: conMesa }).estado).toBe(
      'en_revision',
    );
  });

  it('el correo a Técnica dice actividad restringida', () => {
    const c = armarCorreoRevision(fila(), 50_000, 't@lm.com', 'actividad');
    expect(JSON.stringify(c)).toMatch(/actividad restringida/);
  });

  it('aprobar una cotizada con mesaTecnica sin resolver: la resuelve y deja el motivo', async () => {
    const ruta = `/api/cotizaciones-rc/${CODIGO}/revision/aprobar`;
    vi.mocked(repo.porCodigo)
      .mockResolvedValueOnce(mesaCotizada())
      .mockResolvedValueOnce(mesaCotizada());
    vi.mocked(repo.resolverRevision).mockResolvedValue(true);
    vi.mocked(nest.enviarCorreo).mockResolvedValue({ sent: true });
    const res = await firmado(ruta, { actor });
    expect(res.status).toBe(200);
    const [, estado, revision] = vi.mocked(repo.resolverRevision).mock
      .calls[0] as [string, string, { motivo: string; resolucion: { estado: string } }];
    expect(estado).toBe('cotizada');
    expect(revision.motivo).toBe('actividad');
    expect(revision.resolucion.estado).toBe('aprobada');
  });

  it('rechazar una cotizada con mesaTecnica sin resolver', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(mesaCotizada());
    vi.mocked(repo.resolverRevision).mockResolvedValue(true);
    const res = await firmado(`/api/cotizaciones-rc/${CODIGO}/revision/rechazar`, {
      actor,
      motivo: 'Actividad no aceptada',
    });
    expect(res.status).toBe(200);
    expect(vi.mocked(repo.resolverRevision).mock.calls[0][1]).toBe('rechazada');
  });

  it('no aprueba una cotizada sin mesaTecnica, ni una ya resuelta, vencida o con pago', async () => {
    const ruta = `/api/cotizaciones-rc/${CODIGO}/revision/aprobar`;
    const casos = [
      fila({ estado: 'cotizada', datos: datos([50_000], 'I') }),
      mesaCotizada({
        revision: revisionEn({ resolucion: { estado: 'aprobada' } }),
      }),
      mesaCotizada({ expiraEn: new Date(Date.now() - 1000) }),
      mesaCotizada({ pago: { intentos: [] } }),
    ];
    for (const f of casos) {
      vi.mocked(repo.porCodigo).mockResolvedValue(f);
      expect((await firmado(ruta, { actor })).status).toBe(409);
    }
    expect(repo.resolverRevision).not.toHaveBeenCalled();
  });

  it('el detalle de una cotizada con mesaTecnica sin resolver sale como en_revision', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(mesaCotizada());
    const res = await request(app).get(`/api/cotizaciones-rc/${CODIGO}`).set(KEY);
    expect(res.body.data.estado).toBe('en_revision');
  });

  it('no se paga con mesaTecnica sin aprobar; aprobada, sí pasa la validación', () => {
    const o = { opcion: 'I' as const, limite: 50_000, prima: 1 };
    expect(() => verificarOpcionPagable(o, null, 'USD', undefined, conMesa)).toThrow(/mesa técnica/);
    expect(() =>
      verificarOpcionPagable(o, revisionEn({ requerida: false }), 'USD', undefined, conMesa),
    ).toThrow(/mesa técnica/);
    expect(() =>
      verificarOpcionPagable(
        o,
        revisionEn({ requerida: true, resolucion: { estado: 'aprobada' } }),
        'USD',
        undefined,
        conMesa,
      ),
    ).not.toThrow();
  });
  });
});
