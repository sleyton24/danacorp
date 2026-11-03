/**
 * Totales de un plan de pagos, del lado del servidor. Mantiene units.total_pagado y
 * units.saldo_por_pagar en sincronía con plan_pagos en cada escritura: antes solo se
 * actualizaban cuando alguien abría la ficha en UnitDetail y guardaba, así que una
 * aprobación de cronograma o una consulta SQL directa (exportes, BI) veían saldos viejos.
 *
 * Es la MISMA regla que src/utils/analytics.ts (parsearMonto / sumarPagado /
 * sumarComprometido). server.ts no importa de src/, así que se reimplementa acá;
 * tests/planPagos.test.ts compara ambas implementaciones para que no se separen.
 */

export function parsearMonto(valor: unknown): number | null {
  if (typeof valor === 'number') return Number.isFinite(valor) ? valor : null;
  if (typeof valor !== 'string') return null;

  let s = valor.trim().replace(/[^\d,.-]/g, '');
  if (s === '' || s === '-' || s === '.' || s === ',') return null;

  const tienePunto = s.includes('.');
  const tieneComa = s.includes(',');
  if (tienePunto && tieneComa) {
    s = s.replace(/\./g, '').replace(',', '.');      // "1.234,5"
  } else if (tieneComa) {
    s = s.replace(',', '.');                         // "1234,5"
  } else if (tienePunto) {
    if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ''); // "1.234" = mil
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

type Cuota = { amount?: unknown; status?: unknown } | null | undefined;

/** Plan crudo de la BD (string JSON o array) → array de cuotas; nunca lanza. */
export function leerPlan(plan: unknown): Cuota[] {
  if (Array.isArray(plan)) return plan as Cuota[];
  if (typeof plan !== 'string' || plan.trim() === '') return [];
  try {
    const v = JSON.parse(plan);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** totalPagado = Σ cuotas 'Pagado'; saldoPorPagar = Σ todas − pagado (como UnitDetail). */
export function saldosDePlan(plan: unknown): { totalPagado: number; saldoPorPagar: number } {
  let pagado = 0, comprometido = 0;
  for (const c of leerPlan(plan)) {
    if (!c) continue;
    const m = parsearMonto(c.amount);
    if (m === null) continue;
    comprometido += m;
    if (c.status === 'Pagado') pagado += m;
  }
  // Mismo redondeo que UnitDetail al guardar: pagado tal cual, saldo a 2 decimales.
  return { totalPagado: pagado, saldoPorPagar: Math.round((comprometido - pagado) * 100) / 100 };
}
