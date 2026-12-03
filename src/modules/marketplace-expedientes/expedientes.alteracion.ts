/**
 * Posible documento alterado o «mejorado» con IA (3-dic-2026).
 *
 * Hoy la validación IA solo compara datos con la póliza: un documento retocado (placa inventada
 * nítida, títulos con texto cambiado) podría quedar validado si los datos coinciden. Esta capa
 * agrega señales BARATAS, sin llamadas extra a la IA:
 *
 *  1. plantilla  : textos fijos del documento (título, encabezado institucional) que el OCR
 *                  transcribe en la MISMA llamada (`extraido.textosPlantilla`) comparados en código
 *                  contra una lista esperada por tipo, tolerando lecturas leves.
 *  2. ia         : `extraido.alteracion` ('sin_senales'|'sospecha'|'alta') y `motivosAlteracion`
 *                  que Gemini devuelve en esa misma respuesta (texto nítido sobre fondo borroso,
 *                  tipografías inconsistentes, foto pegada, foto de pantalla, texto sin sentido).
 *  3. duplicado  : el mismo archivo (archivoHash) en otro asegurado distinto. Sin IA.
 *  4. metadatos  : `extraido.metadatos` ({ software, c2pa }) si el OCR los trae; solo informativo,
 *                  salvo marca explícita de generación por IA. Sin metadatos no concluye nada.
 *
 * Resultado: bloque `diagnostico.alteracion` { nivel, motivos, fuentes } (JSON, sin migración).
 * Con nivel sospecha o alta el requisito NO queda validado: queda observado con el motivo interno
 * «Posible documento alterado: revisar». Nunca rechazo automático. El aviso al cliente es neutral
 * (pedir una foto original) y no menciona IA ni acusa.
 *
 * Apagado por defecto: EXPEDIENTES_ALTERACION_ENABLED=true. La revisión retroactiva (sin IA, solo
 * marca y evento; no cambia estados) exige además EXPEDIENTES_ALTERACION_RETRO_ENABLED=true.
 */
import type { Prisma } from '@prisma/client';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { expedientesEnabled } from './expedientes.env';

export const MOTIVO_ALTERACION = 'Posible documento alterado: revisar';
export const MENSAJE_ALTERACION_CLIENTE =
  'Para continuar, envíe una foto original del documento, nítida y completa.';
export const EVENTO_POSIBLE_ALTERACION = 'posible_alteracion';

export type NivelAlteracion = 'sin_senales' | 'sospecha' | 'alta';
export type FuenteAlteracion = 'plantilla' | 'ia' | 'duplicado' | 'metadatos';

export interface BloqueAlteracion {
  nivel: NivelAlteracion;
  motivos: string[];
  fuentes: FuenteAlteracion[];
  /** Metadatos de edición sin generación por IA: informativos, no cambian el nivel. */
  informativo?: string[];
  evaluadoEn: string;
}

function flag(name: string): boolean {
  return (
    String(process.env[name] ?? '')
      .trim()
      .toLowerCase() === 'true'
  );
}

export function alteracionActiva(): boolean {
  return expedientesEnabled() && flag('EXPEDIENTES_ALTERACION_ENABLED');
}

export function alteracionRetroActiva(): boolean {
  return alteracionActiva() && flag('EXPEDIENTES_ALTERACION_RETRO_ENABLED');
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

// ─── 1. Plantilla ───────────────────────────────────────────────────────────

/** Solo letras y números, sin acentos, en mayúsculas. */
function compacto(v: string): string {
  return v
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Menor distancia entre `esperado` y cualquier tramo de `texto` de largo parecido. */
function mejorDistancia(esperado: string, texto: string): number {
  const n = esperado.length;
  if (!texto.length) return n;
  if (texto.length <= n + 2) return levenshtein(esperado, texto);
  let mejor = n;
  for (let largo = n - 2; largo <= n + 2; largo++) {
    if (largo < 1) continue;
    for (let i = 0; i + largo <= texto.length; i++) {
      const d = levenshtein(esperado, texto.slice(i, i + largo));
      if (d < mejor) mejor = d;
      if (mejor === 0) return 0;
    }
  }
  return mejor;
}

interface TextoEsperado {
  /** Cómo se nombra en el motivo. */
  nombre: string;
  /** Alternativas válidas (basta una). */
  alternativas: string[];
}

/** Textos fijos de plantilla por requisito. Ajustar aquí si aparece otro formato legítimo. */
export const PLANTILLAS_ESPERADAS: Record<string, TextoEsperado[]> = {
  certificado: [
    {
      nombre: 'título del certificado',
      alternativas: [
        'CERTIFICADO DE CIRCULACIÓN',
        'CERTIFICADO DE REGISTRO DE VEHÍCULO',
      ],
    },
  ],
  licencia: [
    {
      nombre: 'título de la licencia',
      alternativas: ['LICENCIA PARA CONDUCIR'],
    },
    {
      nombre: 'encabezado institucional',
      alternativas: ['GOBIERNO BOLIVARIANO DE VENEZUELA'],
    },
  ],
  cedula: [
    {
      nombre: 'encabezado institucional',
      alternativas: [
        'REPÚBLICA BOLIVARIANA DE VENEZUELA',
        'CÉDULA DE IDENTIDAD',
        'REGISTRO DE INFORMACIÓN FISCAL',
        'SENIAT',
      ],
    },
  ],
};

/** Tolerancia: 10 % del largo (mínimo 1) por lecturas leves del OCR. */
function tolerancia(largo: number): number {
  return Math.max(1, Math.floor(largo * 0.1));
}
/** Hasta el 45 % del largo todavía «se parece»: está reemplazado, no ausente. */
function parecido(largo: number): number {
  return Math.ceil(largo * 0.45);
}

export interface ResultadoPlantilla {
  /** false = no había nada que comparar (sin transcripción o tipo sin plantilla). */
  evaluado: boolean;
  motivos: string[];
}

/**
 * Compara los textos transcritos con la lista esperada del tipo. Un texto esperado que no aparece
 * y del que no hay ni uno parecido se toma como recorte de la foto (no concluye); uno que aparece
 * parecido pero distinto («Registación») es reemplazo y se marca.
 */
export function compararPlantilla(
  tipo: string,
  textos: unknown,
): ResultadoPlantilla {
  const esperados = PLANTILLAS_ESPERADAS[tipo];
  const lista = Array.isArray(textos)
    ? textos.filter((t): t is string => typeof t === 'string').map(compacto)
    : [];
  const utiles = lista.filter((t) => t.length >= 4);
  if (!esperados || !utiles.length) return { evaluado: false, motivos: [] };
  const motivos: string[] = [];
  for (const e of esperados) {
    let coincide = false;
    let cercano = false;
    for (const alt of e.alternativas) {
      const c = compacto(alt);
      for (const t of utiles) {
        const d = mejorDistancia(c, t);
        if (d <= tolerancia(c.length)) coincide = true;
        else if (d <= parecido(c.length)) cercano = true;
      }
    }
    if (!coincide && cercano)
      motivos.push(
        `El ${e.nombre} no coincide con el texto esperado del documento.`,
      );
  }
  return { evaluado: true, motivos };
}

// ─── 4. Metadatos ───────────────────────────────────────────────────────────

const GENERADORES_IA =
  /(midjourney|dall[\s-]?e|stable\s*diffusion|firefly|imagen|gemini|openai|chatgpt|nano\s*banana|leonardo|ideogram|flux)/i;
const EDITORES =
  /(photoshop|lightroom|gimp|canva|snapseed|picsart|pixlr|affinity|paint\.net|facetune|remini)/i;

export function leerMetadatos(m: unknown): {
  ia: string | null;
  edicion: string | null;
} {
  const r = rec(m);
  const software =
    typeof r.software === 'string' ? r.software.trim().slice(0, 80) : '';
  const c2pa = r.c2pa;
  const c2paTexto =
    typeof c2pa === 'string'
      ? c2pa
      : c2pa && typeof c2pa === 'object'
        ? JSON.stringify(c2pa).slice(0, 300)
        : '';
  const ia =
    (software && GENERADORES_IA.test(software) ? software : null) ??
    (c2paTexto && GENERADORES_IA.test(c2paTexto) ? 'credenciales C2PA' : null);
  const edicion = !ia && software && EDITORES.test(software) ? software : null;
  return { ia, edicion };
}

// ─── Evaluación ─────────────────────────────────────────────────────────────

const ORDEN: Record<NivelAlteracion, number> = {
  sin_senales: 0,
  sospecha: 1,
  alta: 2,
};

function nivelIa(v: unknown): NivelAlteracion {
  return v === 'alta' ? 'alta' : v === 'sospecha' ? 'sospecha' : 'sin_senales';
}

export interface EntradaAlteracion {
  tipo: string;
  /** `ocr.extraido` (lo leído por el OCR en la misma llamada). */
  extraido?: unknown;
  /** El mismo archivo está en otro asegurado distinto. */
  duplicado?: boolean;
  ahora?: Date;
}

export function evaluarAlteracion(e: EntradaAlteracion): BloqueAlteracion {
  const ex = rec(e.extraido);
  const motivos: string[] = [];
  const fuentes: FuenteAlteracion[] = [];
  const informativo: string[] = [];
  let nivel: NivelAlteracion = 'sin_senales';
  const sube = (n: NivelAlteracion) => {
    if (ORDEN[n] > ORDEN[nivel]) nivel = n;
  };

  const pl = compararPlantilla(e.tipo, ex.textosPlantilla);
  if (pl.motivos.length) {
    fuentes.push('plantilla');
    motivos.push(...pl.motivos);
    sube(pl.motivos.length > 1 ? 'alta' : 'sospecha');
  }

  const nIa = nivelIa(ex.alteracion);
  if (nIa !== 'sin_senales') {
    fuentes.push('ia');
    const m = Array.isArray(ex.motivosAlteracion)
      ? ex.motivosAlteracion
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, 6)
      : [];
    motivos.push(...(m.length ? m : ['Señales visuales de retoque.']));
    sube(nIa);
  }

  if (e.duplicado) {
    fuentes.push('duplicado');
    motivos.push('El mismo archivo aparece en otro asegurado.');
    sube('sospecha');
  }

  const meta = leerMetadatos(ex.metadatos);
  if (meta.ia) {
    fuentes.push('metadatos');
    motivos.push(
      `Los metadatos del archivo indican generación por software (${meta.ia}).`,
    );
    sube('sospecha');
  } else if (meta.edicion) {
    informativo.push(`Editado con ${meta.edicion}.`);
  }

  return {
    nivel,
    motivos,
    fuentes,
    ...(informativo.length ? { informativo } : {}),
    evaluadoEn: (e.ahora ?? new Date()).toISOString(),
  };
}

export function requiereRevision(b: unknown): boolean {
  const n = rec(b).nivel;
  return n === 'sospecha' || n === 'alta';
}

/** Marca vigente en el diagnóstico de un requisito (solo si es del archivo actual). */
export function marcaAlteracion(r: {
  diagnostico?: unknown;
  analisisRef?: string | null;
  ref?: string | null;
}): BloqueAlteracion | null {
  if (!r.ref || r.analisisRef !== r.ref) return null;
  const b = rec(rec(r.diagnostico).alteracion);
  if (!requiereRevision(b)) return null;
  return b as unknown as BloqueAlteracion;
}

// ─── 3. Duplicados por hash ─────────────────────────────────────────────────

/**
 * ¿El mismo archivo (sha256) está en otro asegurado distinto? Un mismo asegurado puede repetir
 * su cédula o el RIF de su empresa en varias pólizas: eso no cuenta. Sin IA.
 */
export async function archivoDuplicado(
  hash: string | null | undefined,
  expedienteId: number,
  aseguradoKey: string | null | undefined,
): Promise<boolean> {
  if (!hash) return false;
  const otras = await prisma.mktExpedienteRequisito.findMany({
    where: {
      archivoHash: hash,
      expedienteId: { not: expedienteId },
      estado: { in: ['validado', 'observado', 'recibido'] },
    },
    select: { expedienteId: true },
    take: 20,
  });
  if (!otras.length) return false;
  const exps = await prisma.mktExpediente.findMany({
    where: { id: { in: [...new Set(otras.map((o) => o.expedienteId))] } },
    select: { id: true, aseguradoKey: true },
  });
  return exps.some(
    (x) =>
      !!x.aseguradoKey && !!aseguradoKey && x.aseguradoKey !== aseguradoKey,
  );
}

// ─── Revisión retroactiva (vista previa / aplicar), sin IA ──────────────────

const MUESTRA_MAX = 50;
export const MAX_LOTE_ALTERACION = 200;
export const TOPE_APLICAR_ALTERACION = 500;

export interface OpcionesRetroAlteracion {
  vistaPrevia: boolean;
  /** Tipos de documento (p. ej. ['certificado','licencia']); vacío = todos. */
  tipos?: string[];
  /** Últimos N días por fecha de recepción (1-365; por defecto 30). */
  dias?: number;
  /** Tope de documentos al aplicar (por defecto 200, máx. 500). */
  limite?: number;
  actor?: string;
}

export interface ResumenAlteracion {
  vistaPrevia: boolean;
  tipos: string[];
  dias: number;
  /** Documentos que entran en el filtro. */
  elegibles: number;
  revisados: number;
  /** Con señal de sospecha/alta que se marcarían (o se marcaron). */
  nuevasMarcas: number;
  yaMarcados: number;
  porNivel: { sospecha: number; alta: number };
  porFuente: Record<FuenteAlteracion, number>;
  /** Filas realmente actualizadas (solo al aplicar). */
  actualizados: number;
  /** Elegibles que quedaron fuera por el tope. */
  omitidosPorTope: number;
  muestra: { expedienteId: number; tipo: string; nivel: string }[];
}

let corriendo = false;

export function alteracionRetroCorriendo(): boolean {
  return corriendo;
}

export function estadoAlteracion() {
  return {
    habilitada: alteracionActiva(),
    retroactiva: alteracionRetroActiva(),
    motivoApagada: !expedientesEnabled()
      ? 'EXPEDIENTES_ENABLED apagado'
      : !flag('EXPEDIENTES_ALTERACION_ENABLED')
        ? 'EXPEDIENTES_ALTERACION_ENABLED apagado'
        : !flag('EXPEDIENTES_ALTERACION_RETRO_ENABLED')
          ? 'EXPEDIENTES_ALTERACION_RETRO_ENABLED apagado'
          : null,
    enCurso: corriendo,
  };
}

/**
 * Cuenta (o marca) los documentos con señales de alteración. NO llama a la IA: usa lo ya leído
 * (`ocrDatos`) y las huellas guardadas. Solo agrega la marca y un evento: no cambia el estado de
 * documentos ya validados u observados (lo decide una persona).
 */
export async function revisarAlteracionRetro(
  opts: OpcionesRetroAlteracion,
): Promise<ResumenAlteracion | { omitido: true; motivo: string }> {
  if (!alteracionRetroActiva())
    return {
      omitido: true,
      motivo: estadoAlteracion().motivoApagada ?? 'apagada',
    };
  if (corriendo) return { omitido: true, motivo: 'en_curso' };
  corriendo = true;
  const dias = Math.min(365, Math.max(1, Math.floor(opts.dias ?? 30)));
  const tipos = (opts.tipos ?? []).filter(
    (t) => typeof t === 'string' && t.length > 0 && t.length <= 40,
  );
  const limite = Math.min(
    TOPE_APLICAR_ALTERACION,
    Math.max(1, Math.floor(opts.limite ?? MAX_LOTE_ALTERACION)),
  );
  const actor = (opts.actor ?? 'revision_alteracion').slice(0, 128);
  const desde = new Date(Date.now() - dias * 86_400_000);
  const r: ResumenAlteracion = {
    vistaPrevia: opts.vistaPrevia,
    tipos,
    dias,
    elegibles: 0,
    revisados: 0,
    nuevasMarcas: 0,
    yaMarcados: 0,
    porNivel: { sospecha: 0, alta: 0 },
    porFuente: { plantilla: 0, ia: 0, duplicado: 0, metadatos: 0 },
    actualizados: 0,
    omitidosPorTope: 0,
    muestra: [],
  };
  try {
    const where: Prisma.MktExpedienteRequisitoWhereInput = {
      estado: { in: ['validado', 'observado'] },
      ref: { not: null },
      recibidoEn: { gte: desde },
      ...(tipos.length ? { tipo: { in: tipos } } : {}),
    };
    let ultimoId = 0;
    let procesados = 0;
    for (;;) {
      const filas = await prisma.mktExpedienteRequisito.findMany({
        where: { ...where, id: { gt: ultimoId } },
        orderBy: { id: 'asc' },
        take: MAX_LOTE_ALTERACION,
      });
      if (!filas.length) break;
      ultimoId = filas[filas.length - 1].id;
      r.elegibles += filas.length;
      for (const f of filas) {
        // Al aplicar, el tope cuenta documentos revisados; la vista previa cuenta todos.
        if (!opts.vistaPrevia && procesados >= limite) {
          r.omitidosPorTope++;
          continue;
        }
        procesados++;
        r.revisados++;
        const diag = rec(f.diagnostico);
        if (!Object.keys(diag).length || f.analisisRef !== f.ref) continue;
        if (marcaAlteracion(f)) {
          r.yaMarcados++;
          continue;
        }
        const exp = f.expedienteId
          ? await prisma.mktExpediente.findUnique({
              where: { id: f.expedienteId },
              select: { aseguradoKey: true },
            })
          : null;
        const duplicado = await archivoDuplicado(
          f.archivoHash,
          f.expedienteId,
          exp?.aseguradoKey,
        );
        const b = evaluarAlteracion({
          tipo: f.tipo,
          extraido: f.ocrDatos,
          duplicado,
        });
        if (!requiereRevision(b)) continue;
        r.nuevasMarcas++;
        if (b.nivel === 'alta') r.porNivel.alta++;
        else r.porNivel.sospecha++;
        for (const fu of b.fuentes) r.porFuente[fu]++;
        if (r.muestra.length < MUESTRA_MAX)
          r.muestra.push({
            expedienteId: f.expedienteId,
            tipo: f.tipo,
            nivel: b.nivel,
          });
        if (opts.vistaPrevia) continue;
        // Solo `diagnostico`, condicional al mismo archivo y estado; no toca el estado.
        const u = await prisma.mktExpedienteRequisito.updateMany({
          where: {
            id: f.id,
            estado: f.estado,
            ref: f.ref,
            analisisRef: f.analisisRef,
          },
          data: {
            diagnostico: {
              ...diag,
              alteracion: b,
            } as unknown as Prisma.InputJsonValue,
          },
        });
        if (u.count !== 1) continue;
        r.actualizados++;
        await prisma.mktExpedienteEvento.create({
          data: {
            expedienteId: f.expedienteId,
            tipo: EVENTO_POSIBLE_ALTERACION,
            actor,
            detalle: {
              tipo: f.tipo,
              estado: f.estado,
              nivel: b.nivel,
              fuentes: b.fuentes,
              retroactiva: true,
            } as Prisma.InputJsonValue,
          },
        });
      }
      if (filas.length < MAX_LOTE_ALTERACION) break;
      if (!opts.vistaPrevia && procesados >= limite) {
        // Cuenta cuántos más quedaron fuera sin revisarlos.
        r.omitidosPorTope += await prisma.mktExpedienteRequisito.count({
          where: { ...where, id: { gt: ultimoId } },
        });
        break;
      }
    }
  } catch (err) {
    logger.error(
      `[expedientes] alteración retroactiva: ${err instanceof Error ? err.message : 'error'}`,
    );
    throw err;
  } finally {
    corriendo = false;
  }
  return r;
}

/** Solo pruebas. */
export function _resetAlteracion(): void {
  corriendo = false;
}
