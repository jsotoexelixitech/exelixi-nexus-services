/**
 * Cotizaciones del cotizador RC: guardar, buscar, mandar a pagar y emitir como pagada.
 *
 * Pago → emisión (todo del lado servidor):
 *   1. crearCheckout: sesión de Pagos (startCheckoutLink) con notifyUrl a este servicio y un token por intento.
 *   2. El cliente paga en el módulo de Pagos; pagos-api avisa a notifyUrl (POST /pago-callback/:codigo?t=…).
 *   3. confirmarPago: valida token, monto y que la referencia sea un pago verificado en pagos.registros_pago;
 *      reclama la cotización (pendiente_pago → pagada) y dispara la emisión.
 *   4. emitirPagada: nest-api emite (modo cotizador) y cobra el recibo (collection/activate) → emitida.
 *      RCP + RCE son dos pólizas con un solo pago: se emite y se cobra una por ramo; la que ya salió no se reemite.
 * El navegador del cliente nunca emite: solo consulta el estado.
 *
 * Emitir como pendiente (solo el canal, vista admin): emitirPendiente emite la opción sin pago con el mismo código
 * de emisión y no cobra; el recibo queda pendiente de cobro en Sis2000. La marca crc_pago.canal cierra el pago en línea.
 */
import { randomBytes } from 'crypto';
import logger from '../../utils/logger';
import { AppError } from '../../utils/app-error';
import { startCheckoutLink } from '../flow/flow.service';
import * as repo from './cotizaciones-rc.repo';
import {
  estamparSelloPoliza,
  nombreAnexosPoliza,
} from './cotizaciones-rc.sello';
import * as nest from './cotizaciones-rc.nest';
import {
  COBRO_CANAL,
  MAX_ADJUNTOS_BYTES,
  MAX_INTENTOS,
  NOMBRE_RAMO,
  OPCIONES,
  actorDeEmision,
  adjuntosQueCaben,
  alternativaDe,
  anexosDeCheckout,
  representanteDeBody,
  representanteParaEmitir,
  tomadorEsJuridico,
  armarCobro,
  armarCorreoAprobada,
  bodyDeEmision,
  cobroDeOpcion,
  decidirRevision,
  desajusteDeCuota,
  textoCuota,
  type CobroDeOpcion,
  esMonedaBs,
  umbralesRevision,
  armarCorreoPoliza,
  armarCorreoRevision,
  actorRevisionDe,
  correosRevision,
  MENSAJE_EN_REVISION,
  revisionDe,
  verificarOpcionPagable,
  pendienteMesaTecnica,
  type RevisionCotizacion,
  armarPolizaGuardada,
  canalDe,
  correoPolizaEnviado,
  correoValido,
  emisionesDeOpcion,
  mesesDeEmision,
  mesesDePoliza,
  textoMeses,
  esObj,
  esReferenciaDuplicada,
  evaluarRegistros,
  firmaValida,
  intentoPorToken,
  MIN_SECRETO,
  montoCoincide,
  intentosDe,
  monedaDeCobro,
  nombrePdfPoliza,
  normalizarCodigo,
  pagoDeNotificacion,
  polizaParcial,
  polizasDe,
  reciboCobrado,
  redondear,
  repartirPago,
  sha256,
  validarCotizacionNueva,
  vencida,
  type FilaCotizacion,
  type IntentoPago,
  type ModoVerificacion,
  type MotivoVerificacion,
  type Opcion,
  type PagoConfirmado,
  type PolizaCotizacion,
  nombreAseguradoDe,
  VENTANA_FIRMA_RUTA_MS,
  rutaFirmada,
  textoFirmaRuta,
} from './cotizaciones-rc.domain';

type Obj = Record<string, unknown>;

/**
 * COTIZACIONES_RC_VERIFICAR_PAGO: enforce (por defecto; producción) | warn (solo aviso, QA sin pagos.registros_pago) |
 * off. Cualquier otro valor, vacío o mal escrito, es enforce: nunca se emite sin pago por un error de configuración.
 */
export function modoVerificacion(): ModoVerificacion {
  const raw = String(process.env.COTIZACIONES_RC_VERIFICAR_PAGO ?? 'enforce')
    .toLowerCase()
    .trim();
  return raw === 'warn' || raw === 'off' ? raw : 'enforce';
}

/**
 * Secreto compartido con el proxy del cotizador (COTIZACIONES_RC_SECRET, mínimo 32 caracteres). Sin él nexus-api no
 * acepta cotizaciones nuevas (falla cerrado).
 */
function secretoCotizador(): string {
  const s = String(process.env.COTIZACIONES_RC_SECRET ?? '').trim();
  if (s.length < MIN_SECRETO) {
    throw new AppError(
      `Cotizaciones sin configurar en nexus-api: COTIZACIONES_RC_SECRET (mínimo ${MIN_SECRETO} caracteres).`,
      503,
    );
  }
  return s;
}

/**
 * Solo el servidor del cotizador guarda cotizaciones: cabecera de origen que pone su proxy y firma HMAC del cuerpo
 * crudo con el secreto compartido (ver firmaValida). La prima del JSON queda congelada desde aquí.
 */
export function verificarFirmaCotizador(
  origen: unknown,
  cuerpoCrudo: Buffer | undefined,
  firma: unknown,
): 'admin' | 'cliente' {
  const secreto = secretoCotizador();
  if (origen !== 'admin' && origen !== 'cliente') {
    throw new AppError(
      'Solo el servidor del cotizador guarda cotizaciones (falta x-cotizador-origen).',
      403,
    );
  }
  if (!firmaValida(secreto, cuerpoCrudo, firma)) {
    logger.warn(
      `[cotizaciones-rc] cotización rechazada: firma del cotizador ${firma ? 'inválida' : 'ausente'} (origen=${origen})`,
    );
    throw new AppError('Firma del cotizador inválida.', 403);
  }
  return origen;
}

/**
 * Rutas solo del canal: marca de origen admin + firma HMAC de origen, método, ruta y timestamp (ventana corta) con
 * el secreto compartido. La API key global sola no basta: el secreto solo lo tiene el servidor del cotizador.
 */
export function verificarFirmaRutaCanal(
  origen: unknown,
  metodo: string,
  url: string,
  ts: unknown,
  firma: unknown,
  ahora = Date.now(),
): void {
  const secreto = secretoCotizador();
  const t = String(ts ?? '').trim();
  const enVentana =
    /^\d{10,16}$/.test(t) &&
    Math.abs(ahora - Number(t)) <= VENTANA_FIRMA_RUTA_MS;
  if (
    origen !== 'admin' ||
    !enVentana ||
    !firmaValida(secreto, textoFirmaRuta('admin', metodo, url, t), firma)
  ) {
    logger.warn(
      `[cotizaciones-rc] ruta del canal rechazada: ${metodo} ${rutaFirmada(url)} firma ${firma ? (enVentana ? 'inválida' : 'fuera de ventana') : 'ausente'}`,
    );
    throw new AppError('Firma del cotizador inválida.', 403);
  }
}

function configCheckout() {
  const empresaId = Number(process.env.COTIZACIONES_RC_EMPRESA_ID);
  const moduloGroupId = Number(process.env.COTIZACIONES_RC_MODULO_GROUP_ID);
  const notifyBase = String(process.env.COTIZACIONES_RC_NOTIFY_BASE_URL ?? '')
    .trim()
    .replace(/\/$/, '');
  if (
    !(empresaId > 0) ||
    !(moduloGroupId > 0) ||
    !/^https?:\/\//i.test(notifyBase)
  ) {
    throw new AppError(
      'Pago en línea sin configurar en nexus-api: COTIZACIONES_RC_EMPRESA_ID, COTIZACIONES_RC_MODULO_GROUP_ID y COTIZACIONES_RC_NOTIFY_BASE_URL.',
      503,
    );
  }
  return { empresaId, moduloGroupId, notifyBase };
}

function codigoValido(v: unknown): string {
  const codigo = normalizarCodigo(v);
  if (!codigo)
    throw new AppError(
      'El código de cotización no tiene el formato correcto (ej. RCG-2026-000123-7KQ4).',
      400,
    );
  return codigo;
}

export async function crear(body: unknown): Promise<FilaCotizacion> {
  const nueva = validarCotizacionNueva(body);
  // En Bs. la suma se compara en dólares con la tasa BCV del día; sin tasa la cotización queda en revisión.
  if (esMonedaBs(nueva.moneda)) {
    const tasa = await nest
      .tasaBcv(new Date().toISOString().slice(0, 10))
      .catch(() => null);
    Object.assign(
      nueva,
      decidirRevision(nueva.datos, umbralesRevision(), tasa),
    );
  }
  const fila = await repo.crear(nueva);
  logger.info(
    `[cotizaciones-rc] creada ${fila.codigo} producto=${fila.producto} origen=${fila.origen} estado=${fila.estado} productor=${nueva.creador?.cproductor ?? 'web'} cusuario=${nueva.creador?.cusuario ?? '-'}`,
  );
  if (fila.estado === 'en_revision') void avisarRevisionPendiente(fila);
  return fila;
}

/** Aviso a Técnica (COTIZACIONES_RC_REVISION_CORREOS): una cotización entró en revisión. Sin lista no envía; nunca rompe el guardado. */
async function avisarRevisionPendiente(fila: FilaCotizacion): Promise<void> {
  const para = correosRevision();
  if (!para.length) {
    logger.warn(
      `[cotizaciones-rc] ${fila.codigo} en revisión técnica: COTIZACIONES_RC_REVISION_CORREOS vacía, no se avisó por correo.`,
    );
    return;
  }
  const suma = revisionDe(fila.revision)?.suma ?? 0;
  for (const to of para) {
    try {
      const r = await nest.enviarCorreo(
        armarCorreoRevision(fila, suma, to, revisionDe(fila.revision)?.motivo),
      );
      if (!r.sent) throw new Error(r.error || 'nest-api no envió el correo.');
    } catch (e) {
      logger.error(
        `[cotizaciones-rc] ${fila.codigo}: aviso de revisión a ${to} falló: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** 409 si la cotización espera o no pasó la revisión técnica: no se paga ni se emite. */
function exigirRevisada(fila: Pick<FilaCotizacion, 'codigo' | 'estado'>): void {
  if (fila.estado === 'en_revision') {
    throw new AppError(
      `La cotización ${fila.codigo} está en revisión técnica: no se puede pagar ni emitir hasta que el área Técnica la apruebe. ${MENSAJE_EN_REVISION}`,
      409,
    );
  }
  if (fila.estado === 'rechazada') {
    throw new AppError(
      `La cotización ${fila.codigo} fue rechazada por el área Técnica: no se puede pagar ni emitir.`,
      409,
    );
  }
}

const MAX_MOTIVO = 500;

/**
 * Técnica aprueba: en_revision → cotizada (vigencia de 15 días desde la aprobación) y el tomador recibe el aviso por
 * correo si tiene uno válido. La ruta exige origen admin y firma del cotizador; el servidor del cotizador decide quién
 * es Técnica y manda el actor dentro del cuerpo firmado.
 */
export async function aprobarRevision(
  codigoRaw: unknown,
  body: unknown,
): Promise<FilaCotizacion> {
  return resolverRevision(codigoRaw, body, 'aprobada');
}

/** Técnica rechaza: en_revision → rechazada, con motivo obligatorio. */
export async function rechazarRevision(
  codigoRaw: unknown,
  body: unknown,
): Promise<FilaCotizacion> {
  return resolverRevision(codigoRaw, body, 'rechazada');
}

async function resolverRevision(
  codigoRaw: unknown,
  body: unknown,
  decision: 'aprobada' | 'rechazada',
): Promise<FilaCotizacion> {
  const fila = await obtener(codigoRaw, true);
  const b = esObj(body) ? body : {};
  const motivo = String(b.motivo ?? '')
    .trim()
    .slice(0, MAX_MOTIVO);
  if (decision === 'rechazada' && !motivo)
    throw new AppError('El motivo del rechazo es obligatorio.', 400);
  const actor = actorRevisionDe(b.actor);
  if (!actor.cusuario && !actor.login && !actor.nombre)
    throw new AppError(
      'Falta quién resuelve la revisión (actor): lo manda el servidor del cotizador.',
      400,
    );
  // También se resuelven las cotizadas con actividad restringida que nunca pasaron por Técnica (guardadas antes de la regla).
  const legada = pendienteMesaTecnica(fila);
  if (fila.estado !== 'en_revision' && !legada) {
    throw new AppError(
      `La cotización ${fila.codigo} no está en revisión técnica (${fila.estado}).`,
      409,
    );
  }
  const previa = revisionDe(fila.revision);
  const motivoRevision = previa?.motivo ?? (legada ? 'actividad' : undefined);
  const revision: RevisionCotizacion = {
    requerida: true,
    ...(motivoRevision ? { motivo: motivoRevision } : {}),
    suma: previa?.suma ?? 0,
    ...(previa?.sumaUsd !== undefined ? { sumaUsd: previa.sumaUsd } : {}),
    ...(previa?.tasa !== undefined ? { tasa: previa.tasa } : {}),
    desde: previa?.desde ?? 0,
    maxima: previa?.maxima ?? 0,
    solicitadaEn: previa?.solicitadaEn ?? fila.createdAt.toISOString(),
    resolucion: {
      estado: decision,
      por: actor,
      en: new Date().toISOString(),
      motivo: motivo || null,
    },
  };
  const ok = await repo.resolverRevision(
    fila.codigo,
    decision === 'aprobada' ? 'cotizada' : 'rechazada',
    revision,
  );
  if (!ok)
    throw new AppError(
      `La cotización ${fila.codigo} ya no está en revisión técnica.`,
      409,
    );
  logger.info(
    `[cotizaciones-rc] ${fila.codigo} revisión técnica ${decision} por ${actor.login ?? actor.cusuario ?? actor.nombre}`,
  );
  const nueva = await obtener(fila.codigo, true);
  if (decision === 'aprobada') void avisarAprobada(nueva);
  return nueva;
}

/** Correo al tomador al aprobarse su cotización; si no hay correo válido o falla, solo queda en el log. */
async function avisarAprobada(fila: FilaCotizacion): Promise<void> {
  if (!correoValido(fila.tomadorCorreo)) return;
  try {
    const r = await nest.enviarCorreo(armarCorreoAprobada(fila));
    if (!r.sent) throw new Error(r.error || 'nest-api no envió el correo.');
  } catch (e) {
    logger.error(
      `[cotizaciones-rc] ${fila.codigo}: correo de aprobación falló: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * 404 si no existe; 410 si venció sin pago (una pagada o emitida se sigue pudiendo consultar).
 * `admin`: el historial no vence para el canal; los 15 días solo cierran el acceso y el pago del cliente.
 */
export async function obtener(
  codigoRaw: unknown,
  admin = false,
): Promise<FilaCotizacion> {
  const codigo = codigoValido(codigoRaw);
  const fila = await repo.porCodigo(codigo);
  if (!fila)
    throw new AppError(
      `No existe la cotización ${codigo}. Revisa el código.`,
      404,
    );
  if (
    !admin &&
    vencida(fila) &&
    (fila.estado === 'cotizada' || fila.estado === 'pendiente_pago')
  ) {
    throw new AppError(
      `La cotización ${codigo} venció (15 días). Haz una cotización nueva.`,
      410,
    );
  }
  return fila;
}

const fechaIso = (v: unknown): string | null => {
  const t = String(v ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
};

export function listar(q: Obj): Promise<FilaCotizacion[]> {
  const limpio = (v: unknown) =>
    String(v ?? '')
      .trim()
      .slice(0, 80) || null;
  // «vencida» no es un estado guardado: es una cotización sin pagar con los 15 días cumplidos.
  const estado = limpio(q.estado);
  const vigencia =
    estado === 'vencida' || q.vigencia === 'vencidas'
      ? 'vencidas'
      : q.vigencia === 'todas'
        ? 'todas'
        : 'vigentes';
  return repo.listar({
    codigo: limpio(q.codigo)?.toUpperCase() ?? null,
    texto: limpio(q.q),
    estado: estado === 'vencida' ? null : estado,
    vigencia,
    desde: fechaIso(q.desde),
    hasta: fechaIso(q.hasta),
  });
}

/** Emisión hecha en el cotizador por el canal (recibo pendiente de cobro): la cotización queda emitida. */
export async function registrarEmisionPendiente(
  codigoRaw: unknown,
  body: unknown,
): Promise<FilaCotizacion> {
  const fila = await obtener(codigoRaw);
  exigirRevisada(fila);
  const b = esObj(body) ? body : {};
  if (b.estado !== 'emitida') {
    throw new AppError(
      'Solo se puede registrar el estado emitida; pendiente_pago y pagada los fija el flujo de pago.',
      400,
    );
  }
  const p = esObj(b.poliza) ? b.poliza : {};
  const cnpoliza = String(p.cnpoliza ?? '').trim();
  if (!cnpoliza) throw new AppError('poliza.cnpoliza es obligatorio.', 400);
  const opcion = OPCIONES.includes(b.opcion as Opcion)
    ? (b.opcion as Opcion)
    : null;
  const ok = await repo.marcarEmitidaPendiente(fila.codigo, opcion, {
    cnpoliza,
    cnrecibo: String(p.cnrecibo ?? '').trim(),
    urlpoliza: String(p.urlpoliza ?? '').trim(),
    cobro: { ok: false, pendiente: true },
    emitidaEn: new Date().toISOString(),
  });
  if (!ok)
    throw new AppError(
      `La cotización ${fila.codigo} ya está ${fila.estado}.`,
      409,
    );
  // La póliza ya está emitida en Sis2000: el representante legal (J/G) se guarda si viene bien, pero no se exige aquí
  // (rechazar el aviso dejaría la cotización sin registrar la emisión). El cotizador lo exige antes de emitir.
  if (tomadorEsJuridico(fila.datos)) {
    const representante = (() => {
      try {
        return representanteDeBody(b.representante);
      } catch {
        return null;
      }
    })();
    if (representante)
      await repo.guardarRepresentante(fila.codigo, representante);
    else
      logger.warn(
        `[cotizaciones-rc] ${fila.codigo}: emisión directa J/G registrada sin representante legal válido`,
      );
  }
  return obtener(fila.codigo);
}

/** PDF «Condicionado y anexos» de la opción (lo arma el cotizador): se adjunta al correo de la póliza al emitir. */
async function guardarAnexosDeOpcion(
  codigo: string,
  opcion: Opcion,
  raw: unknown,
): Promise<ReturnType<typeof anexosDeCheckout>> {
  const anexos = anexosDeCheckout(raw);
  if (anexos) {
    try {
      await repo.guardarAnexos(codigo, opcion, anexos.nombre, anexos.pdf);
    } catch (e) {
      logger.warn(
        `[cotizaciones-rc] ${codigo}: no se guardaron los anexos: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  } else if (raw !== undefined) {
    logger.warn(
      `[cotizaciones-rc] ${codigo}: anexos del checkout descartados (no es un PDF o pasa de ${MAX_ADJUNTOS_BYTES} bytes)`,
    );
  }
  return anexos;
}

function urlRetorno(returnUrl: unknown, codigo: string): string | null {
  try {
    const u = new URL(String(returnUrl ?? ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    u.searchParams.set('cotizacion', codigo);
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Manda la cotización a pagar: crea el checkout en Pagos por la prima de la opción elegida. Con dos pólizas
 * (RCP + RCE) es un solo pago por la suma de las primas, con una línea por póliza.
 */
export async function crearCheckout(codigoRaw: unknown, body: unknown) {
  const cfg = configCheckout();
  const fila = await obtener(codigoRaw);
  if (vencida(fila))
    throw new AppError(`La cotización ${fila.codigo} venció (15 días).`, 410);
  exigirRevisada(fila);
  if (fila.estado === 'pagada' || fila.estado === 'emitida') {
    throw new AppError(
      `La cotización ${fila.codigo} ya está ${fila.estado}.`,
      409,
    );
  }
  if (canalDe(fila.pago)) {
    throw new AppError(
      `La cotización ${fila.codigo} la está emitiendo el canal sin pago: ya no admite pago en línea.`,
      409,
    );
  }
  const b = esObj(body) ? body : {};
  const alt = alternativaDe(fila.datos, b.opcion);
  verificarOpcionPagable(
    alt,
    fila.revision,
    fila.moneda,
    undefined,
    fila.datos,
  );
  const emisiones = emisionesDeOpcion(fila.datos, alt);
  // Tomador J/G: sin representante legal no se manda a pagar (el servidor no depende solo del front).
  const representante = representanteParaEmitir(fila, b.representante);
  const moneda = monedaDeCobro(fila.moneda);
  // Anual: se cobra la prima de la opción. Con frecuencia de pago (S, T, M): la cuota del periodo; la póliza sale por ese periodo.
  const cobro = cobroDeOpcion(emisiones, alt);
  const enCuotas = cobro.cuotas > 1;
  await exigirFrecuenciaEmitible(cobro);
  const hoy = new Date().toISOString().slice(0, 10);
  const tasa =
    moneda === 'BS'
      ? 1
      : await nest.tasaBcv(hoy).catch((e: unknown) => {
          throw new AppError(
            `No se pudo obtener la tasa BCV del día: ${e instanceof Error ? e.message : String(e)}`,
            502,
          );
        });
  const totalVes = redondear(cobro.total * tasa);
  const primas = emisiones.map((e) => redondear(Number(e.prima_total)));
  const partesVes = repartirPago(totalVes, cobro.montos);
  const polizas = emisiones.map((e, i) => ({
    cramo: Number(e.cramo),
    producto: NOMBRE_RAMO[Number(e.cramo)] ?? 'Responsabilidad Civil',
    prima: primas[i],
    ...(enCuotas ? { cuota: cobro.montos[i] } : {}),
  }));
  // Vigencia fijada en la cotización (menor a un año): se muestra en el pago; la póliza se emite con ella.
  const vigencias = emisiones.map((e) => {
    const meses = mesesDeEmision(e);
    return meses ? `vigencia ${textoMeses(meses)}` : '';
  });

  const token = randomBytes(24).toString('hex');
  const notifyUrl = `${cfg.notifyBase}/api/cotizaciones-rc/pago-callback/${fila.codigo}?t=${token}`;
  const successUrl = urlRetorno(b.returnUrl, fila.codigo);
  const datos = esObj(fila.datos) ? fila.datos : {};
  const tomador = esObj(datos.tomador) ? datos.tomador : {};

  const link = await startCheckoutLink(cfg.empresaId, cfg.moduloGroupId, {
    checkout: {
      referenceId: fila.codigo,
      title: `Responsabilidad Civil · opción ${alt.opcion}`,
      subtitle: `Cotización ${fila.codigo} · La Mundial de Seguros`,
      totalVes,
      ...(moneda === 'USD'
        ? { totalUsd: cobro.total, exchangeRate: tasa }
        : {}),
      // Con cuotas, cada línea dice qué se está pagando: la 1.ª cuota, la frecuencia y la prima anual de la póliza.
      lines:
        polizas.length > 1
          ? polizas.map((p, i) => ({
              label: enCuotas
                ? `${p.producto} · opción ${alt.opcion} · ${textoCuota(cobro, p.prima, moneda)}`
                : `${p.producto} · opción ${alt.opcion}${vigencias[i] ? ` · ${vigencias[i]}` : ''}`,
              amountVes: partesVes[i],
              ...(moneda === 'USD' ? { amountUsd: cobro.montos[i] } : {}),
            }))
          : [
              {
                label: enCuotas
                  ? `${textoCuota(cobro, alt.prima, moneda)} · opción ${alt.opcion}`
                  : vigencias[0]
                    ? `Prima · ${vigencias[0]} · opción ${alt.opcion}`
                    : `Prima anual · opción ${alt.opcion}`,
                amountVes: totalVes,
                ...(moneda === 'USD' ? { amountUsd: cobro.total } : {}),
              },
            ],
    },
    rules: {
      requirePayment: true,
      lockFields: true,
      hideNavigation: true,
      onSuccess: successUrl
        ? { mode: 'redirect', redirectUrl: successUrl }
        : { mode: 'none' },
    },
    payer: {
      documentType: String(tomador.tipoDoc ?? '').trim() || undefined,
      documentNumber:
        String(tomador.documento ?? '').replace(/\D/g, '') || undefined,
      name: fila.tomadorNombre,
      phone: String(tomador.telefono ?? '').trim() || undefined,
      email: fila.tomadorCorreo || undefined,
    },
    payload: {
      notifyUrl,
      idOperacion: fila.codigo,
      referenceId: fila.codigo,
      source: 'cotizador-rc',
      // Qué es el total del checkout: la prima anual o la 1.ª cuota. Pagos lo cobra tal cual, sin dividir. Va en un
      // objeto propio y no como `ifrecuencia` / `fraccionado` en la raíz: esas claves activan en Pagos el paso de
      // domiciliación, y en este flujo nadie afilia esa domiciliación a la póliza (la emite Nexus después del pago).
      detalleMonto: enCuotas
        ? {
            tipo: 'cuota',
            ifrecuencia: cobro.ifrecuencia,
            cuotas: cobro.cuotas,
            cuota: 1,
            primaAnual: alt.prima,
          }
        : { tipo: 'anual' },
      ...(successUrl ? { successUrl } : {}),
    },
  });
  if ('error' in link)
    throw new AppError(`No se pudo abrir el pago: ${link.error}`, 502);

  const intento: IntentoPago = {
    tokenHash: sha256(token),
    opcion: alt.opcion,
    prima: alt.prima,
    ...(enCuotas
      ? {
          ifrecuencia: cobro.ifrecuencia,
          cuotas: cobro.cuotas,
          cuota: cobro.total,
        }
      : {}),
    moneda,
    tasa,
    totalVes,
    sid: link.sid,
    checkoutUrl: link.checkoutUrl,
    creadoEn: new Date().toISOString(),
  };
  // Se conservan los últimos intentos: si el cliente paga en una pestaña anterior, ese pago también cuenta.
  const intentos = [...intentosDe(fila.pago), intento].slice(-MAX_INTENTOS);
  const ok = await repo.guardarCheckout(fila.codigo, alt.opcion, { intentos });
  if (!ok)
    throw new AppError(`La cotización ${fila.codigo} ya no admite pago.`, 409);
  if (representante)
    await repo.guardarRepresentante(fila.codigo, representante);
  const anexos = await guardarAnexosDeOpcion(fila.codigo, alt.opcion, b.anexos);
  logger.info(
    `[cotizaciones-rc] checkout ${fila.codigo} opcion=${alt.opcion} polizas=${polizas.map((p) => `${p.cramo}:${p.prima}`).join('+')}${enCuotas ? ` frecuencia=${cobro.ifrecuencia} cuota=${cobro.total} de ${cobro.cuotas}` : ''} totalVes=${totalVes} sid=${link.sid} anexos=${anexos ? anexos.pdf.length : 0} bytes`,
  );
  return {
    codigo: fila.codigo,
    opcion: alt.opcion,
    prima: alt.prima,
    // Solo con cuotas: el cotizador comprueba con esto que se abrió el pago de la 1.ª cuota y no el de la prima anual.
    ...(enCuotas
      ? {
          ifrecuencia: cobro.ifrecuencia,
          cuotas: cobro.cuotas,
          cuota: cobro.total,
        }
      : {}),
    moneda,
    tasa,
    totalVes,
    polizas,
    checkoutUrl: link.checkoutUrl,
  };
}

/**
 * El registro de Pagos tiene que ser posterior al checkout (con 24 h de margen por reloj y zona horaria): una
 * referencia de un pago viejo de otro producto no paga esta cotización.
 */
const MARGEN_PAGO_MIN = 24 * 60;

/**
 * ¿La referencia es un pago verificado por pagos-api por el total en Bs del checkout (no por lo que dice el aviso,
 * que llega desde el navegador vía pagos-api)? Sin tabla o con la BD caída: db_unavailable.
 */
async function verificarPago(
  pago: PagoConfirmado,
  intento: IntentoPago,
  ahora: Date = new Date(),
): Promise<{ verified: boolean; reason: MotivoVerificacion }> {
  if (modoVerificacion() === 'off')
    return { verified: true, reason: 'disabled' };
  const creado = Date.parse(intento.creadoEn);
  const minutos = Number.isFinite(creado)
    ? Math.max(0, Math.ceil((ahora.getTime() - creado) / 60_000))
    : 0;
  try {
    return evaluarRegistros(
      await repo.registrosDePago(pago.referencia, minutos + MARGEN_PAGO_MIN),
      intento.totalVes,
    );
  } catch (e) {
    logger.warn(
      `[cotizaciones-rc] verificación de pago ref=${pago.referencia}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return { verified: false, reason: 'db_unavailable' };
  }
}

/**
 * Notificación de pagos-api (notifyUrl). Responde rápido y emite en segundo plano: la emisión tarda más que el
 * tiempo de espera del aviso. Es idempotente: una cotización ya pagada o emitida no se vuelve a procesar.
 */
export async function confirmarPago(
  codigoRaw: unknown,
  token: unknown,
  body: unknown,
) {
  const codigo = codigoValido(codigoRaw);
  const fila = await repo.porCodigo(codigo);
  if (!fila) throw new AppError(`No existe la cotización ${codigo}.`, 404);
  const intento = intentoPorToken(fila.pago, String(token ?? ''));
  if (!intento) throw new AppError('Notificación de pago no autorizada.', 403);

  const b = esObj(body) ? body : {};
  if (b.paymentVerified !== true || b.status !== 'ok') {
    return {
      codigo,
      estado: fila.estado,
      procesado: false,
      motivo: 'pago_no_verificado',
    };
  }
  if (fila.estado === 'pagada' || fila.estado === 'emitida') {
    return {
      codigo,
      estado: fila.estado,
      procesado: false,
      motivo: 'ya_procesado',
    };
  }

  if (canalDe(fila.pago)) {
    // El canal la está emitiendo sin pago: no se emite otra vez. El pago queda en Pagos para aplicarlo al recibo en caja.
    logger.error(
      `[cotizaciones-rc] ${codigo}: llegó un pago con la emisión del canal en curso; no se procesa (aplicarlo al recibo en caja)`,
    );
    return {
      codigo,
      estado: fila.estado,
      procesado: false,
      motivo: 'emision_canal',
    };
  }

  const pago = pagoDeNotificacion(b);
  // El aviso pasa por el navegador: el monto tiene que ser exactamente el total del checkout (la prima congelada de la
  // opción a la tasa del día), ni menos ni más. Lo que vale es el registro de Pagos (verificarPago).
  if (!montoCoincide(pago.monto, intento.totalVes)) {
    logger.warn(
      `[cotizaciones-rc] ${codigo}: pago ${pago.monto} distinto del total ${intento.totalVes} (ref ${pago.referencia})`,
    );
    throw new AppError(
      'El monto pagado no coincide con la prima de la cotización.',
      400,
    );
  }
  if (await repo.referenciaUsada(pago.referencia, codigo)) {
    throw new AppError(
      'La referencia de pago ya se usó en otra cotización.',
      409,
    );
  }
  const check = await verificarPago(pago, intento);
  if (!check.verified) {
    const modo = modoVerificacion();
    logger.warn(
      `[cotizaciones-rc] ${codigo}: pago ref=${pago.referencia} no verificado (${check.reason}) modo=${modo}`,
    );
    if (modo === 'enforce') {
      throw new AppError(
        `El pago no está verificado en Pagos (${check.reason}). No se emite la póliza.`,
        409,
      );
    }
  }

  let reclamado: boolean;
  try {
    reclamado = await repo.marcarPagada(codigo, intento.opcion, {
      referencia: pago.referencia,
      monto: pago.monto,
      metodo: pago.metodo,
      fecha: pago.fecha,
      detalle: pago.detalle,
      opcion: intento.opcion,
      totalVes: intento.totalVes,
      tasa: intento.tasa,
      // Pago de una cuota: queda dicho en el registro qué se pagó (la 1.ª cuota) y con qué frecuencia.
      ...(Number(intento.cuotas) > 1
        ? {
            ifrecuencia: intento.ifrecuencia,
            cuotas: intento.cuotas,
            cuota: intento.cuota,
          }
        : {}),
      verificacion: check.reason,
      confirmadoEn: new Date().toISOString(),
    });
  } catch (e) {
    // Índice único uq_cotizacion_rc_pago_referencia: dos avisos simultáneos con la misma referencia en dos cotizaciones.
    if (esReferenciaDuplicada(e)) {
      throw new AppError(
        'La referencia de pago ya se usó en otra cotización.',
        409,
      );
    }
    throw e;
  }
  if (!reclamado)
    return {
      codigo,
      estado: 'pagada',
      procesado: false,
      motivo: 'ya_procesado',
    };

  logger.info(
    `[cotizaciones-rc] ${codigo}: pago confirmado ref=${pago.referencia} monto=${pago.monto} opcion=${intento.opcion}`,
  );
  void emitirPagada(codigo).catch((e) =>
    logger.error(
      `[cotizaciones-rc] ${codigo}: emisión sin controlar: ${String(e)}`,
    ),
  );
  return { codigo, estado: 'pagada', procesado: true };
}

function pagadoDe(
  fila: FilaCotizacion,
): { pago: PagoConfirmado; opcion: Opcion } | null {
  const p =
    esObj(fila.pago) && esObj(fila.pago.pagado) ? fila.pago.pagado : null;
  if (!p || !p.referencia) return null;
  return {
    opcion: p.opcion as Opcion,
    pago: {
      referencia: String(p.referencia),
      monto: Number(p.monto),
      metodo: p.metodo ? String(p.metodo) : null,
      fecha: String(p.fecha),
      detalle: esObj(p.detalle) ? p.detalle : {},
    },
  };
}

/** Sis2000 no permite dos pólizas vigentes con el mismo asegurado, plan y unidad: se prueba la unidad siguiente. */
const MAX_UNIDADES = 5;

/**
 * Cobra el recibo de una póliza con el pago confirmado. `x.mpago`: la parte del pago de ese recibo cuando el pago
 * cubre varias pólizas; `x.adicional`: no es el primer recibo que se cobra con esa referencia.
 */
async function cobrar(
  codigo: string,
  poliza: PolizaCotizacion,
  pago: PagoConfirmado,
  x: { mpago?: number; adicional?: boolean } = {},
): Promise<Obj> {
  if (!poliza.cnrecibo)
    return { ok: false, error: 'La emisión no devolvió número de recibo.' };
  // Pago en cuotas cuyo primer recibo no es la cuota cobrada (desajusteDeCuota): el pago no se aplica solo, ni en
  // el reintento; lo revisa una persona.
  if (esObj(poliza.cobro) && poliza.cobro.revisar === true) return poliza.cobro;
  // Una misma referencia de pago móvil no se cobra dos veces de forma automática: la cobranza lo rechaza como
  // «pago ya validado» y ese control no se esquiva. El segundo recibo queda pendiente para caja.
  if (x.adicional) {
    logger.warn(
      `[cotizaciones-rc] ${codigo}: recibo ${poliza.cnrecibo} pendiente para caja (referencia ${pago.referencia} ya aplicada al primer recibo)`,
    );
    return {
      ok: false,
      pendiente: true,
      // Se aplica en caja con el mismo pago (el cliente no paga de nuevo): el correo y la pantalla lo dicen.
      caja: true,
      ...(x.mpago != null ? { mpago: x.mpago } : {}),
      error: `Pendiente de cobro en caja: el pago (referencia ${pago.referencia}) cubre las dos pólizas y ya se aplicó al primer recibo.`,
    };
  }
  try {
    const c = await nest.cobrarRecibo(armarCobro(poliza.cnrecibo, pago, x));
    logger.info(
      `[cotizaciones-rc] ${codigo}: recibo ${poliza.cnrecibo} cobrado${x.mpago != null ? ` (Bs ${x.mpago} de ${pago.monto})` : ''}`,
    );
    return {
      ok: true,
      ...(x.mpago != null ? { mpago: x.mpago } : {}),
      ingresoCaja: c.ingresoCaja,
      transaccion: c.transaccion,
      cobradoEn: new Date().toISOString(),
    };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logger.error(
      `[cotizaciones-rc] ${codigo}: cobro del recibo ${poliza.cnrecibo} falló: ${error}`,
    );
    return { ok: false, error };
  }
}

const kb = (n: number): string => `${Math.max(1, Math.round(n / 1024))} KB`;

/**
 * Correo de la póliza al tomador (nest-api mail/send, plantilla `branded`): datos de la póliza, enlace «Ver mi póliza»,
 * el PDF de la póliza, el recibo cobrado (ingreso de caja) y el de condicionado y anexos guardado en el checkout. Sale una sola vez (reclamo atómico) y
 * solo para cotizaciones pagadas o emitidas por el canal desde la cotización guardada (esas van sin recibo: no está
 * cobrado). Con varias pólizas (RCP + RCE) es un único correo con todas las pólizas y sus
 * recibos cobrados. Nunca lanza: un fallo de correo no toca la emisión; queda en crc_correo_poliza.
 */
export async function enviarCorreoPoliza(codigo: string): Promise<void> {
  try {
    if (!(await repo.reclamarCorreoPoliza(codigo, new Date().toISOString())))
      return;
  } catch (e) {
    logger.error(
      `[cotizaciones-rc] ${codigo}: correo de la póliza sin reclamar: ${e instanceof Error ? e.message : String(e)}`,
    );
    return;
  }
  const intentadoEn = new Date().toISOString();
  let a: string | null = null;
  try {
    const fila = await repo.porCodigo(codigo);
    const opcion = fila
      ? (pagadoDe(fila)?.opcion ?? canalDe(fila.pago)?.opcion)
      : undefined;
    const polizas = fila ? polizasDe(fila.poliza) : [];
    if (!fila || !opcion || !polizas.length)
      throw new Error('La cotización no tiene póliza pagada.');
    if (!correoValido(fila.tomadorCorreo))
      throw new Error('La cotización no tiene un correo válido del tomador.');
    a = String(fila.tomadorCorreo).trim().toLowerCase();

    let anexos: { nombre: string; pdf: Buffer } | null = null;
    try {
      anexos = (await repo.anexosDe(codigo, opcion)) ?? null;
    } catch (e) {
      logger.warn(
        `[cotizaciones-rc] ${codigo}: no se leyeron los anexos: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    // El condicionado es genérico: se identifica con la(s) póliza(s) y el asegurado (nombre de archivo y cada página);
    // el Anexo de Emisión que armó el cotizador recibe aquí el número de póliza y la vigencia de cada una.
    // Si el estampado falla, sale el PDF original con el nombre nuevo: el correo no se rompe.
    if (anexos) {
      const numerosPol = polizas.map((p) => p.cnpoliza);
      // Con asegurado distinto del tomador (iTop R-101155) el condicionado lleva el asegurado; el correo va al tomador.
      const asegurado = nombreAseguradoDe(fila.datos, fila.tomadorNombre);
      const nombreNuevo = nombreAnexosPoliza(numerosPol, asegurado);
      try {
        const pdfSellado = Buffer.from(
          await estamparSelloPoliza(
            anexos.pdf,
            numerosPol,
            asegurado,
            // La vigencia del anexo es la de la emisión: los meses del body de cada póliza (sin ellos, un año).
            polizas.map((p) => {
              const meses = mesesDePoliza(fila.datos, opcion, p.cramo);
              return meses ? { ...p, meses } : p;
            }),
          ),
        );
        anexos = { nombre: nombreNuevo, pdf: pdfSellado };
      } catch (e) {
        logger.warn(
          `[cotizaciones-rc] ${codigo}: anexos sin sello de póliza: ${e instanceof Error ? e.message : String(e)}`,
        );
        anexos = { nombre: nombreNuevo, pdf: anexos.pdf };
      }
    }
    // Recibo solo si quedó cobrado: collection/activate devuelve el enlace del ingreso de caja.
    const urlRecibo = (p: PolizaCotizacion): string =>
      reciboCobrado(p) && p.cobro?.ingresoCaja
        ? String(p.cobro.ingresoCaja)
        : '';
    const bajar = (url: string) =>
      url ? nest.descargarPdf(url, MAX_ADJUNTOS_BYTES) : null;
    const [pdfPolizas, pdfRecibos] = await Promise.all([
      Promise.all(polizas.map((p) => bajar(p.urlpoliza))),
      Promise.all(polizas.map((p) => bajar(urlRecibo(p)))),
    ]);
    const { adjuntos, sinPdfPoliza, total } = adjuntosQueCaben({
      polizas: polizas.map((p, i) => {
        const pdf = pdfPolizas[i];
        return pdf ? { nombre: nombrePdfPoliza(p.cnpoliza), pdf } : null;
      }),
      recibos: polizas.map((p, i) => {
        const pdf = pdfRecibos[i];
        return pdf
          ? { nombre: `Recibo_${p.cnrecibo || p.cnpoliza}.pdf`, pdf }
          : null;
      }),
      anexos,
      esperadas: polizas.length,
    });
    const numeros = polizas.map((p) => p.cnpoliza).join(' y ');
    let prima: number | null = null;
    try {
      prima = alternativaDe(fila.datos, opcion).prima;
    } catch {
      prima = null;
    }
    const peso = (b: Uint8Array | null | undefined, sin: string) =>
      b ? kb(b.length) : sin;
    logger.info(
      `[cotizaciones-rc] ${codigo}: enviando correo de la póliza ${numeros} ` +
        `poliza=${pdfPolizas.map((b) => peso(b, 'sin PDF')).join('+')} recibo=${polizas.map((p, i) => peso(pdfRecibos[i], urlRecibo(p) ? 'sin PDF' : 'no')).join('+')} ` +
        `anexos=${peso(anexos?.pdf, 'no')} adjuntos=${adjuntos.length} (${adjuntos.map((x) => x.nombre).join(', ') || 'solo enlace'}) total=${kb(total)}`,
    );
    const r = await nest.enviarCorreo(
      armarCorreoPoliza(
        fila,
        polizas,
        prima,
        adjuntos,
        !!anexos && adjuntos.includes(anexos),
      ),
    );
    if (!r.sent) throw new Error(r.error || 'nest-api no envió el correo.');
    await repo.guardarCorreoPoliza(codigo, {
      enviadoEn: new Date().toISOString(),
      a,
      adjuntos: adjuntos.map((x) => x.nombre),
      ...(sinPdfPoliza ? { sinPdfPoliza: true } : {}),
    });
    logger.info(
      `[cotizaciones-rc] ${codigo}: correo de la póliza ${numeros} enviado`,
    );
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    logger.error(
      `[cotizaciones-rc] ${codigo}: correo de la póliza falló: ${error}`,
    );
    try {
      await repo.guardarCorreoPoliza(codigo, { error, intentadoEn, a });
    } catch {
      // Sin BD no queda registro; el log ya lo tiene.
    }
  }
}

/** Emite una póliza en nest-api; con unidad (ramo 28), si ya hay una vigente prueba la siguiente. */
async function emitirUna(
  codigo: string,
  emision: Obj,
): Promise<nest.PolizaEmitida> {
  let poliza: nest.PolizaEmitida | null = null;
  const unidad =
    Number(emision.apartamento) > 0 ? Number(emision.apartamento) : 0;
  for (let i = 0; i < MAX_UNIDADES && !poliza; i++) {
    try {
      poliza = await nest.emitir(
        unidad ? { ...emision, apartamento: unidad + i } : emision,
      );
    } catch (e) {
      const duplicada =
        e instanceof nest.NestError &&
        e.status === 409 &&
        unidad > 0 &&
        i < MAX_UNIDADES - 1;
      if (!duplicada) throw e;
      logger.warn(
        `[cotizaciones-rc] ${codigo}: póliza vigente con la unidad ${unidad + i}; se prueba la siguiente`,
      );
    }
  }
  if (!poliza) throw new Error('No se pudo emitir la póliza.');
  logger.info(
    `[cotizaciones-rc] ${codigo}: emitida ${poliza.cnpoliza} recibo ${poliza.cnrecibo} (ramo ${String(emision.cramo)})`,
  );
  return poliza;
}

/** Cobro del recibo de una póliza recién emitida (o que quedó sin cobrar): con el pago, o pendiente si no hubo pago. */
type CobroDePoliza = (
  p: PolizaCotizacion,
  x: {
    i: number;
    varias: boolean;
    /** Lo que cubre el pago en cada póliza: su prima (anual) o su 1.ª cuota. */
    montos: number[];
    polizas: PolizaCotizacion[];
  },
) => Promise<Obj>;

/**
 * Antes de cobrar una cuota o de emitir en cuotas: nest-api tiene que emitir con esa frecuencia. Una versión anterior
 * descarta `ifrecuencia` y emitiría anual, con un solo recibo por toda la prima. Anual: no consulta nada.
 */
async function exigirFrecuenciaEmitible(cobro: CobroDeOpcion): Promise<void> {
  if (cobro.cuotas <= 1) return;
  let emitibles: string[] = [];
  try {
    emitibles = await nest.frecuenciasEmision();
  } catch (e) {
    logger.warn(
      `[cotizaciones-rc] nest-api no informó las frecuencias de pago que emite: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!emitibles.includes(cobro.ifrecuencia)) {
    throw new AppError(
      'El pago en cuotas no está disponible en este momento. Contacta a tu asesor de seguros.',
      409,
    );
  }
}

/**
 * Emite en nest-api las pólizas de la opción (una por body de emisión) y deja la cotización emitida. Es la emisión
 * de la pagada y la del canal sin pago: cambia solo cómo queda el cobro de cada recibo (`cobro`) y dónde se guarda
 * el avance (`guardarParcial`). Las pólizas que ya salieron en un intento anterior no se vuelven a emitir.
 */
async function emitirPolizas(
  codigo: string,
  fila: FilaCotizacion,
  opcion: Opcion,
  guardarParcial: (codigo: string, poliza: unknown) => Promise<void>,
  cobro: CobroDePoliza,
): Promise<void> {
  const alt = alternativaDe(fila.datos, opcion);
  const emisiones = emisionesDeOpcion(fila.datos, alt);
  const varias = emisiones.length > 1;
  const primas = emisiones.map((e) => redondear(Number(e.prima_total)));
  // Con frecuencia de pago la póliza sale por el periodo cobrado: se confirma otra vez que nest-api lo emite, por si cambió desde el checkout.
  const fraccion = cobroDeOpcion(emisiones, alt);
  const enCuotas = fraccion.cuotas > 1;
  await exigirFrecuenciaEmitible(fraccion);
  // Pólizas que salieron en un intento anterior: no se vuelven a emitir.
  const previas = polizaParcial(fila.poliza) ? polizasDe(fila.poliza) : [];
  const polizas: PolizaCotizacion[] = [];
  const guardarAvance = async () => {
    if (varias)
      await guardarParcial(codigo, armarPolizaGuardada(polizas, true));
  };

  for (const [i, e] of emisiones.entries()) {
    const cramo = Number(e.cramo);
    let p = previas.find((x) => x.cramo === cramo);
    if (p) {
      logger.info(
        `[cotizaciones-rc] ${codigo}: la póliza del ramo ${cramo} ya estaba emitida (${p.cnpoliza}); no se reemite`,
      );
    } else {
      // Productor y usuario del intermediario que cotizó (SSO de Sys2000); web: los del body (La Mundial directo).
      // Con frecuencia de pago se emite el periodo cobrado: un recibo por la cuota y vigencia de 12 / cuotas meses.
      const nueva = await emitirUna(codigo, {
        ...bodyDeEmision(e),
        ...actorDeEmision(fila.creador),
        ncotizacion: codigo,
      });
      // Con frecuencia de pago: la póliza tiene que haber salido con un solo recibo y ese recibo ser la cuota cobrada.
      const desajuste = enCuotas
        ? desajusteDeCuota(nueva, fraccion.ifrecuencia, fraccion.montos[i])
        : null;
      if (desajuste) {
        logger.error(
          `[cotizaciones-rc] ${codigo}: póliza ${nueva.cnpoliza} recibo ${nueva.cnrecibo}: ${desajuste}`,
        );
      }
      p = {
        ...(varias
          ? { cramo, cotizador: String(e.cotizador ?? ''), prima: primas[i] }
          : {}),
        ...(enCuotas
          ? {
              ifrecuencia: fraccion.ifrecuencia,
              cuotas: fraccion.cuotas,
              cuota: fraccion.montos[i],
            }
          : {}),
        cnpoliza: nueva.cnpoliza,
        cnrecibo: nueva.cnrecibo,
        urlpoliza: nueva.urlpoliza,
        emitidaEn: new Date().toISOString(),
        ...(desajuste
          ? {
              cobro: {
                ok: false,
                pendiente: true,
                revisar: true,
                error: desajuste,
              },
            }
          : {}),
      };
    }
    polizas.push(p);
    await guardarAvance();
    if (!reciboCobrado(p)) {
      p.cobro = await cobro(p, {
        i,
        varias,
        montos: fraccion.montos,
        polizas,
      });
      await guardarAvance();
    }
  }
  await repo.guardarPoliza(
    codigo,
    varias ? armarPolizaGuardada(polizas) : polizas[0],
  );
}

/**
 * Emite en nest-api la cotización pagada y cobra los recibos. Solo corre con la cotización reclamada.
 * Una póliza por body de emisión de la opción (RCP + RCE: dos). Con varias, cada póliza se guarda al salir
 * (crc_poliza.parcial): si la siguiente falla, la cotización queda pagada con el error y el reintento emite solo la
 * que falta. El pago se reparte entre los recibos en proporción a la prima de cada póliza.
 */
export async function emitirPagada(codigo: string): Promise<void> {
  if (!(await repo.reclamarEmision(codigo))) return;
  let emitida = false;
  try {
    const fila = await repo.porCodigo(codigo);
    const pagado = fila && pagadoDe(fila);
    if (!fila || !pagado)
      throw new Error('La cotización no tiene un pago confirmado.');
    const pago = pagado.pago;
    await emitirPolizas(
      codigo,
      fila,
      pagado.opcion,
      repo.guardarPolizaParcial,
      (p, { i, varias, montos, polizas }) =>
        cobrar(
          codigo,
          p,
          pago,
          varias
            ? {
                mpago: repartirPago(pago.monto, montos)[i],
                adicional: polizas.some((o) => o !== p && reciboCobrado(o)),
              }
            : {},
        ),
    );
    emitida = true;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logger.error(`[cotizaciones-rc] ${codigo}: emisión pagada falló: ${error}`);
    await repo.guardarError(codigo, error);
  }
  // Fuera del try: el correo nunca convierte una póliza emitida en un error de emisión.
  if (emitida) await enviarCorreoPoliza(codigo);
}

/**
 * Emite sin pago las pólizas de la opción (canal). Solo corre con la cotización reclamada (reclamarEmisionCanal).
 * No cobra: cada recibo queda pendiente de cobro. Si falla sin haber emitido ninguna póliza se quita la marca del
 * canal (la cotización vuelve a admitir pago); con alguna emitida queda a medias y el reintento emite la que falta.
 * Devuelve si quedó emitida.
 */
async function emitirCanal(codigo: string, opcion: Opcion): Promise<boolean> {
  try {
    const fila = await repo.porCodigo(codigo);
    if (!fila || pagadoDe(fila))
      throw new Error('La cotización ya tiene un pago confirmado.');
    await emitirPolizas(
      codigo,
      fila,
      opcion,
      repo.guardarPolizaParcialCanal,
      async () => ({ ...COBRO_CANAL }),
    );
    logger.info(
      `[cotizaciones-rc] ${codigo}: emitida por el canal sin pago (opción ${opcion}); recibo pendiente de cobro`,
    );
    return true;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logger.error(
      `[cotizaciones-rc] ${codigo}: emisión del canal falló: ${error}`,
    );
    await repo.guardarError(codigo, error);
    try {
      await repo.liberarCanal(codigo);
    } catch {
      // Queda la marca del canal: «Emitir como pendiente» se puede volver a pedir.
    }
    return false;
  }
}

/** Reclama y emite por el canal; si no queda emitida lanza con el motivo real (solo lo ve el admin). */
async function reclamarYEmitirCanal(
  codigo: string,
  opcion: Opcion,
): Promise<void> {
  if (
    !(await repo.reclamarEmisionCanal(codigo, opcion, new Date().toISOString()))
  ) {
    throw new AppError(
      `La cotización ${codigo} ya se está emitiendo, ya no está vigente o cambió de estado.`,
      409,
    );
  }
  if (await emitirCanal(codigo, opcion)) return;
  const fila = await repo.porCodigo(codigo);
  throw new AppError(
    `No se completó la emisión: ${fila?.error ?? 'sin detalle'}`,
    502,
  );
}

/**
 * Canal (vista admin): emite sin pago la opción elegida de una cotización vigente sin pago confirmado. Mismo código
 * de emisión que la pagada, sin cobro: los recibos quedan pendientes de cobro en Sis2000. El correo de la póliza sale
 * en segundo plano, sin recibo.
 */
export async function emitirPendiente(
  codigoRaw: unknown,
  body: unknown,
): Promise<FilaCotizacion> {
  const fila = await obtener(codigoRaw, true);
  exigirRevisada(fila);
  if (pagadoDe(fila) || fila.estado === 'pagada' || fila.estado === 'emitida') {
    throw new AppError(
      `La cotización ${fila.codigo} ya está ${fila.estado === 'emitida' ? 'emitida' : 'pagada'}.`,
      409,
    );
  }
  const aMedias = polizaParcial(fila.poliza);
  if (vencida(fila) && !aMedias)
    throw new AppError(`La cotización ${fila.codigo} venció (15 días).`, 410);
  const b = esObj(body) ? body : {};
  const alt = alternativaDe(fila.datos, b.opcion);
  verificarOpcionPagable(alt, fila.revision, fila.moneda);
  emisionesDeOpcion(fila.datos, alt);
  const representante = representanteParaEmitir(fila, b.representante);
  const previa = canalDe(fila.pago);
  if (aMedias && previa && previa.opcion !== alt.opcion) {
    throw new AppError(
      `La cotización ${fila.codigo} ya tiene una póliza emitida de la opción ${previa.opcion}: completa esa opción.`,
      409,
    );
  }
  if (representante)
    await repo.guardarRepresentante(fila.codigo, representante);
  await guardarAnexosDeOpcion(fila.codigo, alt.opcion, b.anexos);
  await reclamarYEmitirCanal(fila.codigo, alt.opcion);
  void enviarCorreoPoliza(fila.codigo);
  return obtener(fila.codigo, true);
}

/** Reintento de una emisión del canal sin pago: completa la póliza que falta o reenvía el correo. Nunca cobra. */
async function reintentarCanal(
  fila: FilaCotizacion,
  opcion: Opcion,
): Promise<FilaCotizacion> {
  if (fila.estado === 'emitida') {
    if (
      !polizasDe(fila.poliza).length ||
      correoPolizaEnviado(fila.correoPoliza)
    ) {
      throw new AppError(
        `La cotización ${fila.codigo} no tiene nada pendiente: el recibo se cobra en caja.`,
        409,
      );
    }
  } else {
    await reclamarYEmitirCanal(fila.codigo, opcion);
  }
  await enviarCorreoPoliza(fila.codigo);
  return obtener(fila.codigo, true);
}

const cobrando = new Set<string>();

/**
 * Admin: reintenta la emisión de una pagada sin póliza (o con una de sus dos pólizas sin emitir), el cobro de una
 * emitida con algún recibo pendiente y el correo de la póliza si no se llegó a enviar (ya enviado no se repite).
 * Una emisión del canal sin pago se completa sin cobrar: no hubo pago que aplicar.
 */
export async function reintentar(codigoRaw: unknown): Promise<FilaCotizacion> {
  const fila = await obtener(codigoRaw, true);
  const pagado = pagadoDe(fila);
  const canal = canalDe(fila.pago);
  if (!pagado && canal) return reintentarCanal(fila, canal.opcion);
  if (!pagado)
    throw new AppError(
      `La cotización ${fila.codigo} no tiene un pago confirmado.`,
      409,
    );
  const polizas = polizasDe(fila.poliza);
  const emitidas = fila.estado === 'emitida' && polizas.length > 0;
  if (
    fila.estado === 'pagada' &&
    (!fila.poliza || polizaParcial(fila.poliza))
  ) {
    // Sin póliza o con la emisión a medias (RCP + RCE): emite solo lo que falta.
    await emitirPagada(fila.codigo);
  } else if (
    emitidas &&
    polizas.every(reciboCobrado) &&
    !correoPolizaEnviado(fila.correoPoliza)
  ) {
    await enviarCorreoPoliza(fila.codigo);
  } else if (emitidas && !polizas.every(reciboCobrado)) {
    if (cobrando.has(fila.codigo))
      throw new AppError('El cobro de esta cotización ya está en curso.', 409);
    cobrando.add(fila.codigo);
    try {
      const varias = polizas.length > 1;
      const partes = repartirPago(
        pagado.pago.monto,
        // Con cuotas el pago cubre la 1.ª cuota de cada póliza; anual, su prima.
        polizas.map((p) => p.cuota ?? p.prima ?? 1),
      );
      // Solo los recibos que quedaron sin cobrar; cada uno por su parte del pago.
      for (const [i, p] of polizas.entries()) {
        if (reciboCobrado(p)) continue;
        p.cobro = await cobrar(
          fila.codigo,
          p,
          pagado.pago,
          varias
            ? {
                mpago: partes[i],
                adicional: polizas.some((o) => o !== p && reciboCobrado(o)),
              }
            : {},
        );
      }
      await repo.guardarPoliza(
        fila.codigo,
        varias
          ? { ...(fila.poliza as Obj), ...armarPolizaGuardada(polizas) }
          : { ...(fila.poliza as Obj), cobro: polizas[0].cobro },
      );
    } finally {
      cobrando.delete(fila.codigo);
    }
    await enviarCorreoPoliza(fila.codigo);
  } else {
    throw new AppError(
      `La cotización ${fila.codigo} no tiene nada pendiente (${fila.estado}).`,
      409,
    );
  }
  return obtener(fila.codigo);
}
