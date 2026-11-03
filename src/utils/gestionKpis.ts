import { RealEstateUnit } from '../types';
import {
  esComprometido, esEscriturado, estaTomado, sumarUF, sumarPagado, sumarComprometido,
  parsearMonto, parseFechaFlexible, bucketMes, crearIndiceVinculos, estadoEfectivoUnidad,
} from './analytics';

/**
 * KPIs de la vista "Gestión del Proyecto" (solo Admin). Funciones puras: el "ahora" se
 * inyecta y no hay fetch. Reusan los alcances de estado y los parsers de analytics.ts para
 * que una cifra que también aparece en Resumen (UF escriturada, recaudado, UF/m²) dé lo
 * mismo en las dos pantallas. Tests en tests/gestionKpis.test.ts.
 */

export interface PuntoMensual {
  mes: string;       // YYYY-MM
  ventas: number;    // deptos comprometidos (promesa) en el mes
  ufVentas: number;
  escrituras: number;
}

export interface KpisGestion {
  comercial: {
    totalDeptos: number;
    disponibles: number;
    reservadas: number;
    vendidas: number;        // promesado + escriturado
    pctVendido: number;      // vendidas / totalDeptos, 0..100
    ufVendida: number;       // comprometido, todos los tipos de unidad
    ufTotalProyecto: number; // todo el inventario a precio de venta
    pctUfVendida: number;
    ufM2Vendido: number;
    ufM2Stock: number;
    velocidadMensual: number;   // deptos/mes, promedio de los últimos N meses
    velocidadUfMensual: number;
    mesesParaAgotar: number | null; // stock disponible / velocidad; null si velocidad 0
    serie: PuntoMensual[];
  };
  cobranza: {
    recaudado: number;      // cuotas pagadas
    planComprometido: number;
    porRecaudarPlan: number; // planComprometido − recaudado
    vencido: number;        // cuotas no pagadas con fecha anterior a hoy
    unidadesConVencido: number;
    saldoSinPlan: number;   // UF vendida que aún no está en ningún plan (p.ej. crédito)
    pctRecaudado: number;   // recaudado / UF tomada, 0..100
  };
  escrituracion: {
    escrituradas: number;
    ufEscriturada: number;
    porEscriturar: number;  // promesadas
    ufPorEscriturar: number;
    conCreditoAprobado: number; // promesadas con fecha de aprobación de crédito
    plazoPromedioDias: number | null; // promesa → escritura
    pctEscriturado: number;
  };
  /** Unidades con cuotas vencidas, de mayor a menor monto vencido. */
  morosas: { unit: RealEstateUnit; vencido: number; cuotas: number }[];
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

function ufPorM2(deptos: RealEstateUnit[]): number {
  const conSup = deptos.filter(u => u.superficie && u.superficie > 0);
  const m2 = conSup.reduce((a, u) => a + (u.superficie || 0), 0);
  return m2 > 0 ? sumarUF(conSup) / m2 : 0;
}

/** Cuotas no pagadas cuya fecha ya pasó (independiente de si alguien las marcó Atrasado). */
export function cuotasVencidas(unit: RealEstateUnit, ahora: Date): { monto: number; cuotas: number } {
  const hoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
  let monto = 0;
  let cuotas = 0;
  for (const p of unit.planPagos ?? []) {
    if (!p || p.status === 'Pagado') continue;
    const fecha = parseFechaFlexible(p.date);
    const vencida = p.status === 'Atrasado' || (fecha !== null && fecha < hoy);
    if (!vencida) continue;
    const m = parsearMonto(p.amount);
    if (m !== null) { monto += m; cuotas++; }
  }
  return { monto, cuotas };
}

/** Últimos `n` meses (incluido el actual) como claves YYYY-MM, del más antiguo al más nuevo. */
export function ultimosMeses(n: number, ahora: Date): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(bucketMes(new Date(ahora.getFullYear(), ahora.getMonth() - i, 1)));
  return out;
}

export function calcularKpisGestion(
  units: RealEstateUnit[],
  ahora: Date,
  opciones: { mesesSerie?: number; mesesVelocidad?: number } = {},
): KpisGestion {
  const mesesSerie = opciones.mesesSerie ?? 12;
  const mesesVelocidad = opciones.mesesVelocidad ?? 6;

  const deptos = units.filter(u => u.type === 'Departamento');
  const vinculos = crearIndiceVinculos(deptos);
  const estadoDe = (u: RealEstateUnit) => estadoEfectivoUnidad(u, vinculos);

  const vendidosDeptos = deptos.filter(u => esComprometido(u.estado));
  const vendidosTodos = units.filter(u => esComprometido(estadoDe(u)));
  const tomadosTodos = units.filter(u => estaTomado(estadoDe(u)));
  const disponibles = deptos.filter(u => u.estado === 'Disponible');

  // ── Serie mensual: venta = fecha de promesa (o escritura si se saltó la promesa).
  const meses = ultimosMeses(Math.max(mesesSerie, mesesVelocidad), ahora);
  const porMes = new Map<string, PuntoMensual>(meses.map(m => [m, { mes: m, ventas: 0, ufVentas: 0, escrituras: 0 }]));
  for (const u of vendidosDeptos) {
    const f = parseFechaFlexible(u.fechaPromesa) ?? parseFechaFlexible(u.fechaEscritura);
    const punto = f ? porMes.get(bucketMes(f)) : undefined;
    if (punto) { punto.ventas++; punto.ufVentas += Number(u.precioVenta) || 0; }
    if (esEscriturado(u.estado)) {
      const fe = parseFechaFlexible(u.fechaEscritura);
      const pe = fe ? porMes.get(bucketMes(fe)) : undefined;
      if (pe) pe.escrituras++;
    }
  }
  const serieCompleta = meses.map(m => porMes.get(m)!);
  const ventanaVel = serieCompleta.slice(-mesesVelocidad);
  const velocidadMensual = ventanaVel.reduce((a, p) => a + p.ventas, 0) / mesesVelocidad;
  const velocidadUfMensual = ventanaVel.reduce((a, p) => a + p.ufVentas, 0) / mesesVelocidad;

  // ── Cobranza: sobre todo lo tomado (la reserva también se cobra).
  let recaudado = 0, planComprometido = 0, vencido = 0;
  const morosas: KpisGestion['morosas'] = [];
  for (const u of tomadosTodos) {
    recaudado += sumarPagado(u.planPagos);
    planComprometido += sumarComprometido(u.planPagos);
    const v = cuotasVencidas(u, ahora);
    if (v.cuotas > 0) { vencido += v.monto; morosas.push({ unit: u, vencido: v.monto, cuotas: v.cuotas }); }
  }
  morosas.sort((a, b) => b.vencido - a.vencido);
  const ufTomada = sumarUF(tomadosTodos);

  // ── Escrituración
  const escrituradas = deptos.filter(u => esEscriturado(u.estado));
  const promesadas = deptos.filter(u => u.estado === 'Promesado');
  const plazos = escrituradas
    .map(u => {
      const p = parseFechaFlexible(u.fechaPromesa);
      const e = parseFechaFlexible(u.fechaEscritura);
      return p && e && e >= p ? (e.getTime() - p.getTime()) / 86_400_000 : null;
    })
    .filter((d): d is number => d !== null);

  return {
    comercial: {
      totalDeptos: deptos.length,
      disponibles: disponibles.length,
      reservadas: deptos.filter(u => u.estado === 'Reservado').length,
      vendidas: vendidosDeptos.length,
      pctVendido: pct(vendidosDeptos.length, deptos.length),
      ufVendida: sumarUF(vendidosTodos),
      ufTotalProyecto: sumarUF(units),
      pctUfVendida: pct(sumarUF(vendidosTodos), sumarUF(units)),
      ufM2Vendido: ufPorM2(vendidosDeptos),
      ufM2Stock: ufPorM2(deptos.filter(u => u.estado === 'Disponible' || u.estado === 'Reservado')),
      velocidadMensual,
      velocidadUfMensual,
      mesesParaAgotar: velocidadMensual > 0 ? disponibles.length / velocidadMensual : null,
      serie: serieCompleta.slice(-mesesSerie),
    },
    cobranza: {
      recaudado,
      planComprometido,
      porRecaudarPlan: Math.max(0, planComprometido - recaudado),
      vencido,
      unidadesConVencido: morosas.length,
      saldoSinPlan: Math.max(0, ufTomada - planComprometido),
      pctRecaudado: pct(recaudado, ufTomada),
    },
    escrituracion: {
      escrituradas: escrituradas.length,
      ufEscriturada: sumarUF(units.filter(u => esEscriturado(estadoDe(u)))),
      porEscriturar: promesadas.length,
      ufPorEscriturar: sumarUF(units.filter(u => estadoDe(u) === 'Promesado')),
      conCreditoAprobado: promesadas.filter(u => parseFechaFlexible(u.fechaAprobacionCredito)).length,
      plazoPromedioDias: plazos.length ? Math.round(plazos.reduce((a, b) => a + b, 0) / plazos.length) : null,
      pctEscriturado: pct(escrituradas.length, deptos.length),
    },
    morosas,
  };
}

// ── Metas del proyecto ────────────────────────────────────────────────────────

export interface MetasProyecto {
  metaUf: number | null;
  fechaObjetivoVenta: string | null; // AAAA-MM-DD
}

export type EstadoMeta = 'sin-meta' | 'cumplida' | 'adelantado' | 'en-ritmo' | 'atrasado' | 'vencida';

export interface AvanceMeta {
  estado: EstadoMeta;
  metaUf: number | null;
  pctMetaUf: number | null;        // UF vendida / meta, 0..100+
  ufFaltante: number | null;
  mesesRestantes: number | null;   // hasta la fecha objetivo; null sin fecha
  unidadesRestantes: number;       // deptos sin vender (disponibles + reservados)
  velocidadRequerida: number | null;   // deptos/mes para llegar a la fecha
  ufRequeridaMes: number | null;       // UF/mes para llegar a la meta en la fecha
  fechaProyectadaFin: Date | null;     // al ritmo actual; null si velocidad 0
}

/** Margen bajo el cual "en ritmo" pasa a "atrasado": 10% bajo la velocidad requerida. */
const TOLERANCIA_RITMO = 0.9;

/** Meses (fraccionarios, base 30,44 días) entre hoy y la fecha objetivo. */
function mesesHasta(fecha: Date, ahora: Date): number {
  return (fecha.getTime() - ahora.getTime()) / (30.44 * 86_400_000);
}

/**
 * Avance contra las metas. El ritmo se juzga en UNIDADES (velocidad real vs requerida para
 * vender lo que queda antes de la fecha objetivo); la meta UF se informa como % logrado y
 * UF/mes requeridas. Sin fecha objetivo no hay ritmo que juzgar: solo % de meta.
 */
export function calcularAvanceMeta(k: KpisGestion, metas: MetasProyecto, ahora: Date): AvanceMeta {
  const c = k.comercial;
  const unidadesRestantes = c.totalDeptos - c.vendidas;
  const metaUf = metas.metaUf && metas.metaUf > 0 ? metas.metaUf : null;
  const fecha = parseFechaFlexible(metas.fechaObjetivoVenta);
  const mesesRestantes = fecha ? mesesHasta(fecha, ahora) : null;

  const ufFaltante = metaUf !== null ? Math.max(0, metaUf - c.ufVendida) : null;
  const fechaProyectadaFin = c.velocidadMensual > 0
    ? new Date(ahora.getTime() + (unidadesRestantes / c.velocidadMensual) * 30.44 * 86_400_000)
    : null;

  const base = {
    metaUf,
    pctMetaUf: metaUf !== null ? Math.round((c.ufVendida / metaUf) * 1000) / 10 : null,
    ufFaltante,
    mesesRestantes,
    unidadesRestantes,
    fechaProyectadaFin: unidadesRestantes === 0 ? null : fechaProyectadaFin,
  };

  if (metaUf === null && !fecha) {
    return { ...base, estado: 'sin-meta', velocidadRequerida: null, ufRequeridaMes: null };
  }
  const metaUfCumplida = metaUf !== null && c.ufVendida >= metaUf;
  if (unidadesRestantes === 0 || (metaUfCumplida && !fecha)) {
    return { ...base, estado: 'cumplida', velocidadRequerida: 0, ufRequeridaMes: 0 };
  }
  if (mesesRestantes === null) {
    // Meta UF sin fecha: no hay ritmo requerido que comparar.
    return { ...base, estado: 'sin-meta', velocidadRequerida: null, ufRequeridaMes: null };
  }
  if (mesesRestantes <= 0) {
    return { ...base, estado: metaUfCumplida ? 'cumplida' : 'vencida', velocidadRequerida: null, ufRequeridaMes: null };
  }

  const velocidadRequerida = unidadesRestantes / mesesRestantes;
  const ufRequeridaMes = ufFaltante !== null ? ufFaltante / mesesRestantes : null;
  const ratio = c.velocidadMensual / velocidadRequerida;
  const estado: EstadoMeta = metaUfCumplida ? 'cumplida'
    : ratio >= 1.1 ? 'adelantado'
    : ratio >= TOLERANCIA_RITMO ? 'en-ritmo'
    : 'atrasado';
  return { ...base, estado, velocidadRequerida, ufRequeridaMes };
}

// ── Flujo en un período ───────────────────────────────────────────────────────

export interface FlujoPeriodo {
  promesas: number;
  ufPromesas: number;
  escrituras: number;
  ufEscrituras: number;
  recaudado: number; // cuotas pagadas con fecha de pago (real, o la programada) en la ventana
}

const dentro = (f: Date | null, v: [Date, Date]) => f !== null && f >= v[0] && f < v[1];

/**
 * Lo que pasó DENTRO de la ventana [desde, hasta): promesas firmadas, escrituras y
 * recaudación. Usa las fechas de hito de los departamentos (no el estado actual): una
 * promesa de marzo que hoy está escriturada cuenta como promesa de marzo.
 */
export function calcularFlujoPeriodo(units: RealEstateUnit[], ventana: [Date, Date]): FlujoPeriodo {
  const deptos = units.filter(u => u.type === 'Departamento');
  const vendidos = deptos.filter(u => esComprometido(u.estado));
  const promesas = vendidos.filter(u => dentro(parseFechaFlexible(u.fechaPromesa) ?? parseFechaFlexible(u.fechaEscritura), ventana));
  const escrituras = deptos.filter(u => esEscriturado(u.estado) && dentro(parseFechaFlexible(u.fechaEscritura), ventana));

  let recaudado = 0;
  for (const u of units) {
    for (const p of u.planPagos ?? []) {
      if (!p || p.status !== 'Pagado') continue;
      const f = parseFechaFlexible(p.fechaPagoReal) ?? parseFechaFlexible(p.date);
      if (!dentro(f, ventana)) continue;
      const m = parsearMonto(p.amount);
      if (m !== null) recaudado += m;
    }
  }
  return {
    promesas: promesas.length, ufPromesas: sumarUF(promesas),
    escrituras: escrituras.length, ufEscrituras: sumarUF(escrituras),
    recaudado,
  };
}

// ── Proceso de venta: tiempos, desistimientos y descuentos ────────────────────

export interface ProcesoVenta {
  reservaAPromesaDias: number | null;  // promedio, deptos con ambas fechas
  promesaAEscrituraDias: number | null;
  reservasVigentes: number;
  reservasVencidas: number;            // Reservado con reservaExpira ya pasada
  clientes: number;
  desistidos: number;
  cerrados: number;
  tasaDesistimiento: number | null;    // desistidos / (cerrados + desistidos), 0..100
  unidadesConDescuento: number;        // vendidas bajo precio de lista
  ufCedida: number;                    // Σ (lista − venta) en lo vendido
  descuentoPromedioPct: number | null; // ufCedida / Σ lista de lo vendido, 0..100
}

const promedioDias = (pares: Array<[Date | null, Date | null]>): number | null => {
  const dias = pares
    .filter((p): p is [Date, Date] => p[0] !== null && p[1] !== null && p[1] >= p[0])
    .map(([a, b]) => (b.getTime() - a.getTime()) / 86_400_000);
  return dias.length ? Math.round(dias.reduce((s, d) => s + d, 0) / dias.length) : null;
};

/**
 * `clients` debe venir ya filtrado al proyecto. El descuento se mide contra el precio de
 * lista ORIGINAL (precioListaOriginal guarda la lista previa a un ajuste masivo) para que
 * una rebaja general de la lista no se lea como descuento cero.
 */
export function calcularProcesoVenta(
  units: RealEstateUnit[], clients: Array<{ estado: string }>, ahora: Date,
): ProcesoVenta {
  const deptos = units.filter(u => u.type === 'Departamento');
  const vendidos = deptos.filter(u => esComprometido(u.estado));
  const reservados = deptos.filter(u => u.estado === 'Reservado');

  let ufCedida = 0, ufLista = 0, conDescuento = 0;
  for (const u of vendidos) {
    const lista = Number(u.precioListaOriginal ?? u.precioLista) || 0;
    const venta = Number(u.precioVenta) || 0;
    if (lista <= 0 || venta <= 0) continue;
    ufLista += lista;
    if (venta < lista) { ufCedida += lista - venta; conDescuento++; }
  }

  const desistidos = clients.filter(c => c.estado === 'Desistido').length;
  const cerrados = clients.filter(c => c.estado === 'Cerrado').length;

  return {
    reservaAPromesaDias: promedioDias(vendidos.map(u => [parseFechaFlexible(u.fechaReserva), parseFechaFlexible(u.fechaPromesa)])),
    promesaAEscrituraDias: promedioDias(deptos.filter(u => esEscriturado(u.estado))
      .map(u => [parseFechaFlexible(u.fechaPromesa), parseFechaFlexible(u.fechaEscritura)])),
    reservasVigentes: reservados.length,
    reservasVencidas: reservados.filter(u => {
      const exp = parseFechaFlexible(u.reservaExpira);
      return exp !== null && exp < ahora;
    }).length,
    clientes: clients.length,
    desistidos,
    cerrados,
    tasaDesistimiento: cerrados + desistidos > 0 ? Math.round((desistidos / (cerrados + desistidos)) * 1000) / 10 : null,
    unidadesConDescuento: conDescuento,
    ufCedida,
    descuentoPromedioPct: ufLista > 0 ? Math.round((ufCedida / ufLista) * 1000) / 10 : null,
  };
}
