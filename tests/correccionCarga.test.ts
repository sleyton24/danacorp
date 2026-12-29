import { describe, it, expect } from 'vitest';
import {
  validarCambioVinculos, unidadesALiberar, normalizarPrograma, diferencias,
  motivosNoLimpio, planificarReimportacion, type UnidadCarga,
} from '../correccionCarga';

// Reglas de la corrección de unidades mal cargadas (correccionCarga.ts). Funciones puras:
// los casos replican los errores reales de la carga de modelos.

const u = (over: Partial<UnidadCarga> & Record<string, unknown>): UnidadCarga & Record<string, unknown> => ({
  id: over.id ?? `${over.type ?? 'Departamento'}-${over.numero ?? '101'}`,
  type: 'Departamento', numero: '101', estado: 'Disponible', clienteId: null,
  bodegas: [], estacionamientos: [],
  ...over,
});

describe('validarCambioVinculos', () => {
  const bodega12 = u({ type: 'Bodega', numero: '12', estado: 'Libre Asignación' });
  const estac12 = u({ type: 'Estacionamiento', numero: '12', estado: 'Libre Asignación' });

  it('permite quitar un estacionamiento mal asignado aunque exista una bodega con el mismo número', () => {
    const depto = u({ estacionamientos: ['12'] });
    expect(validarCambioVinculos(depto, { bodegas: [], estacionamientos: [] }, [depto, bodega12, estac12])).toEqual([]);
  });

  it('permite quitar un vínculo a una unidad que ni siquiera existe', () => {
    const depto = u({ estacionamientos: ['99'] });
    expect(validarCambioVinculos(depto, { bodegas: [], estacionamientos: [] }, [depto])).toEqual([]);
  });

  it('no acepta como estacionamiento un número que solo existe como bodega', () => {
    const depto = u({});
    const errores = validarCambioVinculos(depto, { bodegas: [], estacionamientos: ['12'] }, [depto, bodega12]);
    expect(errores).toEqual(['Estacionamiento 12 no existe en el proyecto.']);
  });

  it('rechaza una unidad ya vinculada a otro departamento', () => {
    const otro = u({ id: 'd2', numero: '202', bodegas: ['12'] });
    const depto = u({});
    const errores = validarCambioVinculos(depto, { bodegas: ['12'], estacionamientos: [] }, [depto, otro, bodega12]);
    expect(errores).toEqual(['Bodega 12 ya está vinculado al Depto 202.']);
  });

  it('rechaza una unidad bloqueada', () => {
    const bloqueada = u({ type: 'Estacionamiento', numero: '12', estado: 'Bloqueado' });
    const depto = u({});
    expect(validarCambioVinculos(depto, { bodegas: [], estacionamientos: ['12'] }, [depto, bloqueada])[0]).toContain('bloqueado');
  });

  it('rechaza una unidad vendida por separado', () => {
    const vendido = u({ type: 'Estacionamiento', numero: '12', estado: 'Promesado', clienteId: 'c1' });
    const depto = u({});
    expect(validarCambioVinculos(depto, { bodegas: [], estacionamientos: ['12'] }, [depto, vendido])[0]).toContain('vendido');
  });

  it.each(['Promesado', 'Escriturado'])('bloquea cambios de vínculos en un depto %s', (estado) => {
    const depto = u({ estado, estacionamientos: ['12'] });
    const errores = validarCambioVinculos(depto, { bodegas: [], estacionamientos: [] }, [depto, estac12]);
    expect(errores[0]).toContain(estado);
  });

  it('no valida nada si los vínculos no cambian (aunque el depto esté Escriturado)', () => {
    const depto = u({ estado: 'Escriturado', estacionamientos: ['12', '13'] });
    expect(validarCambioVinculos(depto, { bodegas: [], estacionamientos: ['13', '12'] }, [depto])).toEqual([]);
  });

  it('Reservado no bloquea', () => {
    const depto = u({ estado: 'Reservado' });
    expect(validarCambioVinculos(depto, { bodegas: [], estacionamientos: ['12'] }, [depto, estac12])).toEqual([]);
  });
});

describe('unidadesALiberar', () => {
  it('devuelve las unidades quitadas que estaban en estado Asignado', () => {
    const asignado = u({ id: 'e1', type: 'Estacionamiento', numero: '12', estado: 'Asignado' });
    const libre = u({ id: 'b1', type: 'Bodega', numero: '12', estado: 'Libre Asignación' });
    const ids = unidadesALiberar({ bodegas: ['12'], estacionamientos: ['12'] }, { bodegas: [], estacionamientos: [] }, [asignado, libre]);
    expect(ids).toEqual(['e1']);
  });
});

describe('normalizarPrograma', () => {
  it('trunca superficies a 2 decimales, acepta coma decimal y deja vacíos en null', () => {
    const { valores, errores } = normalizarPrograma({ superficie: '65,559', terraza: '', piso: '-1', orientacion: ' Norte ' });
    expect(errores).toEqual([]);
    expect(valores).toEqual({ superficie: 65.55, terraza: null, piso: -1, orientacion: 'Norte' });
  });

  it('rechaza dormitorios no enteros o negativos', () => {
    expect(normalizarPrograma({ dormitorios: '2.5' }).errores).toHaveLength(1);
    expect(normalizarPrograma({ banos: -1 }).errores).toHaveLength(1);
  });

  it('ignora campos fuera del programa (observaciones es bitácora)', () => {
    expect(normalizarPrograma({ observaciones: 'x', precioLista: 1 }).valores).toEqual({});
  });
});

describe('diferencias', () => {
  it('trata null y undefined como iguales', () => {
    expect(diferencias({ terraza: null }, { terraza: undefined })).toEqual([]);
    expect(diferencias({ piso: 2 }, { piso: 3 })).toEqual([{ campo: 'piso', antes: 2, despues: 3 }]);
  });
});

describe('motivosNoLimpio', () => {
  const cero = { clientes: 0, unidadesConCliente: 0, unidadesVendidas: 0, cotizaciones: 0, solicitudesDescuento: 0, solicitudesAprobacion: 0 };
  it('limpio cuando todo está en cero', () => expect(motivosNoLimpio(cero)).toEqual([]));
  it('un solo cliente basta para bloquear', () => expect(motivosNoLimpio({ ...cero, clientes: 1 })).toHaveLength(1));
});

describe('planificarReimportacion', () => {
  const proyecto = () => [
    u({ id: 'd1', numero: '101', superficie: 50, piso: 1, precioLista: 3000, estacionamientos: ['12'] }),
    u({ id: 'e12', type: 'Estacionamiento', numero: '12', estado: 'Asignado', precioLista: 300 }),
    u({ id: 'e13', type: 'Estacionamiento', numero: '13', estado: 'Libre Asignación', precioLista: 300 }),
    u({ id: 'b12', type: 'Bodega', numero: '12', estado: 'Libre Asignación', precioLista: 80 }),
  ];

  it('arma los cambios de programa, precio y vínculos, y libera lo que queda sin depto', () => {
    const plan = planificarReimportacion([
      { type: 'Departamento', numero: '101', precioLista: 3100, superficie: 55.5, piso: 1, estacionamientos: ['13'], bodegas: ['12'] },
    ], proyecto());
    expect(plan.errores).toEqual([]);
    expect(plan.cambios).toHaveLength(1);
    expect(plan.cambios[0].valores).toEqual({
      superficie: 55.5, precioLista: 3100, bodegas: ['12'], estacionamientos: ['13'],
      // columnas vacías en el Excel = sin dato (igual que en la carga original)
    });
    expect(plan.liberadas).toEqual(['e12']);
    expect(plan.noIncluidas).toBe(3);
  });

  it('una celda vacía deja el campo en null', () => {
    const plan = planificarReimportacion([
      { type: 'Departamento', numero: '101', precioLista: 3000, superficie: 50, piso: undefined, estacionamientos: ['12'] },
    ], proyecto());
    expect(plan.cambios[0].cambios).toEqual([{ campo: 'piso', antes: 1, despues: null }]);
  });

  it('no crea unidades: una fila inexistente es error', () => {
    const plan = planificarReimportacion([{ type: 'Departamento', numero: '999', precioLista: 1 }], proyecto());
    expect(plan.errores[0]).toContain('no existe');
  });

  it('detecta un estacionamiento que queda en dos departamentos', () => {
    const p = [...proyecto(), u({ id: 'd2', numero: '102' })];
    const plan = planificarReimportacion([
      { type: 'Departamento', numero: '102', precioLista: 1, estacionamientos: ['12'] },
    ], p);
    expect(plan.errores).toContain('Estacionamiento 12 queda vinculado a los Deptos 101 y 102.');
  });

  it('mover un estacionamiento de un depto a otro no lo libera', () => {
    const p = [...proyecto(), u({ id: 'd2', numero: '102' })];
    const plan = planificarReimportacion([
      { type: 'Departamento', numero: '101', precioLista: 3000, superficie: 50, piso: 1, estacionamientos: [] },
      { type: 'Departamento', numero: '102', precioLista: 1, estacionamientos: ['12'] },
    ], p);
    expect(plan.errores).toEqual([]);
    expect(plan.liberadas).toEqual([]);
  });

  it('una fila repetida es error', () => {
    const fila = { type: 'Bodega', numero: '12', precioLista: 80 };
    expect(planificarReimportacion([fila, fila], proyecto()).errores[0]).toContain('más de una vez');
  });
});
