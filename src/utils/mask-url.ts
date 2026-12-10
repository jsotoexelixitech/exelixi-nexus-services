/**
 * Oculta credenciales en las URL que se escriben en los logs: el token del enlace en
 * /expedientes/publico/<token>[/upload] y el parámetro ?t= / ?token=.
 */
export function enmascararUrl(url: string): string {
  return String(url ?? '')
    .replace(
      /(\/expedientes\/publico\/)(?!acceso-poliza|sesion)[A-Za-z0-9._-]{20,}/g,
      '$1:token',
    )
    .replace(/([?&](?:t|token|sesion)=)[^&#\s]*/gi, '$1***');
}
