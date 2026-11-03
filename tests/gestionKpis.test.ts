import { describe, it, expect } from 'vitest';
import { calcularKpisGestion, cuotasVencidas, ultimosMeses, calcularAvanceMeta, calcularFlujoPeriodo, calcularProcesoVenta } from '../src/utils/gestionKpis';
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

describe('calcularAvanceMeta', () => {
  // 10 deptos de 1000 UF; 4 vendidos con promesa en los últimos 6 meses → 4/6 u/mes.
  const deptos = Array.from({ length: 10 }, (_, i) => unidad({
    id: `d${i}`, numero: String(100 + i), precioVenta: 1000,
    estado: i < 4 ? 'Promesado' : 'Disponible',
    fechaPromesa: i < 4 ? `2026-0${6 + (i % 3)}-15` : undefined,
  }));
  const k = calcularKpisGestion(deptos, AHORA);

  it('sin metas no juzga ritmo', () => {
    const a = calcularAvanceMeta(k, { metaUf: null, fechaObjetivoVenta: null }, AHORA);
    expect(a.estado).toBe('sin-meta');
    expect(a.velocidadRequerida).toBeNull();
    expect(a.unidadesRestantes).toBe(6);
  });

  it('% de meta UF y UF faltante', () => {
    const a = calcularAvanceMeta(k, { metaUf: 8000, fechaObjetivoVenta: null }, AHORA);
    expect(a.pctMetaUf).toBe(50);
    expect(a.ufFaltante).toBe(4000);
  });

  it('atrasado: quedan 6 deptos y ~3 meses, pero se venden 0,67/mes', () => {
    const a = calcularAvanceMeta(k, { metaUf: 10000, fechaObjetivoVenta: '2027-01-15' }, AHORA);
    expect(a.estado).toBe('atrasado');
    expect(a.velocidadRequerida!).toBeGreaterThan(1.9);
    expect(a.ufRequeridaMes!).toBeGreaterThan(1900);
    expect(a.fechaProyectadaFin).not.toBeNull();
  });

  it('adelantado: con 2 años de plazo la velocidad actual sobra', () => {
    const a = calcularAvanceMeta(k, { metaUf: null, fechaObjetivoVenta: '2028-10-15' }, AHORA);
    expect(a.estado).toBe('adelantado');
  });

  it('vencida: la fecha objetivo ya pasó sin cumplir la meta', () => {
    const a = calcularAvanceMeta(k, { metaUf: 10000, fechaObjetivoVenta: '2026-09-01' }, AHORA);
    expect(a.estado).toBe('vencida');
  });

  it('cumplida: la UF vendida ya alcanzó la meta', () => {
    const a = calcularAvanceMeta(k, { metaUf: 3000, fechaObjetivoVenta: '2027-01-15' }, AHORA);
    expect(a.estado).toBe('cumplida');
  });
});

describe('calcularFlujoPeriodo', () => {
  const units = [
    // Promesa en septiembre, escriturada en octubre: cuenta como promesa de septiembre.
    unidad({ id: 'a', estado: 'Escriturado', precioVenta: 2000, fechaPromesa: '2026-09-05', fechaEscritura: '2026-10-02',
      planPagos: [
        { ...cuota('100', 'Pagado', '2026-09-10'), fechaPagoReal: '2026-10-01' },
        cuota('50', 'Pagado', '2026-09-20'),
      ] }),
    unidad({ id: 'b', estado: 'Promesado', precioVenta: 1500, fechaPromesa: '2026-10-08' }),
  ];
  const septiembre: [Date, Date] = [new Date(2026, 8, 1), new Date(2026, 9, 1)];
  const octubre: [Date, Date] = [new Date(2026, 9, 1), new Date(2026, 10, 1)];

  it('promesas por fecha de promesa, escrituras por fecha de escritura', () => {
    expect(calcularFlujoPeriodo(units, septiembre)).toMatchObject({ promesas: 1, ufPromesas: 2000, escrituras: 0 });
    expect(calcularFlujoPeriodo(units, octubre)).toMatchObject({ promesas: 1, ufPromesas: 1500, escrituras: 1, ufEscrituras: 2000 });
  });

  it('recaudado usa la fecha de pago real si existe, si no la programada', () => {
    expect(calcularFlujoPeriodo(units, septiembre).recaudado).toBe(50);
    expect(calcularFlujoPeriodo(units, octubre).recaudado).toBe(100);
  });
});

describe('calcularProcesoVenta', () => {
  const units = [
    unidad({ id: 'a', estado: 'Escriturado', precioLista: 1000, precioVenta: 900,
      fechaReserva: '2026-01-01', fechaPromesa: '2026-01-11', fechaEscritura: '2026-03-12' }),
    unidad({ id: 'b', estado: 'Promesado', precioLista: 1000, precioListaOriginal: 1200, precioVenta: 1100,
      fechaReserva: '2026-05-01', fechaPromesa: '2026-05-31' }),
    unidad({ id: 'c', estado: 'Promesado', precioLista: 1000, precioVenta: 1000 }),
    unidad({ id: 'd', estado: 'Reservado', reservaExpira: '2026-10-01T12:00:00.000Z' }),
    unidad({ id: 'e', estado: 'Reservado', reservaExpira: '2026-12-01T12:00:00.000Z' }),
  ];
  const clientes = [{ estado: 'Cerrado' }, { estado: 'Cerrado' }, { estado: 'Cerrado' }, { estado: 'Desistido' }, { estado: 'Activo' }];
  const p = calcularProcesoVenta(units, clientes, AHORA);

  it('tiempos promedio entre hitos', () => {
    expect(p.reservaAPromesaDias).toBe(20); // (10 + 30) / 2
    expect(p.promesaAEscrituraDias).toBe(60);
  });

  it('reservas vencidas según reservaExpira', () => {
    expect(p.reservasVigentes).toBe(2);
    expect(p.reservasVencidas).toBe(1);
  });

  it('tasa de desistimiento sobre cerrados + desistidos', () => {
    expect(p.desistidos).toBe(1);
    expect(p.tasaDesistimiento).toBe(25);
  });

  it('descuento contra la lista original, solo en lo vendido', () => {
    expect(p.unidadesConDescuento).toBe(2);
    expect(p.ufCedida).toBe(100 + 100);
    expect(p.descuentoPromedioPct).toBeCloseTo((200 / 3200) * 100, 1);
  });
});

describe('filasReporte (exportación)', () => {
  it('incluye todas las secciones y no deja valores vacíos', async () => {
    const { filasReporte } = await import('../src/utils/exportarGestion');
    const us = [unidad({ id: 'x', estado: 'Promesado', fechaPromesa: '2026-09-01', superficie: 50 })];
    const k = calcularKpisGestion(us, AHORA);
    const metas = { metaUf: 5000, fechaObjetivoVenta: '2027-06-30' };
    const filas = filasReporte(k, calcularProcesoVenta(us, [], AHORA), metas, calcularAvanceMeta(k, metas, AHORA));
    expect(new Set(filas.map(f => f.seccion))).toEqual(new Set(['Avance comercial', 'Metas', 'Ingresos y cobranza', 'Escrituración', 'Proceso de venta']));
    expect(filas.every(f => f.valor.trim() !== '' && !/NaN|undefined|null/.test(f.valor))).toBe(true);
  });
});
