/**
 * Patch de checkout para solicitudes de la mesa técnica que NO son de personas:
 * RCV, cotización RCV y patrimoniales (scoring opt-in, POST /api/scoring/submissions).
 *
 * Parte de los datos de la sesión original del flujo (para que Pagos pueda emitir)
 * y encima pone lo que aprobó la mesa (snapshot). NUNCA marca la sesión como funerario
 * (sin funeralSubmissionId ni funeralApprovedCheckout: Pagos forzaría producto funerario).
 */

export const PRODUCTOS_NO_PERSONAS = new Set([
  'rcv',
  'rcv-cotizacion',
  'patrimoniales',
]);

export function esProductoNoPersonas(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const p = String((snapshot as Record<string, unknown>).product ?? '')
    .trim()
    .toLowerCase();
  return PRODUCTOS_NO_PERSONAS.has(p);
}

/** Cuotas por frecuencia (paridad Pagos lib/frecuencia.ts). */
const CUOTAS: Record<string, number> = { A: 1, S: 2, T: 4, C: 3, M: 12 };

/** Claves de la sesión original que no deben viajar al link de cobro. */
const CLAVES_EXCLUIDAS = [
  '_flowMeta',
  'nexus_token',
  'policy',
  'paymentVerified',
  'paymentCapture',
  'checkout',
  'checkoutRules',
  'checkoutPayload',
  'checkoutPayer',
  'funeralSubmission',
  'funeralSubmissionId',
  'funeralApprovedCheckout',
  'funeralPaymentExpiresAt',
  'quoteState',
  'access_token',
  'accessUrl',
  'accessToken',
];

function idTomador(v: unknown): string {
  const t = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  return String(t.identificacion ?? '')
    .replace(/[^0-9a-z]/gi, '')
    .toUpperCase();
}

/**
 * La sesión original solo se reutiliza si es del mismo tomador que aprobó la mesa.
 * Si alguna no trae identificación no hay con qué contrastar: no coincide.
 */
export function mismoTomador(
  snapshotTomador: unknown,
  sesionTomador: unknown,
): boolean {
  const a = idTomador(snapshotTomador);
  const b = idTomador(sesionTomador);
  return !!a && !!b && a === b;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function frecuenciaDe(v: unknown): string {
  return String(v ?? 'A').trim().toUpperCase().charAt(0) || 'A';
}

export function buildScoringCheckoutPatch(
  snapshot: Record<string, unknown>,
  sessionData: Record<string, unknown>,
  opts: {
    submissionId: string;
    originSessionId?: string;
    cplan: string;
    planName?: string;
    paymentExpiresAt?: Date;
  },
): Record<string, unknown> {
  const producto = String(snapshot.product ?? '').trim().toLowerCase();
  const esPatrimonial = producto === 'patrimoniales';
  const flowProduct = esPatrimonial ? 'patrimoniales' : 'rcv';

  const base: Record<string, unknown> = { ...sessionData };
  for (const k of CLAVES_EXCLUIDAS) delete base[k];
  for (const k of Object.keys(base)) {
    if (k.startsWith('deferredPayment')) delete base[k];
  }

  // Lo que aprobó la mesa manda sobre la sesión.
  for (const k of [
    'tomador',
    'asegurado',
    'sameInsured',
    'selectedPlan',
    'quote',
    'vehicle',
    'rcv',
    'patrimoniales',
  ]) {
    if (snapshot[k] !== undefined && snapshot[k] !== null) base[k] = snapshot[k];
  }
  if (esPatrimonial) delete base.vehicle;

  const quote = obj(base.quote);
  const mprimaext = Number(quote.mprimaext ?? 0) || 0;
  const ptasa = Number(quote.ptasa ?? 1) || 1;
  const mprima = Number(quote.mprima ?? 0) || (mprimaext > 0 ? round2(mprimaext * ptasa) : 0);

  const planLabel =
    opts.planName ||
    String(obj(base.selectedPlan).name ?? '').trim() ||
    `Plan ${opts.cplan}`;

  const frecSrc = esPatrimonial
    ? obj(base.patrimoniales).frecuencia ?? quote.ifrecuencia
    : obj(base.rcv).frecuencia ?? quote.ifrecuencia;
  const ifrecuencia = frecuenciaDe(frecSrc);

  let totalVes = mprima;
  let totalUsd: number | undefined = mprimaext > 0 ? mprimaext : undefined;
  let fraccionado = false;
  let subtitle = esPatrimonial
    ? 'Seguro patrimonial · pago en línea'
    : 'Seguro RCV · pago en línea';

  if (!esPatrimonial) {
    // RCV: Pagos cobra el monto del checkout tal cual, así que va la 1ª cuota ya calculada.
    const cuotas = CUOTAS[ifrecuencia] ?? 1;
    if (cuotas > 1 && mprimaext > 0) {
      const inicial = Math.max(0, Number(quote.primaCuotaInicial ?? 0) || 0);
      if (inicial < mprimaext) {
        const primera = round2(inicial + (mprimaext - inicial) / cuotas);
        totalUsd = primera;
        totalVes = round2(primera * ptasa);
        fraccionado = true;
        subtitle = `Seguro RCV · 1ª de ${cuotas} cuotas`;
      }
    }
  }

  if (!Number.isFinite(totalVes) || totalVes <= 0) {
    throw new Error(
      'La cotización del snapshot no tiene prima válida para el checkout.',
    );
  }

  const prevCanal = obj(snapshot.metadataCanal ?? base.metadataCanal);
  const ids = {
    scoringSubmissionId: opts.submissionId,
    ...(opts.originSessionId ? { originSessionId: opts.originSessionId } : {}),
    ...(esPatrimonial ? { patrimonialSubmissionId: opts.submissionId } : {}),
  };

  return {
    ...base,
    product: flowProduct,
    quoteState: 'ready',
    metadataCanal: { ...prevCanal, ...ids },
    ...ids,
    fraccionado,
    checkoutPayload: {
      ifrecuencia,
      fraccionado,
      requireFirstPayment: fraccionado,
      ...ids,
    },
    checkoutRules: {
      requirePayment: true,
      lockFields: true,
      hideNavigation: true,
      onSuccess: { mode: 'emit' },
      fraccionado,
    },
    checkout: {
      title: planLabel,
      subtitle,
      totalVes,
      totalUsd,
      exchangeRate: ptasa,
    },
    ...(opts.paymentExpiresAt
      ? { scoringPaymentExpiresAt: opts.paymentExpiresAt.toISOString() }
      : {}),
  };
}

/** Producto que eligió el SSO (lo guarda emisión en el snapshot). */
export function productLabelFromSnapshot(snapshot: unknown): string | undefined {
  const label = (snapshot && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>) : {}).productLabel;
  if (typeof label !== 'string' || !label.trim()) return undefined;
  // «RCV (cotización)» → «RCV» para asuntos y textos de correo.
  return label.replace(/\s*\(cotizaci[oó]n\)\s*$/i, '').trim() || undefined;
}

