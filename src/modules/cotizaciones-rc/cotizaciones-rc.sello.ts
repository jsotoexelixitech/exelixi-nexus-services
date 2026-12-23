/**
 * Sello de identificación del PDF «Condicionado y anexos»: los condicionados son genéricos de La Mundial; al emitir
 * se estampa en cada página el número de póliza y el asegurado, y el archivo se renombra con ellos.
 * Funciones puras (sin I/O): el correo de la póliza las usa y, si el estampado falla, manda el PDF original.
 */
import {
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  StandardFonts,
  rgb,
} from 'pdf-lib';

/** Quita acentos y caracteres raros; espacios → _; largo máximo `max`. */
export function sanearParteNombre(
  v: unknown,
  max = 40,
  conGuion = false,
): string {
  const s = String(v ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(conGuion ? /[^A-Za-z0-9-]+/g : /[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max)
    .replace(/_+$/g, '');
  return s;
}

/** Condicionado_y_anexos_<póliza(s)>_<Nombre_Asegurado>.pdf (varias pólizas: unidas con guion). */
export function nombreAnexosPoliza(
  cnpolizas: string[],
  asegurado: string,
): string {
  const polizas = cnpolizas
    .map((p) => sanearParteNombre(p, 24, true))
    .filter(Boolean)
    .join('-');
  const partes = [
    'Condicionado_y_anexos',
    polizas,
    sanearParteNombre(asegurado, 40),
  ].filter(Boolean);
  return `${partes.join('_')}.pdf`;
}

/** «Póliza N.º 123 · Asegurado: Nombre» (varias: «Pólizas N.º 123 y 456 · …»). Solo caracteres WinAnsi. */
export function textoSello(cnpolizas: string[], asegurado: string): string {
  const polizas = cnpolizas.map((p) => String(p).trim()).filter(Boolean);
  const lista =
    polizas.length > 1
      ? `${polizas.slice(0, -1).join(', ')} y ${polizas[polizas.length - 1]}`
      : (polizas[0] ?? '');
  const nombre = String(asegurado ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const t = `${polizas.length > 1 ? 'Pólizas' : 'Póliza'} N.º ${lista} · Asegurado: ${nombre}`;
  // La fuente estándar solo cubre Latin-1: lo demás se sustituye para no romper el estampado.
  return t.replace(/[^ -~¡-ÿ]/gu, '?');
}

/**
 * Campos del «Anexo de Emisión» que el cotizador deja en blanco cuando todavía no hay póliza (pago en línea): número
 * de póliza, vigencia desde / hasta y fecha. El cotizador guarda sus posiciones en el diccionario Info del PDF
 * (clave ExelixiCamposAnexo, JSON); `cramo` dice de qué póliza es cada campo (RCP 27 + RCE 37 van en el mismo PDF).
 */
export const CAMPOS_ANEXO_CLAVE = 'ExelixiCamposAnexo';

export interface CampoAnexo {
  campo: 'poliza' | 'desde' | 'hasta' | 'fecha';
  cramo: number;
  pag: number;
  x: number;
  y: number;
  size: number;
  ancho: number;
  negrita?: boolean;
}

/** Póliza emitida que llena los campos del anexo. */
export interface PolizaAnexo {
  cramo?: number;
  cnpoliza: string;
  /** ISO de la emisión: la vigencia sale de ahí (igual que nest-api). */
  emitidaEn?: string;
  /** Meses de vigencia que fijó la cotización (menos de un año): hasta = desde + meses. Sin ellos, un año. */
  meses?: number;
}

const MESES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];
const dos = (n: number) => String(n).padStart(2, '0');

/**
 * Vigencia como la arma nest-api al emitir (riesgos-generales): desde = fecha UTC de la emisión, hasta = un año
 * después. Con `meses` (la vigencia que fijó la cotización), hasta = desde + meses, respetando el fin de mes igual que
 * nest-api (sumarMeses). `fecha` es la del «Caracas, …» del anexo.
 */
export function vigenciaDeEmision(
  emitidaEn: Date,
  meses?: number,
): {
  desde: string;
  hasta: string;
  fecha: string;
} {
  const y = emitidaEn.getUTCFullYear();
  const m = emitidaEn.getUTCMonth();
  const d = emitidaEn.getUTCDate();
  let hasta = `${dos(d)}/${dos(m + 1)}/${y + 1}`;
  if (meses && meses > 0) {
    const ultimoDia = new Date(Date.UTC(y, m + meses + 1, 0)).getUTCDate();
    const f = new Date(Date.UTC(y, m + meses, Math.min(d, ultimoDia)));
    hasta = `${dos(f.getUTCDate())}/${dos(f.getUTCMonth() + 1)}/${f.getUTCFullYear()}`;
  }
  return {
    desde: `${dos(d)}/${dos(m + 1)}/${y}`,
    hasta,
    fecha: `${d} de ${MESES[m]} de ${y}.`,
  };
}

const infoDict = (doc: PDFDocument): PDFDict | undefined => {
  const ref = doc.context.trailerInfo.Info;
  return ref ? doc.context.lookupMaybe(ref, PDFDict) : undefined;
};

/** Campos pendientes del anexo guardados en el PDF ([] si no trae o ya se llenaron). */
export function camposAnexo(doc: PDFDocument): CampoAnexo[] {
  const v = infoDict(doc)?.get(PDFName.of(CAMPOS_ANEXO_CLAVE));
  if (!(v instanceof PDFHexString)) return [];
  try {
    const j = JSON.parse(v.decodeText()) as { campos?: unknown };
    if (!Array.isArray(j.campos)) return [];
    return (j.campos as CampoAnexo[]).filter(
      (c) =>
        ['poliza', 'desde', 'hasta', 'fecha'].includes(c?.campo) &&
        [c.cramo, c.pag, c.x, c.y, c.size, c.ancho].every((n) =>
          Number.isFinite(n),
        ),
    );
  } catch {
    return [];
  }
}

const latin1 = (t: string) => t.replace(/[^ -~¡-ÿ]/gu, '?');

/**
 * Escribe número de póliza, vigencia y fecha en los campos del anexo. Cada campo va con la póliza de su ramo (o la
 * única, si es una sola sin ramo: cotizaciones anteriores). Los que no tienen póliza quedan pendientes en la marca; sin pendientes, la marca se borra.
 * Devuelve cuántos campos llenó.
 */
async function llenarCamposAnexo(
  doc: PDFDocument,
  polizas: PolizaAnexo[],
): Promise<number> {
  const campos = camposAnexo(doc);
  if (!campos.length) return 0;
  const paginas = doc.getPages();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const negrita = await doc.embedFont(StandardFonts.HelveticaBold);
  const pendientes: CampoAnexo[] = [];
  let llenos = 0;
  for (const c of campos) {
    const p =
      polizas.find((q) => q.cramo === c.cramo) ??
      (polizas.length === 1 && polizas[0].cramo == null
        ? polizas[0]
        : undefined);
    const pagina = paginas[c.pag];
    if (!p?.cnpoliza || !pagina) {
      pendientes.push(c);
      continue;
    }
    const f = p.emitidaEn ? new Date(p.emitidaEn) : new Date();
    const vig = vigenciaDeEmision(
      Number.isNaN(f.getTime()) ? new Date() : f,
      p.meses,
    );
    const valor = latin1(
      c.campo === 'poliza' ? String(p.cnpoliza).trim() : vig[c.campo],
    );
    const font = c.negrita ? negrita : regular;
    let size = c.size;
    const tope = c.ancho + 40;
    const ancho = font.widthOfTextAtSize(valor, size);
    if (ancho > tope) size = Math.max(6, (size * tope) / ancho);
    pagina.drawText(valor, {
      x: c.x,
      y: c.y,
      size,
      font,
      color: rgb(0.118, 0.161, 0.231),
    });
    llenos += 1;
  }
  const info = infoDict(doc);
  if (info) {
    if (pendientes.length)
      info.set(
        PDFName.of(CAMPOS_ANEXO_CLAVE),
        PDFHexString.fromText(JSON.stringify({ v: 1, campos: pendientes })),
      );
    else info.delete(PDFName.of(CAMPOS_ANEXO_CLAVE));
  }
  return llenos;
}

/**
 * Estampa el sello al pie de cada página (7 pt, gris oscuro, centrado, a 14 pt del borde) y pone el título del PDF.
 * Con `polizas`, además llena el Anexo de Emisión (número de póliza y vigencia) si el PDF lo trae en blanco.
 * Devuelve el PDF nuevo con las mismas páginas.
 */
export async function estamparSelloPoliza(
  pdf: Uint8Array,
  cnpolizas: string[],
  asegurado: string,
  polizas: PolizaAnexo[] = [],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
  await llenarCamposAnexo(doc, polizas);
  const fuente = await doc.embedFont(StandardFonts.Helvetica);
  const sello = textoSello(cnpolizas, asegurado);
  for (const pagina of doc.getPages()) {
    const { width } = pagina.getSize();
    let size = 7;
    const ancho = fuente.widthOfTextAtSize(sello, size);
    const util = width - 40;
    if (ancho > util) size = Math.max(5, (size * util) / ancho);
    const w = Math.min(fuente.widthOfTextAtSize(sello, size), util);
    pagina.drawText(sello, {
      x: Math.max(20, (width - w) / 2),
      y: 14,
      size,
      font: fuente,
      color: rgb(0.25, 0.25, 0.25),
      maxWidth: util,
    });
  }
  doc.setTitle(`Condicionado y anexos · ${sello}`);
  return doc.save();
}
