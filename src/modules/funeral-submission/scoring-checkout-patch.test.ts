import { describe, expect, it } from 'vitest';
import {
  buildScoringCheckoutPatch,
  productLabelFromSnapshot,
  esProductoNoPersonas,
  mismoTomador,
} from './scoring-checkout-patch';

const sesion = {
  _flowMeta: { moduloGroupId: 7 },
  category: 'particular',
  documents: [{ id: 1 }],
  funeralSubmissionId: 'x',
  funeralApprovedCheckout: true,
  vehicle: { placa: 'AB123CD' },
};
const opts = { submissionId: 's1', originSessionId: '900', cplan: '5' };

describe('buildScoringCheckoutPatch', () => {
  it('RCV anual: sin claves de funerario y conserva datos de la sesión', () => {
    const p = buildScoringCheckoutPatch(
      {
        product: 'rcv',
        quote: { mprima: 1000, mprimaext: 10, ptasa: 100 },
        rcv: { frecuencia: 'A' },
      },
      sesion,
      opts,
    );
    expect(p.product).toBe('rcv');
    expect(p.funeralSubmissionId).toBeUndefined();
    expect(p.funeralApprovedCheckout).toBeUndefined();
    expect(p._flowMeta).toBeUndefined();
    expect(p.category).toBe('particular');
    expect(p.documents).toEqual([{ id: 1 }]);
    expect((p.checkout as any).totalVes).toBe(1000);
    expect((p.metadataCanal as any).scoringSubmissionId).toBe('s1');
  });

  it('RCV mensual: 1ª cuota con primaCuotaInicial', () => {
    const p = buildScoringCheckoutPatch(
      {
        product: 'rcv',
        quote: { mprima: 12000, mprimaext: 120, ptasa: 100, primaCuotaInicial: 30 },
        rcv: { frecuencia: 'M' },
      },
      sesion,
      opts,
    );
    // 30 + (120-30)/12 = 37.5 USD -> 3750 Bs
    expect((p.checkout as any).totalUsd).toBe(37.5);
    expect((p.checkout as any).totalVes).toBe(3750);
    expect(p.fraccionado).toBe(true);
  });

  it('cotización RCV usa product rcv', () => {
    const p = buildScoringCheckoutPatch(
      { product: 'rcv-cotizacion', quote: { mprima: 500, mprimaext: 5, ptasa: 100 } },
      sesion,
      opts,
    );
    expect(p.product).toBe('rcv');
  });

  it('patrimoniales: sin vehicle, con patrimonialSubmissionId', () => {
    const p = buildScoringCheckoutPatch(
      {
        product: 'patrimoniales',
        quote: { mprima: 800, mprimaext: 8, ptasa: 100 },
        patrimoniales: { frecuencia: 'A' },
      },
      sesion,
      opts,
    );
    expect(p.product).toBe('patrimoniales');
    expect(p.vehicle).toBeUndefined();
    expect((p.checkoutPayload as any).patrimonialSubmissionId).toBe('s1');
    expect(p.funeralSubmissionId).toBeUndefined();
  });

  it('lanza si no hay prima', () => {
    expect(() =>
      buildScoringCheckoutPatch({ product: 'rcv', quote: {} }, sesion, opts),
    ).toThrow();
  });

  it('esProductoNoPersonas', () => {
    expect(esProductoNoPersonas({ product: 'rcv-cotizacion' })).toBe(true);
    expect(esProductoNoPersonas({ product: 'funerario' })).toBe(false);
    expect(esProductoNoPersonas({})).toBe(false);
  });
});

describe('mismoTomador', () => {
  it('coincide ignorando formato', () => {
    expect(mismoTomador({ identificacion: '123.456' }, { identificacion: '123456' })).toBe(true);
  });
  it('rechaza distinto o vacío', () => {
    expect(mismoTomador({ identificacion: '1' }, { identificacion: '2' })).toBe(false);
    expect(mismoTomador({ identificacion: '1' }, {})).toBe(false);
  });
});

describe('productLabelFromSnapshot', () => {
  it('quita (cotización) y respeta otras etiquetas', () => {
    expect(productLabelFromSnapshot({ productLabel: 'RCV (cotización)' })).toBe('RCV');
    expect(productLabelFromSnapshot({ productLabel: 'Seguro Funerario' })).toBe('Seguro Funerario');
  });
});
