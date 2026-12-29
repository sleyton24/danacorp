import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let adminToken = '';
let ventasToken = '';

async function login(email: string, password: string) {
  return request(app).post('/api/auth/login').send({ email, password });
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();

  const dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  await pool.query(
    'TRUNCATE units, clients, quotation_drafts, discount_requests, payment_plans, notifications, audit_logs, project_configs, projects, app_state, users RESTART IDENTITY CASCADE',
  );
  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  const srv = await import('../server');
  app = srv.app;

  adminToken = (await login('admin@danacorp.cl', 'admin123')).body.token;
  ventasToken = (await login('vendedor@danacorp.cl', 'vendedor123')).body.token;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('Estado Bloqueado — API', () => {
  const projectId = 'p-bloqueo';

  it('Admin bloquea una secundaria libre; Ventas no puede asignarla ni cotizarla', async () => {
    await request(app).post('/api/projects').set(auth(adminToken)).send({ id: projectId, nombre: 'Bloqueo Test' });
    const est = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId, type: 'Estacionamiento', numero: '103', precioLista: 300, estado: 'Libre Asignación' });
    expect(est.status).toBe(200);
    const unitId = est.body.id as string;

    const ventasBloquea = await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken))
      .send({ estado: 'Bloqueado' });
    expect(ventasBloquea.status).toBe(403);

    const bloqueo = await request(app).patch(`/api/units/${unitId}`).set(auth(adminToken))
      .send({ estado: 'Bloqueado' });
    expect(bloqueo.status).toBe(200);

    const cli = await request(app).post('/api/clients').set(auth(adminToken))
      .send({ projectId, nombre: 'Cliente Bloqueo', rut: '11.111.111-1' });
    const assign = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(adminToken))
      .send({ clienteId: cli.body.id });
    expect(assign.status).toBe(409);
    expect(assign.body.code).toBe('UNIDAD_BLOQUEADA');

    const draft = await request(app).post('/api/quotation-drafts').set(auth(adminToken))
      .send({ projectId, selectedUnits: [{ id: unitId, type: 'Estacionamiento', numero: '103', precioLista: 300 }] });
    expect(draft.status).toBe(409);
    expect(draft.body.code).toBe('UNIDAD_BLOQUEADA');
  });

  it('no bloquea una secundaria vinculada a un depto promesado y conserva el vínculo', async () => {
    const pid = 'p-bloqueo-vinculo';
    await request(app).post('/api/projects').set(auth(adminToken)).send({ id: pid, nombre: 'Vinculo 212' });
    await request(app).post('/api/units').set(auth(adminToken))
      .send({ id: 'd212', projectId: pid, type: 'Departamento', numero: '212', precioLista: 3000, estado: 'Promesado', estacionamientos: ['102'], bodegas: ['107'] });
    const est = await request(app).post('/api/units').set(auth(adminToken))
      .send({ id: 'e102', projectId: pid, type: 'Estacionamiento', numero: '102', precioLista: 300, estado: 'Libre Asignación' });

    const bloqueo = await request(app).patch(`/api/units/${est.body.id}`).set(auth(adminToken))
      .send({ estado: 'Bloqueado' });
    expect(bloqueo.status).toBe(409);

    const units = await request(app).get('/api/units').query({ projectId: pid }).set(auth(adminToken));
    const depto = (units.body as Array<Record<string, unknown>>).find(u => u.numero === '212');
    expect(depto?.estacionamientos).toEqual(['102']);
    expect(depto?.bodegas).toEqual(['107']);
    const parking = (units.body as Array<Record<string, unknown>>).find(u => u.id === est.body.id);
    expect(parking?.estado).toBe('Libre Asignación');
  });

  it('no permite vincular una secundaria bloqueada a un depto disponible', async () => {
    const pid = 'p-bloqueo-link';
    await request(app).post('/api/projects').set(auth(adminToken)).send({ id: pid, nombre: 'Link bloqueado' });
    const depto = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId: pid, type: 'Departamento', numero: '501', precioLista: 3000, estado: 'Disponible' });
    const bod = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId: pid, type: 'Bodega', numero: '9', precioLista: 80, estado: 'Libre Asignación' });
    await request(app).patch(`/api/units/${bod.body.id}`).set(auth(adminToken)).send({ estado: 'Bloqueado' });

    const patch = await request(app).patch(`/api/units/${depto.body.id}`).set(auth(adminToken))
      .send({ bodegas: ['9'] });
    expect(patch.status).toBe(409);
    expect(String(patch.body.error)).toMatch(/bloqueado/i);
  });
});
