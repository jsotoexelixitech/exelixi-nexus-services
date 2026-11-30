/**
 * Histórico 2026: listado paginado y resumen de la tabla liviana `mkt_poliza_historica`
 * (solo lectura; nunca crea expedientes, correos ni toca Sis2000).
 *
 * - `listarPolizasHistoricas`: filtros (mes, ramo, origen, resultado OCR, canal, productor,
 *   búsqueda por número de póliza), orden por fecha de ingreso, página en BD (skip/take) y
 *   resumen agregado con los mismos filtros (groupBy: nunca carga las filas en memoria).
 * - `escribirExcelHistorico`: Excel por streaming y en lotes (hoja «Detalle» + hoja «Resumen»).
 * Sin datos personales: solo número de póliza, ramo, origen, resultado y emisor (canal/productor).
 */
import type { Writable } from 'stream';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import prisma from '../../config/prisma';
import { catalogoCanales } from './expedientes.canales';
import {
  acumular,
  cifrasVacias,
  conPct,
  ETIQUETA_ORIGEN,
  ORIGENES_HISTORICO,
  RESULTADOS_HISTORICO,
  type CifrasHistorico,
  type OrigenHistorico,
} from './expedientes.historico';

export const ETIQUETA_RESULTADO: Record<string, string> = {
  paso_ocr: 'Pasó por el OCR',
  no_paso_ocr: 'No pasó por el OCR',
  pendiente: 'Pendiente de clasificar',
  error: 'Error al consultar',
};

export const UBICACION_OCR_ETIQUETA: Record<string, string> = {
  poliza: 'Carpeta de la póliza',
  pendiente: 'Carpeta pendiente',
  monitor: 'Expediente del monitor',
};

export const MAX_FILAS_EXCEL_HISTORICO = 150_000;
const LOTE_EXCEL = 2000;
const MAX_EMISORES = 100;

const texto = (max: number) => z.string().trim().min(1).max(max).optional();

export const historicoListadoQuerySchema = z.object({
  mes: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mes inválido (AAAA-MM).')
    .optional(),
  ramo: z.coerce.number().int().min(0).max(9999).optional(),
  origen: z.enum(ORIGENES_HISTORICO).optional(),
  resultado: z.enum(RESULTADOS_HISTORICO).optional(),
  canal: texto(32),
  productor: texto(32),
  q: texto(30),
  orden: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type FiltrosHistoricoListado = z.infer<
  typeof historicoListadoQuerySchema
>;

export const historicoExcelQuerySchema = historicoListadoQuerySchema.omit({
  page: true,
  pageSize: true,
});

type Filtros = Omit<FiltrosHistoricoListado, 'page' | 'pageSize'>;

/** Where de Prisma: usa los índices (mes, origen, resultado) cuando vienen. */
export function whereHistorico(f: Filtros) {
  return {
    ...(f.mes ? { mes: f.mes } : {}),
    ...(f.ramo != null ? { cramo: f.ramo } : {}),
    ...(f.origen ? { origen: f.origen } : {}),
    ...(f.resultado ? { resultado: f.resultado } : {}),
    ...(f.canal ? { ccanalalt: f.canal } : {}),
    ...(f.productor ? { cproductor: f.productor } : {}),
    ...(f.q ? { cnpoliza: { contains: f.q } } : {}),
  };
}

const orderBy = (orden: 'asc' | 'desc') => [{ fingreso: orden }, { id: orden }];

export interface ItemHistorico {
  id: number;
  poliza: string;
  ramo: number | null;
  programa: string | null;
  origen: string;
  origenEtiqueta: string;
  fechaIngreso: string;
  mes: string;
  resultado: string;
  resultadoEtiqueta: string;
  ubicacionOcr: string | null;
  expedienteId: number | null;
  canal: { codigo: string; nombre: string | null } | null;
  productor: string | null;
}

type FilaDb = {
  id: number;
  cnpoliza: string;
  cramo: number | null;
  cprog: string | null;
  origen: string;
  fingreso: Date;
  mes: string;
  resultado: string;
  ubicacionOcr: string | null;
  expedienteId: number | null;
  ccanalalt: string | null;
  cproductor: string | null;
};

const SELECT_FILA = {
  id: true,
  cnpoliza: true,
  cramo: true,
  cprog: true,
  origen: true,
  fingreso: true,
  mes: true,
  resultado: true,
  ubicacionOcr: true,
  expedienteId: true,
  ccanalalt: true,
  cproductor: true,
};

async function nombresDeCanal(): Promise<Map<string, string>> {
  try {
    return (await catalogoCanales())?.nombres ?? new Map();
  } catch {
    return new Map();
  }
}

export function aItem(r: FilaDb, nombres: Map<string, string>): ItemHistorico {
  const canal = r.ccanalalt ? r.ccanalalt.trim() : '';
  return {
    id: r.id,
    poliza: r.cnpoliza,
    ramo: r.cramo,
    programa: r.cprog,
    origen: r.origen,
    origenEtiqueta: ETIQUETA_ORIGEN[r.origen as OrigenHistorico] ?? r.origen,
    fechaIngreso: r.fingreso.toISOString(),
    mes: r.mes,
    resultado: r.resultado,
    resultadoEtiqueta: ETIQUETA_RESULTADO[r.resultado] ?? r.resultado,
    ubicacionOcr: r.ubicacionOcr,
    expedienteId: r.expedienteId,
    canal: canal ? { codigo: canal, nombre: nombres.get(canal) ?? null } : null,
    productor: r.cproductor?.trim() || null,
  };
}

// ─── Resumen agregado ───────────────────────────────────────────────────────

type Grupo = { resultado: string; _count: { _all: number } };

/** Une grupos (clave, resultado, n) en cifras por clave. */
function porClave<K>(
  grupos: (Grupo & { clave: K; id: string })[],
): Map<string, CifrasHistorico & { clave: K }> {
  const m = new Map<string, CifrasHistorico & { clave: K }>();
  for (const g of grupos) {
    const c = m.get(g.id) ?? { ...cifrasVacias(), clave: g.clave };
    acumular(c, g.resultado, g._count._all);
    m.set(g.id, c);
  }
  return m;
}

export interface ResumenListado {
  totales: CifrasHistorico;
  porMes: (CifrasHistorico & { mes: string })[];
  porOrigen: (CifrasHistorico & { origen: string; etiqueta: string })[];
  porRamo: (CifrasHistorico & { ramo: number | null })[];
  porEmisor: (CifrasHistorico & {
    canal: string | null;
    canalNombre: string | null;
    productor: string | null;
  })[];
}

export async function resumenListado(
  f: Filtros,
  nombres: Map<string, string>,
): Promise<ResumenListado> {
  const where = whereHistorico(f);
  const [gMes, gOrigen, gRamo, gEmisor] = await Promise.all([
    prisma.mktPolizaHistorica.groupBy({
      by: ['mes', 'resultado'],
      where,
      _count: { _all: true },
    }),
    prisma.mktPolizaHistorica.groupBy({
      by: ['origen', 'resultado'],
      where,
      _count: { _all: true },
    }),
    prisma.mktPolizaHistorica.groupBy({
      by: ['cramo', 'resultado'],
      where,
      _count: { _all: true },
    }),
    prisma.mktPolizaHistorica.groupBy({
      by: ['ccanalalt', 'cproductor', 'resultado'],
      where,
      _count: { _all: true },
    }),
  ]);

  const totales = cifrasVacias();
  for (const g of gMes) acumular(totales, g.resultado, g._count._all);

  const porMes = [
    ...porClave(
      gMes.map((g) => ({ ...g, clave: g.mes, id: g.mes })) as never,
    ).values(),
  ]
    .map((c) => conPct({ ...c, mes: String(c.clave) }))
    .sort((a, b) => a.mes.localeCompare(b.mes));

  const idxOrigen = (o: string) => {
    const i = (ORIGENES_HISTORICO as readonly string[]).indexOf(o);
    return i < 0 ? 99 : i;
  };
  const porOrigen = [
    ...porClave(
      gOrigen.map((g) => ({ ...g, clave: g.origen, id: g.origen })) as never,
    ).values(),
  ]
    .map((c) =>
      conPct({
        ...c,
        origen: String(c.clave),
        etiqueta:
          ETIQUETA_ORIGEN[String(c.clave) as OrigenHistorico] ??
          String(c.clave),
      }),
    )
    .sort((a, b) => idxOrigen(a.origen) - idxOrigen(b.origen));

  const porRamo = [
    ...porClave(
      gRamo.map((g) => ({
        ...g,
        clave: g.cramo,
        id: String(g.cramo ?? 'sin'),
      })) as never,
    ).values(),
  ]
    .map((c) => conPct({ ...c, ramo: c.clave as number | null }))
    .sort((a, b) => b.total - a.total);

  const porEmisor = [
    ...porClave(
      gEmisor.map((g) => ({
        ...g,
        clave: {
          canal: g.ccanalalt?.trim() || null,
          productor: g.cproductor?.trim() || null,
        },
        id: `${g.ccanalalt?.trim() ?? ''}|${g.cproductor?.trim() ?? ''}`,
      })) as never,
    ).values(),
  ]
    .map((c) => {
      const k = c.clave as { canal: string | null; productor: string | null };
      return conPct({
        ...c,
        canal: k.canal,
        canalNombre: k.canal ? (nombres.get(k.canal) ?? null) : null,
        productor: k.productor,
      });
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, MAX_EMISORES);

  return {
    totales: conPct(totales),
    porMes,
    porOrigen,
    porRamo,
    porEmisor,
  };
}

// ─── Listado paginado ───────────────────────────────────────────────────────

export async function listarPolizasHistoricas(f: FiltrosHistoricoListado) {
  const where = whereHistorico(f);
  const nombres = await nombresDeCanal();
  const [total, filas, resumen] = await Promise.all([
    prisma.mktPolizaHistorica.count({ where }),
    prisma.mktPolizaHistorica.findMany({
      where,
      orderBy: orderBy(f.orden),
      skip: (f.page - 1) * f.pageSize,
      take: f.pageSize,
      select: SELECT_FILA,
    }),
    resumenListado(f, nombres),
  ]);
  return {
    total,
    page: f.page,
    pageSize: f.pageSize,
    orden: f.orden,
    etiquetasOrigen: ETIQUETA_ORIGEN,
    etiquetasResultado: ETIQUETA_RESULTADO,
    items: (filas as FilaDb[]).map((r) => aItem(r, nombres)),
    resumen,
  };
}

// ─── Excel por streaming ────────────────────────────────────────────────────

const nombreEmisor = (e: ResumenListado['porEmisor'][number]) =>
  e.canal
    ? (e.canalNombre ?? `Canal ${e.canal}`)
    : e.productor
      ? 'Sin canal'
      : 'Sin emisor';

const FILTRO_TEXTO: [keyof Filtros, string][] = [
  ['mes', 'Mes'],
  ['ramo', 'Ramo'],
  ['origen', 'Origen'],
  ['resultado', 'Resultado OCR'],
  ['canal', 'Canal'],
  ['productor', 'Productor'],
  ['q', 'Búsqueda de póliza'],
];

export function nombreExcelHistorico(fecha: string): string {
  return `historico-polizas-${fecha}.xlsx`;
}

/**
 * Escribe el libro en `salida` por streaming: detalle en lotes de 2.000 filas (nunca las 70 mil
 * en memoria) y la hoja «Resumen» con los mismos filtros. Tope MAX_FILAS_EXCEL_HISTORICO.
 */
export async function escribirExcelHistorico(
  salida: Writable,
  f: Filtros,
  ahora: Date = new Date(),
): Promise<{ filas: number; truncado: boolean }> {
  const where = whereHistorico(f);
  const nombres = await nombresDeCanal();
  const resumen = await resumenListado(f, nombres);

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: salida,
    useStyles: true,
    useSharedStrings: false,
  });

  const columnas: { header: string; width: number; fmt?: string }[] = [
    { header: 'Póliza', width: 18 },
    { header: 'Fecha de ingreso', width: 18, fmt: 'dd/mm/yyyy hh:mm' },
    { header: 'Mes', width: 10 },
    { header: 'Ramo', width: 8 },
    { header: 'Programa', width: 12 },
    { header: 'Origen', width: 34 },
    { header: 'Resultado OCR', width: 22 },
    { header: 'Dónde está el documento', width: 24 },
    { header: 'Expediente', width: 12 },
    { header: 'Canal', width: 32 },
    { header: 'Productor', width: 12 },
  ];
  const det = wb.addWorksheet('Detalle', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  det.autoFilter = { from: 'A1', to: { row: 1, column: columnas.length } };
  det.columns = columnas.map((c) => ({
    header: c.header,
    width: c.width,
    ...(c.fmt ? { style: { numFmt: c.fmt } } : {}),
  }));
  const enc = det.getRow(1);
  enc.font = { bold: true };
  enc.alignment = { vertical: 'middle', wrapText: true };
  enc.commit();

  let filas = 0;
  let truncado = false;
  for (let skip = 0; ; skip += LOTE_EXCEL) {
    const lote = (await prisma.mktPolizaHistorica.findMany({
      where,
      orderBy: orderBy(f.orden),
      skip,
      take: Math.min(LOTE_EXCEL, MAX_FILAS_EXCEL_HISTORICO - filas),
      select: SELECT_FILA,
    })) as FilaDb[];
    for (const r of lote) {
      const i = aItem(r, nombres);
      det
        .addRow([
          i.poliza,
          r.fingreso,
          i.mes,
          i.ramo,
          i.programa ?? '',
          i.origenEtiqueta,
          i.resultadoEtiqueta,
          i.ubicacionOcr
            ? (UBICACION_OCR_ETIQUETA[i.ubicacionOcr] ?? i.ubicacionOcr)
            : '',
          i.expedienteId,
          i.canal ? (i.canal.nombre ?? `Canal ${i.canal.codigo}`) : '',
          i.productor ?? '',
        ])
        .commit();
      filas++;
    }
    if (filas >= MAX_FILAS_EXCEL_HISTORICO) {
      truncado = (await prisma.mktPolizaHistorica.count({ where })) > filas;
      break;
    }
    if (lote.length < LOTE_EXCEL) break;
  }
  det.commit();

  // Hoja «Resumen»: filtros usados y un bloque por mes, origen, ramo y emisor.
  const res = wb.addWorksheet('Resumen');
  res.columns = [
    { width: 36 },
    { width: 12 },
    { width: 14 },
    { width: 16 },
    { width: 12 },
    { width: 10 },
    { width: 14 },
  ];
  const fila = (v: (string | number | null)[], negrita = false) => {
    const r = res.addRow(v);
    if (negrita) r.font = { bold: true };
    r.commit();
    return r;
  };
  fila(['Histórico de pólizas (carga de Sis2000)'], true);
  fila([
    'Generado',
    ahora.toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
  ]);
  const usados = FILTRO_TEXTO.filter(([k]) => f[k] != null).map(
    ([k, t]) =>
      `${t}: ${
        k === 'resultado'
          ? (ETIQUETA_RESULTADO[String(f[k])] ?? String(f[k]))
          : k === 'origen'
            ? (ETIQUETA_ORIGEN[f[k] as OrigenHistorico] ?? String(f[k]))
            : String(f[k])
      }`,
  );
  fila(['Filtros', usados.length ? usados.join(' · ') : 'Ninguno (todas)']);
  if (truncado)
    fila([`Aviso: el detalle se cortó en ${MAX_FILAS_EXCEL_HISTORICO} filas.`]);
  fila([]);
  const CAB = [
    'Pólizas',
    'Pasó OCR',
    'No pasó OCR',
    'Pendientes',
    'Errores',
    '% pasó OCR',
  ];
  const cifras = (c: CifrasHistorico) => [
    c.total,
    c.pasoOcr,
    c.noPasoOcr,
    c.pendientes,
    c.errores,
    c.pctPasoOcr,
  ];
  const bloque = (titulo: string, items: [string, CifrasHistorico][]) => {
    fila([titulo, ...CAB], true);
    for (const [n, c] of items) {
      const r = fila([n, ...cifras(c)]);
      r.getCell(7).numFmt = '0.0%';
    }
    fila([]);
  };
  bloque('Total', [['Todas', resumen.totales]]);
  bloque(
    'Por mes',
    resumen.porMes.map((m) => [m.mes, m]),
  );
  bloque(
    'Por origen',
    resumen.porOrigen.map((o) => [o.etiqueta, o]),
  );
  bloque(
    'Por ramo',
    resumen.porRamo.map((r) => [
      r.ramo != null ? `Ramo ${r.ramo}` : 'Sin ramo',
      r,
    ]),
  );
  bloque(
    'Por emisor (canal / productor)',
    resumen.porEmisor.map((e) => [
      e.productor
        ? `${nombreEmisor(e)} · prod. ${e.productor}`
        : nombreEmisor(e),
      e,
    ]),
  );
  res.commit();
  await wb.commit();
  return { filas, truncado };
}
