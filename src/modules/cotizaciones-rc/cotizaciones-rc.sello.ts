/**
 * Sello de identificación del PDF «Condicionado y anexos»: los condicionados son genéricos de La Mundial; al emitir
 * se estampa en cada página el número de póliza y el asegurado, y el archivo se renombra con ellos.
 * Funciones puras (sin I/O): el correo de la póliza las usa y, si el estampado falla, manda el PDF original.
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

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
 * Estampa el sello al pie de cada página (7 pt, gris oscuro, centrado, a 14 pt del borde) y pone el título del PDF.
 * Devuelve el PDF nuevo con las mismas páginas.
 */
export async function estamparSelloPoliza(
  pdf: Uint8Array,
  cnpolizas: string[],
  asegurado: string,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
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
