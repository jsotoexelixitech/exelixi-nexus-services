import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firmarArchivos, refParaFirma } from './files-firmados';

beforeEach(() => {
  process.env.OCR_INTERNAL_URL = 'http://ocr.local/';
  process.env.EXPEDIENTE_INTERNAL_KEY = 'k';
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OCR_INTERNAL_URL;
  delete process.env.EXPEDIENTE_INTERNAL_KEY;
});

describe('refParaFirma', () => {
  it('normaliza prefijos, origen y query', () => {
    expect(refParaFirma('/ocr/files/La%20Mundial/1/a.pdf?x=1')).toBe(
      'La Mundial/1/a.pdf',
    );
    expect(refParaFirma('https://h.com/files/a/b.pdf')).toBe('a/b.pdf');
    expect(refParaFirma('a/b.pdf')).toBe('a/b.pdf');
    expect(refParaFirma('')).toBeNull();
    expect(refParaFirma(null)).toBeNull();
  });
});

describe('firmarArchivos', () => {
  it('pide firmas con la clave y mapea por ref original', async () => {
    const f = vi.fn(async (_u: string, init: RequestInit) => {
      const { refs } = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          ok: true,
          items: refs.map((r: string) =>
            r === 'x/malo.pdf'
              ? { ref: r, url: null, error: 'NO_ENCONTRADO' }
              : { ref: r, url: `/ocr/files/${r}?exp=1&sig=ab` },
          ),
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', f);
    const m = await firmarArchivos([
      '/files/a/1.pdf',
      'x/malo.pdf',
      null,
      '/files/a/1.pdf',
    ]);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('http://ocr.local/api/internal/expedientes/firmar');
    expect((init.headers as Record<string, string>)['x-expediente-key']).toBe(
      'k',
    );
    expect(m.get('/files/a/1.pdf')).toBe('/ocr/files/a/1.pdf?exp=1&sig=ab');
    expect(m.get('x/malo.pdf')).toBeNull();
  });

  it('si el OCR falla o no está configurado devuelve null sin lanzar', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('x'))));
    expect((await firmarArchivos(['a/1.pdf'])).get('a/1.pdf')).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    expect((await firmarArchivos(['a/1.pdf'])).get('a/1.pdf')).toBeNull();
    delete process.env.OCR_INTERNAL_URL;
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect((await firmarArchivos(['a/1.pdf'])).get('a/1.pdf')).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});
