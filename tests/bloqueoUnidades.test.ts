import { describe, it, expect } from 'vitest';
import {
  clasificarSecundariasParaBloqueo, estaBloqueada, esOfertable, esUnidadSecundaria,
  type UnidadParaBloqueo,
} from '../bloqueoUnidades';

const u = (over: Partial<UnidadParaBloqueo> & Pick<UnidadParaBloqueo, 'id' | 'type' | 'numero'>): UnidadParaBloqueo => ({
  estado: 'Libre Asignación',
  clienteId: null,
  bodegas: [],
  estacionamientos: [],
  ...over,
});

describe('clasificarSecundariasParaBloqueo', () => {
  it('bloquea solo secundarias disponibles y sin vínculo', () => {
    const unidades: UnidadParaBloqueo[] = [
      u({ id: 'd212', type: 'Departamento', numero: '212', estado: 'Promesado', bodegas: ['107'], estacionamientos: ['102'] }),
      u({ id: 'd101', type: 'Departamento', numero: '101', estado: 'Disponible' }),
      u({ id: 'e102', type: 'Estacionamiento', numero: '102' }),
      u({ id: 'b107', type: 'Bodega', numero: '107' }),
      u({ id: 'e103', type: 'Estacionamiento', numero: '103' }),
      u({ id: 'b108', type: 'Bodega', numero: '108', estado: 'Disponible' }),
      u({ id: 'e201', type: 'Estacionamiento', numero: '201', estado: 'Reservado', clienteId: 'c1' }),
      u({ id: 'b201', type: 'Bodega', numero: '201', estado: 'Bloqueado' }),
    ];
    const { aBloquear, omitidas } = clasificarSecundariasParaBloqueo(unidades);
    expect(aBloquear.map(x => `${x.type} ${x.numero}`)).toEqual(['Bodega 108', 'Estacionamiento 103']);
    expect(omitidas.find(x => x.id === 'e102')?.motivo).toBe('vinculada');
    expect(omitidas.find(x => x.id === 'b107')?.motivo).toBe('vinculada');
    expect(omitidas.find(x => x.id === 'e201')?.motivo).toBe('con-cliente');
    expect(omitidas.find(x => x.id === 'b201')?.motivo).toBe('ya-bloqueada');
    expect(omitidas.find(x => x.id === 'd212')?.motivo).toBe('no-secundaria');
  });

  it('es idempotente: lo ya bloqueado no vuelve a entrar', () => {
    const unidades = [u({ id: 'e1', type: 'Estacionamiento', numero: '1', estado: 'Bloqueado' })];
    expect(clasificarSecundariasParaBloqueo(unidades).aBloquear).toEqual([]);
  });
});

describe('helpers de estado', () => {
  it('reconoce bloqueo, oferta y tipo secundario', () => {
    expect(estaBloqueada('Bloqueado')).toBe(true);
    expect(esOfertable('Libre Asignación')).toBe(true);
    expect(esOfertable('Bloqueado')).toBe(false);
    expect(esUnidadSecundaria('Bodega')).toBe(true);
    expect(esUnidadSecundaria('Departamento')).toBe(false);
  });
});
