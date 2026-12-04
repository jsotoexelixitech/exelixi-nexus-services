import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// H1: session/save/done/navigate eran públicos con un sid secuencial. Antes de importar la app: env se valida al cargar.
vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/test';
  process.env.JWT_SECRET = 'jwt-secret-de-prueba';
  process.env.API_KEY = 'api-key-de-prueba-con-mas-de-20-chars';
  process.env.ENCRYPTION_KEY = '12345678901234567890123456789012';
  process.env.TENANT_TOKEN_SECRET =
    'test-tenant-secret-con-al-menos-32-caracteres!!';
});

vi.mock('bcrypt', () => {
  const api = {
    hash: vi.fn(),
    compare: vi.fn(),
    hashSync: vi.fn(),
    compareSync: vi.fn(),
  };
  return { default: api, ...api };
});
vi.mock('../../config/prisma', () => ({ default: {} }));
vi.mock('./flow.service', () => ({
  startCheckoutLink: vi.fn(),
  startFlow: vi.fn(),
  startFlowFromToken: vi.fn(),
  getSession: vi.fn(),
  saveSession: vi.fn(),
  advanceSession: vi.fn(),
  navigateSession: vi.fn(),
  inferModuloGroupId: vi.fn(),
}));

import app from '../../app';
import * as flow from './flow.service';
import {
  flowSessionKey,
  flowSidQuery,
  redactFlowData,
} from '../../utils/flow-session-key';

const SID = '1234';
const DATA = { sid: SID, empresaId: 5, data: { tomador: { nombre: 'X' } } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(flow.getSession).mockResolvedValue(DATA as never);
  vi.mocked(flow.saveSession).mockResolvedValue({
    sid: SID,
    savedKeys: [],
  } as never);
  vi.mocked(flow.advanceSession).mockResolvedValue({
    finished: false,
    nextUrl: 'https://pagos.test/?nexus_token=T&sid=1234',
  } as never);
  vi.mocked(flow.navigateSession).mockResolvedValue({
    url: 'https://ocr.test/?nexus_token=T&sid=1234',
  } as never);
});
afterEach(() => {
  delete process.env.FLOW_SESSION_KEY_REQUIRED;
});

const RUTAS: Array<['get' | 'post', string]> = [
  ['get', `/api/flow/session/${SID}`],
  ['post', `/api/flow/save/${SID}`],
  ['post', `/api/flow/done/${SID}?from=1`],
  ['post', `/api/flow/navigate/${SID}?to=2`],
];

describe('flow: prueba de pertenencia a la sesión (x-flow-key)', () => {
  it('con FLOW_SESSION_KEY_REQUIRED=true, adivinar el sid no alcanza: 401 sin clave y 403 con clave de otra sesión', async () => {
    process.env.FLOW_SESSION_KEY_REQUIRED = 'true';
    for (const [m, ruta] of RUTAS) {
      const sin = await request(app)[m](ruta).send({});
      expect(sin.status, `${m} ${ruta}`).toBe(401);
      const otra = await request(app)
        [m](ruta)
        .set('x-flow-key', flowSessionKey('1235'))
        .send({});
      expect(otra.status, `${m} ${ruta}`).toBe(403);
    }
    expect(flow.getSession).not.toHaveBeenCalled();
    expect(flow.saveSession).not.toHaveBeenCalled();
    expect(flow.advanceSession).not.toHaveBeenCalled();
    expect(flow.navigateSession).not.toHaveBeenCalled();
  });

  it('con la clave de la sesión (cabecera o ?fk=) los módulos siguen rehidratando, guardando y avanzando', async () => {
    process.env.FLOW_SESSION_KEY_REQUIRED = 'true';
    const k = flowSessionKey(SID);
    for (const [m, ruta] of RUTAS) {
      const r = await request(app)[m](ruta).set('x-flow-key', k).send({});
      expect(r.status, `${m} ${ruta}`).toBe(200);
    }
    const porQuery = await request(app).get(
      `/api/flow/session/${SID}?fk=${encodeURIComponent(k)}`,
    );
    expect(porQuery.status).toBe(200);
    // Solo con la clave válida se pide la sesión con tokens.
    expect(vi.mocked(flow.getSession).mock.calls[0]).toEqual([SID, true]);
  });

  it('una clave inválida es 403 aunque la variable esté apagada; sin clave (compatibilidad) pasa pero sin tokens', async () => {
    const mala = await request(app)
      .get(`/api/flow/session/${SID}`)
      .set('x-flow-key', 'no-es-la-clave');
    expect(mala.status).toBe(403);
    const legado = await request(app).get(`/api/flow/session/${SID}`);
    expect(legado.status).toBe(200);
    expect(vi.mocked(flow.getSession).mock.calls[0]).toEqual([SID, false]);
  });

  it('la clave no es adivinable desde el sid y va en las URLs que arma Nexus; los tokens se quitan de data', () => {
    expect(flowSessionKey('1')).not.toBe(flowSessionKey('2'));
    expect(flowSessionKey(SID)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(flowSidQuery(SID)).toBe(`&sid=${SID}&fk=${flowSessionKey(SID)}`);
    const limpio = redactFlowData({
      nexus_token: 'eyJ...',
      accessUrl: 'https://x/?nexus_token=1',
      tomador: { nombre: 'X' },
    });
    expect(limpio).toEqual({ tomador: { nombre: 'X' } });
  });
});
