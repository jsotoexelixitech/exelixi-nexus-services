/**
 * Acceso del asegurado SIN código al correo: cédula/RIF + número de póliza (o placa en RCV).
 * Alternativa a expedientes.acceso.ts (cédula + código), que se mantiene. Flag
 * EXPEDIENTES_ACCESO_POLIZA (apagado por defecto). Si la cédula/RIF es la del asegurado o la del
 * tomador del expediente y coincide la póliza (o la placa guardada en snapshot.vehiculo.placa),
 * se abre una SESIÓN: una fila de mkt_expediente_enlace (proposito `carga_documental_poliza`)
 * limitada a los expedientes de ESA póliza, con token aleatorio guardado solo como hash. La
 * sesión vence a los EXPEDIENTES_SESION_INACTIVIDAD_MIN sin actividad (se renueva con cada uso)
 * y a los EXPEDIENTES_SESION_TOPE_MIN en todo caso; se puede revocar. Cualquier desacierto
 * (incluido «sin pendientes») responde el mismo error genérico. Sin datos personales en logs,
 * respuestas ni eventos (solo hash HMAC).
 */
import type { MktExpediente, Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { AppError } from '../../utils/app-error';
import { areasEnAlcance } from './expedientes.domain';
import { expedientesService as svc } from './expedientes.service';
import {
  claveAsegurado,
  conPendientes,
  verificarIdentidadSchema,
  documentoSchema,
} from './expedientes.acceso';
import {
  expedientesEsProduccion,
  otpSecretConfigurado,
  sesionInactividadMin,
  sesionTopeMin,
} from './expedientes.env';
import { generarToken } from './expedientes.files';
import { ErrorAcceso } from './expedientes.sesion';
import {
  hashAuditoria,
  MENSAJE_GENERICO_ACCESO,
} from './expedientes.seguridad';

export const PROPOSITO_POLIZA = 'carga_documental_poliza';
export const ACTOR_SIN_CODIGO = 'asegurado_sin_codigo';
export const MENSAJE_DATOS_NO_COINCIDEN = MENSAJE_GENERICO_ACCESO;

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
  // Póliza o placa, nunca las dos ni ninguna.
  .refine((b) => !!b.poliza !== !!b.placa, {
    message: 'Indique el número de póliza o la placa.',
  });

/** Póliza o placa sin separadores, en mayúsculas y sin ceros a la izquierda. */
export function normalizarPoliza(v: unknown): string {
  return alfanumerico(v).replace(/^0+/, '');
}

export function normalizarDoc(v: unknown): string {
  return String(v ?? '')
    .replace(/\D/g, '')
    .replace(/^0+/, '');
}

/**
 * Claves de los límites a partir del cuerpo YA validado (no del crudo): un campo `poliza` vacío,
 * un `documento` de más o ceros a la izquierda no pueden cambiar la clave. null = cuerpo inválido.
 */
export function clavesLimiteAcceso(
  body: unknown,
): { doc: string; objetivo: string } | null {
  const r = accesoPolizaSchema.safeParse(body ?? {});
  if (!r.success) return null;
  const d = r.data;
  return {
    doc: `${d.tipoDoc}${normalizarDoc(d.numeroDoc)}`,
    objetivo: normalizarPoliza(d.poliza ?? d.placa),
  };
}

/** «18-1-0000123956» → «•••• 3956»: lo justo para que el asegurado reconozca la suya. */
export function maskPolizaSesion(v: unknown): string {
  const t = alfanumerico(v);
  return t ? `•••• ${t.slice(-4)}` : '••••';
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
  /** Credencial opaca: viaja solo en la cabecera X-Expediente-Sesion. */
  sesion: string;
  expiraEn: Date;
  inactividadMin: number;
}

function mismoConjunto(a: unknown, b: number[]): boolean {
  const x = (Array.isArray(a) ? a : []).map(Number).sort((m, n) => m - n);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

export async function accesoPorPoliza(
  b: z.infer<typeof accesoPolizaSchema>,
  ctx: { ip?: string } = {},
): Promise<AccesoPolizaResultado> {
  // Sin secreto propio los hash de auditoría no se pueden correlacionar entre reinicios.
  if (expedientesEsProduccion() && !otpSecretConfigurado()) {
    logger.error(
      '[expedientes] acceso por póliza: falta EXPEDIENTES_OTP_SECRET',
    );
    throw new AppError('Servicio no disponible por ahora.', 503);
  }
  const poliza = b.poliza ? normalizarPoliza(b.poliza) : '';
  const placa = b.placa ? normalizarPoliza(b.placa) : '';
  const huella = {
    ipHash: hashAuditoria(`ip|${ctx.ip ?? ''}`),
    docHash: hashAuditoria(`doc|${b.tipoDoc}|${normalizarDoc(b.numeroDoc)}`),
    objetivoHash: hashAuditoria(`obj|${poliza || placa}`),
    via: placa && !poliza ? 'placa' : 'poliza',
  };
  const noCoincide = async (motivo: 'sin_coincidencia' | 'sin_pendientes') => {
    // Evento técnico sin expediente: solo hash. El motivo real queda aquí, nunca en la respuesta.
    await svc
      .evento(null, 'acceso_poliza_fallido', ACTOR_SIN_CODIGO, {
        ...huella,
        motivo,
      })
      .catch(() => undefined);
    logger.info(`[expedientes] acceso por póliza: ${motivo}`);
    return new ErrorAcceso(MENSAJE_GENERICO_ACCESO, 422, 'datos_no_coinciden');
  };

  const key = claveAsegurado(b.tipoDoc, b.numeroDoc);
  if (!key) throw await noCoincide('sin_coincidencia');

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

  const coinciden = [...candidatos.values()].filter((e) => {
    if (!docCoincide(e, b.tipoDoc, b.numeroDoc)) return false;
    if (poliza && normalizarPoliza(e.cnpoliza) === poliza) return true;
    if (placa && e.producto === 'rcv') {
      const p = normalizarPoliza(rec(rec(e.snapshot).vehiculo).placa);
      return !!p && p === placa;
    }
    return false;
  });
  if (!coinciden.length) throw await noCoincide('sin_coincidencia');

  const config = await svc.getConfig();
  const areas: string[] = areasEnAlcance(config.alcance);
  const exps = await conPendientes(
    coinciden.filter(
      (e) => e.estadoDocumental === 'incompleto' && areas.includes(e.area),
    ),
    config,
  );
  // Sin pendientes responde IGUAL que «no coincide»: de lo contrario confirmaría que la póliza existe.
  if (!exps.length) throw await noCoincide('sin_pendientes');

  // La sesión es de UNA póliza: los expedientes que coincidieron, del mismo asegurado.
  const dueno = exps[0].aseguradoKey;
  const lote = exps.filter((e) => e.aseguradoKey === dueno);
  const ids = lote.map((e) => e.id).sort((m, n) => m - n);

  const { token, hash } = generarToken();
  const ahora = new Date();
  const expiraEn = new Date(ahora.getTime() + sesionTopeMin() * 60_000);
  const enlace = await prisma.$transaction(async (tx) => {
    // Una sola sesión viva por póliza: la anterior se revoca.
    const previas = await tx.mktExpedienteEnlace.findMany({
      where: {
        proposito: PROPOSITO_POLIZA,
        aseguradoKey: dueno,
        revocadoEn: null,
        usadoEn: null,
      },
    });
    const mismas = previas.filter((p) => mismoConjunto(p.expedienteIds, ids));
    if (mismas.length) {
      await tx.mktExpedienteEnlace.updateMany({
        where: { id: { in: mismas.map((p) => p.id) } },
        data: { revocadoEn: ahora },
      });
    }
    return tx.mktExpedienteEnlace.create({
      data: {
        tokenHash: hash,
        proposito: PROPOSITO_POLIZA,
        aseguradoKey: dueno,
        expedienteIds: ids as unknown as Prisma.InputJsonValue,
        expiraEn,
        ultimoAccesoEn: ahora,
      },
    });
  });
  for (const e of lote) {
    await svc.evento(e.id, 'acceso_poliza_validado', ACTOR_SIN_CODIGO, {
      ...huella,
      origen: 'sin_codigo',
      enlaceId: enlace.id,
      inactividadMin: sesionInactividadMin(),
      topeMin: sesionTopeMin(),
    });
  }
  logger.info('[expedientes] acceso por póliza: sesión abierta');
  return { sesion: token, expiraEn, inactividadMin: sesionInactividadMin() };
}
