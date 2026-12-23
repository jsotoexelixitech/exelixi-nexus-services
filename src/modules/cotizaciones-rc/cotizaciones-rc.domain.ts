/**
 * Cotizaciones del cotizador RC — lógica pura (sin BD ni red), testeable.
 *
 * Una cotización guarda el JSON completo del cotizador; el registro es permanente y la vigencia de 15 días solo
 * cierra el acceso y el pago del cliente. El cliente la trae por código, elige una
 * alternativa (I, II o III), paga en el módulo de Pagos y, con el pago confirmado, Nexus emite la póliza en
 * nest-api (riesgos-generales/emision, modo cotizador) y cobra el recibo (external/collection/activate).
 *
 * Una opción puede llevar más de una póliza (RCP + RCE = ramos 27 y 37): un solo pago por la suma de las primas,
 * una emisión y un cobro por ramo, y un único correo con todas las pólizas y recibos.
 */
import { createHash, createHmac, randomInt, timingSafeEqual } from 'crypto';
import { AppError } from '../../utils/app-error';

export const DIAS_VIGENCIA = 15;
export const ESTADOS = [
  'cotizada',
  'en_revision',
  'rechazada',
  'pendiente_pago',
  'pagada',
  'emitida',
] as const;
export type EstadoCotizacion = (typeof ESTADOS)[number];
export const PRODUCTOS = ['rcg', 'rcp', 'rce', 'rc'] as const;
export type ProductoCotizacion = (typeof PRODUCTOS)[number];
export const OPCIONES = ['I', 'II', 'III'] as const;
export type Opcion = (typeof OPCIONES)[number];

/** Ramos que nest-api emite con prima informada (RIESGOS_GENERALES_COTIZADOR_RAMOS). */
export const RAMOS_COTIZADOR = [27, 28, 37];
/** Pólizas que puede llevar una opción: RCP + RCE («Ambas») son dos, una por ramo. */
export const MAX_POLIZAS = 2;
/** Intentos de checkout que se conservan por cotización (el cliente puede abrir Pagos más de una vez). */
export const MAX_INTENTOS = 5;

type Obj = Record<string, unknown>;
export const esObj = (v: unknown): v is Obj =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const texto = (v: unknown, max: number): string =>
  String(v ?? '')
    .trim()
    .slice(0, max);
export const redondear = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

// Sin 0, 1, I ni O: el cliente lo dicta o lo copia a mano.
const ALFABETO = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODIGO_RE = /^(RCG|RCP|RCE|RC)-\d{4}-\d{6}-[2-9A-HJ-NP-Z]{4}$/;

export function sufijoAleatorio(): string {
  let s = '';
  for (let i = 0; i < 4; i++) s += ALFABETO[randomInt(ALFABETO.length)];
  return s;
}

/**
 * Código legible y correlativo: RCG-2026-000123-7KQ4. El sufijo aleatorio evita que alguien recorra los
 * correlativos y lea cotizaciones ajenas (traen nombre, RIF y correo del tomador).
 */
export function generarCodigo(
  producto: ProductoCotizacion,
  anio: number,
  correlativo: number,
  sufijo: string = sufijoAleatorio(),
): string {
  return `${producto.toUpperCase()}-${anio}-${String(correlativo).padStart(6, '0')}-${sufijo}`;
}

/** Código tal como lo escribe el cliente (minúsculas, espacios) → canónico; null si no tiene el formato. */
export function normalizarCodigo(v: unknown): string | null {
  const c = String(v ?? '')
    .toUpperCase()
    .replace(/\s+/g, '');
  return CODIGO_RE.test(c) ? c : null;
}

export interface CotizacionNueva {
  producto: ProductoCotizacion;
  origen: 'admin' | 'cliente';
  tomadorNombre: string;
  tomadorDocumento: string | null;
  tomadorCorreo: string | null;
  moneda: string | null;
  datos: Obj;
  /** Intermediario que cotizó (SSO de Sys2000); null = cotización web. */
  creador: CreadorCotizacion | null;
  /** Estado con el que nace: en_revision si la suma supera el umbral de revisión técnica. */
  estado: 'cotizada' | 'en_revision';
  /** Registro de la revisión técnica (siempre presente en las cotizaciones nuevas). */
  revision: RevisionCotizacion;
}

// ─── Quién cotiza (SSO de Sys2000) ──────────────────────────────────────────

/**
 * Intermediario que entró al cotizador desde Sys2000. Lo arma el servidor del cotizador con el nexus_token que él
 * mismo validó (nunca el navegador); llega en el body que solo ese servidor puede mandar (x-api-key).
 */
export interface CreadorCotizacion {
  modo: 'intermediario';
  cusuario: string | null;
  cproductor: number | null;
  crol: string | null;
  email: string | null;
  nombre: string | null;
  login: string | null;
  canal: string | null;
  /**
   * Intermediario con el que se emite cuando el usuario del SSO no trae productor propio o es de Técnica y eligió otro
   * (ya validado por el servidor del cotizador, que firma el body). Manda sobre `cproductor` al emitir.
   */
  intermediario?: { cproductor: number; nombre: string | null };
}

const textoONull = (v: unknown, max: number): string | null =>
  typeof v === 'string' || typeof v === 'number' ? texto(v, max) || null : null;

const enteroPositivo = (v: unknown): number | null => {
  const s =
    typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  return /^\d{1,10}$/.test(s) && Number(s) > 0 ? Number(s) : null;
};

/** `creador` del body saneado; cualquier otra cosa (o nada) = cotización web. */
export function creadorDe(v: unknown): CreadorCotizacion | null {
  if (!esObj(v) || v.modo !== 'intermediario') return null;
  const c: CreadorCotizacion = {
    modo: 'intermediario',
    cusuario: textoONull(v.cusuario, 40),
    cproductor: enteroPositivo(v.cproductor),
    crol: textoONull(v.crol, 40),
    email: textoONull(v.email, 150),
    nombre: textoONull(v.nombre, 150),
    login: textoONull(v.login, 80),
    canal: textoONull(v.canal, 150),
  };
  const i = esObj(v.intermediario)
    ? enteroPositivo(v.intermediario.cproductor)
    : null;
  if (i)
    c.intermediario = {
      cproductor: i,
      nombre: textoONull((v.intermediario as Obj).nombre, 150),
    };
  return c.cusuario || c.cproductor || c.intermediario ? c : null;
}

/** Productor con el que se emite: el intermediario elegido o, si no, el del usuario del SSO. */
const productorDeCreador = (c: CreadorCotizacion): number | null =>
  c.intermediario?.cproductor ?? c.cproductor;

/**
 * Productor y usuario de la emisión: los del intermediario que cotizó. Cotización web: nada (el body ya trae el
 * productor de La Mundial directo que puso el cotizador).
 */
export function actorDeEmision(creador: unknown): Obj {
  const c = creadorDe(creador);
  if (!c) return {};
  return {
    ...(productorDeCreador(c) ? { productor: productorDeCreador(c) } : {}),
    ...(c.cusuario
      ? {
          cusuario: /^\d{1,10}$/.test(c.cusuario)
            ? Number(c.cusuario)
            : c.cusuario,
        }
      : {}),
  };
}

/** «Emitida por» para el registro y el monitor: nombre y productor, sin login, correo ni cusuario. */
export interface EmitidaPor {
  modo: 'intermediario' | 'web';
  nombre: string | null;
  cproductor: number | null;
}

export function emitidaPorDe(creador: unknown): EmitidaPor {
  const c = creadorDe(creador);
  return c
    ? {
        modo: 'intermediario',
        nombre: c.nombre ?? c.canal,
        cproductor: productorDeCreador(c),
      }
    : { modo: 'web', nombre: null, cproductor: null };
}

/** Valida el cuerpo de POST /api/cotizaciones-rc. El JSON `datos` se guarda tal cual. */
export function validarCotizacionNueva(body: unknown): CotizacionNueva {
  const b = esObj(body) ? body : {};
  const producto = String(b.producto ?? '').toLowerCase() as ProductoCotizacion;
  if (!PRODUCTOS.includes(producto)) {
    throw new AppError(
      `producto debe ser uno de: ${PRODUCTOS.join(', ')}.`,
      400,
    );
  }
  if (!esObj(b.datos))
    throw new AppError('datos (JSON de la cotización) es obligatorio.', 400);
  const datos = b.datos;
  const tomador = esObj(datos.tomador) ? datos.tomador : {};
  const tomadorNombre = texto(tomador.nombre, 200);
  if (!tomadorNombre)
    throw new AppError('datos.tomador.nombre es obligatorio.', 400);
  const alternativas = Array.isArray(datos.alternativas)
    ? datos.alternativas
    : [];
  if (
    !alternativas.length ||
    !alternativas.every((a) => esObj(a) && Number(a.prima) > 0)
  ) {
    throw new AppError(
      'datos.alternativas debe traer al menos una opción con prima mayor que 0.',
      400,
    );
  }
  return {
    producto,
    origen: b.origen === 'cliente' ? 'cliente' : 'admin',
    tomadorNombre,
    tomadorDocumento: texto(tomador.documento, 32) || null,
    tomadorCorreo: texto(tomador.correo, 200).toLowerCase() || null,
    moneda: texto(datos.moneda, 8) || null,
    datos,
    creador: creadorDe(b.creador),
    ...decidirRevision(datos),
  };
}

/**
 * Nombre del asegurado de la póliza para el condicionado (sello y nombre del archivo): el asegurado distinto del
 * tomador que manda el cotizador en `datos.asegurado` (iTop R-101155) o, si no viene, el tomador.
 */
export function nombreAseguradoDe(datos: unknown, tomadorNombre: string): string {
  const a = esObj(datos) && esObj(datos.asegurado) ? datos.asegurado : null;
  return (a && texto(a.nombre, 200)) || tomadorNombre;
}

export interface Alternativa {
  opcion: Opcion;
  limite: number;
  prima: number;
}

export function alternativaDe(datos: unknown, opcion: unknown): Alternativa {
  const lista =
    esObj(datos) && Array.isArray(datos.alternativas) ? datos.alternativas : [];
  const a = lista.find((x) => esObj(x) && x.opcion === opcion);
  if (!esObj(a) || !(Number(a.prima) > 0)) {
    throw new AppError(
      `La cotización no tiene la opción ${String(opcion)}.`,
      400,
    );
  }
  return {
    opcion: a.opcion as Opcion,
    limite: Number(a.limite) || 0,
    prima: Number(a.prima),
  };
}

/**
 * Bodies de emisión (nest-api riesgos-generales/emision, modo cotizador) que el cotizador dejó armados para la opción:
 * uno solo (RCG, RCP o RCE) o un arreglo con uno por ramo (RCP + RCE). Se emite solo si todos son de prima informada,
 * de ramos distintos del cotizador y si la suma de sus primas es la prima de la alternativa (lo que se cobra).
 */
export function emisionesDeOpcion(datos: unknown, alt: Alternativa): Obj[] {
  const emisiones =
    esObj(datos) && esObj(datos.emisiones) ? datos.emisiones : {};
  const v: unknown = emisiones[alt.opcion];
  const lista: unknown[] = Array.isArray(v) ? v : [v];
  if (!lista.length || !lista.every(esObj)) {
    throw new AppError(
      'Esta cotización no está lista para pago en línea (faltan los datos de emisión de la opción). Contacta a tu asesor de seguros.',
      409,
    );
  }
  const es = lista as Obj[];
  const ramos = es.map((e) => Number(e.cramo));
  if (
    es.some(
      (e) =>
        e.modo !== 'cotizador' ||
        !RAMOS_COTIZADOR.includes(Number(e.cramo)) ||
        !(Number(e.prima_total) > 0),
    )
  ) {
    throw new AppError(
      'Los datos de emisión de la cotización no son de prima informada (RCG, RCP o RCE).',
      409,
    );
  }
  if (es.length > MAX_POLIZAS || new Set(ramos).size !== ramos.length) {
    throw new AppError(
      'Los datos de emisión de la cotización traen pólizas repetidas o de más (una por ramo).',
      409,
    );
  }
  const suma = redondear(es.reduce((t, e) => t + Number(e.prima_total), 0));
  if (Math.abs(suma - alt.prima) > 0.01) {
    throw new AppError(
      'La prima de emisión no coincide con la prima de la opción cotizada.',
      409,
    );
  }
  if (
    es.some(
      (e) =>
        !Array.isArray(e.coberturas) ||
        !e.coberturas.length ||
        !texto(e.cplan, 20),
    )
  ) {
    throw new AppError(
      'Los datos de emisión de la cotización están incompletos (plan o coberturas).',
      409,
    );
  }
  // Frecuencia de pago: una de las que fracciona Sis2000 y la misma en todas las pólizas (es un solo pago).
  const frecuencias = es.map(frecuenciaDeEmision);
  if (
    frecuencias.some((f) => !Object.hasOwn(CUOTAS_FRECUENCIA, f)) ||
    new Set(frecuencias).size > 1
  ) {
    throw new AppError(
      'La frecuencia de pago de la cotización no es válida (anual, semestral, trimestral o mensual, la misma en todas sus pólizas).',
      409,
    );
  }
  // Con cuotas se cobra la 1.ª de cada póliza, que sale de la prima de cada cobertura: tienen que sumar la de la póliza.
  if (frecuencias[0] !== 'A' && !es.every(primasPorCoberturaCuadran)) {
    throw new AppError(
      'Los datos de emisión de la cotización no traen la prima de cada cobertura: no se puede calcular la cuota.',
      409,
    );
  }
  // La vigencia viaja en el body (`meses`): solo los plazos del cotizador; nada más llega a nest-api.
  if (
    es.some(
      (e) =>
        e.meses !== undefined &&
        e.meses !== 12 &&
        mesesDeEmision(e) === undefined,
    )
  ) {
    throw new AppError(
      'La vigencia de emisión de la cotización no es válida (1, 2, 3, 6 o 12 meses).',
      409,
    );
  }
  // Con frecuencia de pago cada pago compra un periodo de póliza: la vigencia es la del periodo (semestral 6 meses,
  // trimestral 3, mensual 1). Otra vigencia (o ninguna: cotización anterior a esta regla) no se cobra ni se emite.
  const mesesPeriodo = mesesDeFrecuencia(frecuencias[0]);
  if (mesesPeriodo !== undefined && es.some((e) => e.meses !== mesesPeriodo)) {
    throw new AppError(
      `La vigencia de la cotización no corresponde a su frecuencia de pago (${NOMBRE_FRECUENCIA[frecuencias[0]]}: ${textoMeses(mesesPeriodo)}). Hay que cotizar de nuevo.`,
      409,
    );
  }
  return es;
}

/** ¿Las primas por cobertura del body suman su prima_total? Con el margen de nest-api (toleranciaPrima). */
function primasPorCoberturaCuadran(e: Obj): boolean {
  const coberturas: unknown[] = Array.isArray(e.coberturas) ? e.coberturas : [];
  const suma = coberturas.reduce<number>(
    (t, c) =>
      t + (esObj(c) && Number(c.prima) > 0 ? redondear(Number(c.prima)) : 0),
    0,
  );
  return (
    Math.abs(redondear(suma) - redondear(Number(e.prima_total))) <=
    Math.max(0.01, coberturas.length * 0.005) + 1e-9
  );
}

/** Vigencias del cotizador menores a un año, en meses: mensual, bimensual, trimestral y semestral. */
export const MESES_VIGENCIA = [1, 2, 3, 6];

/**
 * Meses de vigencia que la cotización fijó en el body de emisión (nest-api `meses`: fhasta = fdesde + meses).
 * undefined = un año (sin `meses`, o 12).
 */
export function mesesDeEmision(e: Obj | undefined): number | undefined {
  const m = e?.meses;
  return typeof m === 'number' && MESES_VIGENCIA.includes(m) ? m : undefined;
}

/**
 * Meses de vigencia de una póliza de la opción según su body de emisión guardado: el del ramo o, sin ramo (una sola
 * póliza), el único. undefined = un año.
 */
export function mesesDePoliza(
  datos: unknown,
  opcion: unknown,
  cramo?: number,
): number | undefined {
  const emisiones =
    esObj(datos) && esObj(datos.emisiones) ? datos.emisiones : {};
  const v: unknown = emisiones[String(opcion)];
  const bodies = (Array.isArray(v) ? v : [v]).filter(esObj);
  return mesesDeEmision(
    cramo == null
      ? bodies.length === 1
        ? bodies[0]
        : undefined
      : bodies.find((b) => Number(b.cramo) === cramo),
  );
}

/** «3 meses» / «1 mes». */
export const textoMeses = (meses: number): string =>
  `${meses} ${meses === 1 ? 'mes' : 'meses'}`;

/** Opción de una sola póliza (RCG): su body de emisión. */
export const emisionDeOpcion = (datos: unknown, alt: Alternativa): Obj =>
  emisionesDeOpcion(datos, alt)[0];

/**
 * Frecuencias de pago del cotizador y cuotas del año de cada una. Cada pago compra un periodo de póliza: la póliza
 * sale con vigencia de 12 / cuotas meses (semestral 6, trimestral 3, mensual 1) y un solo recibo por la cuota de ese
 * periodo (ver bodyDeEmision). Bimensual no existe en Sis2000.
 */
export const CUOTAS_FRECUENCIA: Record<string, number> = {
  A: 1,
  S: 2,
  T: 4,
  M: 12,
};
export const NOMBRE_FRECUENCIA: Record<string, string> = {
  A: 'anual',
  S: 'semestral',
  T: 'trimestral',
  M: 'mensual',
};

/** Frecuencia del body de emisión; sin el campo (cotizaciones anteriores) es anual. */
export const frecuenciaDeEmision = (e: Obj): string =>
  e.ifrecuencia == null ? 'A' : String(e.ifrecuencia);

/** Meses de póliza que compra cada pago con la frecuencia: S 6, T 3, M 1. undefined = anual (u otra: sin periodo). */
export function mesesDeFrecuencia(ifrecuencia: string): number | undefined {
  const cuotas = CUOTAS_FRECUENCIA[ifrecuencia] ?? 1;
  return cuotas > 1 ? 12 / cuotas : undefined;
}

/** Cuota de una cobertura, regla de sp_emision_condominio_nexus: ROUND(prima / cuotas, 2), en céntimos enteros. */
function cuotaCentimos(prima: unknown, n: number): number {
  const p = Number(prima);
  // La prima de la cobertura a dos decimales, como la guarda nest-api antes de llamar al SP.
  const cts = Number.isFinite(p) && p > 0 ? Math.round(redondear(p) * 100) : 0;
  return Math.floor((2 * cts + n) / (2 * n));
}

/**
 * Body que se manda a nest-api. Anual (o contrato corto de RCP / RCE, que va con `meses` y pago único): el guardado,
 * tal cual. Con frecuencia de pago (S, T, M) se emite el periodo que se cobró: `ifrecuencia` A (un solo recibo; el SP
 * no se toca), `meses` = 12 / cuotas y la prima de cada cobertura igual a su cuota, así el recibo suma exactamente lo
 * cobrado (primeraCuota). Las sumas aseguradas no cambian.
 */
export function bodyDeEmision(e: Obj): Obj {
  const cuotas = CUOTAS_FRECUENCIA[frecuenciaDeEmision(e)] ?? 1;
  if (cuotas <= 1) return e;
  const coberturas: unknown[] = Array.isArray(e.coberturas) ? e.coberturas : [];
  return {
    ...e,
    ifrecuencia: 'A',
    meses: 12 / cuotas,
    coberturas: coberturas.map((c) =>
      esObj(c) ? { ...c, prima: cuotaCentimos(c.prima, cuotas) / 100 } : c,
    ),
    prima_total: primeraCuota(e, cuotas),
  };
}

/**
 * 1.ª cuota de una póliza con la regla de sp_emision_condominio_nexus: cada cobertura paga ROUND(prima / cuotas, 2)
 * y la última cuota absorbe el ajuste. Es el monto del primer recibo que genera Sis2000, no prima / cuotas sobre el
 * total. En céntimos enteros, redondeando como SQL Server (mitad hacia arriba).
 */
export function primeraCuota(emision: Obj, cuotas: number): number {
  const n = Math.max(1, Math.trunc(cuotas));
  const coberturas: unknown[] = Array.isArray(emision.coberturas)
    ? emision.coberturas
    : [];
  const centimos = coberturas.reduce<number>(
    (t, c) => t + cuotaCentimos(esObj(c) ? c.prima : 0, n),
    0,
  );
  return centimos / 100;
}

/** Lo que se cobra ahora por una opción, en la moneda de la cotización. */
export interface CobroDeOpcion {
  ifrecuencia: string;
  cuotas: number;
  /** Por póliza: la prima (anual) o la 1.ª cuota. Con estos montos se reparte el pago entre los recibos. */
  montos: number[];
  /** Total del checkout: la prima de la opción (anual) o la suma de las primeras cuotas. */
  total: number;
}

/**
 * Anual: se cobra la prima de la opción, como siempre. Con frecuencia de pago (S, T, M): la cuota del periodo de cada
 * póliza, que es por lo que se emite (bodyDeEmision).
 */
export function cobroDeOpcion(
  emisiones: Obj[],
  alt: Alternativa,
): CobroDeOpcion {
  const ifrecuencia = emisiones.length
    ? frecuenciaDeEmision(emisiones[0])
    : 'A';
  const cuotas = CUOTAS_FRECUENCIA[ifrecuencia] ?? 1;
  if (cuotas <= 1) {
    return {
      ifrecuencia: 'A',
      cuotas: 1,
      montos: emisiones.map((e) => redondear(Number(e.prima_total))),
      total: alt.prima,
    };
  }
  const montos = emisiones.map((e) => primeraCuota(e, cuotas));
  return {
    ifrecuencia,
    cuotas,
    montos,
    total: redondear(montos.reduce((t, m) => t + m, 0)),
  };
}

/**
 * Emisión con frecuencia de pago: lo que respondió nest-api tiene que ser lo que se cobró. Devuelve el motivo si no lo
 * es (el pago no se aplica entonces al recibo de forma automática: la cobranza no compara el monto con el recibo); null
 * si coincide.
 *  - La póliza del periodo sale con un solo recibo: nest-api tiene que responder `ifrecuencia` A (bodyDeEmision).
 *  - Ese recibo tiene que ser la cuota cobrada. Margen del 1 % por redondeo: un recibo anual es al menos el doble.
 */
export function desajusteDeCuota(
  emitida: { ifrecuencia?: string; primaRecibo?: number },
  ifrecuencia: string,
  cuota: number,
): string | null {
  const nombre = NOMBRE_FRECUENCIA[ifrecuencia] ?? ifrecuencia;
  if (emitida.ifrecuencia !== 'A') {
    return `La póliza no salió con un solo recibo por el periodo cobrado (pago ${nombre}): el pago no se aplicó al recibo; hay que revisarla.`;
  }
  const recibo = Number(emitida.primaRecibo);
  const centimos = (n: number): number => Math.round(n * 100);
  // 1 % de la cuota, al menos un céntimo (en céntimos enteros: sin errores de coma flotante).
  const margen = Math.max(1, Math.floor(centimos(cuota) / 100));
  if (!(recibo > 0) || Math.abs(centimos(recibo) - centimos(cuota)) > margen) {
    return `El recibo (${recibo > 0 ? recibo : 'sin monto'}) no es la cuota cobrada (${cuota}, pago ${nombre}): el pago no se aplicó; hay que revisarlo.`;
  }
  return null;
}

/** «USD 1.234,56» / «Bs. 1.234,56» para los textos del pago. */
export const montoTexto = (monto: number, moneda: 'USD' | 'BS'): string =>
  `${moneda === 'BS' ? 'Bs.' : 'USD'} ${monto.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Texto de la línea del pago cuando se cobra una cuota: deja a la vista la frecuencia, la vigencia que compra ese
 * pago y la prima anual. Vacío si el pago es anual (la línea queda como siempre).
 */
export function textoCuota(
  cobro: Pick<CobroDeOpcion, 'ifrecuencia' | 'cuotas'>,
  primaAnual: number,
  moneda: 'USD' | 'BS',
): string {
  if (cobro.cuotas <= 1) return '';
  return `Cuota ${NOMBRE_FRECUENCIA[cobro.ifrecuencia] ?? ''} · vigencia ${textoMeses(12 / cobro.cuotas)} · prima anual ${montoTexto(primaAnual, moneda)}`;
}

/** Nombre del producto de cada ramo del cotizador (líneas del pago y correo de la póliza). */
export const NOMBRE_RAMO: Record<number, string> = {
  27: 'Responsabilidad Civil Patronal',
  28: 'Responsabilidad Civil General',
  37: 'Responsabilidad Civil Empresarial',
};

/**
 * Reparte el monto pagado entre las pólizas en proporción a su prima; la última lleva el resto, así la suma es
 * exactamente lo pagado. Con una sola póliza, todo el monto.
 */
export function repartirPago(monto: number, primas: number[]): number[] {
  if (primas.length <= 1) return [monto];
  const total = primas.reduce((t, p) => t + p, 0);
  const partes: number[] = [];
  let asignado = 0;
  primas.forEach((p, i) => {
    const parte =
      i === primas.length - 1
        ? redondear(monto - asignado)
        : redondear(total > 0 ? (monto * p) / total : monto / primas.length);
    asignado = redondear(asignado + parte);
    partes.push(parte);
  });
  return partes;
}

/** Una póliza de la cotización, con el estado del cobro de su recibo. */
export interface PolizaCotizacion {
  cramo?: number;
  cotizador?: string;
  /** Prima de esta póliza en la moneda de la cotización (para repartir el pago entre los recibos). */
  prima?: number;
  /** Solo con pago en cuotas: frecuencia, n.º de recibos y 1.ª cuota de esta póliza (lo que cubre el pago). */
  ifrecuencia?: string;
  cuotas?: number;
  cuota?: number;
  cnpoliza: string;
  cnrecibo: string;
  urlpoliza: string;
  cobro?: Obj;
  emitidaEn?: string;
}

/**
 * Pólizas guardadas en crc_poliza: el arreglo `polizas[]` o, en las cotizaciones anteriores (una sola póliza, RCG),
 * los campos de la raíz.
 */
export function polizasDe(poliza: unknown): PolizaCotizacion[] {
  if (!esObj(poliza)) return [];
  const lista = Array.isArray(poliza.polizas)
    ? poliza.polizas.filter(esObj)
    : [poliza];
  return lista
    .filter((p) => texto(p.cnpoliza, 40))
    .map((p) => ({
      ...(Number(p.cramo) > 0 ? { cramo: Number(p.cramo) } : {}),
      ...(p.cotizador ? { cotizador: texto(p.cotizador, 8) } : {}),
      ...(Number(p.prima) > 0 ? { prima: Number(p.prima) } : {}),
      ...(Number(p.cuotas) > 1 && Number(p.cuota) > 0
        ? {
            ifrecuencia: texto(p.ifrecuencia, 1),
            cuotas: Number(p.cuotas),
            cuota: Number(p.cuota),
          }
        : {}),
      cnpoliza: texto(p.cnpoliza, 40),
      cnrecibo: texto(p.cnrecibo, 40),
      urlpoliza: texto(p.urlpoliza, 500),
      ...(esObj(p.cobro) ? { cobro: p.cobro } : {}),
      ...(p.emitidaEn ? { emitidaEn: String(p.emitidaEn) } : {}),
    }));
}

/**
 * crc_poliza: los campos de la primera póliza en la raíz (formato de siempre, RCG) más `polizas[]` con todas.
 * `parcial`: faltan pólizas por emitir (la cotización sigue pagada y el reintento emite solo las que faltan).
 */
export function armarPolizaGuardada(
  polizas: PolizaCotizacion[],
  parcial = false,
): Obj {
  return { ...polizas[0], polizas, ...(parcial ? { parcial: true } : {}) };
}

export const polizaParcial = (poliza: unknown): boolean =>
  esObj(poliza) && poliza.parcial === true;

/** Cobro de una póliza emitida por el canal sin pago: el recibo queda pendiente de cobro en Sis2000. */
export const COBRO_CANAL = {
  ok: false,
  pendiente: true,
  error: 'Emitida por el canal: recibo pendiente de cobro.',
} as const;

/**
 * Emisión sin pago hecha por el canal desde la cotización guardada (crc_pago.canal): la opción que se emite. Mientras
 * exista, la cotización no admite pago en línea.
 */
export function canalDe(pago: unknown): { opcion: Opcion } | null {
  const c = esObj(pago) && esObj(pago.canal) ? pago.canal : null;
  return c && OPCIONES.includes(c.opcion as Opcion)
    ? { opcion: c.opcion as Opcion }
    : null;
}

export const reciboCobrado = (p: Pick<PolizaCotizacion, 'cobro'>): boolean =>
  esObj(p.cobro) && p.cobro.ok === true;

/** Moneda de la cotización → cómo se cobra en bolívares. EUR no tiene tasa en nest-api (solo USD). */
export function monedaDeCobro(moneda: unknown): 'USD' | 'BS' {
  const m = String(moneda ?? '')
    .trim()
    .toUpperCase();
  if (m === 'USD') return 'USD';
  if (m.startsWith('BS') || m === 'VES') return 'BS';
  throw new AppError(
    `El pago en línea solo está disponible para cotizaciones en USD o Bs. (moneda: ${m || '—'}).`,
    409,
  );
}

export const sha256 = (v: string): string =>
  createHash('sha256').update(v).digest('hex');

export function tokenCoincide(token: string, hash: string): boolean {
  const a = Buffer.from(sha256(token), 'hex');
  const b = Buffer.from(String(hash ?? ''), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Firma del proxy del cotizador al guardar una cotización (POST /api/cotizaciones-rc).
 * Contrato: cabecera `x-cotizador-firma` = HMAC-SHA256 en hex (64 caracteres) del cuerpo crudo de la petición, tal
 * cual sale del proxy, con el secreto compartido COTIZACIONES_RC_SECRET. El navegador nunca tiene el secreto.
 */
export const CABECERA_FIRMA = 'x-cotizador-firma';
export const CABECERA_ORIGEN = 'x-cotizador-origen';
/**
 * Rutas solo del canal (listado, detalle ?admin=1, PATCH estado, emitir-pendiente): además de la marca de origen
 * llevan `x-cotizador-ts` (epoch ms) y `x-cotizador-firma` = HMAC-SHA256 hex de textoFirmaRuta() con
 * COTIZACIONES_RC_SECRET. Sin el secreto (solo lo tiene el servidor del cotizador) la API key no alcanza.
 */
export const CABECERA_TS = 'x-cotizador-ts';
/** Ventana de validez de la firma de ruta (reloj de los dos servidores). */
export const VENTANA_FIRMA_RUTA_MS = 5 * 60 * 1000;

/** Ruta firmada: desde /api/cotizaciones-rc, sin query ni / final (igual en el proxy y en Nexus aunque haya prefijo). */
export function rutaFirmada(url: string): string {
  const sinQuery = String(url ?? '').split('?')[0];
  const i = sinQuery.indexOf('/api/cotizaciones-rc');
  return (i >= 0 ? sinQuery.slice(i) : sinQuery).replace(/\/+$/, '');
}

export const textoFirmaRuta = (
  origen: string,
  metodo: string,
  url: string,
  ts: string,
): string =>
  `${origen}\n${String(metodo).toUpperCase()}\n${rutaFirmada(url)}\n${ts}`;

/** Largo mínimo del secreto compartido: con menos, nexus-api no acepta cotizaciones nuevas. */
export const MIN_SECRETO = 32;

export const firmarCuerpo = (
  secreto: string,
  cuerpo: Buffer | string,
): string => createHmac('sha256', secreto).update(cuerpo).digest('hex');

export function firmaValida(
  secreto: string,
  cuerpo: Buffer | string | undefined,
  firma: unknown,
): boolean {
  const f = String(firma ?? '').trim();
  if (cuerpo == null || !/^[0-9a-f]{64}$/i.test(f)) return false;
  const a = Buffer.from(firmarCuerpo(secreto, cuerpo), 'hex');
  const b = Buffer.from(f, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface IntentoPago {
  tokenHash: string;
  opcion: Opcion;
  /** Prima anual de la opción. */
  prima: number;
  /** Solo si el pago es en cuotas (S, T, M): frecuencia, n.º de cuotas y lo que se cobra ahora (la 1.ª cuota). */
  ifrecuencia?: string;
  cuotas?: number;
  cuota?: number;
  moneda: string;
  tasa: number;
  totalVes: number;
  sid: string;
  checkoutUrl: string;
  creadoEn: string;
}

export const intentosDe = (pago: unknown): IntentoPago[] =>
  esObj(pago) && Array.isArray(pago.intentos)
    ? (pago.intentos as IntentoPago[])
    : [];

export const intentoPorToken = (
  pago: unknown,
  token: string,
): IntentoPago | null =>
  intentosDe(pago).find((i) => tokenCoincide(token, i.tokenHash)) ?? null;

/** 1 % del monto o 1 Bs, el mayor (mismo criterio que nest-api al verificar el cobro). */
export const montoTolerancia = (amountVes: number): number =>
  Math.max(1, amountVes * 0.01);

/** Violación del índice único de la referencia pagada (migración 20261116120000_cotizacion_rc_blindaje). */
export function esReferenciaDuplicada(e: unknown): boolean {
  const t = e instanceof Error ? e.message : String(e);
  return /uq_cotizacion_rc_pago_referencia/.test(t);
}

/** El monto en Bs coincide con el esperado (el total del checkout) dentro de la tolerancia, por arriba y por abajo. */
export const montoCoincide = (monto: number, esperadoVes: number): boolean =>
  Number.isFinite(monto) &&
  esperadoVes > 0 &&
  Math.abs(monto - esperadoVes) <= montoTolerancia(esperadoVes);

export interface PagoConfirmado {
  referencia: string;
  monto: number;
  metodo: string | null;
  fecha: string;
  /** Datos del pago verificado que pide external/collection/activate. */
  detalle: Obj;
}

/** Pago que reporta pagos-api (POST /api/checkout/notify → notifyUrl). */
export function pagoDeNotificacion(
  body: unknown,
  hoy: Date = new Date(),
): PagoConfirmado {
  const p = esObj(body) && esObj(body.payment) ? body.payment : {};
  const referencia = texto(p.reference ?? p.transactionId ?? p.xreferencia, 64);
  if (!referencia || /^EX-/i.test(referencia)) {
    throw new AppError(
      'La notificación de pago no trae referencia bancaria.',
      400,
    );
  }
  const monto = Number(p.amount);
  if (!(monto > 0))
    throw new AppError('La notificación de pago no trae el monto pagado.', 400);
  // Pagos cobra siempre en bolívares (totalVes del checkout); un aviso en otra moneda no es este cobro.
  const moneda = texto(p.currency ?? p.moneda, 8).toUpperCase();
  if (moneda && !['VES', 'BS', 'BS.', 'BSD', 'BSS', 'VEF'].includes(moneda)) {
    throw new AppError(
      `La notificación de pago viene en ${moneda}; el cobro de la cotización es en Bs.`,
      400,
    );
  }
  const fecha = texto(p.paidOn ?? p.verifiedOn ?? p.fpago, 10);
  return {
    referencia,
    monto,
    metodo: texto(p.method, 32) || null,
    fecha: /^\d{4}-\d{2}-\d{2}$/.test(fecha)
      ? fecha
      : hoy.toISOString().slice(0, 10),
    detalle: {
      ...(p.cusuario != null ? { cusuario: Number(p.cusuario) } : {}),
      ...(p.bankCode ? { cbanco_ref: texto(p.bankCode, 8) } : {}),
      ...(p.cbanco != null && Number.isFinite(Number(p.cbanco))
        ? { cbanco: Number(p.cbanco) }
        : {}),
      ...(p.cbanco_destino != null && Number.isFinite(Number(p.cbanco_destino))
        ? { cbanco_destino: Number(p.cbanco_destino) }
        : {}),
      ...(p.sourcePhone ? { xtelefono: texto(p.sourcePhone, 20) } : {}),
      ...(p.telefonoDest ? { telefono_dest: texto(p.telefonoDest, 20) } : {}),
      ...(p.cci_rif ? { cci_rif: texto(p.cci_rif, 20) } : {}),
      ...(p.cbanco_dest_ref
        ? { cbanco_dest_ref: texto(p.cbanco_dest_ref, 8) }
        : {}),
    },
  };
}

/**
 * Body de POST external/collection/activate: el mismo cobro que usan RCV, funerario y personas.
 * Con varias pólizas pagadas en un solo pago, `mpago` es la parte del pago de ese recibo y `adicional` marca los
 * recibos después del primero, que no se cobran automáticamente con la misma referencia (quedan pendientes para
 * caja; ver `cobrar` en el servicio).
 */
export function armarCobro(
  cnrecibo: string,
  pago: PagoConfirmado,
  x: { mpago?: number; adicional?: boolean } = {},
): Obj {
  // Sin atajos: el body lleva los datos reales del pagador. Los recibos después del primero no se cobran
  // automáticamente con la misma referencia (ver `cobrar` en el servicio): quedan pendientes para caja.
  const detalle = { ...pago.detalle };
  return {
    cnrecibo,
    mpago: x.mpago ?? pago.monto,
    xreferencia: pago.referencia,
    fpago: pago.fecha,
    ...detalle,
  };
}

export type ModoVerificacion = 'enforce' | 'warn' | 'off';
export type MotivoVerificacion =
  | 'ok'
  | 'not_found'
  | 'pending'
  | 'amount_mismatch'
  | 'amount_missing'
  | 'stale'
  | 'db_unavailable'
  | 'disabled';
export interface RegistroPago {
  proveedor: string | null;
  estado: string | null;
  monto: number | string | null;
  /** false: el pago se registró antes del checkout de esta cotización (referencia vieja reutilizada). */
  reciente?: boolean | null;
}

/**
 * ¿La referencia es un pago verificado por pagos-api por el total del checkout? Base: la regla de nest-api
 * (payment-verification.service): SyPago cuenta solo en ACCP; un pago móvil solo se registra en pagos.registros_pago
 * tras verificarse con el banco. Más estricto para emitir sin intervención humana:
 *   - `amountVes` es el total en Bs del checkout (lo que Nexus mandó a cobrar), no lo que dice el aviso;
 *   - el registro tiene que traer el monto (sin monto no se emite: `amount_missing`);
 *   - un registro anterior al checkout no cuenta (`stale`): una referencia vieja no paga una cotización nueva.
 */
export function evaluarRegistros(
  rows: RegistroPago[],
  amountVes: number,
): { verified: boolean; reason: MotivoVerificacion } {
  if (!rows.length) return { verified: false, reason: 'not_found' };
  let motivo: MotivoVerificacion = 'not_found';
  for (const r of rows) {
    const estado =
      r.estado != null ? String(r.estado).toUpperCase().trim() : null;
    const proveedor =
      r.proveedor != null ? String(r.proveedor).toLowerCase().trim() : 'sypago';
    if (proveedor === 'sypago' && estado !== 'ACCP') {
      motivo = 'pending';
      continue;
    }
    if (r.reciente === false) {
      if (motivo === 'not_found') motivo = 'stale';
      continue;
    }
    const monto = r.monto != null ? Number(r.monto) : NaN;
    if (!Number.isFinite(monto))
      return { verified: false, reason: 'amount_missing' };
    if (!montoCoincide(monto, amountVes))
      return { verified: false, reason: 'amount_mismatch' };
    return { verified: true, reason: 'ok' };
  }
  return { verified: false, reason: motivo };
}

export interface FilaCotizacion {
  id: number;
  codigo: string;
  producto: string;
  estado: string;
  origen: string;
  tomadorNombre: string;
  tomadorDocumento: string | null;
  tomadorCorreo: string | null;
  moneda: string | null;
  opcion: string | null;
  datos: unknown;
  pago: unknown;
  poliza: unknown;
  error: string | null;
  /** Envío automático de la póliza: { enviadoEn, a, error, … }. */
  correoPoliza: unknown;
  /** Intermediario que cotizó (CreadorCotizacion) o null (web). */
  creador?: unknown;
  /** Representante legal del tomador J/G ({ nombre, cedula }) o null. */
  representante?: unknown;
  /** Revisión técnica (RevisionCotizacion) o null en las cotizaciones anteriores a la regla. */
  revision?: unknown;
  expiraEn: Date;
  createdAt: Date;
  updatedAt: Date | null;
}

export interface Representante {
  nombre: string;
  cedula: string;
}

const CEDULA_REPRESENTANTE = /^([VE])[-\s]?(\d{6,9})$/i;

/**
 * Representante legal que manda el cotizador ({ nombre, cedula }): nombre y apellido (2+ palabras, hasta 150) y cédula
 * V/E con 6 a 9 dígitos, normalizada a V-12345678. null si no viene; 400 si viene mal.
 */
export function representanteDeBody(v: unknown): Representante | null {
  if (v === undefined || v === null) return null;
  if (!esObj(v))
    throw new AppError('representante debe ser { nombre, cedula }.', 400);
  const nombre = String(v.nombre ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (nombre.length > 150)
    throw new AppError(
      'representante.nombre no puede pasar de 150 caracteres.',
      400,
    );
  if (nombre.length < 5 || nombre.split(' ').length < 2)
    throw new AppError(
      'representante.nombre debe tener nombre y apellido.',
      400,
    );
  const m = CEDULA_REPRESENTANTE.exec(String(v.cedula ?? '').trim());
  if (!m)
    throw new AppError(
      'representante.cedula debe ser V o E y de 6 a 9 dígitos (ej. V-12345678).',
      400,
    );
  return { nombre, cedula: `${m[1].toUpperCase()}-${m[2]}` };
}

/** El tomador guardado es persona jurídica: RIF tipo J o G. */
export function tomadorEsJuridico(datos: unknown): boolean {
  const t = esObj(datos) && esObj(datos.tomador) ? datos.tomador : {};
  return /^[JG]/i.test(String(t.tipoDoc ?? '').trim());
}

/** Representante ya guardado en la fila (si es válido). */
export function representanteGuardado(
  f: Pick<FilaCotizacion, 'representante'>,
): Representante | null {
  try {
    return representanteDeBody(f.representante);
  } catch {
    return null;
  }
}

/**
 * Representante a usar al mandar a pagar o emitir: el del cuerpo (validado) o, si no viene, el ya guardado. Con tomador
 * J/G es obligatorio (400 «Falta el representante legal»); con V/E/P se ignora y no se guarda.
 */
export function representanteParaEmitir(
  f: Pick<FilaCotizacion, 'datos' | 'representante'>,
  body: unknown,
): Representante | null {
  if (!tomadorEsJuridico(f.datos)) return null;
  const r = representanteDeBody(body) ?? representanteGuardado(f);
  if (!r) throw new AppError('Falta el representante legal.', 400);
  return r;
}

export const vencida = (
  f: Pick<FilaCotizacion, 'expiraEn'>,
  ahora: Date = new Date(),
): boolean => new Date(f.expiraEn).getTime() <= ahora.getTime();

// ─── Correo automático de la póliza ─────────────────────────────────────────

/** Tope de nest-api para los adjuntos de un correo (mail-attachments.ts): 8 MB ya decodificados. */
export const MAX_ADJUNTOS_BYTES = 8 * 1024 * 1024;

const esPdf = (b: Uint8Array): boolean =>
  b.length > 4 &&
  b[0] === 0x25 &&
  b[1] === 0x50 &&
  b[2] === 0x44 &&
  b[3] === 0x46;

const nombrePdf = (v: unknown, porDefecto: string): string => {
  const n = texto(v, 140).replace(/[^\w.\- ]+/g, '_') || porDefecto;
  return n.toLowerCase().endsWith('.pdf') ? n : `${n}.pdf`;
};

/**
 * PDF «Condicionado y anexos» que el cotizador manda con el checkout ({ nombre, base64 }). null si no viene, no es
 * un PDF o pasa del tope: el checkout sigue y el correo saldrá solo con la póliza.
 */
export function anexosDeCheckout(
  v: unknown,
): { nombre: string; pdf: Buffer } | null {
  if (!esObj(v) || typeof v.base64 !== 'string' || !v.base64) return null;
  if (v.base64.length > Math.ceil((MAX_ADJUNTOS_BYTES * 4) / 3) + 4)
    return null;
  const pdf = Buffer.from(v.base64, 'base64');
  if (!esPdf(pdf) || pdf.length > MAX_ADJUNTOS_BYTES) return null;
  return { nombre: nombrePdf(v.nombre, 'Condicionado_y_anexos.pdf'), pdf };
}

const CORREO_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}$/i;
export const correoValido = (v: unknown): boolean => {
  const t = String(v ?? '').trim();
  return t.length <= 150 && CORREO_RE.test(t);
};

export interface AdjuntoPoliza {
  nombre: string;
  pdf: Uint8Array;
}

const NOMBRE_PRODUCTO: Record<string, string> = {
  rcg: 'Responsabilidad Civil General',
  rcp: 'Responsabilidad Civil Patronal',
  rce: 'Responsabilidad Civil Empresarial',
  rc: 'Responsabilidad Civil',
};

const importe = (n: number): string =>
  new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);

/**
 * Adjuntos que caben en el tope del correo. Si el total lo supera, la prioridad es: anexos (no tienen enlace),
 * póliza (si queda fuera va el botón «Ver mi póliza») y recibo. En el correo van en orden póliza, recibo, anexos.
 */
export function adjuntosQueCaben(
  c: {
    poliza?: AdjuntoPoliza | null;
    recibo?: AdjuntoPoliza | null;
    /** Varias pólizas (RCP + RCE): los PDF de todas y los recibos cobrados. */
    polizas?: (AdjuntoPoliza | null)[];
    recibos?: (AdjuntoPoliza | null)[];
    anexos?: AdjuntoPoliza | null;
    /** Pólizas de la cotización: si entra el PDF de menos, `sinPdfPoliza`. */
    esperadas?: number;
  },
  max: number = MAX_ADJUNTOS_BYTES,
): { adjuntos: AdjuntoPoliza[]; sinPdfPoliza: boolean; total: number } {
  let total = 0;
  const cabe = (x?: AdjuntoPoliza | null): AdjuntoPoliza | null => {
    if (!x || total + x.pdf.length > max) return null;
    total += x.pdf.length;
    return x;
  };
  const si = (x: AdjuntoPoliza | null): x is AdjuntoPoliza => !!x;
  const anexos = cabe(c.anexos);
  const polizas = [c.poliza, ...(c.polizas ?? [])].map(cabe).filter(si);
  const recibos = [c.recibo, ...(c.recibos ?? [])].map(cabe).filter(si);
  return {
    adjuntos: [...polizas, ...recibos, ...(anexos ? [anexos] : [])],
    sinPdfPoliza: polizas.length < Math.max(1, c.esperadas ?? 0),
    total,
  };
}

/** Póliza tal como va en el correo. */
export interface PolizaCorreo {
  cramo?: number;
  cnpoliza: string;
  cnrecibo?: string;
  urlpoliza?: string;
  cobro?: Obj;
  /** Solo con pago en cuotas: frecuencia, n.º de cuotas y 1.ª cuota de esta póliza. */
  ifrecuencia?: string;
  cuotas?: number;
  cuota?: number;
}

/** ¿Las pólizas se pagan en cuotas? (el pago en línea cubrió solo la primera). */
const enCuotas = (polizas: PolizaCorreo[]): boolean =>
  polizas.some((p) => Number(p.cuotas) > 1 && Number(p.cuota) > 0);

/**
 * Campos de prima del correo de la póliza. Anual: «Prima total». Con cuotas la prima es la anual y se dice cómo se
 * paga: la frecuencia, cuántas cuotas son y el monto de la primera (sin afirmar que está pagada: la emisión del canal
 * sale sin pago).
 */
function camposPrima(
  moneda: unknown,
  prima: number | null,
  polizas: PolizaCorreo[],
): { label: string; value: string }[] {
  const monto = (n: number): string =>
    `${texto(moneda, 8)} ${importe(n)}`.trim();
  const fraccionado = enCuotas(polizas);
  const campos =
    prima && prima > 0
      ? [
          {
            label: fraccionado ? 'Prima anual' : 'Prima total',
            value: monto(prima),
          },
        ]
      : [];
  if (!fraccionado) return campos;
  const conCuota = polizas.find((p) => Number(p.cuotas) > 1);
  const cuotas = Number(conCuota?.cuotas);
  const nombre = NOMBRE_FRECUENCIA[String(conCuota?.ifrecuencia)] ?? '';
  const primera = redondear(
    polizas.reduce(
      (t, p) => t + (Number(p.cuota) > 0 ? Number(p.cuota) : 0),
      0,
    ),
  );
  return [
    ...campos,
    {
      label: 'Forma de pago',
      value: `${nombre ? `${nombre.charAt(0).toUpperCase()}${nombre.slice(1)} · ` : ''}vigencia ${textoMeses(12 / cuotas)} · cuota: ${monto(primera)}`,
    },
  ];
}

/**
 * Recibo de una póliza pagada en línea que no se cobra automáticamente: el pago (una sola referencia) cubre las dos
 * pólizas (RCP + RCE), ya se aplicó al primer recibo y este se aplica en caja con ese mismo pago (cobranza RCV
 * congelada: no se esquiva el control «pago ya validado»). El cliente no tiene que pagar de nuevo.
 */
export const reciboPendienteCaja = (p: Pick<PolizaCorreo, 'cobro'>): boolean =>
  esObj(p.cobro) && p.cobro.pendiente === true && p.cobro.caja === true;

/** Texto para el cliente (correo y pantalla) cuando algún recibo quedó para aplicarse en caja; null si no hay. */
export function avisoReciboCaja(polizas: PolizaCorreo[]): string | null {
  const enCaja = polizas.filter(reciboPendienteCaja);
  if (!enCaja.length) return null;
  const cobrados = polizas.filter(
    (p) => esObj(p.cobro) && p.cobro.ok === true && p.cnrecibo,
  );
  const lista = (ps: PolizaCorreo[]) =>
    ps.map((p) => `N.º ${p.cnrecibo || p.cnpoliza}`).join(' y ');
  // Con cuotas el pago cubrió la primera de cada póliza, no la prima: el texto no dice otra cosa.
  const fraccionado = enCuotas(polizas);
  return (
    `Su pago en línea cubre la ${fraccionado ? 'cuota' : 'prima'} de ${polizas.length > 1 ? 'todas sus pólizas' : 'su póliza'}` +
    (cobrados.length
      ? `: el recibo ${lista(cobrados)} ya quedó cobrado y el recibo ${lista(enCaja)}`
      : `: el recibo ${lista(enCaja)}`) +
    ` se aplicará en caja con ese mismo pago. No tiene que pagar${fraccionado ? ' esa cuota' : ''} de nuevo; su asesor de seguros le confirmará cuando quede cobrado.`
  );
}

/**
 * Body de POST /api/v1/mail/send (plantilla `branded`) con la póliza emitida (o las pólizas: ver
 * armarCorreoVariasPolizas): datos de la póliza, enlace
 * «Ver mi póliza» y los PDF adjuntos (póliza, recibo cobrado y condicionado con anexos). Mismos textos que el envío del cotizador.
 */
export function armarCorreoPoliza(
  f: Pick<
    FilaCotizacion,
    'producto' | 'tomadorNombre' | 'tomadorCorreo' | 'moneda' | 'datos'
  >,
  una: PolizaCorreo | PolizaCorreo[],
  prima: number | null,
  adjuntos: AdjuntoPoliza[],
  conAnexos: boolean,
): Obj {
  const polizas = Array.isArray(una) ? una : [una];
  if (polizas.length > 1)
    return armarCorreoVariasPolizas(f, polizas, prima, adjuntos, conAnexos);
  const poliza = polizas[0];
  const to = String(f.tomadorCorreo ?? '')
    .trim()
    .toLowerCase();
  const nombre = texto(f.tomadorNombre, 120);
  const producto =
    texto(esObj(f.datos) ? f.datos.nombreProducto : '', 120) ||
    NOMBRE_PRODUCTO[f.producto] ||
    'Responsabilidad Civil';
  const url = /^https?:\/\//i.test(poliza.urlpoliza ?? '')
    ? String(poliza.urlpoliza)
    : '';
  const fields = [
    { label: 'Póliza', value: poliza.cnpoliza },
    { label: 'Producto', value: producto },
    ...camposPrima(f.moneda, prima, polizas),
    ...(poliza.cnrecibo ? [{ label: 'Recibo', value: poliza.cnrecibo }] : []),
  ].map((x) => ({ label: x.label, value: texto(x.value, 250) }));
  return {
    to,
    ...(nombre ? { toName: nombre } : {}),
    template: 'branded',
    data: {
      subject: `La Mundial de Seguros | Póliza N.º ${poliza.cnpoliza}`,
      eyebrow: 'Póliza',
      title: 'Su póliza de La Mundial de Seguros',
      intro:
        `${nombre ? `Estimado(a) ${nombre}:` : 'Estimado(a) cliente:'} Le enviamos su póliza N.º ${poliza.cnpoliza} de ${producto}` +
        (conAnexos
          ? ' con el condicionado general y particular y los anexos de las coberturas contratadas.'
          : '.') +
        ' Ante cualquier duda, puede comunicarse con su asesor de seguros.',
      ...(url ? { ctaLabel: 'Ver mi póliza', ctaUrl: url } : {}),
      extraNote: conAnexos
        ? 'Conserve este correo: el condicionado y los anexos forman parte integrante de su contrato de seguro.'
        : 'Conserve este correo con los datos de su póliza.',
    },
    fields,
    ...(adjuntos.length
      ? {
          attachments: adjuntos.map((a) => ({
            filename: nombrePdf(a.nombre, 'Documento.pdf'),
            contentBase64: Buffer.from(a.pdf).toString('base64'),
            contentType: 'application/pdf',
          })),
        }
      : {}),
  };
}

const adjuntosCorreo = (adjuntos: AdjuntoPoliza[]): Obj =>
  adjuntos.length
    ? {
        attachments: adjuntos.map((a) => ({
          filename: nombrePdf(a.nombre, 'Documento.pdf'),
          contentBase64: Buffer.from(a.pdf).toString('base64'),
          contentType: 'application/pdf',
        })),
      }
    : {};

/** Nombre del PDF de la póliza en el correo (también sirve para saber si entró como adjunto). */
export const nombrePdfPoliza = (cnpoliza: string): string =>
  `Poliza_${cnpoliza}.pdf`;

/**
 * Un solo correo con todas las pólizas de la cotización (RCP + RCE): cada número de póliza y de recibo con su
 * producto, la prima total pagada y los PDF adjuntos. El botón abre la primera póliza; las demás van adjuntas o,
 * si su PDF no entró, con su enlace.
 */
function armarCorreoVariasPolizas(
  f: Pick<
    FilaCotizacion,
    'producto' | 'tomadorNombre' | 'tomadorCorreo' | 'moneda' | 'datos'
  >,
  polizas: PolizaCorreo[],
  prima: number | null,
  adjuntos: AdjuntoPoliza[],
  conAnexos: boolean,
): Obj {
  const to = String(f.tomadorCorreo ?? '')
    .trim()
    .toLowerCase();
  const nombre = texto(f.tomadorNombre, 120);
  const producto =
    texto(esObj(f.datos) ? f.datos.nombreProducto : '', 120) ||
    NOMBRE_PRODUCTO[f.producto] ||
    'Responsabilidad Civil';
  const de = (p: PolizaCorreo): string =>
    (p.cramo && NOMBRE_RAMO[p.cramo]) || 'Responsabilidad Civil';
  const url = (p: PolizaCorreo): string =>
    /^https?:\/\//i.test(p.urlpoliza ?? '') ? String(p.urlpoliza) : '';
  const numeros = polizas.map((p) => p.cnpoliza);
  const lista = `${numeros.slice(0, -1).join(', ')} y ${numeros.slice(-1)[0]}`;
  const conBoton = polizas.find((p) => url(p));
  const adjuntas = new Set(adjuntos.map((a) => a.nombre));
  const fields = [
    ...polizas.map((p) => ({
      label: `Póliza · ${de(p)}`,
      value: p.cnpoliza,
    })),
    { label: 'Producto', value: producto },
    ...camposPrima(f.moneda, prima, polizas),
    ...polizas
      .filter((p) => p.cnrecibo)
      .map((p) => ({
        label: `Recibo · ${de(p)}`,
        value: reciboPendienteCaja(p)
          ? `${p.cnrecibo} (se aplica en caja con su mismo pago)`
          : (p.cnrecibo ?? ''),
      })),
    // Sin botón propio y sin PDF adjunto: el enlace es la única forma de abrir esa póliza.
    ...polizas
      .filter(
        (p) =>
          p !== conBoton &&
          url(p) &&
          !adjuntas.has(nombrePdfPoliza(p.cnpoliza)),
      )
      .map((p) => ({ label: `Ver póliza ${p.cnpoliza}`, value: url(p) })),
  ].map((x) => ({ label: x.label, value: texto(x.value, 250) }));
  return {
    to,
    ...(nombre ? { toName: nombre } : {}),
    template: 'branded',
    data: {
      subject: `La Mundial de Seguros | Pólizas N.º ${lista}`,
      eyebrow: 'Pólizas',
      title: 'Sus pólizas de La Mundial de Seguros',
      intro:
        `${nombre ? `Estimado(a) ${nombre}:` : 'Estimado(a) cliente:'} Le enviamos sus pólizas ` +
        polizas.map((p) => `N.º ${p.cnpoliza} de ${de(p)}`).join(' y ') +
        (conAnexos
          ? ', con el condicionado general y particular y los anexos de las coberturas contratadas.'
          : '.') +
        ' Ante cualquier duda, puede comunicarse con su asesor de seguros.',
      ...(conBoton
        ? {
            ctaLabel: `Ver póliza ${conBoton.cnpoliza}`,
            ctaUrl: url(conBoton),
          }
        : {}),
      extraNote: [
        avisoReciboCaja(polizas),
        conAnexos
          ? 'Conserve este correo: el condicionado y los anexos forman parte integrante de su contrato de seguro.'
          : 'Conserve este correo con los datos de sus pólizas.',
      ]
        .filter(Boolean)
        .join(' '),
    },
    fields,
    ...adjuntosCorreo(adjuntos),
  };
}

export interface CorreoPolizaPublico {
  enviadoEn: string | null;
  a: string | null;
  error: string | null;
}

/** Estado del correo que sale por la API (sin el reclamo interno `enviandoEn`); null si aún no se intentó. */
export function correoPolizaPublico(v: unknown): CorreoPolizaPublico | null {
  if (!esObj(v) || (!v.enviadoEn && !v.error)) return null;
  return {
    enviadoEn: v.enviadoEn ? String(v.enviadoEn) : null,
    a: v.a ? String(v.a) : null,
    error: !v.enviadoEn && v.error ? String(v.error) : null,
  };
}

export const correoPolizaEnviado = (v: unknown): boolean =>
  esObj(v) && !!v.enviadoEn;

/** Lo que sale por la API: sin los hashes de los tokens del callback de pago. */
/** `datos` con el representante legal dentro de `tomador` (donde lo lee el cotizador); sin él, tal cual se guardó. */
function datosConRepresentante(f: FilaCotizacion): unknown {
  const r = representanteGuardado(f);
  if (!r || !esObj(f.datos)) return f.datos;
  return {
    ...f.datos,
    tomador: {
      ...(esObj(f.datos.tomador) ? f.datos.tomador : {}),
      representanteNombre: r.nombre,
      representanteCedula: r.cedula,
    },
  };
}

export function aRespuesta(f: FilaCotizacion, conDatos = true) {
  const pago = esObj(f.pago) ? f.pago : null;
  const ultimo = intentosDe(pago).slice(-1)[0];
  const pagado = pago && esObj(pago.pagado) ? pago.pagado : null;
  const canal = canalDe(pago);
  return {
    codigo: f.codigo,
    producto: f.producto,
    // Cotizada con actividad restringida sin resolver: para el cotizador está «en revisión» (Técnica la puede resolver).
    estado: pendienteMesaTecnica(f) ? 'en_revision' : f.estado,
    // Vencida = sin pagar y con los 15 días cumplidos: el cliente ya no puede traerla ni pagarla.
    vencida:
      vencida(f) && (f.estado === 'cotizada' || f.estado === 'pendiente_pago'),
    origen: f.origen,
    // Intermediario que cotizó (SSO de Sys2000) o la web; con la póliza emitida es quien la emitió.
    emitidaPor: emitidaPorDe(f.creador),
    revision: revisionPublica(f.revision),
    tomador: {
      nombre: f.tomadorNombre,
      documento: f.tomadorDocumento,
      correo: f.tomadorCorreo,
    },
    moneda: f.moneda,
    opcion: f.opcion,
    creadaEn: f.createdAt,
    expiraEn: f.expiraEn,
    actualizadaEn: f.updatedAt,
    ...(conDatos ? { datos: datosConRepresentante(f) } : {}),
    pago:
      ultimo || pagado
        ? {
            ...(ultimo
              ? {
                  opcion: ultimo.opcion,
                  totalVes: ultimo.totalVes,
                  tasa: ultimo.tasa,
                  checkoutUrl: ultimo.checkoutUrl,
                  // Solo si ese enlace cobra una cuota: frecuencia, n.º de cuotas y monto de la 1.ª (moneda de la cotización).
                  ...(Number(ultimo.cuotas) > 1
                    ? {
                        ifrecuencia: ultimo.ifrecuencia,
                        cuotas: ultimo.cuotas,
                        cuota: ultimo.cuota,
                      }
                    : {}),
                }
              : {}),
            ...(pagado
              ? {
                  referencia: pagado.referencia,
                  monto: pagado.monto,
                  fecha: pagado.fecha,
                }
              : {}),
          }
        : null,
    // Emisión sin pago por el canal (en curso, a medias o terminada): la cotización ya no se paga en línea.
    canal,
    poliza: f.poliza ?? null,
    // RCP + RCE con un solo pago: el segundo recibo se aplica en caja. Texto listo para la pantalla del cotizador.
    avisoCobro: pagado ? avisoReciboCaja(polizasDe(f.poliza)) : null,
    correoPoliza: correoPolizaPublico(f.correoPoliza),
    // El detalle del error de emisión es interno; al cliente le basta saber que el pago está y la póliza en proceso.
    error: f.error
      ? canal && !pagado
        ? 'La emisión de la póliza no se completó: tu asesor de seguros la terminará.'
        : 'La póliza está en proceso: el pago quedó registrado y un asesor la completará.'
      : null,
  };
}

// ─── Revisión técnica por suma asegurada ────────────────────────────────────
//
// Regla (RCG ramo 28, RCP ramo 27, RCE ramo 37):
//   suma <= REVISION_DESDE            → flujo normal (cotizada).
//   REVISION_DESDE < suma <= MAXIMA   → nace en_revision: no se paga ni se emite hasta que Técnica la apruebe.
//   suma > MAXIMA                     → no se cotiza (400).
// «Suma» de una cotización = `limite` de la alternativa elegida (datos.opcionElegida) o, si no hay elegida, la mayor.
// `limite` de cada alternativa: RCG = suma asegurada de la opción; RCP/RCE = el mayor límite anual por evento/año
// póliza entre los productos de la opción (con «Ambas», el de mayor monto; las pólizas no se suman entre sí).
// Moneda: las cotas están en dólares. USD y EUR se comparan tal cual (no hay tasa del euro); una cotización en Bs. se
// convierte a dólares con la tasa BCV del día de la cotización (revision.tasa). Si esa tasa no se pudo leer, la
// cotización en Bs. queda en revisión (nunca se deja pasar por no poder convertir) y no se aplica el tope.
// Las dos cotas son configurables y las decide el servidor, nunca el navegador.

export const REVISION_DESDE_DEFECTO = 1_000_000;
export const SUMA_MAXIMA_DEFECTO = 4_000_000;

export interface UmbralesRevision {
  /** Hasta esta suma (inclusive) no hay revisión. */
  desde: number;
  /** Tope: por encima no se cotiza. */
  maxima: number;
}

const numeroPositivo = (v: unknown): number | null => {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** COTIZACIONES_RC_REVISION_DESDE (1.000.000) y COTIZACIONES_RC_SUMA_MAXIMA (4.000.000); valor inválido = el de siempre. */
export function umbralesRevision(
  env: Record<string, string | undefined> = process.env,
): UmbralesRevision {
  const desde =
    numeroPositivo(env.COTIZACIONES_RC_REVISION_DESDE) ??
    REVISION_DESDE_DEFECTO;
  const maxima =
    numeroPositivo(env.COTIZACIONES_RC_SUMA_MAXIMA) ?? SUMA_MAXIMA_DEFECTO;
  return desde < maxima
    ? { desde, maxima }
    : { desde: REVISION_DESDE_DEFECTO, maxima: SUMA_MAXIMA_DEFECTO };
}

/** Quién resolvió la revisión (hacia afuera solo sale el nombre: ver revisionPublica). */
export interface ActorRevision {
  cusuario: string | null;
  login: string | null;
  nombre: string | null;
  crol: string | null;
}

export interface ResolucionRevision {
  estado: 'aprobada' | 'rechazada';
  por: ActorRevision;
  en: string;
  /** Obligatorio al rechazar. */
  motivo: string | null;
}

export interface RevisionCotizacion {
  /** true = la suma superó el umbral al guardarla o la actividad es restringida (mesa técnica). */
  requerida: boolean;
  /** Por qué se pidió: suma sobre el umbral o actividad restringida. Sin dato (anteriores) = suma. */
  motivo?: 'suma' | 'actividad';
  /** Suma de la cotización, en su moneda. */
  suma: number;
  /** Cotizaciones en Bs.: suma en dólares con la tasa BCV del día (null si no se pudo leer). */
  sumaUsd?: number | null;
  /** Cotizaciones en Bs.: tasa BCV usada para convertir (null si no se pudo leer). */
  tasa?: number | null;
  desde: number;
  maxima: number;
  solicitadaEn: string;
  resolucion?: ResolucionRevision;
}

/** Suma de la cotización según la regla de arriba. */
export function sumaDeCotizacion(datos: unknown): number {
  const alts =
    esObj(datos) && Array.isArray(datos.alternativas) ? datos.alternativas : [];
  const limites = alts
    .filter(esObj)
    .map((a) => ({ opcion: a.opcion, limite: Number(a.limite) || 0 }));
  if (!limites.length) return 0;
  const elegida = esObj(datos) ? datos.opcionElegida : null;
  const e = limites.find((l) => l.opcion === elegida);
  return e ? e.limite : Math.max(...limites.map((l) => l.limite));
}

export const esMonedaBs = (moneda: unknown): boolean => {
  const m = String(moneda ?? '')
    .trim()
    .toUpperCase();
  return m.startsWith('BS') || m === 'VES';
};

/** Suma de referencia en dólares: la misma si no es Bs.; en Bs., dividida por la tasa (null sin tasa). */
const aDolares = (
  monto: number,
  moneda: unknown,
  tasa: number | null | undefined,
): number | null =>
  !esMonedaBs(moneda) ? monto : tasa && tasa > 0 ? monto / tasa : null;

/**
 * Estado inicial y registro de revisión de una cotización nueva. Más del tope: 400. `tasaBs`: tasa BCV del día para
 * las cotizaciones en Bs. (null = no se pudo leer: queda en revisión).
 */
export function decidirRevision(
  datos: unknown,
  u: UmbralesRevision = umbralesRevision(),
  tasaBs: number | null = null,
  ahora: Date = new Date(),
): Pick<CotizacionNueva, 'estado' | 'revision'> {
  const suma = sumaDeCotizacion(datos);
  const moneda = esObj(datos) ? datos.moneda : null;
  const bs = esMonedaBs(moneda);
  const ref = aDolares(suma, moneda, tasaBs);
  if (ref !== null && ref > u.maxima) {
    throw new AppError(
      `La suma asegurada (${suma.toLocaleString('es-VE')}${bs ? ` Bs., unos ${Math.round(ref).toLocaleString('es-VE')} USD` : ''}) supera el máximo que se cotiza (${u.maxima.toLocaleString('es-VE')}).`,
      400,
    );
  }
  const porSuma = ref === null || ref > u.desde;
  // Actividad restringida: el cotizador la marca en datos.mesaTecnica; nace en revisión igual que la de suma alta.
  const porActividad = mesaTecnicaDe(datos);
  const requerida = porSuma || porActividad;
  return {
    estado: requerida ? 'en_revision' : 'cotizada',
    revision: {
      requerida,
      ...(requerida
        ? { motivo: porActividad ? ('actividad' as const) : ('suma' as const) }
        : {}),
      suma,
      ...(bs
        ? {
            sumaUsd: ref === null ? null : Math.round(ref * 100) / 100,
            tasa: tasaBs && tasaBs > 0 ? tasaBs : null,
          }
        : {}),
      desde: u.desde,
      maxima: u.maxima,
      solicitadaEn: ahora.toISOString(),
    },
  };
}

/** Actividad restringida: la cotización trae datos.mesaTecnica = true (sujeta a aprobación de la mesa técnica). */
export const mesaTecnicaDe = (datos: unknown): boolean =>
  esObj(datos) && datos.mesaTecnica === true;

/**
 * Cotizada con actividad restringida que nunca pasó por Técnica (guardada antes de la regla): sin resolución, sin pago ni
 * póliza y sin vencer. Se trata como «en revisión» para que Técnica la pueda aprobar o rechazar.
 */
export function pendienteMesaTecnica(
  f: Pick<
    FilaCotizacion,
    'estado' | 'datos' | 'pago' | 'poliza' | 'revision' | 'expiraEn'
  >,
  ahora: Date = new Date(),
): boolean {
  return (
    f.estado === 'cotizada' &&
    mesaTecnicaDe(f.datos) &&
    !f.pago &&
    !f.poliza &&
    !vencida(f, ahora) &&
    !revisionDe(f.revision)?.resolucion
  );
}

export const MENSAJE_EN_REVISION =
  'Tu solicitud pasó a revisión técnica de La Mundial; te contactaremos.';

/** La revisión guardada, si tiene la forma esperada. */
export function revisionDe(v: unknown): RevisionCotizacion | null {
  if (!esObj(v) || typeof v.requerida !== 'boolean') return null;
  return v as unknown as RevisionCotizacion;
}

/**
 * ¿Se puede pagar o emitir esta opción? Más del tope nunca; más del umbral solo con la revisión aprobada. Las
 * cotizaciones anteriores a la regla (sin revisión guardada) no se tocan.
 */
export function verificarOpcionPagable(
  alt: Alternativa,
  revision: unknown,
  moneda: unknown,
  u: UmbralesRevision = umbralesRevision(),
  datos?: unknown,
): void {
  const r = revisionDe(revision);
  // Actividad restringida: tampoco se paga sin la aprobación de la mesa técnica (aunque no tenga revisión guardada).
  if (mesaTecnicaDe(datos) && r?.resolucion?.estado !== 'aprobada') {
    throw new AppError(
      'La actividad es restringida y requiere la aprobación de la mesa técnica de La Mundial.',
      409,
    );
  }
  if (!r) return;
  const ref = aDolares(alt.limite, moneda, r.tasa);
  if (ref !== null && ref > u.maxima) {
    throw new AppError(
      `La opción ${alt.opcion} supera la suma máxima que se cotiza (${u.maxima.toLocaleString('es-VE')}).`,
      409,
    );
  }
  if ((ref === null || ref > u.desde) && r.resolucion?.estado !== 'aprobada') {
    throw new AppError(
      `La opción ${alt.opcion} supera ${u.desde.toLocaleString('es-VE')} y requiere la aprobación del área Técnica de La Mundial.`,
      409,
    );
  }
}

/** Actor que manda el servidor del cotizador al aprobar o rechazar (va dentro del cuerpo firmado). */
export function actorRevisionDe(v: unknown): ActorRevision {
  const o = esObj(v) ? v : {};
  return {
    cusuario: textoONull(o.cusuario, 40),
    login: textoONull(o.login, 80),
    nombre: textoONull(o.nombre, 150),
    crol: textoONull(o.crol, 40),
  };
}

/** Lo que sale por la API de la revisión: de quien la resolvió, solo el nombre. */
export function revisionPublica(v: unknown) {
  const r = revisionDe(v);
  if (!r) return null;
  return {
    requerida: r.requerida,
    motivo: r.motivo ?? null,
    suma: r.suma,
    sumaUsd: r.sumaUsd ?? null,
    desde: r.desde,
    maxima: r.maxima,
    solicitadaEn: r.solicitadaEn,
    resolucion: r.resolucion
      ? {
          estado: r.resolucion.estado,
          por: r.resolucion.por?.nombre ?? r.resolucion.por?.login ?? null,
          en: r.resolucion.en,
          motivo: r.resolucion.motivo ?? null,
        }
      : null,
  };
}

/** Correos de aviso a Técnica (COTIZACIONES_RC_REVISION_CORREOS, separados por coma o punto y coma). Vacía = ninguno. */
export function correosRevision(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const vistos = new Set<string>();
  for (const c of String(env.COTIZACIONES_RC_REVISION_CORREOS ?? '').split(
    /[,;\s]+/,
  )) {
    const t = c.trim().toLowerCase();
    if (t && correoValido(t)) vistos.add(t);
  }
  return [...vistos];
}

const nombreProductoDe = (
  f: Pick<FilaCotizacion, 'producto' | 'datos'>,
): string =>
  texto(esObj(f.datos) ? f.datos.nombreProducto : '', 120) ||
  NOMBRE_PRODUCTO[f.producto] ||
  'Responsabilidad Civil';

/** Correo (plantilla branded) para Técnica: hay una cotización esperando revisión. */
export function armarCorreoRevision(
  f: Pick<
    FilaCotizacion,
    'codigo' | 'producto' | 'tomadorNombre' | 'moneda' | 'datos'
  >,
  suma: number,
  to: string,
  motivo: 'suma' | 'actividad' = 'suma',
): Obj {
  const producto = nombreProductoDe(f);
  return {
    to,
    template: 'branded',
    data: {
      subject: `Cotizador RC | Revisión técnica pendiente ${f.codigo}`,
      eyebrow: 'Revisión técnica',
      title: 'Cotización pendiente de revisión técnica',
      intro:
        (motivo === 'actividad'
          ? `La cotización ${f.codigo} (${producto}) tiene una actividad restringida y espera la aprobación de la mesa técnica. `
          : `La cotización ${f.codigo} (${producto}) superó el umbral de revisión y espera la decisión del área Técnica. `) +
        'Entra al cotizador, módulo Cotizaciones, filtro «En revisión», para aprobarla o rechazarla.',
      fields: [
        { label: 'Cotización', value: f.codigo },
        { label: 'Producto', value: producto },
        { label: 'Tomador', value: texto(f.tomadorNombre, 200) },
        {
          label: 'Suma asegurada',
          value: `${texto(f.moneda, 8)} ${importe(suma)}`.trim(),
        },
      ],
    },
  };
}

/** Correo al tomador: su cotización fue aprobada por Técnica y sigue el flujo normal. */
export function armarCorreoAprobada(
  f: Pick<
    FilaCotizacion,
    'codigo' | 'producto' | 'tomadorNombre' | 'tomadorCorreo' | 'datos'
  >,
): Obj {
  const nombre = texto(f.tomadorNombre, 120);
  const producto = nombreProductoDe(f);
  return {
    to: String(f.tomadorCorreo ?? '')
      .trim()
      .toLowerCase(),
    ...(nombre ? { toName: nombre } : {}),
    template: 'branded',
    data: {
      subject: `La Mundial de Seguros | Cotización ${f.codigo} aprobada`,
      eyebrow: 'Cotización',
      title: 'Tu cotización fue aprobada',
      intro:
        `${nombre ? `Estimado(a) ${nombre}:` : 'Estimado(a) cliente:'} el área Técnica de La Mundial aprobó tu cotización ${f.codigo} de ${producto}. ` +
        'Ya puedes continuar con el pago y la emisión usando el código de la cotización, o comunicarte con tu asesor de seguros.',
      fields: [
        { label: 'Cotización', value: f.codigo },
        { label: 'Producto', value: producto },
      ],
    },
  };
}
