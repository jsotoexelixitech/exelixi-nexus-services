import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  estamparSelloPoliza,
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
});
