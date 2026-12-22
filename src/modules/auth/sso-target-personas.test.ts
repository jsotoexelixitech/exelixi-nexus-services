/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Datos como en Nexus QA (121, 30-nov-2026): el OCR genérico y la cadena Funerario comparten URL `/ocr/`.
const SUBMODULOS = [
  { id: 17, url: 'https://nexusqa.exelixitech.com/ocr/', nombre: 'OCR Documentos', modulo: { nombre: 'RCV' } },
  { id: 21, url: 'https://nexusqa.exelixitech.com/ocr/', nombre: 'OCR Funerario', modulo: { nombre: 'Funerario' } },
];
let asignados = new Set<number>([17, 21]);

vi.mock('../../config/prisma', () => ({
  default: {
    submodulo: {
      findMany: vi.fn(async ({ where }: any) => {
        const or: any[] = where?.OR ?? [];
        const matches = (s: any) =>
          or.some((f) => {
            const n = f.nombre?.contains?.toLowerCase();
            const u = f.url?.contains?.toLowerCase();
            return (n && s.nombre.toLowerCase().includes(n)) || (u && s.url.toLowerCase().includes(u));
          });
        return SUBMODULOS.filter(matches);
      }),
    },
    empresaSubmodulo: {
      findMany: vi.fn(async ({ where }: any) =>
        (where.submoduloId.in as number[]).filter((id) => asignados.has(id)).map((submoduloId) => ({ submoduloId })),
      ),
    },
  },
}));
vi.mock('../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() }, hash: vi.fn(), compare: vi.fn() }));
vi.mock('../../config/env', () => ({
  env: { TENANT_TOKEN_SECRET: 'secreto-de-prueba-con-mas-de-32-caracteres', JWT_SECRET: 'jwt-de-prueba-123', NODE_ENV: 'test' },
}));
vi.mock('./auth.service', () => ({ AuthService: class {} }));

import { findSubmoduloForSsoTarget } from './auth.controller';
import {
  appendProductToUrl,
  isPersonasSsoTarget,
  resolveSsoFlowProduct,
  withPersonasProductForTarget,
} from '../../utils/flow-product';

/** Mismo orden que el handler sso-delegate. */
async function resolver(target: string, metadata: Record<string, unknown>) {
  const flowMetadata = withPersonasProductForTarget(target, metadata);
  const sub = await findSubmoduloForSsoTarget(target, {
    empresaId: 7,
    product: resolveSsoFlowProduct(flowMetadata),
  });
  const product = resolveSsoFlowProduct(flowMetadata, { submoduloUrl: sub?.url, submoduloNombre: sub?.nombre });
  return { sub, product, url: appendProductToUrl(`${sub?.url}?nexus_token=t`, product) };
}

const META_VIAJERO = { cproducto: '26', cramo: 5, xform: 'viajero-local-nexus', xproducto: 'Viajero Local' };

describe('sso-delegate: productos de personas con target propio (30-nov-2026)', () => {
  beforeEach(() => {
    asignados = new Set([17, 21]);
  });

  it('«viajero-local» sin product abre la cadena de personas con product=funerario', async () => {
    const r = await resolver('viajero-local', META_VIAJERO);
    expect(r.sub?.id).toBe(21);
    expect(r.product).toBe('funerario');
    expect(r.url).toContain('product=funerario');
  });

  it('todos los targets de personas que manda SysIP van a la cadena de personas', async () => {
    for (const t of [
      'vida', '4en1', 'viajero-local', 'salud-individual', 'salud-familiar', 'accidentes-personales',
      'accidentes-individual', 'combinado-personas', 'combinado-familiar', 'funerario-familiar',
    ]) {
      expect(isPersonasSsoTarget(t)).toBe(true);
      const r = await resolver(t, {});
      expect(r.product).toBe('funerario');
      expect(r.sub?.id).toBe(21);
    }
  });

  it('un product válido que ya venga en la metadata se respeta', () => {
    const meta = { product: 'patrimoniales' };
    expect(withPersonasProductForTarget('vida', meta)).toBe(meta);
  });

  it('RCV y los demás targets no cambian', async () => {
    for (const t of ['ocr', 'rcv', 'endosos', 'cotizador-rc', 'patrimoniales']) {
      expect(isPersonasSsoTarget(t)).toBe(false);
      const meta = { cramo: 18 };
      expect(withPersonasProductForTarget(t, meta)).toBe(meta);
    }
    const r = await resolver('ocr', { cramo: 18 });
    expect(r.sub?.id).toBe(17);
    expect(r.product).toBe('rcv');
  });

  it('funerario con product explícito sigue igual', async () => {
    const r = await resolver('ocr', { product: 'funerario', cproducto: '57' });
    expect(r.sub?.id).toBe(21);
    expect(r.product).toBe('funerario');
  });
});
