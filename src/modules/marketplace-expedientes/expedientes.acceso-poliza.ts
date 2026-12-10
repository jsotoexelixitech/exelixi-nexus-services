/**
 * Acceso del asegurado SIN código al correo: cédula/RIF + número de póliza (o placa en RCV).
 * Alternativa a expedientes.acceso.ts (cédula + código), que se mantiene. Flag
 * EXPEDIENTES_ACCESO_POLIZA (apagado por defecto). Si la cédula/RIF es la del asegurado o la
 * del tomador del expediente y coincide la póliza (o la placa del vehículo guardada en
 * snapshot.vehiculo.placa), se crea un enlace de 60 minutos (proposito `carga_documental_poliza`,
 * lo que permite distinguirlo del acceso con código) limitado a ESA póliza. Cualquier desacierto
 * responde el mismo error genérico. Sin datos personales en logs ni en la respuesta.
 */
import type { MktExpediente } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { AppError } from '../../utils/app-error';
import {
  areasEnAlcance,
  esPendiente,
  estadoSinFila,
  requisitoLabel,
  requisitosAplicables,
} from './expedientes.domain';
import { expedientesService as svc } from './expedientes.service';
import {
  claveAsegurado,
  conPendientes,
  ENLACE_CEDULA_MINUTOS,
  MENSAJE_SIN_PENDIENTES,
  verificarIdentidadSchema,
  documentoSchema,
} from './expedientes.acceso';

export const PROPOSITO_POLIZA = 'carga_documental_poliza';
export const ACTOR_SIN_CODIGO = 'asegurado_sin_codigo';
export const MENSAJE_DATOS_NO_COINCIDEN =
  'Los datos no coinciden con una póliza con documentos pendientes. Verifique e intente de nuevo.';

const alfanumerico = (v: unknown) =>
  String(v ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

export const accesoPolizaSchema = verificarIdentidadSchema
  .omit({ documento: true })
  .extend({
    numeroDoc: documentoSchema,
    // Se conserva el formato escrito (con guiones): sirve para buscar la póliza tal cual está guardada.
    poliza: z.preprocess(
      (v) =>
        String(v ?? '')
          .trim()
          .toUpperCase() || undefined,
      z.string().min(3).max(40).optional(),
    ),
    placa: z.preprocess(
      (v) => alfanumerico(v) || undefined,
      z.string().min(4).max(12).optional(),
    ),
  })
  .refine((b) => b.poliza || b.placa, {
    message: 'Indique el número de póliza o la placa.',
  });

/** Póliza o placa sin separadores, en mayúsculas y sin ceros a la izquierda. */
export function normalizarPoliza(v: unknown): string {
  return alfanumerico(v).replace(/^0+/, '');
}

function normalizarDoc(v: unknown): string {
  return String(v ?? '')
    .replace(/\D/g, '')
    .replace(/^0+/, '');
}

/** «18-1-0000123956» → «18-1-0…956»: lo justo para que el asegurado reconozca la suya. */
export function maskPolizaAcceso(v: string): string {
  const s = String(v ?? '').trim();
  if (s.length <= 8) return `…${s.slice(-3)}`;
  return `${s.slice(0, 6)}…${s.slice(-3)}`;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** ¿La cédula/RIF es la del asegurado o la del tomador de este expediente? */
function docCoincide(e: MktExpediente, tipoDoc: string, numero: string) {
  const n = normalizarDoc(numero);
  if (!n) return false;
  const tipoE = String(e.aseguradoTipoDoc ?? '').toUpperCase();
  if (
    normalizarDoc(e.aseguradoDocumento) === n &&
    (!tipoE || tipoE === tipoDoc)
  ) {
    return true;
  }
  if (
    e.aseguradoKey &&
    [claveAsegurado(tipoDoc, numero), `${tipoDoc}${n}`].includes(e.aseguradoKey)
  ) {
    return true;
  }
  const tom = rec(rec(e.snapshot).tomador);
  const ident = String(tom.identificacion ?? tom.documento ?? '');
  const tipoT = (/^[A-Z]/i.exec(ident.trim())?.[0] ?? '').toUpperCase();
  return normalizarDoc(ident) === n && (!tipoT || tipoT === tipoDoc);
}

export interface AccesoPolizaResultado {
  token: string;
  expiraEn: Date;
  polizas: string[];
  pendientes: string[];
}

export async function accesoPorPoliza(
  b: z.infer<typeof accesoPolizaSchema>,
): Promise<AccesoPolizaResultado> {
  const noCoincide = () => new AppError(MENSAJE_DATOS_NO_COINCIDEN, 422);
  const key = claveAsegurado(b.tipoDoc, b.numeroDoc);
  if (!key) throw noCoincide();

  // Con y sin ceros a la izquierda en el número de documento.
  const llaves = [
    ...new Set([key, `${b.tipoDoc}${normalizarDoc(b.numeroDoc)}`]),
  ];
  const candidatos = new Map<number, MktExpediente>();
  for (const e of await prisma.mktExpediente.findMany({
    where: { aseguradoKey: { in: llaves } },
  })) {
    candidatos.set(e.id, e);
  }
  if (b.poliza) {
    // El tomador puede no ser el asegurado: se busca también por el número de póliza.
    for (const e of await prisma.mktExpediente.findMany({
      where: {
        cnpoliza: { in: [...new Set([b.poliza, alfanumerico(b.poliza)])] },
      },
    })) {
      candidatos.set(e.id, e);
    }
  }

  const placa = b.placa ? normalizarPoliza(b.placa) : '';
  const poliza = b.poliza ? normalizarPoliza(b.poliza) : '';
  const coinciden = [...candidatos.values()].filter((e) => {
    if (!docCoincide(e, b.tipoDoc, b.numeroDoc)) return false;
    if (poliza && normalizarPoliza(e.cnpoliza) === poliza) return true;
    if (placa && e.producto === 'rcv') {
      const p = normalizarPoliza(rec(rec(e.snapshot).vehiculo).placa);
      return !!p && p === placa;
    }
    return false;
  });
  if (!coinciden.length) {
    logger.info('[expedientes] acceso por póliza: sin coincidencia');
    throw noCoincide();
  }

  const config = await svc.getConfig();
  const areas: string[] = areasEnAlcance(config.alcance);
  const exps = await conPendientes(
    coinciden.filter(
      (e) => e.estadoDocumental === 'incompleto' && areas.includes(e.area),
    ),
    config,
  );
  if (!exps.length) {
    logger.info('[expedientes] acceso por póliza: sin documentos pendientes');
    throw new AppError(MENSAJE_SIN_PENDIENTES, 409);
  }

  // Un enlace pertenece a un solo asegurado: los de la misma clave que el primero.
  const dueno = exps[0].aseguradoKey;
  const lote = exps.filter((e) => e.aseguradoKey === dueno);
  const reqs = await prisma.mktExpedienteRequisito.findMany({
    where: { expedienteId: { in: lote.map((e) => e.id) } },
  });
  const pendientes = new Set<string>();
  for (const e of lote) {
    for (const t of requisitosAplicables(e.producto, config)) {
      const estado =
        reqs.find((r) => r.expedienteId === e.id && r.tipo === t)?.estado ??
        'faltante'; // rama QA: sin estadoSinFila (igual que expedientes.acceso.ts)
      if (esPendiente(estado)) pendientes.add(requisitoLabel(t));
    }
  }

  const link = await svc.crearEnlace(
    dueno,
    lote.map((e) => e.id),
    { minutos: ENLACE_CEDULA_MINUTOS, proposito: PROPOSITO_POLIZA },
  );
  for (const e of lote) {
    await svc.evento(e.id, 'acceso_poliza_validado', ACTOR_SIN_CODIGO, {
      origen: 'sin_codigo',
      via: placa && !poliza ? 'placa' : 'poliza',
      vigenciaMinutos: ENLACE_CEDULA_MINUTOS,
    });
  }
  logger.info('[expedientes] acceso por póliza: validado');
  return {
    token: link.token,
    expiraEn: link.expiraEn,
    polizas: lote.map((e) => maskPolizaAcceso(e.cnpoliza)),
    pendientes: [...pendientes],
  };
}
