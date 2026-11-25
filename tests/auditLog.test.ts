import { describe, it, expect } from 'vitest';
import { mapAuditLogRow, AuditLogRow } from '../src/utils/auditLog';

const base: AuditLogRow = {
  id: 'a1', user_id: 'u1', user_name: 'Ana', user_role: 'Admin',
  action: '', entity_type: null, entity_id: null, description: null,
  created_at: '2026-11-10T12:00:00.000Z',
};

describe('mapAuditLogRow', () => {
  it('separa "Sección:Acción" de los eventos del frontend', () => {
    const e = mapAuditLogRow({ ...base, action: 'Inventario:Cambio Estado', entity_type: 'Inventario', entity_id: 'Depto 101', description: 'x' });
    expect(e).toMatchObject({ section: 'Inventario', action: 'Cambio Estado', target: 'Depto 101', details: 'x', timestamp: base.created_at, userName: 'Ana' });
  });

  it('traduce el entity_type de los eventos del servidor a una sección', () => {
    expect(mapAuditLogRow({ ...base, action: 'Asignación', entity_type: 'Unit', entity_id: 'f-d101' }))
      .toMatchObject({ section: 'Inventario', action: 'Asignación', target: 'f-d101' });
    expect(mapAuditLogRow({ ...base, action: 'Login', entity_type: 'Auth' }).section).toBe('Acceso');
    expect(mapAuditLogRow({ ...base, action: 'Otro', entity_type: 'Raro' }).section).toBe('Raro');
    expect(mapAuditLogRow({ ...base, action: 'Otro' }).section).toBe('Sistema');
  });

  it('no muestra UUIDs como objetivo y tolera nulos', () => {
    const e = mapAuditLogRow({ ...base, action: 'Login', entity_type: 'Auth', entity_id: '3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f', user_name: null });
    expect(e.target).toBeUndefined();
    expect(e.userName).toBe('—');
    expect(e.details).toBe('');
  });
});
