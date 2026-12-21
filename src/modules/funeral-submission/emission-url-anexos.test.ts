import { describe, expect, it } from 'vitest';
import { MAX_URL_ANEXOS, urlAnexosDeBody } from './emission-url-anexos';

describe('urlAnexosDeBody', () => {
  const anexo = {
    codigo: 'CAPRE',
    titulo: 'Anexo Vida CAPRE',
    url: 'https://emision.example/anexos/capre.pdf',
  };

  it('sin arreglo no agrega el campo', () => {
    expect(urlAnexosDeBody(undefined)).toBeUndefined();
    expect(urlAnexosDeBody('https://x')).toBeUndefined();
    expect(urlAnexosDeBody([])).toBeUndefined();
  });

  it('conserva solo {codigo, titulo, url} con strings', () => {
    expect(
      urlAnexosDeBody([
        { ...anexo, extra: 'fuera' },
        { codigo: 1, titulo: 'x', url: 'https://a' },
        null,
        'texto',
      ]),
    ).toEqual([anexo]);
  });

  it('descarta urls que no sean http(s)', () => {
    expect(
      urlAnexosDeBody([
        { ...anexo, url: 'javascript:alert(1)' },
        { ...anexo, url: 'http://qa.example/a.pdf' },
      ]),
    ).toEqual([{ ...anexo, url: 'http://qa.example/a.pdf' }]);
  });

  it('máximo 10 anexos', () => {
    const lista = Array.from({ length: 15 }, () => anexo);
    expect(urlAnexosDeBody(lista)).toHaveLength(MAX_URL_ANEXOS);
  });
});
