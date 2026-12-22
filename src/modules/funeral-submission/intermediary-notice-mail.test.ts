import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../config/prisma', () => ({
  default: { funeralSubmission: { create: vi.fn(), update: vi.fn(), findFirst: vi.fn() } },
}));
vi.mock('../flow/flow.service', () => ({
  startCheckoutLink: vi.fn(),
  inferModuloGroupId: vi.fn(),
}));
vi.mock('./funeral-approval-mail', () => ({
  sendFuneralPaymentLinkEmail: vi.fn().mockResolvedValue({ sent: true }),
}));
vi.mock('./funeral-review-mail', () => ({
  sendFuneralReviewAlertEmail: vi.fn().mockResolvedValue({ sent: true }),
}));
vi.mock('./funeral-rejected-mail', () => ({
  sendFuneralRejectedEmail: vi.fn().mockResolvedValue({ sent: true }),
}));

import prisma from '../../config/prisma';
import { startCheckoutLink, inferModuloGroupId } from '../flow/flow.service';
import {
  pickIntermediaryIds,
  sendIntermediaryReviewNotice,
} from './intermediary-notice-mail';
import { FuneralSubmissionService } from './funeral-submission.service';

const fetchMock = vi.fn();

function nestOk(body: Record<string, unknown> = { sent: true, to: 'ana@asesor.com' }) {
  return { ok: true, status: 200, json: async () => ({ status: true, data: body }) };
}

const snapshot = {
  productLabel: 'Salud',
  tomador: { email: 'cliente@correo.com' },
  quote: { mprima: 1000, mprimaext: 10, ptasa: 100 },
  selectedPlan: { name: 'Plan test', cplan: '7' },
  intermediario: { cgestor: '12-ABC', cproductor: '555', cusuario: '7' },
};

function fila(estado = 'pending') {
  return {
    id: '1234abcd-0000-0000-0000-000000000000',
    empresaId: 1,
    sessionId: 's1',
    canal: 'default',
    estado,
    tomadorRif: null,
    tomadorNombre: 'Maria Perez',
    tomadorEmail: 'cliente@correo.com',
    cplan: 'P1',
    planName: 'Salud Plus',
    cramo: 7,
    scoreTotal: 40,
    scoreBreakdown: [],
    healthAnswers: {},
    snapshotJson: snapshot,
    rejectReason: null,
    reviewedBy: null,
    reviewedAt: null,
    paymentUrl: null,
    paymentSid: null,
    paymentExpiresAt: null,
    cnpoliza: null,
    cnrecibo: null,
    urlpoliza: null,
    emittedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

beforeEach(() => {
  process.env.NEST_API_KEY = 'k';
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  (prisma.funeralSubmission.update as unknown as Mock).mockImplementation(
    (async (a: { data: Record<string, unknown> }) => ({ ...fila(), ...a.data, snapshotJson: a.data.snapshotJson ?? snapshot })) as never,
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('pickIntermediaryIds', () => {
  it('prefiere snapshot.intermediario y cae a metadataCanal; solo códigos', () => {
    expect(pickIntermediaryIds(snapshot)).toEqual({
      cgestor: '12-ABC',
      ccanalalt: undefined,
      cproductor: '555',
      cusuario: '7',
    });
    expect(pickIntermediaryIds({ metadataCanal: { cgestor_in: 'G1', ccanalalt: 4 } })).toMatchObject({
      cgestor: 'G1',
      ccanalalt: '4',
    });
  });
});

describe('sendIntermediaryReviewNotice', () => {
  it('llama a nest-api con códigos del intermediario y sin correo del cliente', async () => {
    fetchMock.mockResolvedValue(nestOk());
    const r = await sendIntermediaryReviewNotice({
      estado: 'en_revision',
      snapshot,
      solicitud: '1234ABCD',
      tomadorNombre: 'Maria Perez',
      planName: 'Salud Plus',
    });
    expect(r).toEqual({ sent: true, to: 'ana@asesor.com' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/mail\/intermediary-review-notice$/);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ estado: 'en_revision', cgestor: '12-ABC', productLabel: 'Salud' });
    expect(JSON.stringify(body)).not.toContain('cliente@correo.com');
    expect(body.to).toBeUndefined();
  });

  it('sin datos del intermediario no llama a nest-api', async () => {
    const r = await sendIntermediaryReviewNotice({ estado: 'aprobada', snapshot: {} });
    expect(r).toMatchObject({ sent: false, skipped: 'sin_intermediario' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sin correo del intermediario (nest responde skipped) no es un error y no lanza', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { sent: false, skipped: 'sin_correo', error: 'Sin correo' } }),
    });
    const r = await sendIntermediaryReviewNotice({ estado: 'en_revision', snapshot });
    expect(r.sent).toBe(false);
    expect(r.skipped).toBe('sin_correo');
  });

  it('si nest-api cae devuelve el error sin lanzar', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    const r = await sendIntermediaryReviewNotice({ estado: 'en_revision', snapshot });
    expect(r).toMatchObject({ sent: false, error: 'timeout' });
  });
});

describe('disparadores en FuneralSubmissionService', () => {
  const avisos = () =>
    fetchMock.mock.calls
      .filter(([u]) => String(u).includes('intermediary-review-notice'))
      .map(([, init]) => JSON.parse(init.body));

  it('create → mesa técnica (notifyReviewers) avisa "en_revision"', async () => {
    fetchMock.mockResolvedValue(nestOk());
    (prisma.funeralSubmission.create as unknown as Mock).mockResolvedValue(fila() as never);
    await new FuneralSubmissionService().create({
      empresaId: 1,
      sessionId: 's1',
      cplan: 'P1',
      planName: 'Salud Plus',
      tomadorNombre: 'Maria Perez',
      scoreTotal: 40,
      scoreBreakdown: [],
      healthAnswers: {},
      snapshot,
      verdict: 'review',
      notifyReviewers: true,
      reviewerEmails: ['tecnico@lamundial.com'],
    });
    const a = avisos();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ estado: 'en_revision', solicitud: '1234ABCD', tomadorNombre: 'Maria Perez' });
  });

  it('un fallo del aviso no rompe la creación', async () => {
    fetchMock.mockRejectedValue(new Error('caído'));
    (prisma.funeralSubmission.create as unknown as Mock).mockResolvedValue(fila() as never);
    await expect(
      new FuneralSubmissionService().create({
        empresaId: 1,
        sessionId: 's1',
        cplan: 'P1',
        scoreTotal: 40,
        scoreBreakdown: [],
        healthAnswers: {},
        snapshot,
        notifyReviewers: true,
        reviewerEmails: [],
      }),
    ).resolves.toBeTruthy();
  });

  function prepararAprobacion() {
    (prisma.funeralSubmission.findFirst as unknown as Mock).mockResolvedValue(fila() as never);
    (inferModuloGroupId as unknown as Mock).mockResolvedValue(1 as never);
    (startCheckoutLink as unknown as Mock).mockResolvedValue({
      checkoutUrl: 'https://pago.test/x',
      sid: 'sid1',
    } as never);
  }

  it('aprobación por mesa técnica avisa "aprobada"', async () => {
    fetchMock.mockResolvedValue(nestOk());
    prepararAprobacion();
    await new FuneralSubmissionService().approve('1234abcd-0000-0000-0000-000000000000', {
      reviewedBy: 'tecnico@lamundial.com',
    });
    expect(avisos().map((x) => x.estado)).toEqual(['aprobada']);
  });

  it('aprobación automática por puntaje (verde) NO avisa', async () => {
    fetchMock.mockResolvedValue(nestOk());
    prepararAprobacion();
    await new FuneralSubmissionService().approve('1234abcd-0000-0000-0000-000000000000', {
      reviewedBy: 'auto-score',
    });
    expect(avisos()).toHaveLength(0);
  });

  it('rechazo avisa "no_aprobada"', async () => {
    fetchMock.mockResolvedValue(nestOk());
    (prisma.funeralSubmission.findFirst as unknown as Mock).mockResolvedValue(fila() as never);
    await new FuneralSubmissionService().reject('1234abcd-0000-0000-0000-000000000000', {
      reviewedBy: 'tecnico',
      reason: 'x',
    });
    expect(avisos().map((x) => x.estado)).toEqual(['no_aprobada']);
  });
});
