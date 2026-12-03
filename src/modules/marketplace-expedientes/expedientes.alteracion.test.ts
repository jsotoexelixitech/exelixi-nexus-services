/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Posible documento alterado (3-dic-2026): plantilla, señales de la IA, hash duplicado, metadatos
 * y revisión retroactiva (sin IA; solo marca y evento).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/prisma', async () => {
  const { createFakePrisma } = await import('./test-utils/fake-prisma');
  return { default: createFakePrisma() };
});
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import prisma from '../../config/prisma';
import {
  alteracionActiva,
  alteracionRetroActiva,
  archivoDuplicado,
  compararPlantilla,
  evaluarAlteracion,
  leerMetadatos,
  marcaAlteracion,
  MENSAJE_ALTERACION_CLIENTE,
  MOTIVO_ALTERACION,
  revisarAlteracionRetro,
} from './expedientes.alteracion';
import { estadoPorDiagnostico, motivoParaAsegurado } from './expedientes.ia';

const db = prisma as any;

beforeEach(() => {
  db.$reset();
  process.env.EXPEDIENTES_ENABLED = 'true';
  process.env.EXPEDIENTES_ALTERACION_ENABLED = 'true';
  process.env.EXPEDIENTES_ALTERACION_RETRO_ENABLED = 'true';
});
afterEach(() => {
  delete process.env.EXPEDIENTES_ALTERACION_ENABLED;
  delete process.env.EXPEDIENTES_ALTERACION_RETRO_ENABLED;
});

describe('plantilla: textos fijos por tipo', () => {
  it('«Certificado de Registación» (retocado con IA) → sospecha', () => {
    const b = evaluarAlteracion({
      tipo: 'certificado',
      extraido: { textosPlantilla: ['Certificado de Registación'] },
    });
    expect(b.nivel).toBe('sospecha');
    expect(b.fuentes).toEqual(['plantilla']);
    expect(b.motivos[0]).toMatch(/título del certificado/);
  });

  it('licencia con «Gopiemo Bolivariano de Venezueta» → sospecha', () => {
    const b = evaluarAlteracion({
      tipo: 'licencia',
      extraido: {
        textosPlantilla: [
          'Gopiemo Bolivariano de Venezueta',
          'LICENCIA PARA CONDUCIR',
        ],
      },
    });
    expect(b.nivel).toBe('sospecha');
    expect(b.motivos.join(' ')).toMatch(/encabezado institucional/);
  });

  it('dos textos reemplazados → alta', () => {
    const b = evaluarAlteracion({
      tipo: 'licencia',
      extraido: {
        textosPlantilla: [
          'Licensia pora conducif',
          'Gopiemo Bolivariano de Venezueta',
        ],
      },
    });
    expect(b.nivel).toBe('alta');
  });

  it('plantilla correcta con lectura leve imperfecta (acentos, 1-2 caracteres) → sin señales', () => {
    for (const textos of [
      ['CERTIFICADO DE CIRCULACIÓN'],
      ['Certificado de Circulacion'],
      ['CERTIFlCADO DE CIRCULAC1ON'],
      ['  certificado   de circulación  '],
    ]) {
      expect(
        evaluarAlteracion({
          tipo: 'certificado',
          extraido: { textosPlantilla: textos },
        }).nivel,
      ).toBe('sin_senales');
    }
    const lic = evaluarAlteracion({
      tipo: 'licencia',
      extraido: {
        textosPlantilla: [
          'L1CENCIA PARA CONDUCIR',
          'GOBIERNO BOLIVARIANO DE VENEZUELA',
        ],
      },
    });
    expect(lic.nivel).toBe('sin_senales');
  });

  it('sin transcripción, o encabezado recortado de la foto: no concluye', () => {
    expect(compararPlantilla('certificado', undefined).evaluado).toBe(false);
    expect(compararPlantilla('certificado', []).evaluado).toBe(false);
    const r = compararPlantilla('licencia', ['LICENCIA PARA CONDUCIR', 'XQ']);
    expect(r.motivos).toEqual([]);
  });
});

describe('señales de la IA, metadatos y duplicado', () => {
  it('Gemini devuelve alta → alta con sus motivos', () => {
    const b = evaluarAlteracion({
      tipo: 'certificado',
      extraido: {
        alteracion: 'alta',
        motivosAlteracion: [
          'Texto nítido sobre fondo borroso',
          'Placa nítida y pegada',
        ],
      },
    });
    expect(b).toMatchObject({ nivel: 'alta', fuentes: ['ia'] });
    expect(b.motivos).toContain('Texto nítido sobre fondo borroso');
  });

  it('Gemini sin señales y sin otros indicios → sin señales', () => {
    expect(
      evaluarAlteracion({
        tipo: 'cedula',
        extraido: { alteracion: 'sin_senales' },
      }).nivel,
    ).toBe('sin_senales');
  });

  it('metadatos: generador de IA → sospecha; editor común → solo informativo; sin metadatos → nada', () => {
    expect(leerMetadatos({ software: 'Midjourney v6' }).ia).toBe(
      'Midjourney v6',
    );
    const ia = evaluarAlteracion({
      tipo: 'cedula',
      extraido: { metadatos: { software: 'DALL-E' } },
    });
    expect(ia).toMatchObject({ nivel: 'sospecha', fuentes: ['metadatos'] });
    const ed = evaluarAlteracion({
      tipo: 'cedula',
      extraido: { metadatos: { software: 'Adobe Photoshop 25' } },
    });
    expect(ed.nivel).toBe('sin_senales');
    expect(ed.informativo?.[0]).toMatch(/Photoshop/);
    expect(evaluarAlteracion({ tipo: 'cedula', extraido: {} }).nivel).toBe(
      'sin_senales',
    );
  });

  it('hash duplicado en dos pólizas de asegurados distintos → marca; mismo asegurado → no', async () => {
    for (const [id, key] of [
      [1, 'V-1'],
      [2, 'V-2'],
      [3, 'V-1'],
    ] as const)
      await db.mktExpediente.create({
        data: {
          id,
          empresaId: 7,
          cnpoliza: `P-${id}`,
          producto: 'rcv',
          aseguradoKey: key,
          emitidaEn: new Date(),
        },
      });
    await db.mktExpedienteRequisito.create({
      data: {
        expedienteId: 1,
        tipo: 'cedula',
        estado: 'validado',
        archivoHash: 'hh',
      },
    });
    expect(await archivoDuplicado('hh', 2, 'V-2')).toBe(true);
    expect(await archivoDuplicado('hh', 3, 'V-1')).toBe(false);
    expect(await archivoDuplicado(null, 2, 'V-2')).toBe(false);
    const b = evaluarAlteracion({
      tipo: 'cedula',
      extraido: {},
      duplicado: true,
    });
    expect(b).toMatchObject({ nivel: 'sospecha', fuentes: ['duplicado'] });
  });
});

describe('efecto sobre el estado', () => {
  const base = { version: 1, campos: [] } as any;

  it('coincide con alteración sospecha o alta → observado «Posible documento alterado: revisar», nunca validado', () => {
    for (const nivel of ['sospecha', 'alta']) {
      const d = {
        ...base,
        resultado: 'coincide',
        alteracion: { nivel, motivos: [], fuentes: ['ia'] },
      };
      expect(estadoPorDiagnostico(d)).toEqual({
        estado: 'observado',
        motivo: MOTIVO_ALTERACION,
      });
    }
  });

  it('sin bloque o sin señales → validado como siempre', () => {
    expect(
      estadoPorDiagnostico({ ...base, resultado: 'coincide' }).estado,
    ).toBe('validado');
    expect(
      estadoPorDiagnostico({
        ...base,
        resultado: 'coincide',
        alteracion: { nivel: 'sin_senales', motivos: [], fuentes: [] },
      }).estado,
    ).toBe('validado');
  });

  it('aviso al cliente neutral: pide foto original, sin IA, alteración ni «vendedor»', () => {
    const t = motivoParaAsegurado({
      ...base,
      resultado: 'coincide',
      alteracion: { nivel: 'alta', motivos: ['x'], fuentes: ['ia'] },
    });
    expect(t).toBe(MENSAJE_ALTERACION_CLIENTE);
    expect(t).toMatch(/foto original/);
    expect(t).not.toMatch(/\bIA\b|alter|falso|fraude|vendedor/i);
  });
});

describe('banderas', () => {
  it('apagadas por defecto', () => {
    delete process.env.EXPEDIENTES_ALTERACION_ENABLED;
    delete process.env.EXPEDIENTES_ALTERACION_RETRO_ENABLED;
    expect(alteracionActiva()).toBe(false);
    expect(alteracionRetroActiva()).toBe(false);
  });

  it('la retroactiva exige además la principal', () => {
    delete process.env.EXPEDIENTES_ALTERACION_ENABLED;
    expect(alteracionRetroActiva()).toBe(false);
  });
});

describe('revisión retroactiva (sin IA)', () => {
  async function doc(
    id: number,
    tipo: string,
    ocrDatos: unknown,
    extra: any = {},
  ) {
    await db.mktExpediente.create({
      data: {
        id,
        empresaId: 7,
        cnpoliza: `P-${id}`,
        producto: 'rcv',
        aseguradoKey: `V-${id}`,
        emitidaEn: new Date(),
      },
    });
    return db.mktExpedienteRequisito.create({
      data: {
        expedienteId: id,
        tipo,
        estado: 'validado',
        decision: 'ia',
        ref: `r/${id}`,
        analisisRef: `r/${id}`,
        archivoHash: `h${id}`,
        recibidoEn: new Date(),
        ocrDatos,
        diagnostico: { resultado: 'coincide' },
        ...extra,
      },
    });
  }
  const fila = (id: number) =>
    db.mktExpedienteRequisito._rows().find((r: any) => r.expedienteId === id);

  it('apagada: no hace nada', async () => {
    delete process.env.EXPEDIENTES_ALTERACION_RETRO_ENABLED;
    const r = await revisarAlteracionRetro({ vistaPrevia: true });
    expect('omitido' in r).toBe(true);
  });

  it('vista previa cuenta sin escribir; aplicar marca y deja evento sin cambiar el estado', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await doc(1, 'certificado', {
      textosPlantilla: ['Certificado de Registación'],
    });
    await doc(2, 'certificado', {
      textosPlantilla: ['Certificado de Circulación'],
    });
    await doc(3, 'licencia', {
      alteracion: 'alta',
      motivosAlteracion: ['Foto pegada'],
    });
    await doc(
      4,
      'cedula',
      {},
      {
        recibidoEn: new Date(Date.now() - 90 * 86_400_000),
      },
    );

    const vp: any = await revisarAlteracionRetro({
      vistaPrevia: true,
      tipos: ['certificado', 'licencia'],
      dias: 30,
    });
    expect(vp).toMatchObject({
      vistaPrevia: true,
      elegibles: 3,
      nuevasMarcas: 2,
      actualizados: 0,
    });
    expect(vp.porNivel).toEqual({ sospecha: 1, alta: 1 });
    expect(fila(1).diagnostico.alteracion).toBeUndefined();
    expect(db.mktExpedienteEvento._rows()).toHaveLength(0);

    const ap: any = await revisarAlteracionRetro({
      vistaPrevia: false,
      tipos: ['certificado', 'licencia'],
      dias: 30,
    });
    expect(ap.actualizados).toBe(2);
    expect(fila(1).estado).toBe('validado');
    expect(fila(3).estado).toBe('validado');
    expect(marcaAlteracion(fila(1))?.nivel).toBe('sospecha');
    expect(fila(2).diagnostico.alteracion).toBeUndefined();
    expect(db.mktExpedienteEvento._rows().map((e: any) => e.tipo)).toEqual([
      'posible_alteracion',
      'posible_alteracion',
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();

    const otra: any = await revisarAlteracionRetro({
      vistaPrevia: false,
      tipos: ['certificado', 'licencia'],
    });
    expect(otra).toMatchObject({
      nuevasMarcas: 0,
      yaMarcados: 2,
      actualizados: 0,
    });
    vi.unstubAllGlobals();
  });

  it('el tope limita el lote al aplicar', async () => {
    for (let i = 1; i <= 3; i++)
      await doc(i, 'certificado', {
        textosPlantilla: ['Certificado de Registación'],
      });
    const r: any = await revisarAlteracionRetro({
      vistaPrevia: false,
      limite: 2,
    });
    expect(r.actualizados).toBe(2);
    expect(r.omitidosPorTope).toBe(1);
  });
});
