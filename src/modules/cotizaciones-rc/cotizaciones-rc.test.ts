import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  const stub = { hash: vi.fn(), compare: vi.fn(), genSalt: vi.fn() };
  return { default: stub, ...stub };
});
vi.mock('../../config/prisma', () => ({ default: {} }));
vi.mock('./cotizaciones-rc.repo');
vi.mock('./cotizaciones-rc.nest', async (orig) => ({
  ...(await orig<typeof import('./cotizaciones-rc.nest')>()),
  tasaBcv: vi.fn(),
  emitir: vi.fn(),
  cobrarRecibo: vi.fn(),
  descargarPdf: vi.fn(),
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
import { startCheckoutLink } from '../flow/flow.service';
import {
  MAX_ADJUNTOS_BYTES,
  actorDeEmision,
  adjuntosQueCaben,
  alternativaDe,
  anexosDeCheckout,
  representanteDeBody,
  representanteParaEmitir,
  aRespuesta,
  armarCobro,
  armarCorreoPoliza,
  armarPolizaGuardada,
  creadorDe,
  emisionDeOpcion,
  emisionesDeOpcion,
  mesesDeEmision,
  mesesDePoliza,
  emitidaPorDe,
  polizasDe,
  repartirPago,
  evaluarRegistros,
  avisoReciboCaja,
  firmarCuerpo,
  textoFirmaRuta,
  firmaValida,
  generarCodigo,
  normalizarCodigo,
  pagoDeNotificacion,
  sha256,
  validarCotizacionNueva,
  nombreAseguradoDe,
  type FilaCotizacion,
} from './cotizaciones-rc.domain';

const KEY = { 'x-api-key': process.env.API_KEY as string };
const CODIGO = 'RCG-2026-000123-7KQ4';
const TOKEN = 'token-del-intento';

const emision = (prima: number) => ({
  modo: 'cotizador',
  cotizador: 'rcg',
  cramo: 28,
  cplan: 'PBT1',
  apartamento: 1,
  prima_total: prima,
  coberturas: [{ ccober: '2801', suma: 10000, prima }],
});
const datos = {
  tomador: {
    nombre: 'ACME C.A.',
    tipoDoc: 'J',
    documento: '123456789',
    correo: 'a@acme.com',
  },
  moneda: 'USD',
  alternativas: [
    { opcion: 'I', limite: 10000, prima: 100 },
    { opcion: 'II', limite: 20000, prima: 180 },
    { opcion: 'III', limite: 30000, prima: 250 },
  ],
  emisiones: { I: emision(100), II: emision(180), III: emision(250) },
};
const intento = {
  tokenHash: sha256(TOKEN),
  opcion: 'II',
  prima: 180,
  moneda: 'USD',
  tasa: 100,
  totalVes: 18000,
  sid: '9',
  checkoutUrl: 'https://pagos.test/?sid=9',
  creadoEn: '2026-11-13T00:00:00.000Z',
};
const fila = (x: Partial<FilaCotizacion> = {}): FilaCotizacion => ({
  id: 123,
  codigo: CODIGO,
  producto: 'rcg',
  estado: 'cotizada',
  origen: 'cliente',
  tomadorNombre: 'ACME C.A.',
  tomadorDocumento: '123456789',
  tomadorCorreo: 'a@acme.com',
  moneda: 'USD',
  opcion: null,
  datos,
  pago: null,
  poliza: null,
  error: null,
  correoPoliza: null,
  // Tomador J: el representante legal ya viene guardado (se exige al mandar a pagar o emitir).
  representante: { nombre: 'María Gómez', cedula: 'V-12345678' },
  expiraEn: new Date(Date.now() + 86_400_000),
  createdAt: new Date(),
  updatedAt: null,
  ...x,
});
const aviso = (payment: Record<string, unknown> = {}) => ({
  status: 'ok',
  paymentVerified: true,
  payment: {
    method: 'mobile',
    reference: '219551279300',
    amount: 18000,
    paidOn: '2026-11-13',
    bankCode: '0134',
    ...payment,
  },
});
const espera = () => new Promise((r) => setTimeout(r, 20));
const SECRETO = process.env.COTIZACIONES_RC_SECRET as string;
/** POST de creación como lo manda el proxy del cotizador: cuerpo crudo firmado con el secreto compartido. */
const crearFirmada = (
  body: unknown,
  origen: string | null = 'admin',
  firma?: string,
) => {
  const crudo = JSON.stringify(body);
  const r = request(app)
    .post('/api/cotizaciones-rc')
    .set(KEY)
    .set('content-type', 'application/json')
    .set('x-cotizador-firma', firma ?? firmarCuerpo(SECRETO, crudo));
  return (origen ? r.set('x-cotizador-origen', origen) : r).send(crudo);
};

beforeEach(() => {
  vi.resetAllMocks();
  delete process.env.COTIZACIONES_RC_VERIFICAR_PAGO;
  vi.mocked(repo.referenciaUsada).mockResolvedValue(false);
});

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

describe('cotizaciones-rc · dominio', () => {
  it('código correlativo con sufijo, y lo normaliza como lo escribe el cliente', () => {
    expect(generarCodigo('rcg', 2026, 123, '7KQ4')).toBe(CODIGO);
    expect(normalizarCodigo(' rcg-2026-000123-7kq4 ')).toBe(CODIGO);
    expect(normalizarCodigo('RCG-2026-000123')).toBeNull();
    expect(normalizarCodigo("x' OR 1=1")).toBeNull();
  });

  it('valida la cotización nueva', () => {
    expect(validarCotizacionNueva({ producto: 'rcg', datos })).toMatchObject({
      producto: 'rcg',
      tomadorNombre: 'ACME C.A.',
      tomadorDocumento: '123456789',
      moneda: 'USD',
      origen: 'admin',
    });
    expect(() => validarCotizacionNueva({ producto: 'auto', datos })).toThrow(
      /producto/,
    );
    expect(() =>
      validarCotizacionNueva({
        producto: 'rcg',
        datos: { ...datos, alternativas: [] },
      }),
    ).toThrow(/alternativas/);
    expect(() =>
      validarCotizacionNueva({
        producto: 'rcg',
        datos: { ...datos, tomador: {} },
      }),
    ).toThrow(/tomador/);
  });

  it('solo emite la opción con datos de prima informada y la misma prima', () => {
    expect(emisionDeOpcion(datos, alternativaDe(datos, 'II')).prima_total).toBe(
      180,
    );
    expect(() => alternativaDe(datos, 'IV')).toThrow(/opción/);
    expect(() =>
      emisionDeOpcion({ ...datos, emisiones: {} }, alternativaDe(datos, 'I')),
    ).toThrow(/pago en línea/);
    const barata = { ...datos, emisiones: { I: emision(1) } };
    expect(() => emisionDeOpcion(barata, alternativaDe(datos, 'I'))).toThrow(
      /no coincide/,
    );
    const otroRamo = {
      ...datos,
      emisiones: { I: { ...emision(100), cramo: 18 } },
    };
    expect(() => emisionDeOpcion(otroRamo, alternativaDe(datos, 'I'))).toThrow(
      /prima informada/,
    );
  });

  it('verifica el pago como nest-api: SyPago solo en ACCP y monto dentro de la tolerancia', () => {
    expect(evaluarRegistros([], 100)).toEqual({
      verified: false,
      reason: 'not_found',
    });
    expect(
      evaluarRegistros(
        [{ proveedor: 'sypago', estado: 'PEND', monto: 100 }],
        100,
      ).reason,
    ).toBe('pending');
    expect(
      evaluarRegistros(
        [{ proveedor: 'sypago', estado: 'ACCP', monto: 100 }],
        100,
      ).verified,
    ).toBe(true);
    expect(
      evaluarRegistros(
        [{ proveedor: 'bancamiga', estado: null, monto: 50 }],
        100,
      ).reason,
    ).toBe('amount_mismatch');
  });

  it('arma el pago del aviso y nunca expone los tokens', () => {
    expect(pagoDeNotificacion(aviso())).toMatchObject({
      referencia: '219551279300',
      monto: 18000,
      fecha: '2026-11-13',
      detalle: { cbanco_ref: '0134' },
    });
    expect(() => pagoDeNotificacion({ payment: { amount: 5 } })).toThrow(
      /referencia/,
    );
    const r = aRespuesta(
      fila({ estado: 'pendiente_pago', pago: { intentos: [intento] } }),
    );
    expect(JSON.stringify(r)).not.toContain(intento.tokenHash);
    expect(r.pago).toMatchObject({ opcion: 'II', totalVes: 18000 });
  });
});

describe('cotizaciones-rc · rutas', () => {
  it('exige x-api-key salvo en el aviso de pago', async () => {
    expect(
      (await request(app).get(`/api/cotizaciones-rc/${CODIGO}`)).status,
    ).toBe(403);
    expect(
      (await request(app).post('/api/cotizaciones-rc').send({})).status,
    ).toBe(403);
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({ estado: 'pendiente_pago', pago: { intentos: [intento] } }),
    );
    expect(
      (
        await request(app)
          .post(`/api/cotizaciones-rc/pago-callback/${CODIGO}?t=malo`)
          .send(aviso())
      ).status,
    ).toBe(403);
  });

  it('guarda la cotización; el origen lo marca el proxy, no el cuerpo', async () => {
    vi.mocked(repo.crear).mockResolvedValue(fila());
    const res = await crearFirmada(
      { producto: 'rcg', origen: 'admin', datos },
      'cliente',
    );
    expect(res.status).toBe(201);
    expect(res.body.data.codigo).toBe(CODIGO);
    expect(vi.mocked(repo.crear).mock.calls[0][0]).toMatchObject({
      origen: 'cliente',
      producto: 'rcg',
    });
  });

  it('404 si no existe, 410 si venció y 400 con un código mal escrito', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(null);
    expect(
      (await request(app).get(`/api/cotizaciones-rc/${CODIGO}`).set(KEY))
        .status,
    ).toBe(404);
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(
      fila({ expiraEn: new Date(Date.now() - 1000) }),
    );
    const vencida = await request(app)
      .get(`/api/cotizaciones-rc/${CODIGO}`)
      .set(KEY);
    expect(vencida.status).toBe(410);
    expect(vencida.body.message).toMatch(/venció/);
    expect(
      (await request(app).get('/api/cotizaciones-rc/RCG-1').set(KEY)).status,
    ).toBe(400);
    // El canal sí consulta el historial vencido.
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(
      fila({ expiraEn: new Date(Date.now() - 1000) }),
    );
    const admin = await request(app)
      .get(`/api/cotizaciones-rc/${CODIGO}?admin=1`)
      .set(canal('GET', `/api/cotizaciones-rc/${CODIGO}?admin=1`));
    expect(admin.status).toBe(200);
    expect(admin.body.data.vencida).toBe(true);
  });

  it('manda a pagar por la prima de la opción a la tasa del día', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(fila());
    vi.mocked(nest.tasaBcv).mockResolvedValue(100);
    vi.mocked(startCheckoutLink).mockResolvedValue({
      sid: '9',
      checkoutUrl: 'https://pagos.test/?sid=9',
      pagosModule: { order: 4, nombre: 'Pagos' },
    });
    vi.mocked(repo.guardarCheckout).mockResolvedValue(true);
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({
        opcion: 'II',
        returnUrl: 'https://cotizador.test/?vista=cliente',
      });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      opcion: 'II',
      totalVes: 18000,
      tasa: 100,
      checkoutUrl: 'https://pagos.test/?sid=9',
    });
    const [empresa, grupo, patch] = vi.mocked(startCheckoutLink).mock
      .calls[0] as [number, number, any];
    expect([empresa, grupo]).toEqual([5, 1]);
    expect(patch.checkout.totalVes).toBe(18000);
    expect(patch.rules.requirePayment).toBe(true);
    expect(patch.payload.notifyUrl).toMatch(
      new RegExp(
        `^https://nexus\\.test/nexus-api/api/cotizaciones-rc/pago-callback/${CODIGO}\\?t=[0-9a-f]{48}$`,
      ),
    );
    expect(patch.payload.successUrl).toContain(`cotizacion=${CODIGO}`);
    const [, opcion, pago] = vi.mocked(repo.guardarCheckout).mock.calls[0] as [
      string,
      string,
      any,
    ];
    expect(opcion).toBe('II');
    expect(pago.intentos[0].tokenHash).toBe(
      sha256(patch.payload.notifyUrl.split('t=')[1]),
    );
  });

  it('la vigencia fijada en la cotización llega al enlace de pago y a la emisión', async () => {
    // Contrato adjudicado trimestral: el cotizador deja `meses: 3` en el body de emisión de la opción.
    const conVigencia = {
      ...datos,
      emisiones: { ...datos.emisiones, II: { ...emision(180), meses: 3 } },
    };
    expect(mesesDePoliza(conVigencia, 'II')).toBe(3);
    expect(mesesDePoliza(conVigencia, 'I')).toBeUndefined();
    vi.mocked(repo.porCodigo).mockResolvedValue(fila({ datos: conVigencia }));
    vi.mocked(nest.tasaBcv).mockResolvedValue(100);
    vi.mocked(startCheckoutLink).mockResolvedValue({
      sid: '9',
      checkoutUrl: 'https://pagos.test/?sid=9',
      pagosModule: { order: 4, nombre: 'Pagos' },
    });
    vi.mocked(repo.guardarCheckout).mockResolvedValue(true);
    const pagoII = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({ opcion: 'II' });
    expect(pagoII.status).toBe(200);
    const lineas = (n: number) =>
      (vi.mocked(startCheckoutLink).mock.calls[n] as [number, number, any])[2]
        .checkout.lines;
    expect(lineas(0)).toEqual([
      expect.objectContaining({
        label: 'Prima · vigencia 3 meses · opción II',
        amountVes: 18000,
      }),
    ]);
    // Sin vigencia propia (un año) el enlace dice «Prima anual», como siempre.
    const pagoI = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({ opcion: 'I' });
    expect(pagoI.status).toBe(200);
    expect(lineas(1)[0].label).toBe('Prima anual · opción I');

    // Con el pago confirmado nest-api recibe los mismos meses: fhasta = fdesde + 3 meses.
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({
        datos: conVigencia,
        estado: 'pendiente_pago',
        pago: {
          intentos: [intento],
          pagado: {
            referencia: '219551279300',
            monto: 18000,
            fecha: '2026-11-13',
            opcion: 'II',
            detalle: { cbanco_ref: '0134' },
          },
        },
      }),
    );
    vi.mocked(repo.registrosDePago).mockResolvedValue([
      { proveedor: 'bancamiga', estado: null, monto: 18000 },
    ]);
    vi.mocked(repo.marcarPagada).mockResolvedValue(true);
    vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
    vi.mocked(nest.emitir).mockResolvedValue({
      cnpoliza: '28-1-0001',
      cnrecibo: '28-100',
      urlpoliza: 'https://pdf',
    });
    vi.mocked(nest.cobrarRecibo).mockResolvedValue({
      ingresoCaja: 'https://caja',
      transaccion: 77,
    });
    const res = await request(app)
      .post(`/api/cotizaciones-rc/pago-callback/${CODIGO}?t=${TOKEN}`)
      .send(aviso());
    expect(res.status).toBe(202);
    await espera();
    expect(vi.mocked(nest.emitir)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(nest.emitir).mock.calls[0][0]).toMatchObject({
      modo: 'cotizador',
      prima_total: 180,
      meses: 3,
      ncotizacion: CODIGO,
    });
  });

  it('una vigencia que no es del cotizador no se manda a pagar ni se emite; sin vigencia la emisión no lleva meses', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(
      fila({
        datos: {
          ...datos,
          emisiones: { ...datos.emisiones, I: { ...emision(100), meses: 60 } },
        },
      }),
    );
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({ opcion: 'I' });
    expect(res.status).toBe(409);
    expect(res.body.message ?? res.body.error).toMatch(/vigencia/i);
    expect(startCheckoutLink).not.toHaveBeenCalled();
    // Las cotizaciones de siempre (sin `meses`) y las anuales siguen igual: un año.
    const alt = { opcion: 'I' as const, limite: 10000, prima: 100 };
    expect(emisionesDeOpcion(datos, alt)[0]).not.toHaveProperty('meses');
    expect(
      mesesDeEmision({ ...emision(100), meses: 12 } as Record<string, unknown>),
    ).toBeUndefined();
    expect(
      emisionesDeOpcion(
        { ...datos, emisiones: { I: { ...emision(100), meses: 12 } } },
        alt,
      ),
    ).toHaveLength(1);
  });

  it('la vigencia va con la frecuencia: en cuotas solo vale la del periodo; el contrato corto sigue con pago único', () => {
    const alt = { opcion: 'I' as const, limite: 10000, prima: 100 };
    const con = (extra: Record<string, unknown>) => ({
      ...datos,
      emisiones: { I: { ...emision(100), ...extra } },
    });
    expect(() =>
      emisionesDeOpcion(con({ meses: 6, ifrecuencia: 'M' }), alt),
    ).toThrow(/no corresponde a su frecuencia de pago/);
    // Un solo pago con 6 meses (contrato corto) sigue valiendo; en cuotas, solo los meses del periodo.
    expect(
      emisionesDeOpcion(con({ meses: 6, ifrecuencia: 'A' }), alt)[0],
    ).toMatchObject({ meses: 6 });
    expect(emisionesDeOpcion(con({ meses: 6 }), alt)).toHaveLength(1);
    expect(
      emisionesDeOpcion(con({ meses: 1, ifrecuencia: 'M' }), alt),
    ).toHaveLength(1);
    expect(
      emisionesDeOpcion(con({ meses: 6, ifrecuencia: 'S' }), alt),
    ).toHaveLength(1);
    expect(() =>
      emisionesDeOpcion(con({ meses: 12, ifrecuencia: 'M' }), alt),
    ).toThrow(/frecuencia de pago/);
    expect(() => emisionesDeOpcion(con({ ifrecuencia: 'M' }), alt)).toThrow(
      /cotizar de nuevo/,
    );
  });

  it('no manda a pagar una cotización emitida ni una sin datos de emisión', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(
      fila({ estado: 'emitida' }),
    );
    expect(
      (
        await request(app)
          .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
          .set(KEY)
          .send({ opcion: 'I' })
      ).status,
    ).toBe(409);
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(
      fila({ datos: { ...datos, emisiones: undefined } }),
    );
    expect(
      (
        await request(app)
          .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
          .set(KEY)
          .send({ opcion: 'I' })
      ).status,
    ).toBe(409);
    expect(startCheckoutLink).not.toHaveBeenCalled();
  });

  it('pago confirmado y verificado: emite con la opción pagada y cobra el recibo', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({
        estado: 'pendiente_pago',
        pago: {
          intentos: [intento],
          pagado: {
            referencia: '219551279300',
            monto: 18000,
            fecha: '2026-11-13',
            opcion: 'II',
            detalle: { cbanco_ref: '0134' },
          },
        },
      }),
    );
    vi.mocked(repo.registrosDePago).mockResolvedValue([
      { proveedor: 'bancamiga', estado: null, monto: 18000 },
    ]);
    vi.mocked(repo.marcarPagada).mockResolvedValue(true);
    vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
    vi.mocked(nest.emitir).mockResolvedValue({
      cnpoliza: '28-1-0001',
      cnrecibo: '28-100',
      urlpoliza: 'https://pdf',
    });
    vi.mocked(nest.cobrarRecibo).mockResolvedValue({
      ingresoCaja: 'https://caja',
      transaccion: 77,
    });

    const res = await request(app)
      .post(`/api/cotizaciones-rc/pago-callback/${CODIGO}?t=${TOKEN}`)
      .send(aviso());
    expect(res.status).toBe(202);
    await espera();
    expect(vi.mocked(repo.marcarPagada).mock.calls[0][1]).toBe('II');
    expect(vi.mocked(nest.emitir).mock.calls[0][0]).toMatchObject({
      modo: 'cotizador',
      prima_total: 180,
      ncotizacion: CODIGO,
    });
    expect(vi.mocked(nest.cobrarRecibo).mock.calls[0][0]).toMatchObject({
      cnrecibo: '28-100',
      mpago: 18000,
      xreferencia: '219551279300',
      fpago: '2026-11-13',
      cbanco_ref: '0134',
    });
    expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toMatchObject({
      cnpoliza: '28-1-0001',
      cobro: { ok: true, ingresoCaja: 'https://caja' },
    });
  });

  it('no emite si el pago no está verificado en Pagos, si el monto no alcanza o si no hay pago', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({ estado: 'pendiente_pago', pago: { intentos: [intento] } }),
    );
    vi.mocked(repo.registrosDePago).mockResolvedValue([]);
    const url = `/api/cotizaciones-rc/pago-callback/${CODIGO}?t=${TOKEN}`;
    expect((await request(app).post(url).send(aviso())).status).toBe(409);
    expect(
      (
        await request(app)
          .post(url)
          .send(aviso({ amount: 100 }))
      ).status,
    ).toBe(400);
    const fallido = await request(app)
      .post(url)
      .send({ status: 'error', paymentVerified: false });
    expect(fallido.body.data.procesado).toBe(false);
    // BD de Pagos sin la tabla: en enforce tampoco se emite.
    vi.mocked(repo.registrosDePago).mockRejectedValue(
      new Error('relation "pagos.registros_pago" does not exist'),
    );
    expect((await request(app).post(url).send(aviso())).status).toBe(409);
    await espera();
    expect(repo.marcarPagada).not.toHaveBeenCalled();
    expect(nest.emitir).not.toHaveBeenCalled();
  });

  it('un aviso repetido no emite dos veces', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({ estado: 'pagada', pago: { intentos: [intento] } }),
    );
    const res = await request(app)
      .post(`/api/cotizaciones-rc/pago-callback/${CODIGO}?t=${TOKEN}`)
      .send(aviso());
    expect(res.status).toBe(200);
    expect(res.body.data.motivo).toBe('ya_procesado');
    await espera();
    expect(nest.emitir).not.toHaveBeenCalled();
  });

  it('póliza vigente con la misma unidad: prueba la siguiente; si la emisión falla queda pagada con el error', async () => {
    const pagada = fila({
      estado: 'pagada',
      pago: {
        intentos: [intento],
        pagado: {
          referencia: '1',
          monto: 18000,
          fecha: '2026-11-13',
          opcion: 'II',
          detalle: {},
        },
      },
    });
    vi.mocked(repo.porCodigo).mockResolvedValue(pagada);
    vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
    vi.mocked(nest.emitir)
      .mockRejectedValueOnce(new nest.NestError('duplicada', 409))
      .mockResolvedValueOnce({ cnpoliza: 'P', cnrecibo: 'R', urlpoliza: '' });
    vi.mocked(nest.cobrarRecibo).mockRejectedValue(
      new Error('referencia ya usada'),
    );
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(200);
    expect(
      vi.mocked(nest.emitir).mock.calls.map((c) => c[0].apartamento),
    ).toEqual([1, 2]);
    expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toMatchObject({
      cnpoliza: 'P',
      cobro: { ok: false, error: 'referencia ya usada' },
    });

    vi.mocked(nest.emitir)
      .mockReset()
      .mockRejectedValue(new nest.NestError('Sis2000 caído', 500));
    await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(vi.mocked(repo.guardarError).mock.calls[0]).toEqual([
      CODIGO,
      'Sis2000 caído',
    ]);
  });

  it('registra la emisión con recibo pendiente hecha por el canal y no acepta marcarla pagada', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(fila());
    vi.mocked(repo.marcarEmitidaPendiente).mockResolvedValue(true);
    const ok = await request(app)
      .patch(`/api/cotizaciones-rc/${CODIGO}/estado`)
      .set(canal('PATCH', `/api/cotizaciones-rc/${CODIGO}/estado`))
      .send({
        estado: 'emitida',
        opcion: 'I',
        poliza: { cnpoliza: '28-1-9', cnrecibo: '28-9' },
      });
    expect(ok.status).toBe(200);
    expect(
      vi.mocked(repo.marcarEmitidaPendiente).mock.calls[0][2],
    ).toMatchObject({
      cnpoliza: '28-1-9',
      cobro: { ok: false, pendiente: true },
    });
    expect(
      (
        await request(app)
          .patch(`/api/cotizaciones-rc/${CODIGO}/estado`)
          .set(canal('PATCH', `/api/cotizaciones-rc/${CODIGO}/estado`))
          .send({ estado: 'pagada' })
      ).status,
    ).toBe(400);
  });

  it('la emisión directa de un tomador J guarda el representante legal que manda el cotizador (sin exigirlo)', async () => {
    const base = fila();
    const d = base.datos as { tomador?: Record<string, unknown> } & Record<
      string,
      unknown
    >;
    const juridica = fila({
      datos: {
        ...d,
        tomador: { ...(d.tomador ?? {}), tipoDoc: 'J' },
      } as FilaCotizacion['datos'],
    });
    vi.mocked(repo.porCodigo).mockResolvedValue(juridica);
    vi.mocked(repo.marcarEmitidaPendiente).mockResolvedValue(true);
    vi.mocked(repo.guardarRepresentante).mockClear();
    const res = await request(app)
      .patch(`/api/cotizaciones-rc/${CODIGO}/estado`)
      .set(canal('PATCH', `/api/cotizaciones-rc/${CODIGO}/estado`))
      .send({
        estado: 'emitida',
        opcion: 'I',
        poliza: { cnpoliza: '28-1-9' },
        representante: { nombre: 'Ana Pérez', cedula: 'v12345678' },
      });
    expect(res.status).toBe(200);
    expect(vi.mocked(repo.guardarRepresentante).mock.calls[0]).toEqual([
      CODIGO,
      { nombre: 'Ana Pérez', cedula: 'V-12345678' },
    ]);
    vi.mocked(repo.guardarRepresentante).mockClear();
    const sin = await request(app)
      .patch(`/api/cotizaciones-rc/${CODIGO}/estado`)
      .set(canal('PATCH', `/api/cotizaciones-rc/${CODIGO}/estado`))
      .send({ estado: 'emitida', opcion: 'I', poliza: { cnpoliza: '28-1-9' } });
    expect(sin.status).toBe(200);
    expect(repo.guardarRepresentante).not.toHaveBeenCalled();
  });

  it('lista sin el JSON completo, con filtros saneados: vigentes por defecto y el historial completo a pedido', async () => {
    vi.mocked(repo.listar).mockResolvedValue([fila({ datos: null })]);
    const res = await request(app)
      .get(
        '/api/cotizaciones-rc?codigo=rcg-2026&q=acme&desde=2026-11-01&hasta=ayer',
      )
      .set(
        canal(
          'GET',
          '/api/cotizaciones-rc?codigo=rcg-2026&q=acme&desde=2026-11-01&hasta=ayer',
        ),
      );
    expect(res.status).toBe(200);
    expect(res.body.data[0]).not.toHaveProperty('datos');
    expect(vi.mocked(repo.listar).mock.calls[0][0]).toEqual({
      codigo: 'RCG-2026',
      texto: 'acme',
      estado: null,
      vigencia: 'vigentes',
      desde: '2026-11-01',
      hasta: null,
    });
    await request(app)
      .get('/api/cotizaciones-rc?estado=vencida')
      .set(canal('GET', '/api/cotizaciones-rc?estado=vencida'));
    expect(vi.mocked(repo.listar).mock.calls[1][0]).toMatchObject({
      estado: null,
      vigencia: 'vencidas',
    });
    await request(app)
      .get('/api/cotizaciones-rc?vigencia=todas&estado=emitida')
      .set(canal('GET', '/api/cotizaciones-rc?vigencia=todas&estado=emitida'));
    expect(vi.mocked(repo.listar).mock.calls[2][0]).toMatchObject({
      estado: 'emitida',
      vigencia: 'todas',
    });
  });
});

describe('cotizaciones-rc · correo automático de la póliza', () => {
  const PDF = Buffer.from('%PDF-1.7 anexos');
  const POLIZA_PDF = new Uint8Array(Buffer.from('%PDF-1.7 poliza'));
  const pagado = {
    referencia: '219551279300',
    monto: 18000,
    fecha: '2026-11-13',
    opcion: 'II',
    detalle: {},
  };
  const emitida = (x: Partial<FilaCotizacion> = {}) =>
    fila({
      estado: 'emitida',
      opcion: 'II',
      pago: { intentos: [intento], pagado },
      poliza: {
        cnpoliza: '28-1-1100018992',
        cnrecibo: '900',
        urlpoliza: 'https://sis.test/p.pdf',
        cobro: { ok: true },
      },
      ...x,
    });

  it('acepta solo un PDF dentro del tope como anexos del checkout', () => {
    expect(
      anexosDeCheckout({
        nombre: 'Condicionado y anexos <RCG>',
        base64: PDF.toString('base64'),
      }),
    ).toEqual({ nombre: 'Condicionado y anexos _RCG_.pdf', pdf: PDF });
    expect(anexosDeCheckout(undefined)).toBeNull();
    expect(
      anexosDeCheckout({ base64: Buffer.from('<html>').toString('base64') }),
    ).toBeNull();
    expect(
      anexosDeCheckout({ base64: 'A'.repeat(MAX_ADJUNTOS_BYTES * 2) }),
    ).toBeNull();
  });

  it('si los adjuntos pasan del tope sale sin el PDF de la póliza (queda el enlace)', () => {
    const poliza = { nombre: 'Poliza.pdf', pdf: new Uint8Array(6) };
    const recibo = { nombre: 'Recibo.pdf', pdf: new Uint8Array(2) };
    const anexos = { nombre: 'Anexos.pdf', pdf: new Uint8Array(6) };
    expect(adjuntosQueCaben({ poliza, recibo, anexos }, 14)).toEqual({
      adjuntos: [poliza, recibo, anexos],
      sinPdfPoliza: false,
      total: 14,
    });
    // Prioridad: anexos, póliza y recibo.
    expect(adjuntosQueCaben({ poliza, recibo, anexos }, 12)).toMatchObject({
      adjuntos: [poliza, anexos],
      sinPdfPoliza: false,
    });
    expect(adjuntosQueCaben({ poliza, recibo, anexos }, 10)).toMatchObject({
      adjuntos: [recibo, anexos],
      sinPdfPoliza: true,
    });
    expect(adjuntosQueCaben({ poliza }, 10)).toMatchObject({
      adjuntos: [poliza],
      sinPdfPoliza: false,
    });
    expect(adjuntosQueCaben({}, 10)).toEqual({
      adjuntos: [],
      sinPdfPoliza: true,
      total: 0,
    });
  });

  it('arma el correo branded con el botón «Ver mi póliza» y los adjuntos, sin el enlace como dato suelto', () => {
    const body = armarCorreoPoliza(
      fila({ datos: { ...datos, nombreProducto: 'RC General' } }),
      {
        cnpoliza: '28-1-1',
        cnrecibo: '900',
        urlpoliza: 'https://sis.test/p.pdf',
      },
      180,
      [{ nombre: 'Poliza_28-1-1.pdf', pdf: POLIZA_PDF }],
      false,
    ) as {
      to: string;
      template: string;
      data: Record<string, string>;
      fields: { label: string; value: string }[];
      attachments: { filename: string; contentBase64: string }[];
    };
    expect(body.to).toBe('a@acme.com');
    expect(body.template).toBe('branded');
    expect(body.data).toMatchObject({
      subject: 'La Mundial de Seguros | Póliza N.º 28-1-1',
      ctaLabel: 'Ver mi póliza',
      ctaUrl: 'https://sis.test/p.pdf',
    });
    expect(body.fields.map((f) => f.label)).toEqual([
      'Póliza',
      'Producto',
      'Prima total',
      'Recibo',
    ]);
    expect(body.fields[1].value).toBe('RC General');
    expect(JSON.stringify(body.fields)).not.toContain('sis.test');
    expect(body.attachments).toEqual([
      {
        filename: 'Poliza_28-1-1.pdf',
        contentBase64: Buffer.from(POLIZA_PDF).toString('base64'),
        contentType: 'application/pdf',
      },
    ]);
  });

  it('el checkout guarda el PDF de anexos de la opción; uno inválido no frena el pago', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(fila());
    vi.mocked(nest.tasaBcv).mockResolvedValue(100);
    vi.mocked(startCheckoutLink).mockResolvedValue({
      sid: '9',
      checkoutUrl: 'https://pagos.test/?sid=9',
    } as never);
    vi.mocked(repo.guardarCheckout).mockResolvedValue(true);
    vi.mocked(repo.guardarAnexos).mockResolvedValue();
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({
        opcion: 'II',
        anexos: { nombre: 'Anexos.pdf', base64: PDF.toString('base64') },
      });
    expect(res.status).toBe(200);
    expect(vi.mocked(repo.guardarAnexos).mock.calls[0]).toEqual([
      CODIGO,
      'II',
      'Anexos.pdf',
      PDF,
    ]);

    vi.mocked(repo.guardarAnexos).mockClear();
    const sinPdf = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({ opcion: 'II', anexos: { base64: 'bm8gZXMgcGRm' } });
    expect(sinPdf.status).toBe(200);
    expect(repo.guardarAnexos).not.toHaveBeenCalled();
  });

  it('el checkout acepta un cuerpo de varios MB (anexos en base64) solo con la API key', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(fila());
    vi.mocked(nest.tasaBcv).mockResolvedValue(100);
    vi.mocked(startCheckoutLink).mockResolvedValue({
      sid: '9',
      checkoutUrl: 'https://pagos.test/?sid=9',
    } as never);
    vi.mocked(repo.guardarCheckout).mockResolvedValue(true);
    vi.mocked(repo.guardarAnexos).mockResolvedValue();
    const grande = Buffer.concat([PDF, Buffer.alloc(3 * 1024 * 1024, 32)]);
    const cuerpo = {
      opcion: 'II',
      anexos: { nombre: 'Anexos.pdf', base64: grande.toString('base64') },
    };
    // Sin la key no se llega a leer el cuerpo.
    const sinKey = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .send({ opcion: 'II' });
    expect(sinKey.status).toBe(403);
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send(cuerpo);
    expect(res.status).toBe(200);
    expect(vi.mocked(repo.guardarAnexos).mock.calls[0][3]).toHaveLength(
      grande.length,
    );
  });

  it('al emitir la pagada envía una vez el correo con la póliza y los anexos y deja el envío registrado', async () => {
    const pagada = fila({
      estado: 'pagada',
      pago: { intentos: [intento], pagado },
    });
    vi.mocked(repo.porCodigo)
      .mockResolvedValueOnce(pagada) // reintentar → obtener
      .mockResolvedValueOnce(pagada) // emitirPagada
      .mockResolvedValue(
        emitida({
          poliza: {
            cnpoliza: '28-1-1100018992',
            cnrecibo: '900',
            urlpoliza: 'https://sis.test/p.pdf',
            cobro: {
              ok: true,
              ingresoCaja: 'https://sis.test/ingreso_caja/1/',
            },
          },
        }),
      );
    vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
    vi.mocked(nest.emitir).mockResolvedValue({
      cnpoliza: '28-1-1100018992',
      cnrecibo: '900',
      urlpoliza: 'https://sis.test/p.pdf',
    });
    vi.mocked(nest.cobrarRecibo).mockResolvedValue({
      ingresoCaja: 'https://sis.test/ingreso_caja/1/',
      transaccion: 1,
    });
    vi.mocked(repo.reclamarCorreoPoliza).mockResolvedValue(true);
    vi.mocked(repo.anexosDe).mockResolvedValue({
      nombre: 'Condicionado_y_anexos.pdf',
      pdf: PDF,
    });
    vi.mocked(nest.descargarPdf).mockResolvedValue(POLIZA_PDF);
    vi.mocked(nest.enviarCorreo).mockResolvedValue({ sent: true });

    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(200);
    expect(vi.mocked(repo.anexosDe).mock.calls[0]).toEqual([CODIGO, 'II']);
    expect(nest.enviarCorreo).toHaveBeenCalledTimes(1);
    const body = vi.mocked(nest.enviarCorreo).mock.calls[0][0] as {
      to: string;
      attachments: { filename: string }[];
    };
    expect(body.to).toBe('a@acme.com');
    expect(vi.mocked(nest.descargarPdf).mock.calls.map((c) => c[0])).toEqual([
      'https://sis.test/p.pdf',
      'https://sis.test/ingreso_caja/1/',
    ]);
    expect(body.attachments.map((x) => x.filename)).toEqual([
      'Poliza_28-1-1100018992.pdf',
      'Recibo_900.pdf',
      'Condicionado_y_anexos_28-1-1100018992_ACME_C_A.pdf',
    ]);
    expect(vi.mocked(repo.guardarCorreoPoliza).mock.calls[0][1]).toMatchObject({
      a: 'a@acme.com',
      enviadoEn: expect.any(String),
      adjuntos: [
        'Poliza_28-1-1100018992.pdf',
        'Recibo_900.pdf',
        'Condicionado_y_anexos_28-1-1100018992_ACME_C_A.pdf',
      ],
    });
  });

  it('si el correo falla la póliza sigue emitida y el error queda registrado; sin PDF de póliza va solo el enlace', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(emitida());
    vi.mocked(repo.reclamarCorreoPoliza).mockResolvedValue(true);
    vi.mocked(repo.anexosDe).mockResolvedValue(null);
    vi.mocked(nest.descargarPdf).mockResolvedValue(null);
    vi.mocked(nest.enviarCorreo).mockResolvedValue({
      sent: false,
      error: 'SMTP caído',
    });
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(200);
    expect(res.body.data.estado).toBe('emitida');
    const body = vi.mocked(nest.enviarCorreo).mock.calls[0][0] as {
      attachments?: unknown;
      data: { ctaUrl: string };
    };
    expect(body.attachments).toBeUndefined();
    expect(body.data.ctaUrl).toBe('https://sis.test/p.pdf');
    expect(vi.mocked(repo.guardarCorreoPoliza).mock.calls[0][1]).toMatchObject({
      error: 'SMTP caído',
      a: 'a@acme.com',
    });
    expect(repo.guardarError).not.toHaveBeenCalled();
    expect(repo.guardarPoliza).not.toHaveBeenCalled();
  });

  it('no reenvía un correo ya enviado ni uno que otro proceso está enviando, y lo expone sin el reclamo interno', async () => {
    const enviada = emitida({
      correoPoliza: {
        enviadoEn: '2026-11-13T15:00:00.000Z',
        a: 'a@acme.com',
        enviandoEn: '2026-11-13T14:59:00.000Z',
      },
    });
    vi.mocked(repo.porCodigo).mockResolvedValue(enviada);
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(409);
    expect(repo.reclamarCorreoPoliza).not.toHaveBeenCalled();
    expect(aRespuesta(enviada).correoPoliza).toEqual({
      enviadoEn: '2026-11-13T15:00:00.000Z',
      a: 'a@acme.com',
      error: null,
    });
    expect(
      aRespuesta(emitida({ correoPoliza: { enviandoEn: 'x' } })).correoPoliza,
    ).toBeNull();

    // Reclamo perdido (otro envío en curso): no se manda nada.
    vi.mocked(repo.porCodigo).mockResolvedValue(emitida());
    vi.mocked(repo.reclamarCorreoPoliza).mockResolvedValue(false);
    await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(nest.enviarCorreo).not.toHaveBeenCalled();
  });

  it('una emisión del canal sin pago no manda correo automático', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(
      emitida({ pago: null, correoPoliza: null }),
    );
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(409);
    expect(nest.enviarCorreo).not.toHaveBeenCalled();
  });
});

describe('cotizaciones-rc · varias pólizas con un solo pago (RCP + RCE)', () => {
  const CODIGO_RC = 'RC-2026-000124-8KQ5';
  const emisionRc = (cramo: 27 | 37, prima: number) => ({
    modo: 'cotizador',
    cotizador: cramo === 27 ? 'rcp' : 'rce',
    cramo,
    cplan: `P${cramo}`,
    prima_total: prima,
    coberturas: [{ ccober: '1', suma: 1000, prima }],
  });
  const datosRc = {
    ...datos,
    nombreProducto:
      'Responsabilidad Civil Patronal + Responsabilidad Civil Empresarial',
    alternativas: [
      { opcion: 'I', limite: 1000, prima: 300 },
      { opcion: 'II', limite: 2000, prima: 120 },
    ],
    emisiones: {
      I: [emisionRc(27, 200), emisionRc(37, 100)],
      // RCP solo: un único body, igual que RCG.
      II: emisionRc(27, 120),
    },
  };
  const intentoRc = { ...intento, opcion: 'I', prima: 300, totalVes: 30000 };
  const pagadoRc = {
    referencia: '219551279300',
    monto: 30000,
    fecha: '2026-11-13',
    opcion: 'I',
    detalle: { cbanco_ref: '0134', xtelefono: '584141234567' },
  };
  const filaRc = (x: Partial<FilaCotizacion> = {}) =>
    fila({ codigo: CODIGO_RC, producto: 'rc', datos: datosRc, ...x });
  const pagadaRc = (x: Partial<FilaCotizacion> = {}) =>
    filaRc({
      estado: 'pagada',
      opcion: 'I',
      pago: { intentos: [intentoRc], pagado: pagadoRc },
      ...x,
    });
  const P27 = {
    cnpoliza: '27-1-1',
    cnrecibo: '27-100',
    urlpoliza: 'https://sis.test/p27.pdf',
  };
  const P37 = {
    cnpoliza: '37-1-1',
    cnrecibo: '37-100',
    urlpoliza: 'https://sis.test/p37.pdf',
  };
  const emiteSegunRamo = () =>
    vi
      .mocked(nest.emitir)
      .mockImplementation(async (b) => (Number(b.cramo) === 27 ? P27 : P37));

  it('la opción lleva un body por ramo y la suma de las primas es lo que se cobra', () => {
    const alt = alternativaDe(datosRc, 'I');
    expect(emisionesDeOpcion(datosRc, alt).map((e) => e.cramo)).toEqual([
      27, 37,
    ]);
    expect(
      emisionesDeOpcion(datosRc, alternativaDe(datosRc, 'II')),
    ).toHaveLength(1);
    const con = (I: unknown) => ({ ...datosRc, emisiones: { I } });
    expect(() =>
      emisionesDeOpcion(con([emisionRc(27, 200), emisionRc(37, 50)]), alt),
    ).toThrow(/no coincide/);
    expect(() =>
      emisionesDeOpcion(con([emisionRc(27, 200), emisionRc(27, 100)]), alt),
    ).toThrow(/repetidas/);
    expect(() =>
      emisionesDeOpcion(
        con([emisionRc(27, 200), { ...emisionRc(37, 100), cramo: 18 }]),
        alt,
      ),
    ).toThrow(/prima informada/);
    expect(() => emisionesDeOpcion(con([]), alt)).toThrow(/pago en línea/);
  });

  it('reparte el pago entre los recibos sin perder céntimos y guarda la primera póliza en la raíz', () => {
    expect(repartirPago(30000, [200, 100])).toEqual([20000, 10000]);
    expect(repartirPago(100.01, [1, 1, 1])).toEqual([33.34, 33.34, 33.33]);
    expect(repartirPago(18000, [180])).toEqual([18000]);
    const guardada = armarPolizaGuardada([
      { cramo: 27, prima: 200, ...P27, cobro: { ok: true } },
      { cramo: 37, prima: 100, ...P37 },
    ]);
    expect(guardada).toMatchObject({ cnpoliza: '27-1-1', cobro: { ok: true } });
    expect(polizasDe(guardada).map((p) => p.cnpoliza)).toEqual([
      '27-1-1',
      '37-1-1',
    ]);
    // Formato anterior (RCG): una sola póliza en la raíz.
    expect(polizasDe({ cnpoliza: '28-1-1', cnrecibo: '9' })).toEqual([
      { cnpoliza: '28-1-1', cnrecibo: '9', urlpoliza: '' },
    ]);
    expect(polizasDe(null)).toEqual([]);
    const pago = {
      referencia: '1',
      monto: 30000,
      metodo: null,
      fecha: '2026-11-13',
      detalle: { cbanco_ref: '0134', xtelefono: '58414' },
    };
    expect(armarCobro('R', pago)).toMatchObject({
      mpago: 30000,
      xtelefono: '58414',
    });
    const segundo = armarCobro('R', pago, { mpago: 10000, adicional: true });
    // Sin atajo: el body conserva el teléfono del pagador (el segundo recibo no se cobra automáticamente).
    expect(segundo).toMatchObject({
      mpago: 10000,
      cbanco_ref: '0134',
      xtelefono: '58414',
    });
  });

  it('manda a pagar el total con una línea por póliza; en EUR no hay pago en línea', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(filaRc());
    vi.mocked(nest.tasaBcv).mockResolvedValue(100);
    vi.mocked(startCheckoutLink).mockResolvedValue({
      sid: '9',
      checkoutUrl: 'https://pagos.test/?sid=9',
      pagosModule: { order: 4, nombre: 'Pagos' },
    });
    vi.mocked(repo.guardarCheckout).mockResolvedValue(true);
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO_RC}/checkout`)
      .set(KEY)
      .send({ opcion: 'I' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      prima: 300,
      totalVes: 30000,
      polizas: [
        { cramo: 27, prima: 200 },
        { cramo: 37, prima: 100 },
      ],
    });
    const patch = vi.mocked(startCheckoutLink).mock.calls[0][2] as any;
    expect(patch.checkout.totalVes).toBe(30000);
    expect(patch.checkout.totalUsd).toBe(300);
    expect(
      patch.checkout.lines.map((l: any) => [l.amountVes, l.amountUsd]),
    ).toEqual([
      [20000, 200],
      [10000, 100],
    ]);
    expect(patch.checkout.lines[0].label).toContain('Patronal');
    // En EUR no hay tasa en nest-api (solo USD): no se paga en línea.
    vi.mocked(repo.porCodigo).mockResolvedValue(filaRc({ moneda: 'EUR' }));
    const eur = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO_RC}/checkout`)
      .set(KEY)
      .send({ opcion: 'I' });
    expect(eur.status).toBe(409);
    expect(eur.body.message).toContain('EUR');
    expect(startCheckoutLink).toHaveBeenCalledTimes(1);
  });

  it('con el pago confirmado emite las dos pólizas, cobra el primer recibo y deja el segundo pendiente para caja', async () => {
    const emitidaRc = pagadaRc({
      estado: 'emitida',
      poliza: armarPolizaGuardada([
        {
          cramo: 27,
          prima: 200,
          ...P27,
          cobro: { ok: true, ingresoCaja: 'https://sis.test/caja27/' },
        },
        {
          cramo: 37,
          prima: 100,
          ...P37,
          cobro: { ok: true, ingresoCaja: 'https://sis.test/caja37/' },
        },
      ]),
    });
    vi.mocked(repo.porCodigo)
      .mockResolvedValueOnce(pagadaRc()) // reintentar → obtener
      .mockResolvedValueOnce(pagadaRc()) // emitirPagada
      .mockResolvedValue(emitidaRc);
    vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
    emiteSegunRamo();
    vi.mocked(nest.cobrarRecibo).mockImplementation(async (b) => ({
      ingresoCaja: `https://sis.test/caja/${String(b.cnrecibo)}/`,
      transaccion: 1,
    }));
    vi.mocked(repo.reclamarCorreoPoliza).mockResolvedValue(true);
    vi.mocked(repo.anexosDe).mockResolvedValue(null);
    vi.mocked(nest.descargarPdf).mockResolvedValue(
      new Uint8Array(Buffer.from('%PDF-1.7 x')),
    );
    vi.mocked(nest.enviarCorreo).mockResolvedValue({ sent: true });
    // Copia de lo guardado en cada paso: el arreglo de pólizas se va completando.
    const parciales: any[] = [];
    vi.mocked(repo.guardarPolizaParcial).mockImplementation(async (_c, p) => {
      parciales.push(JSON.parse(JSON.stringify(p)));
    });

    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO_RC}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(200);
    expect(
      vi
        .mocked(nest.emitir)
        .mock.calls.map((c) => [
          c[0].cramo,
          c[0].prima_total,
          c[0].ncotizacion,
        ]),
    ).toEqual([
      [27, 200, CODIGO_RC],
      [37, 100, CODIGO_RC],
    ]);
    const cobros = vi.mocked(nest.cobrarRecibo).mock.calls.map((c) => c[0]);
    // Solo el primer recibo se cobra con la referencia; el segundo no se intenta (control «pago ya validado»).
    expect(cobros.map((c) => [c.cnrecibo, c.mpago, c.xreferencia])).toEqual([
      ['27-100', 20000, '219551279300'],
    ]);
    expect(cobros[0].xtelefono).toBe('584141234567');
    // Cada póliza queda guardada al salir, y la cotización pasa a emitida solo con las dos.
    expect(parciales[0]).toMatchObject({
      parcial: true,
      polizas: [{ cnpoliza: '27-1-1' }],
    });
    expect(parciales[0].polizas).toHaveLength(1);
    expect(repo.guardarPoliza).toHaveBeenCalledTimes(1);
    const final = vi.mocked(repo.guardarPoliza).mock.calls[0][1] as any;
    expect(final).not.toHaveProperty('parcial');
    expect(final).toMatchObject({
      cnpoliza: '27-1-1',
      cnrecibo: '27-100',
      cobro: { ok: true, mpago: 20000 },
      polizas: [
        { cramo: 27, prima: 200, cnpoliza: '27-1-1', cobro: { ok: true } },
        {
          cramo: 37,
          prima: 100,
          cnpoliza: '37-1-1',
          cobro: { ok: false, pendiente: true, caja: true, mpago: 10000 },
        },
      ],
    });

    expect(nest.enviarCorreo).toHaveBeenCalledTimes(1);
    const correo = vi.mocked(nest.enviarCorreo).mock.calls[0][0] as any;
    expect(correo.data.subject).toBe(
      'La Mundial de Seguros | Pólizas N.º 27-1-1 y 37-1-1',
    );
    expect(correo.data.ctaUrl).toBe('https://sis.test/p27.pdf');
    expect(correo.attachments.map((x: any) => x.filename)).toEqual([
      'Poliza_27-1-1.pdf',
      'Poliza_37-1-1.pdf',
      'Recibo_27-100.pdf',
      'Recibo_37-100.pdf',
    ]);
    expect(correo.fields.map((x: any) => x.label)).toEqual([
      'Póliza · Responsabilidad Civil Patronal',
      'Póliza · Responsabilidad Civil Empresarial',
      'Producto',
      'Prima total',
      'Recibo · Responsabilidad Civil Patronal',
      'Recibo · Responsabilidad Civil Empresarial',
    ]);
    expect(correo.fields[3].value).toBe('USD 300,00');
    expect(JSON.stringify(correo.fields)).not.toContain('sis.test');
  });

  it('si la segunda póliza falla queda pagada con la primera guardada, y el reintento emite solo la que falta', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(pagadaRc());
    vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
    vi.mocked(nest.emitir)
      .mockResolvedValueOnce(P27)
      .mockRejectedValueOnce(new nest.NestError('Sis2000 caído', 500));
    vi.mocked(nest.cobrarRecibo).mockResolvedValue({
      ingresoCaja: 'https://sis.test/caja27/',
      transaccion: 1,
    });
    const parciales: any[] = [];
    vi.mocked(repo.guardarPolizaParcial).mockImplementation(async (_c, p) => {
      parciales.push(JSON.parse(JSON.stringify(p)));
    });
    await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO_RC}/reintentar`)
      .set(KEY);
    expect(repo.guardarPoliza).not.toHaveBeenCalled();
    expect(nest.enviarCorreo).not.toHaveBeenCalled();
    expect(vi.mocked(repo.guardarError).mock.calls[0]).toEqual([
      CODIGO_RC,
      'Sis2000 caído',
    ]);
    const parcial = parciales.slice(-1)[0];
    expect(parcial).toMatchObject({
      parcial: true,
      cnpoliza: '27-1-1',
      polizas: [{ cramo: 27, cnpoliza: '27-1-1', cobro: { ok: true } }],
    });

    // Reintento: la del ramo 27 ya salió y está cobrada; solo se emite la del 37 (su recibo queda para caja).
    vi.mocked(nest.emitir).mockReset().mockResolvedValue(P37);
    vi.mocked(nest.cobrarRecibo).mockClear();
    vi.mocked(repo.porCodigo).mockResolvedValue(
      pagadaRc({ poliza: parcial, error: 'Sis2000 caído' }),
    );
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO_RC}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(200);
    expect(vi.mocked(nest.emitir).mock.calls.map((c) => c[0].cramo)).toEqual([
      37,
    ]);
    expect(nest.cobrarRecibo).not.toHaveBeenCalled();
    expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toMatchObject({
      cnpoliza: '27-1-1',
      polizas: [{ cnpoliza: '27-1-1' }, { cnpoliza: '37-1-1' }],
    });
  });

  it('emitida con el segundo recibo sin cobrar: el reintento no lo cobra con la misma referencia (queda para caja)', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(
      pagadaRc({
        estado: 'emitida',
        poliza: armarPolizaGuardada([
          { cramo: 27, prima: 200, ...P27, cobro: { ok: true } },
          {
            cramo: 37,
            prima: 100,
            ...P37,
            cobro: { ok: false, error: 'x' },
          },
        ]),
      }),
    );
    vi.mocked(nest.cobrarRecibo).mockResolvedValue({
      ingresoCaja: null,
      transaccion: 2,
    });
    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO_RC}/reintentar`)
      .set(KEY);
    expect(res.status).toBe(200);
    expect(nest.emitir).not.toHaveBeenCalled();
    expect(nest.cobrarRecibo).not.toHaveBeenCalled();
    expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toMatchObject({
      cnpoliza: '27-1-1',
      polizas: [
        { cobro: { ok: true } },
        { cobro: { ok: false, pendiente: true, mpago: 10000 } },
      ],
    });
  });

  describe('emitir como pendiente (canal, sin pago)', () => {
    const PENDIENTE = {
      ok: false,
      pendiente: true,
      error: 'Emitida por el canal: recibo pendiente de cobro.',
    };
    const P28 = {
      cnpoliza: '28-1-1100018992',
      cnrecibo: '900',
      urlpoliza: 'https://sis.test/p28.pdf',
    };
    const emitirPendiente = (
      codigo: string,
      opcion: string,
      h: Record<string, string> = canal(
        'POST',
        `/api/cotizaciones-rc/${codigo}/emitir-pendiente`,
      ),
    ) =>
      request(app)
        .post(`/api/cotizaciones-rc/${codigo}/emitir-pendiente`)
        .set(h)
        .send({ opcion });
    /** La cotización como la deja el reclamo del canal y, tras guardarPoliza, emitida. */
    const conCanal = (base: FilaCotizacion, opcion: string) => {
      vi.mocked(repo.reclamarEmisionCanal).mockResolvedValue(true);
      vi.mocked(repo.porCodigo).mockImplementation(async () => {
        const guardada = vi.mocked(repo.guardarPoliza).mock.calls[0]?.[1];
        return {
          ...base,
          opcion,
          pago: { ...(base.pago as object), canal: { opcion } },
          ...(guardada ? { estado: 'emitida', poliza: guardada } : {}),
        };
      });
    };

    it('solo el canal: sin la marca de admin del proxy (o por el link del cliente) no emite', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(fila());
      for (const h of [KEY, { ...KEY, 'x-cotizador-origen': 'cliente' }]) {
        expect((await emitirPendiente(CODIGO, 'II', h)).status).toBe(403);
      }
      expect(
        (
          await request(app)
            .post(`/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`)
            .set({ 'x-cotizador-origen': 'admin' })
            .send({ opcion: 'II' })
        ).status,
      ).toBe(403);
      expect(repo.reclamarEmisionCanal).not.toHaveBeenCalled();
      expect(nest.emitir).not.toHaveBeenCalled();
    });

    it('RCG: emite la opción sin cobrar, queda emitida con el recibo pendiente y manda la póliza sin recibo', async () => {
      conCanal(
        fila({ estado: 'pendiente_pago', pago: { intentos: [intento] } }),
        'II',
      );
      vi.mocked(nest.emitir).mockResolvedValue(P28);
      vi.mocked(repo.reclamarCorreoPoliza).mockResolvedValue(true);
      vi.mocked(repo.anexosDe).mockResolvedValue(null);
      vi.mocked(nest.descargarPdf).mockResolvedValue(
        new Uint8Array(Buffer.from('%PDF-1.7 poliza')),
      );
      vi.mocked(nest.enviarCorreo).mockResolvedValue({ sent: true });

      const res = await emitirPendiente(CODIGO, 'II');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        estado: 'emitida',
        canal: { opcion: 'II' },
        poliza: { cnpoliza: P28.cnpoliza, cobro: PENDIENTE },
      });
      expect(
        vi.mocked(repo.reclamarEmisionCanal).mock.calls[0].slice(0, 2),
      ).toEqual([CODIGO, 'II']);
      // Mismo body de emisión que la pagada: el de la opción, con el código de la cotización.
      expect(vi.mocked(nest.emitir).mock.calls[0][0]).toMatchObject({
        modo: 'cotizador',
        cramo: 28,
        prima_total: 180,
        ncotizacion: CODIGO,
      });
      expect(nest.cobrarRecibo).not.toHaveBeenCalled();
      expect(repo.marcarPagada).not.toHaveBeenCalled();
      expect(vi.mocked(repo.guardarPoliza).mock.calls[0]).toEqual([
        CODIGO,
        expect.objectContaining({ ...P28, cobro: PENDIENTE }),
      ]);

      await espera();
      // Correo automático: solo la póliza (el recibo no está cobrado).
      expect(nest.enviarCorreo).toHaveBeenCalledTimes(1);
      expect(vi.mocked(nest.descargarPdf).mock.calls.map((c) => c[0])).toEqual([
        P28.urlpoliza,
      ]);
      const correo: any = vi.mocked(nest.enviarCorreo).mock.calls[0][0];
      expect(correo.attachments.map((a: any) => a.filename)).toEqual([
        `Poliza_${P28.cnpoliza}.pdf`,
      ]);
    });

    it('RCP + RCE: emite las dos pólizas y ninguna se cobra', async () => {
      conCanal(filaRc(), 'I');
      emiteSegunRamo();
      const res = await emitirPendiente(CODIGO_RC, 'I');
      expect(res.status).toBe(200);
      expect(vi.mocked(nest.emitir).mock.calls.map((c) => c[0].cramo)).toEqual([
        27, 37,
      ]);
      expect(nest.cobrarRecibo).not.toHaveBeenCalled();
      expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toEqual({
        ...armarPolizaGuardada([
          {
            cramo: 27,
            cotizador: 'rcp',
            prima: 200,
            ...P27,
            emitidaEn: expect.any(String),
            cobro: PENDIENTE,
          },
          {
            cramo: 37,
            cotizador: 'rce',
            prima: 100,
            ...P37,
            emitidaEn: expect.any(String),
            cobro: PENDIENTE,
          },
        ]),
      });
      expect(res.body.data.poliza.polizas).toHaveLength(2);
      await espera();
    });

    it('si la segunda póliza falla queda a medias sin cobrar, y el reintento emite solo la que falta, también sin cobrar', async () => {
      conCanal(filaRc(), 'I');
      vi.mocked(nest.emitir)
        .mockResolvedValueOnce(P27)
        .mockRejectedValueOnce(new nest.NestError('Sis2000 caído', 500));
      const parciales: any[] = [];
      vi.mocked(repo.guardarPolizaParcialCanal).mockImplementation(
        async (_c, p) => {
          parciales.push(JSON.parse(JSON.stringify(p)));
        },
      );
      const res = await emitirPendiente(CODIGO_RC, 'I');
      expect(res.status).toBe(502);
      expect(repo.guardarPoliza).not.toHaveBeenCalled();
      expect(repo.guardarPolizaParcial).not.toHaveBeenCalled();
      expect(vi.mocked(repo.guardarError).mock.calls[0]).toEqual([
        CODIGO_RC,
        'Sis2000 caído',
      ]);
      const parcial = parciales.slice(-1)[0];
      expect(parcial).toMatchObject({
        parcial: true,
        polizas: [{ cramo: 27, cnpoliza: '27-1-1', cobro: PENDIENTE }],
      });
      await espera();
      expect(nest.enviarCorreo).not.toHaveBeenCalled();

      // Reintento del admin: no hubo pago, así que completa la del 37 y no llama a la cobranza.
      vi.mocked(nest.emitir).mockReset().mockResolvedValue(P37);
      conCanal(filaRc({ poliza: parcial, error: 'Sis2000 caído' }), 'I');
      const re = await request(app)
        .post(`/api/cotizaciones-rc/${CODIGO_RC}/reintentar`)
        .set(KEY);
      expect(re.status).toBe(200);
      expect(vi.mocked(nest.emitir).mock.calls.map((c) => c[0].cramo)).toEqual([
        37,
      ]);
      expect(nest.cobrarRecibo).not.toHaveBeenCalled();
      expect(repo.reclamarEmision).not.toHaveBeenCalled();
      expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toMatchObject({
        polizas: [
          { cnpoliza: '27-1-1', cobro: PENDIENTE },
          { cnpoliza: '37-1-1', cobro: PENDIENTE },
        ],
      });
    });

    it('no emite dos veces: sin el reclamo atómico responde 409', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(fila());
      vi.mocked(repo.reclamarEmisionCanal).mockResolvedValue(false);
      expect((await emitirPendiente(CODIGO, 'II')).status).toBe(409);
      expect(nest.emitir).not.toHaveBeenCalled();
    });

    it('no emite una pagada, una emitida, una vencida ni una opción sin datos de emisión', async () => {
      const casos: [Partial<FilaCotizacion>, string, number][] = [
        [{ estado: 'pagada', pago: { pagado: pagadoRc } }, 'I', 409],
        [{ estado: 'emitida', poliza: P28 }, 'I', 409],
        [{ expiraEn: new Date(Date.now() - 1000) }, 'I', 410],
        [{ datos: { ...datos, emisiones: { I: emision(100) } } }, 'II', 409],
        [{}, 'IV', 400],
      ];
      for (const [x, opcion, status] of casos) {
        vi.mocked(repo.porCodigo).mockResolvedValue(fila(x));
        expect((await emitirPendiente(CODIGO, opcion)).status).toBe(status);
      }
      expect(repo.reclamarEmisionCanal).not.toHaveBeenCalled();
      expect(nest.emitir).not.toHaveBeenCalled();
    });

    it('con la emisión del canal en curso la cotización no se manda a pagar ni se emite por un aviso de pago', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(
        fila({
          estado: 'pendiente_pago',
          opcion: 'II',
          pago: { intentos: [intento], canal: { opcion: 'II' } },
        }),
      );
      const checkout = await request(app)
        .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
        .set(KEY)
        .send({ opcion: 'II' });
      expect(checkout.status).toBe(409);
      expect(startCheckoutLink).not.toHaveBeenCalled();
      const pago = await request(app)
        .post(`/api/cotizaciones-rc/pago-callback/${CODIGO}?t=${TOKEN}`)
        .send(aviso());
      expect(pago.body.data).toMatchObject({
        procesado: false,
        motivo: 'emision_canal',
      });
      expect(repo.marcarPagada).not.toHaveBeenCalled();
      expect(nest.emitir).not.toHaveBeenCalled();
    });
  });
});

describe('cotizaciones-rc · representante legal del tomador jurídico', () => {
  const rep = { nombre: ' María   Gómez ', cedula: 'v12345678' };
  const natural = { ...datos, tomador: { ...datos.tomador, tipoDoc: 'V' } };

  it('valida nombre (2+ palabras, hasta 150) y cédula V/E con 6 a 9 dígitos, y la normaliza', () => {
    expect(representanteDeBody(rep)).toEqual({
      nombre: 'María Gómez',
      cedula: 'V-12345678',
    });
    expect(
      representanteDeBody({ nombre: 'Ana Pérez', cedula: 'E 1234567' })?.cedula,
    ).toBe('E-1234567');
    expect(representanteDeBody(undefined)).toBeNull();
    expect(() =>
      representanteDeBody({ nombre: 'María', cedula: 'V-12345678' }),
    ).toThrow(/nombre y apellido/);
    expect(() =>
      representanteDeBody({ nombre: 'A '.repeat(80), cedula: 'V-12345678' }),
    ).toThrow(/150/);
    expect(() =>
      representanteDeBody({ nombre: 'María Gómez', cedula: '12345678' }),
    ).toThrow(/cedula/);
    expect(() =>
      representanteDeBody({ nombre: 'María Gómez', cedula: 'V-12345' }),
    ).toThrow(/cedula/);
    expect(() => representanteDeBody('texto')).toThrow(/representante/);
  });

  it('J o G lo exigen (400 «Falta el representante legal»); V/E no, y se ignora', () => {
    const sinRep = { datos, representante: null };
    expect(() => representanteParaEmitir(sinRep, undefined)).toThrow(
      'Falta el representante legal.',
    );
    expect(representanteParaEmitir(sinRep, rep)).toEqual({
      nombre: 'María Gómez',
      cedula: 'V-12345678',
    });
    const g = {
      datos: { ...datos, tomador: { ...datos.tomador, tipoDoc: 'G' } },
      representante: null,
    };
    expect(() => representanteParaEmitir(g, {})).toThrow();
    expect(
      representanteParaEmitir(
        { datos: natural, representante: null },
        undefined,
      ),
    ).toBeNull();
    expect(
      representanteParaEmitir({ datos: natural, representante: null }, rep),
    ).toBeNull();
    // Ya guardado: el reintento de pago no lo vuelve a pedir.
    expect(
      representanteParaEmitir(
        { datos, representante: { nombre: 'Luis Rojas', cedula: 'V-7654321' } },
        undefined,
      )?.nombre,
    ).toBe('Luis Rojas');
  });

  it('la respuesta lo devuelve en datos.tomador (donde lo lee el cotizador); sin él, datos tal cual', () => {
    const r = aRespuesta(fila());
    expect(r.datos).toMatchObject({
      tomador: {
        tipoDoc: 'J',
        representanteNombre: 'María Gómez',
        representanteCedula: 'V-12345678',
      },
    });
    expect(aRespuesta(fila({ representante: null })).datos).toEqual(datos);
  });

  it('checkout y emitir-pendiente: sin representante responde 400 y no llega a Pagos ni a la emisión; con él lo guarda', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(fila({ representante: null }));
    const sin = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({ opcion: 'II', returnUrl: 'https://cotizador.test/' });
    expect(sin.status).toBe(400);
    expect(sin.body.message).toContain('Falta el representante legal');
    const mal = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/checkout`)
      .set(KEY)
      .send({
        opcion: 'II',
        returnUrl: 'https://cotizador.test/',
        representante: { nombre: 'María', cedula: 'x' },
      });
    expect(mal.status).toBe(400);
    const pend = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`)
      .set(canal('POST', `/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`))
      .send({ opcion: 'II' });
    expect(pend.status).toBe(400);
    expect(pend.body.message).toContain('Falta el representante legal');
    expect(startCheckoutLink).not.toHaveBeenCalled();
    expect(repo.guardarRepresentante).not.toHaveBeenCalled();
  });
});

describe('cotizaciones-rc · asegurado distinto del tomador (iTop R-101155)', () => {
  it('el condicionado lleva el asegurado de datos.asegurado; sin él, el tomador', () => {
    expect(nombreAseguradoDe({ asegurado: { nombre: ' Jorge Luis Mariña González ', rif: 'V-12345678' } }, 'ACME C.A.')).toBe('Jorge Luis Mariña González');
    expect(nombreAseguradoDe({ tomador: { nombre: 'ACME C.A.' } }, 'ACME C.A.')).toBe('ACME C.A.');
    expect(nombreAseguradoDe({ asegurado: { nombre: '   ' } }, 'ACME C.A.')).toBe('ACME C.A.');
    expect(nombreAseguradoDe(null, 'ACME C.A.')).toBe('ACME C.A.');
  });
});

describe('cotizaciones-rc · blindaje del cobro (producción)', () => {
  const urlAviso = `/api/cotizaciones-rc/pago-callback/${CODIGO}?t=${TOKEN}`;
  const pendiente = () =>
    fila({ estado: 'pendiente_pago', pago: { intentos: [intento] } });

  describe('firma del proxy del cotizador', () => {
    it('HMAC-SHA256 hex del cuerpo crudo con el secreto compartido', () => {
      const cuerpo = '{"producto":"rcg"}';
      const s = 's'.repeat(32);
      const firma = firmarCuerpo(s, cuerpo);
      expect(firma).toMatch(/^[0-9a-f]{64}$/);
      expect(firmaValida(s, Buffer.from(cuerpo), firma)).toBe(true);
      expect(firmaValida(s, Buffer.from(cuerpo), firma.toUpperCase())).toBe(
        true,
      );
      expect(firmaValida(s, cuerpo + ' ', firma)).toBe(false);
      expect(firmaValida('t'.repeat(32), cuerpo, firma)).toBe(false);
      expect(firmaValida(s, cuerpo, undefined)).toBe(false);
      expect(firmaValida(s, undefined, firma)).toBe(false);
      expect(firmaValida(s, cuerpo, firma.slice(0, 60))).toBe(false);
    });

    it('guarda solo con firma válida y origen del proxy; desde el navegador directo, no', async () => {
      vi.mocked(repo.crear).mockResolvedValue(fila());
      const body = { producto: 'rcg', datos };
      // Sin firma.
      const sinFirma = await request(app)
        .post('/api/cotizaciones-rc')
        .set(KEY)
        .set('x-cotizador-origen', 'admin')
        .send(body);
      expect(sinFirma.status).toBe(403);
      // Firma de otro cuerpo (prima manipulada después de firmar).
      const barata = {
        ...body,
        datos: {
          ...datos,
          alternativas: [{ opcion: 'I', limite: 10000, prima: 1 }],
        },
      };
      const manipulada = await crearFirmada(
        barata,
        'admin',
        firmarCuerpo(SECRETO, JSON.stringify(body)),
      );
      expect(manipulada.status).toBe(403);
      // Firma con otro secreto.
      const otroSecreto = 'otro-secreto-de-32-caracteres-xxxxxxxx';
      expect(
        (
          await crearFirmada(
            body,
            'admin',
            firmarCuerpo(otroSecreto, JSON.stringify(body)),
          )
        ).status,
      ).toBe(403);
      // Sin la cabecera de origen del proxy, o con un origen que no existe.
      expect((await crearFirmada(body, null)).status).toBe(403);
      expect((await crearFirmada(body, 'navegador')).status).toBe(403);
      expect(repo.crear).not.toHaveBeenCalled();
      // Firmada por el proxy: se guarda con el origen del proxy.
      const ok = await crearFirmada(body, 'admin');
      expect(ok.status).toBe(201);
      expect(vi.mocked(repo.crear).mock.calls[0][0]).toMatchObject({
        origen: 'admin',
        datos: { alternativas: datos.alternativas },
      });
    });

    it('sin COTIZACIONES_RC_SECRET (o con uno corto) no acepta cotizaciones: falla cerrado', async () => {
      const antes = process.env.COTIZACIONES_RC_SECRET;
      try {
        delete process.env.COTIZACIONES_RC_SECRET;
        expect((await crearFirmada({ producto: 'rcg', datos })).status).toBe(
          503,
        );
        process.env.COTIZACIONES_RC_SECRET = 'corto';
        expect((await crearFirmada({ producto: 'rcg', datos })).status).toBe(
          503,
        );
      } finally {
        process.env.COTIZACIONES_RC_SECRET = antes;
      }
      expect(repo.crear).not.toHaveBeenCalled();
    });

    it('registrar la emisión con recibo pendiente es solo del canal', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(fila());
      for (const h of [KEY, { ...KEY, 'x-cotizador-origen': 'cliente' }]) {
        expect(
          (
            await request(app)
              .patch(`/api/cotizaciones-rc/${CODIGO}/estado`)
              .set(h)
              .send({ estado: 'emitida', poliza: { cnpoliza: '28-1-9' } })
          ).status,
        ).toBe(403);
      }
      expect(repo.marcarEmitidaPendiente).not.toHaveBeenCalled();
    });
  });

  describe('verificación estricta del pago', () => {
    const banco = (monto: unknown, reciente?: boolean) => ({
      proveedor: 'bancamiga',
      estado: null,
      monto: monto as number | string | null,
      ...(reciente === undefined ? {} : { reciente }),
    });

    it('dominio: el registro de Pagos tiene que traer el monto del checkout y ser posterior al checkout', () => {
      expect(evaluarRegistros([banco(null)], 100).reason).toBe(
        'amount_missing',
      );
      expect(evaluarRegistros([banco(100, false)], 100)).toEqual({
        verified: false,
        reason: 'stale',
      });
      expect(evaluarRegistros([banco(200)], 100).reason).toBe(
        'amount_mismatch',
      );
      expect(
        evaluarRegistros([banco(100, false), banco('100.4', true)], 100),
      ).toEqual({ verified: true, reason: 'ok' });
    });

    it('el monto del aviso tiene que ser el total del checkout: ni menos ni más', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(pendiente());
      for (const amount of [100, 18000 * 1.05]) {
        const r = await request(app).post(urlAviso).send(aviso({ amount }));
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/no coincide/);
      }
      expect(repo.registrosDePago).not.toHaveBeenCalled();
      expect(repo.marcarPagada).not.toHaveBeenCalled();
    });

    it('un aviso en otra moneda no paga la cotización (Pagos cobra en Bs)', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(pendiente());
      vi.mocked(repo.registrosDePago).mockResolvedValue([]);
      const usd = await request(app)
        .post(urlAviso)
        .send(aviso({ currency: 'USD' }));
      expect(usd.status).toBe(400);
      expect(usd.body.message).toMatch(/USD/);
      // En Bs pasa a la verificación (aquí sin registro en Pagos: 409, no 400).
      const ves = await request(app)
        .post(urlAviso)
        .send(aviso({ currency: 'VES' }));
      expect(ves.status).toBe(409);
    });

    it('enforce: compara el registro de Pagos con el total del checkout, no con el aviso; sin monto o viejo no emite', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(pendiente());
      const casos = [
        [banco(9000)],
        [banco(null)],
        [banco(18000, false)],
        [{ proveedor: 'sypago', estado: 'PEND', monto: 18000 }],
      ];
      for (const filas of casos) {
        vi.mocked(repo.registrosDePago).mockResolvedValueOnce(filas);
        const r = await request(app).post(urlAviso).send(aviso());
        expect(r.status).toBe(409);
        expect(r.body.message).toMatch(/no está verificado/);
      }
      // Ventana: desde el checkout (creadoEn) más 24 h de margen.
      for (const c of vi.mocked(repo.registrosDePago).mock.calls) {
        expect(c[0]).toBe('219551279300');
        expect(c[1]).toBeGreaterThanOrEqual(24 * 60);
      }
      await espera();
      expect(repo.marcarPagada).not.toHaveBeenCalled();
      expect(nest.emitir).not.toHaveBeenCalled();
    });

    it('un valor mal escrito de COTIZACIONES_RC_VERIFICAR_PAGO cuenta como enforce', async () => {
      process.env.COTIZACIONES_RC_VERIFICAR_PAGO = 'enforse';
      vi.mocked(repo.porCodigo).mockResolvedValue(pendiente());
      vi.mocked(repo.registrosDePago).mockResolvedValue([]);
      expect((await request(app).post(urlAviso).send(aviso())).status).toBe(
        409,
      );
      expect(repo.marcarPagada).not.toHaveBeenCalled();
    });

    it('la misma referencia en dos cotizaciones a la vez: el índice único la rechaza y no se emite', async () => {
      vi.mocked(repo.porCodigo).mockResolvedValue(pendiente());
      vi.mocked(repo.registrosDePago).mockResolvedValue([banco(18000, true)]);
      vi.mocked(repo.marcarPagada).mockRejectedValue(
        new Error(
          'duplicate key value violates unique constraint "uq_cotizacion_rc_pago_referencia"',
        ),
      );
      const r = await request(app).post(urlAviso).send(aviso());
      expect(r.status).toBe(409);
      expect(r.body.message).toMatch(/ya se usó/);
      await espera();
      expect(repo.reclamarEmision).not.toHaveBeenCalled();
      expect(nest.emitir).not.toHaveBeenCalled();
    });
  });

  describe('RCP + RCE con un solo pago: el segundo recibo se aplica en caja', () => {
    const polizas = [
      {
        cramo: 27,
        cnpoliza: '27-1-1',
        cnrecibo: '27-100',
        urlpoliza: 'https://sis.test/p27.pdf',
        cobro: { ok: true },
      },
      {
        cramo: 37,
        cnpoliza: '37-1-1',
        cnrecibo: '37-100',
        urlpoliza: 'https://sis.test/p37.pdf',
        cobro: { ok: false, pendiente: true, caja: true, mpago: 10000 },
      },
    ];
    const cobrados = polizas.map((p) => ({ ...p, cobro: { ok: true } }));

    it('el correo lo dice claro: cuál quedó cobrado, cuál va a caja y que no paga de nuevo', () => {
      const correo = armarCorreoPoliza(
        fila({ producto: 'rc' }),
        polizas,
        300,
        [],
        false,
      ) as any;
      expect(correo.data.extraNote).toContain(
        'el recibo N.º 27-100 ya quedó cobrado y el recibo N.º 37-100 se aplicará en caja con ese mismo pago',
      );
      expect(correo.data.extraNote).toContain('No tiene que pagar de nuevo');
      const recibo37 = correo.fields.find(
        (x: any) => x.label === 'Recibo · Responsabilidad Civil Empresarial',
      );
      expect(recibo37.value).toBe(
        '37-100 (se aplica en caja con su mismo pago)',
      );
      // Con los dos recibos cobrados no hay aviso.
      const ambos = armarCorreoPoliza(
        fila({ producto: 'rc' }),
        cobrados,
        300,
        [],
        false,
      ) as any;
      expect(ambos.data.extraNote).not.toContain('caja');
      expect(avisoReciboCaja(cobrados)).toBeNull();
    });

    it('la respuesta trae avisoCobro para la pantalla; la emisión del canal sin pago no', () => {
      const pagado = {
        referencia: '1',
        monto: 30000,
        fecha: '2026-11-13',
        opcion: 'I',
        detalle: {},
      };
      const r = aRespuesta(
        fila({
          estado: 'emitida',
          pago: { pagado },
          poliza: armarPolizaGuardada(polizas),
        }),
      );
      expect(r.avisoCobro).toMatch(/37-100 se aplicará en caja/);
      const canal = aRespuesta(
        fila({
          estado: 'emitida',
          pago: { canal: { opcion: 'I' } },
          poliza: armarPolizaGuardada(
            polizas.map((p) => ({
              ...p,
              cobro: { ok: false, pendiente: true },
            })),
          ),
        }),
      );
      expect(canal.avisoCobro).toBeNull();
    });
  });
});

// ─── SSO de Sys2000: quién cotiza (19-nov-2026) ─────────────────────────────

describe('cotizaciones-rc · SSO de Sys2000 (intermediario que cotiza)', () => {
  const CREADOR = {
    modo: 'intermediario',
    cusuario: '20364172',
    cproductor: 1051,
    crol: '7',
    email: 'ana@lamundial.test',
    nombre: 'ANA PÉREZ',
    login: 'aperez',
    canal: 'Corretaje X',
  };

  // El creador va dentro del cuerpo firmado por el servidor del cotizador.
  const crearConCreador = (creador: unknown) =>
    crearFirmada({ producto: 'rcg', datos, creador }, 'admin');

  it('sanea el creador: solo modo intermediario con usuario o productor; lo demás es cotización web', () => {
    expect(creadorDe(CREADOR)).toEqual(CREADOR);
    expect(creadorDe({ ...CREADOR, cproductor: '1051', extra: 'x' })).toEqual(
      CREADOR,
    );
    expect(
      creadorDe({ ...CREADOR, cproductor: 'abc', cusuario: null }),
    ).toBeNull();
    expect(creadorDe({ cproductor: 1051 })).toBeNull();
    expect(creadorDe(null)).toBeNull();
    expect(
      validarCotizacionNueva({ producto: 'rcg', datos, creador: CREADOR })
        .creador,
    ).toEqual(CREADOR);
    expect(
      validarCotizacionNueva({ producto: 'rcg', datos }).creador,
    ).toBeNull();
  });

  it('emite con el productor y el usuario del creador; la cotización web no toca el body', () => {
    expect(actorDeEmision(CREADOR)).toEqual({
      productor: 1051,
      cusuario: 20364172,
    });
    expect(
      actorDeEmision({ ...CREADOR, cusuario: 'U7', cproductor: null }),
    ).toEqual({
      cusuario: 'U7',
    });
    expect(actorDeEmision(null)).toEqual({});
  });

  it('intermediario elegido (SSO sin productor o Técnica): la póliza se emite con él y no con el productor del body (80080) ni el del token', () => {
    const elegido = { cproductor: 2020, nombre: 'CORREDORES XYZ' };
    // Usuario del SSO sin productor en el token: el body trae el 80080 por defecto y no debe prevalecer.
    const sinProductor = {
      ...CREADOR,
      cproductor: null,
      intermediario: elegido,
    };
    expect(creadorDe(sinProductor)).toEqual(sinProductor);
    expect({ productor: 80080, ...actorDeEmision(sinProductor) }).toMatchObject(
      { productor: 2020, cusuario: 20364172 },
    );
    expect(emitidaPorDe(sinProductor)).toEqual({
      modo: 'intermediario',
      nombre: 'ANA PÉREZ',
      cproductor: 2020,
    });
    // Técnica con productor propio que eligió otro: manda el elegido.
    expect(
      actorDeEmision({ ...CREADOR, intermediario: elegido }).productor,
    ).toBe(2020);
    // Un intermediario mal formado se descarta y queda el productor del token; sin elección, como siempre.
    expect(
      actorDeEmision({ ...CREADOR, intermediario: { cproductor: 'x' } })
        .productor,
    ).toBe(1051);
    expect(creadorDe({ ...CREADOR, intermediario: { cproductor: 0 } })).toEqual(
      CREADOR,
    );
    // Cotización pública (sin creador): el body del cotizador con 80080 queda tal cual.
    expect(actorDeEmision(null)).toEqual({});
  });

  it('«Emitida por» sin login, correo ni cusuario', () => {
    expect(emitidaPorDe(CREADOR)).toEqual({
      modo: 'intermediario',
      nombre: 'ANA PÉREZ',
      cproductor: 1051,
    });
    expect(emitidaPorDe(null)).toEqual({
      modo: 'web',
      nombre: null,
      cproductor: null,
    });
    const r = aRespuesta(fila({ creador: CREADOR }));
    expect(r.emitidaPor).toEqual(emitidaPorDe(CREADOR));
    expect(JSON.stringify(r.emitidaPor)).not.toMatch(/aperez|ana@|20364172/);
    expect(aRespuesta(fila()).emitidaPor).toEqual({
      modo: 'web',
      nombre: null,
      cproductor: null,
    });
  });

  it('guarda el creador que manda el servidor del cotizador', async () => {
    vi.mocked(repo.crear).mockResolvedValue(fila({ creador: CREADOR }));
    const res = await crearConCreador(CREADOR);
    expect(res.status).toBe(201);
    expect(vi.mocked(repo.crear).mock.calls[0][0].creador).toEqual(CREADOR);
    expect(res.body.data.emitidaPor).toEqual({
      modo: 'intermediario',
      nombre: 'ANA PÉREZ',
      cproductor: 1051,
    });
  });

  it('la emisión desde Nexus (canal o pago) lleva el productor y el usuario de quien cotizó', async () => {
    const base = fila({
      estado: 'pendiente_pago',
      pago: { intentos: [intento] },
      creador: CREADOR,
    });
    vi.mocked(repo.reclamarEmisionCanal).mockResolvedValue(true);
    vi.mocked(repo.porCodigo).mockImplementation(async () => {
      const guardada = vi.mocked(repo.guardarPoliza).mock.calls[0]?.[1];
      return {
        ...base,
        opcion: 'II',
        pago: { ...(base.pago as object), canal: { opcion: 'II' } },
        ...(guardada ? { estado: 'emitida', poliza: guardada } : {}),
      };
    });
    vi.mocked(nest.emitir).mockResolvedValue({
      cnpoliza: '28-1-1',
      cnrecibo: '1',
      urlpoliza: 'https://sis.test/p.pdf',
    });
    vi.mocked(repo.reclamarCorreoPoliza).mockResolvedValue(false);

    const res = await request(app)
      .post(`/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`)
      .set(canal('POST', `/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`))
      .send({ opcion: 'II' });
    expect(res.status).toBe(200);
    expect(vi.mocked(nest.emitir).mock.calls[0][0]).toMatchObject({
      cramo: 28,
      prima_total: 180,
      productor: 1051,
      cusuario: 20364172,
      ncotizacion: CODIGO,
    });
    await espera();
  });
});

// H5: «admin» no puede ser solo una cabecera + la API key global; hace falta la firma del servidor del cotizador.
describe('rutas del canal: exigen firma del cotizador (x-cotizador-ts + x-cotizador-firma)', () => {
  const SOLO_CABECERA = { ...KEY, 'x-cotizador-origen': 'admin' };
  const RUTAS: Array<['get' | 'post' | 'patch', string]> = [
    ['get', '/api/cotizaciones-rc'],
    ['get', `/api/cotizaciones-rc/${CODIGO}?admin=1`],
    ['patch', `/api/cotizaciones-rc/${CODIGO}/estado`],
    ['post', `/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`],
  ];

  it('con API key y cabecera admin pero sin firma responde 403 y no toca datos', async () => {
    for (const [m, ruta] of RUTAS) {
      const r = await request(app)[m](ruta).set(SOLO_CABECERA).send({});
      expect(r.status, `${m} ${ruta}`).toBe(403);
    }
    expect(repo.listar).not.toHaveBeenCalled();
    expect(repo.porCodigo).not.toHaveBeenCalled();
  });

  it('rechaza firma vencida, de otra ruta, de otro método o con otro secreto', async () => {
    const ruta = `/api/cotizaciones-rc/${CODIGO}/emitir-pendiente`;
    const viejo = String(Date.now() - 6 * 60 * 1000);
    const casos = [
      canal('POST', ruta, viejo),
      canal('POST', `/api/cotizaciones-rc/OTRA-1/emitir-pendiente`),
      canal('GET', ruta),
      {
        ...canal('POST', ruta),
        'x-cotizador-firma': firmarCuerpo(
          'otro-secreto-que-no-es-el-compartido-0123456789',
          textoFirmaRuta('admin', 'POST', ruta, String(Date.now())),
        ),
      },
    ];
    for (const h of casos) {
      const r = await request(app).post(ruta).set(h).send({ opcion: 'I' });
      expect(r.status).toBe(403);
    }
    expect(repo.porCodigo).not.toHaveBeenCalled();
  });

  it('el detalle del cliente (sin ?admin=1) sigue sin firma; con firma válida el canal lista', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValueOnce(fila());
    const cliente = await request(app)
      .get(`/api/cotizaciones-rc/${CODIGO}`)
      .set({ ...KEY, 'x-cotizador-origen': 'cliente' });
    expect(cliente.status).toBe(200);
    vi.mocked(repo.listar).mockResolvedValueOnce([]);
    const lista = await request(app)
      .get('/api/cotizaciones-rc?vigencia=todas')
      .set(canal('GET', '/api/cotizaciones-rc?vigencia=todas'));
    expect(lista.status).toBe(200);
  });
});
