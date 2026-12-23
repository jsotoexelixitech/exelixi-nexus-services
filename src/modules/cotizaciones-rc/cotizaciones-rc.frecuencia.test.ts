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
  frecuenciasEmision: vi.fn(),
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
import { vigenciaDeEmision } from './cotizaciones-rc.sello';
import {
  aRespuesta,
  alternativaDe,
  armarCorreoPoliza,
  armarPolizaGuardada,
  avisoReciboCaja,
  cobroDeOpcion,
  desajusteDeCuota,
  bodyDeEmision,
  mesesDePoliza,
  emisionesDeOpcion,
  firmarCuerpo,
  montoTexto,
  polizasDe,
  primeraCuota,
  sha256,
  textoCuota,
  textoFirmaRuta,
  type FilaCotizacion,
} from './cotizaciones-rc.domain';

// Frecuencia de pago del cotizador RC (RCG ramo 28, RCP ramo 27, RCE ramo 37). Cada pago compra un periodo de póliza:
// con Semestral, Trimestral o Mensual la póliza sale con vigencia de 6, 3 o 1 mes y un solo recibo por la cuota cobrada
// (a nest-api va `ifrecuencia` A + `meses` y la prima de cada cobertura igual a su cuota). Anual: como siempre.

const KEY = { 'x-api-key': process.env.API_KEY as string };
const SECRETO = process.env.COTIZACIONES_RC_SECRET as string;
const TOKEN = 'token-del-intento';
const TASA = 100;
const REFERENCIA = '219551279300';
/** Monto en Bs a la tasa de la prueba, a dos decimales (16,67 × 100 no es exacto en coma flotante). */
const ves = (monto: number): number => Math.round(monto * TASA * 100) / 100;

type Frec = 'A' | 'S' | 'T' | 'M';
const FRECUENCIAS: { f: Frec; cuotas: number; nombre: string }[] = [
  { f: 'A', cuotas: 1, nombre: 'anual' },
  { f: 'S', cuotas: 2, nombre: 'semestral' },
  { f: 'T', cuotas: 4, nombre: 'trimestral' },
  { f: 'M', cuotas: 12, nombre: 'mensual' },
];
const EN_CUOTAS = FRECUENCIAS.filter((x) => x.f !== 'A');
const EMITIBLES = FRECUENCIAS.map((x) => x.f);

/**
 * Prima anual 400 en dos coberturas. La 1.ª cuota sigue la regla de sp_emision_condominio_nexus (cada cobertura paga
 * ROUND(prima / cuotas, 2)): S 150,25 + 49,75 · T 75,13 + 24,88 · M 25,04 + 8,29. En trimestral no es 400 / 4.
 */
const PRIMA = 400;
const COBERTURAS = [
  { ccober: '1', suma: 10000, prima: 300.5 },
  { ccober: '2', suma: 5000, prima: 99.5 },
];
const CUOTA: Record<Frec, number> = { A: 400, S: 200, T: 100.01, M: 33.33 };
/** Meses de póliza que compra cada pago y la cuota de cada cobertura (lo que recibe nest-api al emitir). */
const MESES: Record<string, number> = { S: 6, T: 3, M: 1 };
const CUOTA_COBERTURAS: Record<string, [number, number]> = {
  S: [150.25, 49.75],
  T: [75.13, 24.88],
  M: [25.04, 8.29],
};

const PRODUCTOS = [
  { cotizador: 'rcg', cramo: 28, codigo: 'RCG-2026-000123-7KQ4' },
  { cotizador: 'rcp', cramo: 27, codigo: 'RCP-2026-000124-8KQ5' },
  { cotizador: 'rce', cramo: 37, codigo: 'RCE-2026-000125-9KQ6' },
] as const;
const CODIGO_RC = 'RC-2026-000126-2KQ7';

const emision = (
  cotizador: string,
  cramo: number,
  f: Frec | 'B',
  prima = PRIMA,
  coberturas: { ccober: string; suma: number; prima?: number }[] = COBERTURAS,
) => ({
  modo: 'cotizador',
  cotizador,
  cramo,
  cplan: `P${cramo}`,
  ...(cramo === 28 ? { apartamento: 1 } : {}),
  prima_total: prima,
  coberturas,
  // Anual: el cotizador no manda el campo, igual que las cotizaciones guardadas antes de la frecuencia.
  // Con frecuencia de pago el cotizador manda también la vigencia del periodo (`meses`).
  ...(f === 'A'
    ? {}
    : { ifrecuencia: f, ...(MESES[f] ? { meses: MESES[f] } : {}) }),
});
/** RCP 200 + RCE 100 con un solo pago. 1.ª cuota: S 100 + 50 · T 50 + 25 · M 16,67 + 8,33. */
const emisionesRc = (f: Frec, fRce: Frec = f) => [
  emision('rcp', 27, f, 200, [{ ccober: '1', suma: 1000, prima: 200 }]),
  emision('rce', 37, fRce, 100, [{ ccober: '1', suma: 1000, prima: 100 }]),
];
const CUOTAS_RC: Record<Frec, [number, number]> = {
  A: [200, 100],
  S: [100, 50],
  T: [50, 25],
  M: [16.67, 8.33],
};

/** Tomador natural: en la rama de QA un tomador J o G exige además el representante legal para pagar o emitir. */
const datosDe = (I: unknown, prima = PRIMA) => ({
  tomador: {
    nombre: 'Ana Pérez',
    tipoDoc: 'V',
    documento: '12345678',
    correo: 'a@acme.com',
  },
  moneda: 'USD',
  alternativas: [{ opcion: 'I', limite: 10000, prima }],
  emisiones: { I },
});
const fila = (x: Partial<FilaCotizacion> = {}): FilaCotizacion => ({
  id: 123,
  codigo: PRODUCTOS[0].codigo,
  producto: 'rcg',
  estado: 'cotizada',
  origen: 'cliente',
  tomadorNombre: 'Ana Pérez',
  tomadorDocumento: '12345678',
  tomadorCorreo: 'a@acme.com',
  moneda: 'USD',
  opcion: null,
  datos: datosDe(emision('rcg', 28, 'A')),
  pago: null,
  poliza: null,
  error: null,
  correoPoliza: null,
  expiraEn: new Date(Date.now() + 86_400_000),
  createdAt: new Date(),
  updatedAt: null,
  ...x,
});
/** Intento de pago como lo guarda el checkout: con cuotas lleva la frecuencia y lo que se cobra (la 1.ª cuota). */
const intentoDe = (f: Frec, total: number, prima = PRIMA) => ({
  tokenHash: sha256(TOKEN),
  opcion: 'I',
  prima,
  ...(f === 'A'
    ? {}
    : {
        ifrecuencia: f,
        cuotas: FRECUENCIAS.find((x) => x.f === f)?.cuotas,
        cuota: total,
      }),
  moneda: 'USD',
  tasa: TASA,
  totalVes: ves(total),
  sid: '9',
  checkoutUrl: 'https://pagos.test/?sid=9',
  creadoEn: '2026-12-23T00:00:00.000Z',
});
const pagadoDe = (monto: number) => ({
  referencia: REFERENCIA,
  monto,
  fecha: '2026-12-23',
  opcion: 'I',
  detalle: { cbanco_ref: '0134' },
});
const aviso = (amount: number) => ({
  status: 'ok',
  paymentVerified: true,
  payment: {
    method: 'mobile',
    reference: REFERENCIA,
    amount,
    paidOn: '2026-12-23',
    bankCode: '0134',
  },
});
const espera = () => new Promise((r) => setTimeout(r, 20));
const checkout = (codigo: string) =>
  request(app)
    .post(`/api/cotizaciones-rc/${codigo}/checkout`)
    .set(KEY)
    .send({ opcion: 'I' });
const prepararCheckout = () => {
  vi.mocked(nest.tasaBcv).mockResolvedValue(TASA);
  vi.mocked(startCheckoutLink).mockResolvedValue({
    sid: '9',
    checkoutUrl: 'https://pagos.test/?sid=9',
    pagosModule: { order: 4, nombre: 'Pagos' },
  });
  vi.mocked(repo.guardarCheckout).mockResolvedValue(true);
};
/** Cotización con el pago ya confirmado por Pagos: el aviso la manda a emitir. */
const prepararPago = (totalVes: number) => {
  vi.mocked(repo.registrosDePago).mockResolvedValue([
    { proveedor: 'bancamiga', estado: null, monto: totalVes },
  ]);
  vi.mocked(repo.marcarPagada).mockResolvedValue(true);
  vi.mocked(repo.reclamarEmision).mockResolvedValue(true);
  vi.mocked(nest.cobrarRecibo).mockResolvedValue({
    ingresoCaja: 'https://caja',
    transaccion: 77,
  });
};
const pagar = (codigo: string, totalVes: number) =>
  request(app)
    .post(`/api/cotizaciones-rc/pago-callback/${codigo}?t=${TOKEN}`)
    .send(aviso(totalVes));

beforeEach(() => {
  vi.resetAllMocks();
  delete process.env.COTIZACIONES_RC_VERIFICAR_PAGO;
  vi.mocked(repo.referenciaUsada).mockResolvedValue(false);
  // nest-api con la frecuencia de pago desplegada (GET riesgos-generales/frecuencias).
  vi.mocked(nest.frecuenciasEmision).mockResolvedValue(EMITIBLES);
});

describe('cotizaciones-rc · frecuencia de pago · dominio', () => {
  const alt = { opcion: 'I' as const, limite: 10000, prima: PRIMA };

  it('1.ª cuota con la regla del SP: cada cobertura paga ROUND(prima / cuotas, 2)', () => {
    const e = (...primas: number[]) => ({
      coberturas: primas.map((prima, i) => ({ ccober: String(i), prima })),
    });
    expect(primeraCuota(e(400, 0), 12)).toBe(33.33);
    expect(primeraCuota(e(100.01), 2)).toBe(50.01);
    expect(primeraCuota(e(1.15), 2)).toBe(0.58);
    expect(primeraCuota(e(0.02), 4)).toBe(0.01);
    expect(primeraCuota(e(10, 10, 10), 12)).toBe(2.49);
    expect(primeraCuota(e(1234.56, 78.9), 1)).toBe(1313.46);
    // No es la prima total entre las cuotas: 300,50 + 99,50 en 4 cuotas son 75,13 + 24,88.
    expect(primeraCuota({ coberturas: COBERTURAS }, 4)).toBe(100.01);
    expect(primeraCuota({}, 12)).toBe(0);
  });

  it('anual cobra la prima de la opción; con cuotas, la suma de las primeras cuotas', () => {
    // Sin el campo (cotizaciones anteriores) o con «A»: anual, exactamente como antes.
    for (const e of [
      emision('rcg', 28, 'A'),
      { ...emision('rcg', 28, 'A'), ifrecuencia: 'A' },
    ]) {
      expect(cobroDeOpcion([e], alt)).toEqual({
        ifrecuencia: 'A',
        cuotas: 1,
        montos: [400],
        total: 400,
      });
    }
    for (const { f, cuotas } of EN_CUOTAS) {
      expect(cobroDeOpcion([emision('rcg', 28, f)], alt)).toEqual({
        ifrecuencia: f,
        cuotas,
        montos: [CUOTA[f]],
        total: CUOTA[f],
      });
      expect(
        cobroDeOpcion(emisionesRc(f), { ...alt, prima: 300 }),
      ).toMatchObject({
        cuotas,
        montos: CUOTAS_RC[f],
        total: CUOTAS_RC[f][0] + CUOTAS_RC[f][1],
      });
    }
  });

  it('solo las frecuencias que fracciona Sis2000, la misma en todas las pólizas y con prima por cobertura', () => {
    const de = (I: unknown, prima = PRIMA) =>
      emisionesDeOpcion(datosDe(I, prima), { ...alt, prima });
    for (const { f } of FRECUENCIAS) {
      expect(de(emision('rcg', 28, f))).toHaveLength(1);
      expect(de(emisionesRc(f), 300)).toHaveLength(2);
    }
    // Bimensual no existe en Sis2000 ni en nest-api: no se cobra ni se emite.
    expect(() => de(emision('rcg', 28, 'B'))).toThrow(
      /frecuencia de pago de la cotización no es válida/,
    );
    expect(() => de({ ...emision('rcg', 28, 'A'), ifrecuencia: '' })).toThrow(
      /frecuencia de pago/,
    );
    // RCP mensual + RCE anual: es un solo pago, no se mezclan.
    expect(() => de(emisionesRc('M', 'A'), 300)).toThrow(/frecuencia de pago/);
    // Sin la prima de cada cobertura no hay cómo calcular la cuota (anual no la necesita).
    const sinPrimas = [{ ccober: '1', suma: 10000 }];
    expect(() => de(emision('rcg', 28, 'M', PRIMA, sinPrimas))).toThrow(
      /prima de cada cobertura/,
    );
    expect(de(emision('rcg', 28, 'A', PRIMA, sinPrimas))).toHaveLength(1);
  });

  it('la emisión tiene que devolver lo cobrado: un solo recibo (A) por la cuota', () => {
    expect(
      desajusteDeCuota({ ifrecuencia: 'A', primaRecibo: 33.33 }, 'M', 33.33),
    ).toBeNull();
    // Un céntimo de redondeo no frena el cobro.
    expect(
      desajusteDeCuota({ ifrecuencia: 'A', primaRecibo: 33.34 }, 'M', 33.33),
    ).toBeNull();
    expect(
      desajusteDeCuota({ ifrecuencia: 'A', primaRecibo: 0.51 }, 'M', 0.5),
    ).toBeNull();
    // Sin la frecuencia en la respuesta, o fraccionada: no es la póliza de un recibo por el periodo.
    expect(desajusteDeCuota({}, 'M', 33.33)).toMatch(
      /no salió con un solo recibo por el periodo cobrado \(pago mensual\)/,
    );
    expect(
      desajusteDeCuota({ ifrecuencia: 'M', primaRecibo: 33.33 }, 'M', 33.33),
    ).toMatch(/un solo recibo/);
    // El recibo por toda la prima anual no es la cuota.
    expect(
      desajusteDeCuota({ ifrecuencia: 'A', primaRecibo: 400 }, 'M', 33.33),
    ).toMatch(/no es la cuota cobrada/);
    expect(
      desajusteDeCuota({ ifrecuencia: 'A', primaRecibo: 400 }, 'S', 200),
    ).toMatch(/no es la cuota cobrada/);
    expect(desajusteDeCuota({ ifrecuencia: 'A' }, 'M', 33.33)).toMatch(
      /sin monto/,
    );
  });

  // CRITERIO DE ACEPTACIÓN (emisión del 23/12/2026): la vigencia de la póliza sale de la frecuencia de pago.
  describe('vigencia según la frecuencia · emisión del 23/12/2026', () => {
    const EMITIDA = new Date('2026-12-23T15:30:00.000Z');
    const HASTA: Record<Frec, string> = {
      A: '23/12/2027',
      S: '23/06/2027',
      T: '23/03/2027',
      M: '23/01/2027',
    };
    const casos = [...PRODUCTOS.map((p) => ({ ...p, prima: PRIMA }))].flatMap(
      (p) => FRECUENCIAS.map((x) => ({ ...p, ...x })),
    );

    it.each(casos)(
      '$cotizador $nombre: lo que va a nest-api y la vigencia del anexo',
      ({ cotizador, cramo, f, cuotas }) => {
        const guardado = emision(cotizador, cramo, f);
        const datos = datosDe(guardado);
        expect(emisionesDeOpcion(datos, alt)).toHaveLength(1);
        const body = bodyDeEmision(guardado);
        // nest-api: fhasta = fdesde + meses (sin meses, un año). Un solo recibo: siempre A (anual va sin el campo).
        const vigNest = vigenciaDeEmision(EMITIDA, body.meses as number);
        expect([vigNest.desde, vigNest.hasta]).toEqual([
          '23/12/2026',
          HASTA[f],
        ]);
        // Anexo de Emisión: la misma vigencia, con los meses del body guardado.
        const vigAnexo = vigenciaDeEmision(
          EMITIDA,
          mesesDePoliza(datos, 'I', cramo),
        );
        expect([vigAnexo.desde, vigAnexo.hasta]).toEqual([
          '23/12/2026',
          HASTA[f],
        ]);
        if (f === 'A') {
          expect(body).toBe(guardado);
          expect(body).not.toHaveProperty('ifrecuencia');
          expect(body).not.toHaveProperty('meses');
          return;
        }
        expect(body).toMatchObject({
          ifrecuencia: 'A',
          meses: 12 / cuotas,
          prima_total: CUOTA[f],
          coberturas: [
            { ccober: '1', suma: 10000, prima: CUOTA_COBERTURAS[f][0] },
            { ccober: '2', suma: 5000, prima: CUOTA_COBERTURAS[f][1] },
          ],
        });
        // El recibo único (suma de las coberturas) es exactamente lo cobrado.
        expect(cobroDeOpcion([guardado], alt).total).toBe(body.prima_total);
        // La frecuencia elegida sigue en la cotización guardada (la imprime el anexo).
        expect(guardado.ifrecuencia).toBe(f);
      },
    );

    it('RCP con contrato de 3 meses: igual que antes (pago único, vigencia del contrato)', () => {
      const guardado = { ...emision('rcp', 27, 'A'), meses: 3 };
      expect(emisionesDeOpcion(datosDe(guardado), alt)).toHaveLength(1);
      expect(bodyDeEmision(guardado)).toBe(guardado);
      expect(cobroDeOpcion([guardado], alt)).toMatchObject({
        cuotas: 1,
        total: PRIMA,
      });
      expect(vigenciaDeEmision(EMITIDA, 3)).toMatchObject({
        desde: '23/12/2026',
        hasta: '23/03/2027',
      });
    });

    it('la vigencia tiene que ser la de la frecuencia: otra, o ninguna, no se cobra ni se emite', () => {
      const de = (extra: object) =>
        emisionesDeOpcion(
          datosDe({ ...emision('rcg', 28, 'S'), ...extra }),
          alt,
        );
      expect(de({})).toHaveLength(1);
      expect(() => de({ meses: 3 })).toThrow(
        /no corresponde a su frecuencia de pago \(semestral: 6 meses\)/,
      );
      expect(() => de({ meses: 12 })).toThrow(/frecuencia de pago/);
      // Cotización guardada antes de esta regla (cuotas sin `meses`): hay que cotizar de nuevo.
      expect(() => de({ meses: undefined })).toThrow(/cotizar de nuevo/);
    });
  });

  it('el texto del pago dice la frecuencia, la vigencia que compra y la prima anual', () => {
    expect(textoCuota({ ifrecuencia: 'M', cuotas: 12 }, 400, 'USD')).toBe(
      'Cuota mensual · vigencia 1 mes · prima anual USD 400,00',
    );
    expect(textoCuota({ ifrecuencia: 'S', cuotas: 2 }, 1234.5, 'BS')).toBe(
      'Cuota semestral · vigencia 6 meses · prima anual Bs. 1.234,50',
    );
    expect(textoCuota({ ifrecuencia: 'A', cuotas: 1 }, 400, 'USD')).toBe('');
    expect(montoTexto(33.33, 'USD')).toBe('USD 33,33');
  });

  it('la póliza guardada conserva la frecuencia y la cuota; una anual queda como siempre', () => {
    const guardada = armarPolizaGuardada([
      {
        cramo: 27,
        prima: 200,
        ifrecuencia: 'M',
        cuotas: 12,
        cuota: 16.67,
        cnpoliza: '27-1-1',
        cnrecibo: '27-100',
        urlpoliza: '',
      },
      {
        cramo: 37,
        prima: 100,
        ifrecuencia: 'M',
        cuotas: 12,
        cuota: 8.33,
        cnpoliza: '37-1-1',
        cnrecibo: '37-100',
        urlpoliza: '',
      },
    ]);
    expect(
      polizasDe(guardada).map((p) => [p.ifrecuencia, p.cuotas, p.cuota]),
    ).toEqual([
      ['M', 12, 16.67],
      ['M', 12, 8.33],
    ]);
    expect(polizasDe({ cnpoliza: '28-1-1', cnrecibo: '9' })).toEqual([
      { cnpoliza: '28-1-1', cnrecibo: '9', urlpoliza: '' },
    ]);
  });

  it('el correo de la póliza dice la prima anual y la forma de pago; con el recibo en caja, que es esa cuota', () => {
    const una = {
      cnpoliza: '28-1-1',
      cnrecibo: '28-100',
      urlpoliza: 'https://sis.test/p.pdf',
      cobro: { ok: true },
    };
    const campos = (p: object, prima = PRIMA) =>
      (
        armarCorreoPoliza(fila(), { ...una, ...p }, prima, [], false) as {
          fields: { label: string; value: string }[];
        }
      ).fields.map((x) => [x.label, x.value]);
    expect(campos({})).toEqual([
      ['Póliza', '28-1-1'],
      ['Producto', 'Responsabilidad Civil General'],
      ['Prima total', 'USD 400,00'],
      ['Recibo', '28-100'],
    ]);
    expect(campos({ ifrecuencia: 'M', cuotas: 12, cuota: 33.33 })).toEqual([
      ['Póliza', '28-1-1'],
      ['Producto', 'Responsabilidad Civil General'],
      ['Prima anual', 'USD 400,00'],
      ['Forma de pago', 'Mensual · vigencia 1 mes · cuota: USD 33,33'],
      ['Recibo', '28-100'],
    ]);

    const rc = [
      {
        cramo: 27,
        ifrecuencia: 'T',
        cuotas: 4,
        cuota: 50,
        cnpoliza: '27-1-1',
        cnrecibo: '27-100',
        cobro: { ok: true },
      },
      {
        cramo: 37,
        ifrecuencia: 'T',
        cuotas: 4,
        cuota: 25,
        cnpoliza: '37-1-1',
        cnrecibo: '37-100',
        cobro: { ok: false, pendiente: true, caja: true, mpago: 2500 },
      },
    ];
    const correo = armarCorreoPoliza(
      fila({ producto: 'rc' }),
      rc,
      300,
      [],
      false,
    ) as {
      fields: { label: string; value: string }[];
      data: { extraNote: string };
    };
    expect(correo.fields.find((x) => x.label === 'Forma de pago')?.value).toBe(
      'Trimestral · vigencia 3 meses · cuota: USD 75,00',
    );
    expect(correo.fields.find((x) => x.label === 'Prima anual')?.value).toBe(
      'USD 300,00',
    );
    expect(correo.data.extraNote).toContain(
      'Su pago en línea cubre la cuota de todas sus pólizas',
    );
    expect(correo.data.extraNote).toContain(
      'No tiene que pagar esa cuota de nuevo',
    );
    // Anual: el aviso de caja sigue hablando de la prima.
    expect(
      avisoReciboCaja(
        rc.map(({ ifrecuencia: _f, cuotas: _n, cuota: _c, ...p }) => p),
      ),
    ).toContain('Su pago en línea cubre la prima de todas sus pólizas');
  });

  it('la respuesta dice si el enlace de pago abierto cobra una cuota', () => {
    const conCuota = aRespuesta(
      fila({
        estado: 'pendiente_pago',
        pago: { intentos: [intentoDe('M', CUOTA.M)] },
      }),
    );
    expect(conCuota.pago).toMatchObject({
      totalVes: 3333,
      ifrecuencia: 'M',
      cuotas: 12,
      cuota: 33.33,
    });
    const anual = aRespuesta(
      fila({
        estado: 'pendiente_pago',
        pago: { intentos: [intentoDe('A', CUOTA.A)] },
      }),
    );
    expect(anual.pago).toMatchObject({ totalVes: 40000 });
    expect(anual.pago).not.toHaveProperty('cuotas');
    expect(JSON.stringify(conCuota)).not.toContain(sha256(TOKEN));
  });
});

describe.each(PRODUCTOS)(
  'cotizaciones-rc · frecuencia de pago · $cotizador (ramo $cramo)',
  ({ cotizador, cramo, codigo }) => {
    const filaDe = (f: Frec, x: Partial<FilaCotizacion> = {}) =>
      fila({
        codigo,
        producto: cotizador,
        datos: datosDe(emision(cotizador, cramo, f)),
        ...x,
      });

    it.each(FRECUENCIAS)(
      '$nombre: manda a pagar la cuota (o la prima anual) y lo deja dicho en el pago',
      async ({ f, cuotas, nombre }) => {
        const vigencia = f === 'M' ? '1 mes' : `${MESES[f]} meses`;
        vi.mocked(repo.porCodigo).mockResolvedValue(filaDe(f));
        prepararCheckout();
        const res = await checkout(codigo);
        expect(res.status).toBe(200);
        const totalVes = ves(CUOTA[f]);
        const patch = vi.mocked(startCheckoutLink).mock.calls[0][2] as any;
        // Pagos cobra `totalVes` tal cual: es la cuota, no la prima anual, y no la vuelve a dividir.
        expect(patch.checkout.totalVes).toBe(totalVes);
        expect(patch.checkout.totalUsd).toBe(CUOTA[f]);
        expect(patch.checkout.lines).toEqual([
          {
            label:
              f === 'A'
                ? 'Prima anual · opción I'
                : `Cuota ${nombre} · vigencia ${vigencia} · prima anual USD 400,00 · opción I`,
            amountVes: totalVes,
            amountUsd: CUOTA[f],
          },
        ]);
        expect(patch.payload.detalleMonto).toEqual(
          f === 'A'
            ? { tipo: 'anual' }
            : {
                tipo: 'cuota',
                ifrecuencia: f,
                cuotas,
                cuota: 1,
                primaAnual: PRIMA,
              },
        );
        // Nada en la raíz que active en Pagos su fraccionamiento ni la domiciliación (lo emite Nexus, no Pagos).
        for (const clave of ['ifrecuencia', 'frecuencia', 'fraccionado']) {
          expect(patch.payload).not.toHaveProperty(clave);
        }
        const guardado = (
          vi.mocked(repo.guardarCheckout).mock.calls[0][2] as any
        ).intentos[0];
        expect(guardado).toMatchObject({ prima: PRIMA, totalVes, tasa: TASA });
        expect(res.body.data).toMatchObject({
          prima: PRIMA,
          totalVes,
          polizas: [{ cramo, prima: PRIMA }],
        });
        if (f === 'A') {
          // Anual no cambia: no consulta a nest-api ni agrega campos.
          expect(nest.frecuenciasEmision).not.toHaveBeenCalled();
          for (const x of [guardado, res.body.data, res.body.data.polizas[0]]) {
            expect(x).not.toHaveProperty('cuotas');
            expect(x).not.toHaveProperty('cuota');
          }
        } else {
          expect(nest.frecuenciasEmision).toHaveBeenCalledTimes(1);
          const cuota = { ifrecuencia: f, cuotas, cuota: CUOTA[f] };
          expect(guardado).toMatchObject(cuota);
          expect(res.body.data).toMatchObject(cuota);
          expect(res.body.data.polizas[0].cuota).toBe(CUOTA[f]);
        }
      },
    );

    it.each(FRECUENCIAS)(
      '$nombre: con el pago confirmado emite el periodo pagado (un recibo por la cuota) y lo cobra',
      async ({ f, cuotas }) => {
        const totalVes = ves(CUOTA[f]);
        vi.mocked(repo.porCodigo).mockResolvedValue(
          filaDe(f, {
            estado: 'pendiente_pago',
            pago: {
              intentos: [intentoDe(f, CUOTA[f])],
              pagado: pagadoDe(totalVes),
            },
          }),
        );
        prepararPago(totalVes);
        vi.mocked(nest.emitir).mockResolvedValue({
          cnpoliza: `${cramo}-1-0001`,
          cnrecibo: `${cramo}-100`,
          urlpoliza: 'https://pdf',
          ifrecuencia: 'A',
          primaRecibo: CUOTA[f],
        });

        const res = await pagar(codigo, totalVes);
        expect(res.status).toBe(202);
        await espera();

        // Anual: el body de la cotización. Con frecuencia: el periodo pagado, con un solo recibo (A) por la cuota.
        expect(nest.emitir).toHaveBeenCalledTimes(1);
        const body = vi.mocked(nest.emitir).mock.calls[0][0];
        expect(body).toMatchObject({
          modo: 'cotizador',
          cotizador,
          cramo,
          prima_total: CUOTA[f],
          coberturas:
            f === 'A'
              ? COBERTURAS
              : COBERTURAS.map((c, i) => ({
                  ...c,
                  prima: CUOTA_COBERTURAS[f][i],
                })),
          ncotizacion: codigo,
        });
        if (f === 'A') {
          expect(body).not.toHaveProperty('ifrecuencia');
          expect(body).not.toHaveProperty('meses');
        } else {
          expect(body.ifrecuencia).toBe('A');
          expect(body.meses).toBe(MESES[f]);
        }
        // Al recibo se le aplica lo pagado: la cuota (o la prima anual).
        expect(vi.mocked(nest.cobrarRecibo).mock.calls[0][0]).toMatchObject({
          cnrecibo: `${cramo}-100`,
          mpago: totalVes,
          xreferencia: REFERENCIA,
        });
        const pagado = vi.mocked(repo.marcarPagada).mock.calls[0][2] as any;
        expect(pagado).toMatchObject({ monto: totalVes, totalVes });
        const guardada = vi.mocked(repo.guardarPoliza).mock.calls[0][1] as any;
        expect(guardada).toMatchObject({
          cnpoliza: `${cramo}-1-0001`,
          cnrecibo: `${cramo}-100`,
          cobro: { ok: true, ingresoCaja: 'https://caja' },
        });
        if (f === 'A') {
          expect(nest.frecuenciasEmision).not.toHaveBeenCalled();
          expect(pagado).not.toHaveProperty('cuotas');
          expect(Object.keys(guardada).sort()).toEqual([
            'cnpoliza',
            'cnrecibo',
            'cobro',
            'emitidaEn',
            'urlpoliza',
          ]);
        } else {
          const cuota = { ifrecuencia: f, cuotas, cuota: CUOTA[f] };
          expect(pagado).toMatchObject(cuota);
          expect(guardada).toMatchObject(cuota);
        }
      },
    );
  },
);

describe('cotizaciones-rc · frecuencia de pago · RCP + RCE con un solo pago', () => {
  const filaRc = (f: Frec, x: Partial<FilaCotizacion> = {}) =>
    fila({
      codigo: CODIGO_RC,
      producto: 'rc',
      datos: datosDe(emisionesRc(f), 300),
      ...x,
    });

  it.each(EN_CUOTAS)(
    '$nombre: el pago es la suma de las cuotas, con una línea por póliza y su prima anual',
    async ({ f, cuotas, nombre }) => {
      const vigencia = f === 'M' ? '1 mes' : `${MESES[f]} meses`;
      vi.mocked(repo.porCodigo).mockResolvedValue(filaRc(f));
      prepararCheckout();
      const res = await checkout(CODIGO_RC);
      expect(res.status).toBe(200);
      const [rcp, rce] = CUOTAS_RC[f];
      const patch = vi.mocked(startCheckoutLink).mock.calls[0][2] as any;
      expect(patch.checkout.totalUsd).toBe(rcp + rce);
      expect(patch.checkout.totalVes).toBe(ves(rcp + rce));
      expect(patch.checkout.lines).toEqual([
        {
          label: `Responsabilidad Civil Patronal · opción I · Cuota ${nombre} · vigencia ${vigencia} · prima anual USD 200,00`,
          amountVes: ves(rcp),
          amountUsd: rcp,
        },
        {
          label: `Responsabilidad Civil Empresarial · opción I · Cuota ${nombre} · vigencia ${vigencia} · prima anual USD 100,00`,
          amountVes: ves(rce),
          amountUsd: rce,
        },
      ]);
      expect(patch.payload.detalleMonto).toMatchObject({
        tipo: 'cuota',
        ifrecuencia: f,
        cuotas,
        primaAnual: 300,
      });
      expect(res.body.data).toMatchObject({
        prima: 300,
        ifrecuencia: f,
        cuotas,
        cuota: rcp + rce,
        polizas: [
          { cramo: 27, prima: 200, cuota: rcp },
          { cramo: 37, prima: 100, cuota: rce },
        ],
      });
    },
  );

  it.each(EN_CUOTAS)(
    '$nombre: emite las dos pólizas por el periodo pagado y reparte el pago por la cuota de cada una',
    async ({ f, cuotas }) => {
      const [rcp, rce] = CUOTAS_RC[f];
      const totalVes = ves(rcp + rce);
      vi.mocked(repo.porCodigo).mockResolvedValue(
        filaRc(f, {
          estado: 'pendiente_pago',
          pago: {
            intentos: [intentoDe(f, rcp + rce, 300)],
            pagado: pagadoDe(totalVes),
          },
        }),
      );
      prepararPago(totalVes);
      vi.mocked(nest.emitir).mockImplementation(async (b) => ({
        cnpoliza: `${String(b.cramo)}-1-1`,
        cnrecibo: `${String(b.cramo)}-100`,
        urlpoliza: 'https://pdf',
        ifrecuencia: String(b.ifrecuencia),
        primaRecibo: Number(b.cramo) === 27 ? rcp : rce,
      }));

      expect((await pagar(CODIGO_RC, totalVes)).status).toBe(202);
      await espera();

      expect(
        vi
          .mocked(nest.emitir)
          .mock.calls.map((c) => [
            c[0].cramo,
            c[0].prima_total,
            c[0].ifrecuencia,
            c[0].meses,
          ]),
      ).toEqual([
        [27, rcp, 'A', MESES[f]],
        [37, rce, 'A', MESES[f]],
      ]);
      // El primer recibo se cobra por su cuota; el segundo queda para caja con la suya (una referencia no se aplica dos veces).
      expect(
        vi
          .mocked(nest.cobrarRecibo)
          .mock.calls.map((c) => [c[0].cnrecibo, c[0].mpago]),
      ).toEqual([['27-100', ves(rcp)]]);
      const guardada = vi.mocked(repo.guardarPoliza).mock.calls[0][1] as any;
      expect(guardada.polizas).toMatchObject([
        {
          cramo: 27,
          prima: 200,
          ifrecuencia: f,
          cuotas,
          cuota: rcp,
          cobro: { ok: true, mpago: ves(rcp) },
        },
        {
          cramo: 37,
          prima: 100,
          ifrecuencia: f,
          cuotas,
          cuota: rce,
          cobro: { ok: false, pendiente: true, caja: true, mpago: ves(rce) },
        },
      ]);
    },
  );
});

describe('cotizaciones-rc · frecuencia de pago · blindaje', () => {
  const { cotizador, cramo, codigo } = PRODUCTOS[0];
  const filaDe = (f: Frec, x: Partial<FilaCotizacion> = {}) =>
    fila({ datos: datosDe(emision(cotizador, cramo, f)), ...x });
  const pagadaDe = (f: Frec, x: Partial<FilaCotizacion> = {}) =>
    filaDe(f, {
      estado: 'pendiente_pago',
      pago: {
        intentos: [intentoDe(f, CUOTA[f])],
        pagado: pagadoDe(ves(CUOTA[f])),
      },
      ...x,
    });

  it('nest-api sin la frecuencia desplegada: no se cobra una cuota (emitiría anual); anual sigue igual', async () => {
    prepararCheckout();
    // Versión anterior: no tiene la ruta, o no emite esa frecuencia.
    for (const preparar of [
      () =>
        vi
          .mocked(nest.frecuenciasEmision)
          .mockRejectedValue(new Error('Cannot GET')),
      () => vi.mocked(nest.frecuenciasEmision).mockResolvedValue(['A']),
    ]) {
      preparar();
      vi.mocked(repo.porCodigo).mockResolvedValue(filaDe('M'));
      const res = await checkout(codigo);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(
        'El pago en cuotas no está disponible en este momento. Contacta a tu asesor de seguros.',
      );
    }
    expect(startCheckoutLink).not.toHaveBeenCalled();
    expect(repo.guardarCheckout).not.toHaveBeenCalled();

    vi.mocked(repo.porCodigo).mockResolvedValue(filaDe('A'));
    expect((await checkout(codigo)).status).toBe(200);
    expect(startCheckoutLink).toHaveBeenCalledTimes(1);
  });

  it('una frecuencia que Sis2000 no fracciona (bimensual) no se manda a pagar', async () => {
    prepararCheckout();
    vi.mocked(repo.porCodigo).mockResolvedValue(
      fila({ datos: datosDe(emision(cotizador, cramo, 'B')) }),
    );
    const res = await checkout(codigo);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/frecuencia de pago/);
    expect(startCheckoutLink).not.toHaveBeenCalled();
  });

  it('cotización en bolívares: la cuota se cobra tal cual, sin tasa', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(filaDe('M', { moneda: 'Bs' }));
    prepararCheckout();
    const res = await checkout(codigo);
    expect(res.status).toBe(200);
    const patch = vi.mocked(startCheckoutLink).mock.calls[0][2] as any;
    expect(patch.checkout.totalVes).toBe(33.33);
    expect(patch.checkout).not.toHaveProperty('totalUsd');
    expect(patch.checkout.lines).toEqual([
      {
        label:
          'Cuota mensual · vigencia 1 mes · prima anual Bs. 400,00 · opción I',
        amountVes: 33.33,
      },
    ]);
    expect(nest.tasaBcv).not.toHaveBeenCalled();
  });

  it('si nest-api deja de emitir la frecuencia después del pago, no emite anual: queda pagada con el error', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(pagadaDe('T'));
    prepararPago(ves(CUOTA.T));
    vi.mocked(nest.frecuenciasEmision).mockResolvedValue([]);
    expect((await pagar(codigo, ves(CUOTA.T))).status).toBe(202);
    await espera();
    expect(nest.emitir).not.toHaveBeenCalled();
    expect(nest.cobrarRecibo).not.toHaveBeenCalled();
    expect(repo.guardarPoliza).not.toHaveBeenCalled();
    expect(vi.mocked(repo.guardarError).mock.calls[0]).toEqual([
      codigo,
      expect.stringContaining('pago en cuotas no está disponible'),
    ]);
  });

  it.each([
    ['sin la frecuencia en la respuesta (nest-api anterior)', {}],
    ['fraccionada en cuotas', { ifrecuencia: 'M', primaRecibo: CUOTA.M }],
    [
      'con el recibo por toda la prima anual',
      { ifrecuencia: 'A', primaRecibo: PRIMA },
    ],
  ])(
    'póliza emitida %s: el pago de la cuota no se aplica solo al recibo, ni en el reintento',
    async (_caso, eco) => {
      const P = {
        cnpoliza: '28-1-0001',
        cnrecibo: '28-100',
        urlpoliza: 'https://pdf',
      };
      vi.mocked(repo.porCodigo).mockResolvedValue(pagadaDe('M'));
      prepararPago(ves(CUOTA.M));
      vi.mocked(nest.emitir).mockResolvedValue({ ...P, ...eco });
      expect((await pagar(codigo, ves(CUOTA.M))).status).toBe(202);
      await espera();
      expect(nest.emitir).toHaveBeenCalledTimes(1);
      expect(nest.cobrarRecibo).not.toHaveBeenCalled();
      const guardada = vi.mocked(repo.guardarPoliza).mock.calls[0][1] as any;
      expect(guardada).toMatchObject({
        ...P,
        ifrecuencia: 'M',
        cuotas: 12,
        cuota: 33.33,
        cobro: { ok: false, pendiente: true, revisar: true },
      });
      expect(guardada.cobro.error).toMatch(/hay que revisar/);

      // El reintento del admin tampoco lo cobra: lo revisa una persona.
      vi.mocked(repo.porCodigo).mockResolvedValue(
        pagadaDe('M', { estado: 'emitida', opcion: 'I', poliza: guardada }),
      );
      const re = await request(app)
        .post(`/api/cotizaciones-rc/${codigo}/reintentar`)
        .set(KEY);
      expect(re.status).toBe(200);
      expect(nest.emitir).toHaveBeenCalledTimes(1);
      expect(nest.cobrarRecibo).not.toHaveBeenCalled();
      expect(
        (vi.mocked(repo.guardarPoliza).mock.calls[1][1] as any).cobro,
      ).toMatchObject({ ok: false, revisar: true });
    },
  );

  it('emitir como pendiente (canal, sin pago): la póliza sale por el periodo de la frecuencia y no se cobra nada', async () => {
    const ruta = `/api/cotizaciones-rc/${codigo}/emitir-pendiente`;
    const ts = String(Date.now());
    vi.mocked(repo.reclamarEmisionCanal).mockResolvedValue(true);
    vi.mocked(repo.porCodigo).mockImplementation(async () => {
      const guardada = vi.mocked(repo.guardarPoliza).mock.calls[0]?.[1];
      return filaDe('S', {
        opcion: 'I',
        pago: { canal: { opcion: 'I' } },
        ...(guardada ? { estado: 'emitida', poliza: guardada } : {}),
      });
    });
    vi.mocked(nest.emitir).mockResolvedValue({
      cnpoliza: '28-1-0001',
      cnrecibo: '28-100',
      urlpoliza: 'https://pdf',
      ifrecuencia: 'A',
      primaRecibo: CUOTA.S,
    });
    const res = await request(app)
      .post(ruta)
      .set({
        ...KEY,
        'x-cotizador-origen': 'admin',
        'x-cotizador-ts': ts,
        'x-cotizador-firma': firmarCuerpo(
          SECRETO,
          textoFirmaRuta('admin', 'POST', ruta, ts),
        ),
      })
      .send({ opcion: 'I' });
    expect(res.status).toBe(200);
    expect(vi.mocked(nest.emitir).mock.calls[0][0]).toMatchObject({
      cramo,
      prima_total: CUOTA.S,
      ifrecuencia: 'A',
      meses: 6,
    });
    expect(nest.cobrarRecibo).not.toHaveBeenCalled();
    expect(repo.marcarPagada).not.toHaveBeenCalled();
    expect(vi.mocked(repo.guardarPoliza).mock.calls[0][1]).toMatchObject({
      cnpoliza: '28-1-0001',
      ifrecuencia: 'S',
      cuotas: 2,
      cuota: 200,
      cobro: { ok: false, pendiente: true },
    });
    await espera();
  });

  it('el monto pagado tiene que ser la cuota del checkout: la prima anual tampoco sirve', async () => {
    vi.mocked(repo.porCodigo).mockResolvedValue(pagadaDe('M'));
    prepararPago(ves(CUOTA.M));
    for (const monto of [ves(PRIMA), 3000]) {
      expect((await pagar(codigo, monto)).status).toBe(400);
    }
    expect(repo.marcarPagada).not.toHaveBeenCalled();
    expect(nest.emitir).not.toHaveBeenCalled();
  });

  it('alternativaDe sigue dando la prima anual de la opción', () => {
    expect(
      alternativaDe(datosDe(emision(cotizador, cramo, 'M')), 'I').prima,
    ).toBe(PRIMA);
  });
});
