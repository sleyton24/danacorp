import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

// total_pagado / saldo_por_pagar se recalculan en el servidor al escribir el plan, y
// vuelven a 0 cuando un reset vacía el plan. Schema Postgres aislado, como flows.test.ts.

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;
let adminToken: string;
let unitId: string;
let clienteId: string;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const totales = async () => {
  const { rows } = await pool.query('SELECT total_pagado, saldo_por_pagar FROM units WHERE id = $1', [unitId]);
  return { pagado: Number(rows[0].total_pagado), saldo: Number(rows[0].saldo_por_pagar) };
};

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
  await pool.query(`INSERT INTO projects (id, nombre) VALUES ('p1', 'Proyecto 1')`);
  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  app = (await import('../server')).app;
  adminToken = (await request(app).post('/api/auth/login').send({ email: 'admin@danacorp.cl', password: 'admin123' })).body.token;
  clienteId = (await request(app).post('/api/clients').set(auth(adminToken))
    .send({ projectId: 'p1', nombre: 'Cliente Test', rut: '11.111.111-1' })).body.id;
  unitId = (await request(app).post('/api/units').set(auth(adminToken))
    .send({ projectId: 'p1', numero: '101', precioLista: 3000, estado: 'Disponible' })).body.id;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('saldos del plan de pagos en el servidor', () => {
  it('PATCH con planPagos recalcula los totales, aunque el cliente mande otros', async () => {
    const res = await request(app).patch(`/api/units/${unitId}`).set(auth(adminToken)).send({
      estado: 'Reservado',
      clienteId,
      totalPagado: 999999, // valor desfasado que mandaría un cliente viejo: se ignora
      planPagos: [
        { uid: 'a', id: 'Reserva', date: '2026-10-01', amount: '1.234,5', status: 'Pagado' },
        { uid: 'b', id: 'Cuota 1', date: '2026-11-01', amount: '500', status: 'Pendiente' },
      ],
    });
    expect([res.status, res.body]).toEqual([200, expect.anything()]);
    expect(await totales()).toEqual({ pagado: 1234.5, saldo: 500 });
  });

  it('liberar la unidad vacía el plan y deja los totales en 0', async () => {
    const res = await request(app).post(`/api/units/${unitId}/liberar`).set(auth(adminToken)).send({ motivo: 'test' });
    expect([res.status, res.body]).toEqual([200, expect.anything()]);
    expect(await totales()).toEqual({ pagado: 0, saldo: 0 });
  });
});
