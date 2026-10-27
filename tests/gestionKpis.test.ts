import { describe, it, expect } from 'vitest';
import { calcularKpisGestion, cuotasVencidas, ultimosMeses } from '../src/utils/gestionKpis';
import { RealEstateUnit, PaymentItem } from '../src/types';

const unidad = (over: Partial<RealEstateUnit> = {}): RealEstateUnit => ({
  id: over.id ?? 'u1',
  projectId: 'p1',
  numero: over.numero ?? '101',
  type: over.type ?? 'Departamento',
  estado: over.estado ?? 'Disponible',
  bodegas: over.bodegas ?? [],
  estacionamientos: over.estacionamientos ?? [],
  precioLista: over.precioLista ?? 1000,
  precioVenta: over.precioVenta ?? 1000,
  pie: 0, bonoDescuento: 0, reservaMonto: 0, creditoHipotecario: 0,
  totalPagado: 0, saldoPorPagar: 0, planPagos: over.planPagos ?? [], observaciones: '',
  ...over,
});

const cuota = (amount: string, status: PaymentItem['status'], date = ''): PaymentItem =>
  ({ uid: Math.random().toString(), id: 'Cuota', date, amount, status });

const AHORA = new Date(2026, 9, 15); // 15-10-2026

describe('ultimosMeses', () => {
  it('devuelve los n meses terminando en el actual, cruzando el año', () => {
    expect(ultimosMeses(3, new Date(2026, 0, 10))).toEqual(['2025-11', '2025-12', '2026-01']);
  });
});

describe('cuotasVencidas', () => {
  it('cuenta pendientes con fecha pasada y las marcadas Atrasado; ignora pagadas y futuras', () => {
    const u = unidad({
      planPagos: [
        cuota('100', 'Pagado', '01-01-2026'),
        cuota('50', 'Pendiente', '01-09-2026'),
        cuota('30', 'Atrasado', ''),
        cuota('70', 'Pendiente', '01-12-2026'),
      ],
    });
    expect(cuotasVencidas(u, AHORA)).toEqual({ monto: 80, cuotas: 2 });
  });
});

describe('calcularKpisGestion', () => {
  const units = [
    unidad({ id: 'a', estado: 'Disponible', superficie: 50, precioVenta: 2500 }),
    unidad({ id: 'b', estado: 'Reservado', superficie: 50, precioVenta: 2500, planPagos: [cuota('20', 'Pagado')] }),
    unidad({
      id: 'c', estado: 'Promesado', superficie: 40, precioVenta: 2000, fechaPromesa: '2026-09-10',
      fechaAprobacionCredito: '2026-10-01',
      planPagos: [cuota('200', 'Pagado'), cuota('100', 'Pendiente', '2026-09-30'), cuota('100', 'Pendiente', '2026-12-30')],
    }),
    unidad({
      id: 'd', estado: 'Escriturado', superficie: 60, precioVenta: 3000,
      fechaPromesa: '2026-06-01', fechaEscritura: '2026-07-01', planPagos: [cuota('3000', 'Pagado')],
    }),
    unidad({ id: 'e1', type: 'Estacionamiento', numero: 'E1', precioVenta: 300 }),
  ];
  // El estacionamiento cuelga del depto escriturado: hereda su estado.
  units[3].estacionamientos = ['E1'];
  const k = calcularKpisGestion(units, AHORA);

  it('avance comercial: vendidas = promesado + escriturado (solo deptos)', () => {
    expect(k.comercial.totalDeptos).toBe(4);
    expect(k.comercial.vendidas).toBe(2);
    expect(k.comercial.pctVendido).toBe(50);
    expect(k.comercial.ufVendida).toBe(2000 + 3000 + 300);
  });

  it('UF/m² vendido vs stock', () => {
    expect(k.comercial.ufM2Vendido).toBeCloseTo(5000 / 100);
    expect(k.comercial.ufM2Stock).toBeCloseTo(5000 / 100);
  });

  it('velocidad = ventas de los últimos 6 meses / 6', () => {
    expect(k.comercial.velocidadMensual).toBeCloseTo(2 / 6);
    expect(k.comercial.mesesParaAgotar).toBeCloseTo(1 / (2 / 6));
    const sep = k.comercial.serie.find(p => p.mes === '2026-09')!;
    expect(sep.ventas).toBe(1);
    expect(k.comercial.serie.find(p => p.mes === '2026-07')!.escrituras).toBe(1);
  });

  it('cobranza: recaudado, por recaudar del plan, vencido y saldo sin plan', () => {
    expect(k.cobranza.recaudado).toBe(20 + 200 + 3000);
    expect(k.cobranza.planComprometido).toBe(20 + 400 + 3000);
    expect(k.cobranza.porRecaudarPlan).toBe(200);
    expect(k.cobranza.vencido).toBe(100);
    expect(k.cobranza.unidadesConVencido).toBe(1);
    expect(k.morosas[0].unit.id).toBe('c');
    // UF tomada = 2500 + 2000 + 3000 + 300
    expect(k.cobranza.saldoSinPlan).toBe(7800 - 3420);
  });

  it('escrituración: plazo promesa → escritura y crédito aprobado', () => {
    expect(k.escrituracion.escrituradas).toBe(1);
    expect(k.escrituracion.ufEscriturada).toBe(3300);
    expect(k.escrituracion.porEscriturar).toBe(1);
    expect(k.escrituracion.conCreditoAprobado).toBe(1);
    expect(k.escrituracion.plazoPromedioDias).toBe(30);
  });

  it('sin ventas recientes no inventa un plazo para agotar stock', () => {
    const k2 = calcularKpisGestion([unidad()], AHORA);
    expect(k2.comercial.velocidadMensual).toBe(0);
    expect(k2.comercial.mesesParaAgotar).toBeNull();
  });
});
