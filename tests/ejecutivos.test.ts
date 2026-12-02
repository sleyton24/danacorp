import { describe, it, expect } from 'vitest';
import { ejecutivosParaUnidad, opcionesReasignacion } from '../src/utils/ejecutivos';
import type { User } from '../src/types';

const u = (o: Partial<User> & { id: string; role: User['role'] }): User => ({ name: o.id, email: `${o.id}@t.cl`, ...o });

const ventasDemo = u({ id: 'v-demo', role: 'Ventas', assignedProjectIds: ['p1'] });
const romina = u({ id: 'romina', role: 'Supervisor', recibeLeads: true });
const tatiana = u({ id: 'tatiana', role: 'Supervisor', recibeLeads: true });
const sole = u({ id: 'sole', role: 'Supervisor' });
const jefe = u({ id: 'jefe', role: 'JefeSala', recibeLeads: true, assignedProjectIds: ['amu'] });
const lectura = u({ id: 'lect', role: 'Lectura', activo: false });
const inactiva = u({ id: 'inact', role: 'Supervisor', recibeLeads: true, activo: false });
const todos = [ventasDemo, romina, tatiana, sole, jefe, lectura, inactiva];

describe('ejecutivosParaUnidad', () => {
  it('incluye Ventas del proyecto y a quienes reciben leads; excluye inactivos y a quien no recibe', () => {
    const ids = ejecutivosParaUnidad(todos, 'amu').map(x => x.id).sort();
    expect(ids).toEqual(['jefe', 'romina', 'tatiana']);
  });
  it('un Ventas solo aparece en sus proyectos', () => {
    expect(ejecutivosParaUnidad(todos, 'p1').map(x => x.id)).toContain('v-demo');
    expect(ejecutivosParaUnidad(todos, 'amu').map(x => x.id)).not.toContain('v-demo');
  });
  it('si nadie calza con el proyecto, ofrece la lista completa (comportamiento previo)', () => {
    const solo = [ventasDemo, jefe];
    expect(ejecutivosParaUnidad(solo, 'otro').map(x => x.id).sort()).toEqual(['jefe', 'v-demo']);
  });
  it('sin nadie marcado, sigue funcionando como antes: solo los Ventas', () => {
    const sinMarcas = todos.map(x => ({ ...x, recibeLeads: false }));
    expect(ejecutivosParaUnidad(sinMarcas, 'p1').map(x => x.id)).toEqual(['v-demo']);
  });
  it('el ejecutivo ya asignado siempre aparece, aunque no cumpla las reglas', () => {
    expect(ejecutivosParaUnidad(todos, 'amu', 'sole').map(x => x.id)).toContain('sole');
  });
});

describe('opcionesReasignacion', () => {
  it('separa a quienes reciben leads del resto y deja fuera inactivos y solo lectura', () => {
    const r = opcionesReasignacion(todos, { projectId: 'amu' });
    expect(r.reciben.map(x => x.id).sort()).toEqual(['jefe', 'romina', 'tatiana']);
    expect(r.otros.map(x => x.id)).toEqual(['sole']);
  });
  it('un JefeSala/Ventas solo aparece si tiene el proyecto', () => {
    expect(opcionesReasignacion(todos, { projectId: 'otro' }).reciben.map(x => x.id)).not.toContain('jefe');
  });
  it('el ejecutivo actual queda en el primer grupo aunque ya no cumpla', () => {
    const r = opcionesReasignacion(todos, { projectId: 'amu', ejecutivoId: 'inact' });
    expect(r.reciben.map(x => x.id)).toContain('inact');
  });
});
