import { describe, it, expect } from 'vitest';
import { parsearMonto as parsearServidor, saldosDePlan, leerPlan } from '../planPagos';
import { parsearMonto as parsearFront, sumarPagado, sumarComprometido } from '../src/utils/analytics';
import type { PaymentItem } from '../src/types';

// planPagos.ts (servidor) reimplementa la regla de src/utils/analytics.ts (frontend)
// porque server.ts no importa de src/. Estos tests fijan que las dos den lo mismo.

const MONTOS: unknown[] = [
  '1.234,5', '1234,5', '1.234', '12.5', '1,5', '1.234.567', '-50', ' 100 UF', 'UF 2.000,25',
  '', ' ', '-', '.', ',', 'abc', '0', '0,0', 100, 12.75, -3, NaN, Infinity, null, undefined, {}, [],
];

describe('paridad servidor ↔ frontend', () => {
  it('parsearMonto da el mismo resultado para cada formato', () => {
    for (const m of MONTOS) expect([m, parsearServidor(m)]).toEqual([m, parsearFront(m)]);
  });

  it('saldosDePlan coincide con sumarPagado / sumarComprometido (como guarda UnitDetail)', () => {
    const plan = MONTOS.map((amount, i) => ({
      uid: String(i), id: `C${i}`, date: '', amount, status: (['Pagado', 'Pendiente', 'Atrasado'] as const)[i % 3],
    })) as unknown as PaymentItem[];
    const s = saldosDePlan(plan);
    expect(s.totalPagado).toBe(sumarPagado(plan));
    expect(s.saldoPorPagar).toBe(Math.round((sumarComprometido(plan) - sumarPagado(plan)) * 100) / 100);
  });
});

describe('saldosDePlan', () => {
  it('acepta el plan como string JSON (como viene de la BD)', () => {
    const plan = JSON.stringify([{ amount: '100', status: 'Pagado' }, { amount: '50,5', status: 'Pendiente' }]);
    expect(saldosDePlan(plan)).toEqual({ totalPagado: 100, saldoPorPagar: 50.5 });
  });

  it('un plan vacío o corrupto da 0 / 0, sin lanzar', () => {
    for (const p of [null, undefined, '', '[]', '{no json', '{"a":1}', 42]) {
      expect(saldosDePlan(p)).toEqual({ totalPagado: 0, saldoPorPagar: 0 });
    }
    expect(leerPlan('{no json')).toEqual([]);
  });
});
