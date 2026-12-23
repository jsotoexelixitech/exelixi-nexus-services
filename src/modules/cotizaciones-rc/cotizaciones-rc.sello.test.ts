import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import {
  CAMPOS_ANEXO_CLAVE,
  camposAnexo,
  estamparSelloPoliza,
  vigenciaDeEmision,
  nombreAnexosPoliza,
  sanearParteNombre,
  textoSello,
} from './cotizaciones-rc.sello';

describe('sello de anexos de póliza', () => {
  it('sanea el nombre: sin acentos ni raros, espacios a guion bajo', () => {
    expect(sanearParteNombre('Inversiones Ñandú, C.A. / "Oriente"')).toBe(
      'Inversiones_Nandu_C_A_Oriente',
    );
    expect(sanearParteNombre('a'.repeat(100)).length).toBe(40);
    expect(sanearParteNombre(null)).toBe('');
  });

  it('arma el nombre del archivo', () => {
    expect(nombreAnexosPoliza(['RCG-001234'], 'José Pérez C.A.')).toBe(
      'Condicionado_y_anexos_RCG-001234_Jose_Perez_C_A.pdf',
    );
    expect(nombreAnexosPoliza(['10', '11'], 'Ana')).toBe(
      'Condicionado_y_anexos_10-11_Ana.pdf',
    );
  });

  it('arma el texto del sello', () => {
    expect(textoSello(['123'], 'José Pérez')).toBe(
      'Póliza N.º 123 · Asegurado: José Pérez',
    );
    expect(textoSello(['1', '2'], 'X')).toBe(
      'Pólizas N.º 1 y 2 · Asegurado: X',
    );
    expect(textoSello(['1'], 'A \u{1F600} B')).toContain('A ? B');
  });

  it('estampa en todas las páginas y conserva el número', async () => {
    const d = await PDFDocument.create();
    d.addPage([595, 842]);
    d.addPage([612, 792]);
    const origen = await d.save();
    const sal = await estamparSelloPoliza(origen, ['123'], 'José Pérez');
    const r = await PDFDocument.load(sal);
    expect(r.getPageCount()).toBe(2);
    expect(r.getTitle()).toContain('Póliza N.º 123');
    expect(Buffer.from(sal).length).toBeGreaterThan(origen.length);
  });

  it('un PDF inválido lanza (el llamador envía el original)', async () => {
    await expect(
      estamparSelloPoliza(new Uint8Array([1, 2, 3]), ['1'], 'X'),
    ).rejects.toThrow();
  });

  describe('Anexo de Emisión (campos que deja el cotizador)', () => {
    /** PDF como lo arma el cotizador: dos anexos (RCP 27 y RCE 37) con póliza, desde, hasta y fecha en blanco. */
    const conCampos = async () => {
      const d = await PDFDocument.create();
      d.addPage([612, 792]);
      d.addPage([612, 792]);
      d.setKeywords(['anexo-emision']);
      const campos = [27, 37].flatMap((cramo, pag) =>
        (['poliza', 'desde', 'hasta', 'fecha'] as const).map((campo, k) => ({
          campo,
          cramo,
          pag,
          x: 150,
          y: 600 - k * 40,
          size: 9.5,
          ancho: 60,
          negrita: campo !== 'fecha',
        })),
      );
      const info = d.context.lookup(d.context.trailerInfo.Info);
      (info as unknown as { set: (k: PDFName, v: PDFHexString) => void }).set(
        PDFName.of(CAMPOS_ANEXO_CLAVE),
        PDFHexString.fromText(JSON.stringify({ v: 1, campos })),
      );
      return d.save();
    };

    it('vigencia igual a nest-api: fecha UTC y un año después', () => {
      expect(vigenciaDeEmision(new Date('2026-12-11T15:00:00Z'))).toEqual({
        desde: '11/12/2026',
        hasta: '11/12/2027',
        fecha: '11 de diciembre de 2026.',
      });
    });

    it('con la vigencia de la cotización (meses) el «hasta» es desde + meses, con el fin de mes de nest-api', () => {
      expect(vigenciaDeEmision(new Date('2026-12-11T15:00:00Z'), 3)).toEqual({
        desde: '11/12/2026',
        hasta: '11/03/2027',
        fecha: '11 de diciembre de 2026.',
      });
      expect(vigenciaDeEmision(new Date('2026-12-11T15:00:00Z'), 1).hasta).toBe(
        '11/01/2027',
      );
      // 31-ago + 6 meses = 28-feb (no 3-mar), igual que sumarMeses de nest-api.
      expect(vigenciaDeEmision(new Date('2026-08-31T15:00:00Z'), 6).hasta).toBe(
        '28/02/2027',
      );
    });

    it('llena cada póliza por ramo y borra la marca', async () => {
      const origen = await conCampos();
      expect(camposAnexo(await PDFDocument.load(origen))).toHaveLength(8);
      const sal = await estamparSelloPoliza(origen, ['P-1', 'E-1'], 'Ana', [
        { cramo: 37, cnpoliza: 'E-1', emitidaEn: '2026-12-11T14:00:00Z' },
        { cramo: 27, cnpoliza: 'P-1', emitidaEn: '2026-12-11T14:00:00Z' },
      ]);
      const r = await PDFDocument.load(sal);
      expect(camposAnexo(r)).toEqual([]);
      expect(r.getPageCount()).toBe(2);
    });

    it('sin la póliza de un ramo, sus campos quedan pendientes', async () => {
      const sal = await estamparSelloPoliza(await conCampos(), ['P-1'], 'Ana', [
        { cramo: 27, cnpoliza: 'P-1' },
      ]);
      const pendientes = camposAnexo(await PDFDocument.load(sal));
      expect(pendientes).toHaveLength(4);
      expect(pendientes.every((c) => c.cramo === 37)).toBe(true);
    });

    it('sin pólizas (llamada anterior) no toca la marca', async () => {
      const sal = await estamparSelloPoliza(await conCampos(), ['1'], 'X');
      expect(camposAnexo(await PDFDocument.load(sal))).toHaveLength(8);
    });
  });
});
