/**
 * Anexos de plan que Emisión manda al registrar la póliza (iTop R-095690, anexo Vida CAPRE).
 * Se guardan en snapshot.emission.url_anexos para que el enlace no se pierda tras la pantalla de éxito.
 */
export type UrlAnexo = { codigo: string; titulo: string; url: string };

export const MAX_URL_ANEXOS = 10;

function esUrlWeb(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Solo objetos {codigo, titulo, url} con strings y url http(s); máximo 10. Sin anexos válidos → undefined. */
export function urlAnexosDeBody(valor: unknown): UrlAnexo[] | undefined {
  if (!Array.isArray(valor)) return undefined;
  const anexos: UrlAnexo[] = [];
  for (const item of valor) {
    if (anexos.length >= MAX_URL_ANEXOS) break;
    if (!item || typeof item !== 'object') continue;
    const { codigo, titulo, url } = item as Record<string, unknown>;
    if (
      typeof codigo !== 'string' ||
      typeof titulo !== 'string' ||
      typeof url !== 'string'
    )
      continue;
    const urlLimpia = url.trim();
    if (!esUrlWeb(urlLimpia)) continue;
    anexos.push({ codigo: codigo.trim(), titulo: titulo.trim(), url: urlLimpia });
  }
  return anexos.length ? anexos : undefined;
}
