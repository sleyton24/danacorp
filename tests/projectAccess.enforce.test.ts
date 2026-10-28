import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';

// MODO BLOQUEO (ENFORCE_PROJECT_ACCESS=true) para canAccessProject.
//
// Complementa tests/projectAccess.audit.test.ts (modo audit, apagado por defecto):
// - operaciones sobre un proyecto no asignado → 403 SIN escribir nada;
// - listados → se filtran a los proyectos asignados (no 403);
// - Admin y proyectos asignados siguen funcionando igual.
//
// Corre contra un schema Postgres aislado, igual que el test de audit.

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (email: string, password: string) =>
  (await request(app).post('/api/auth/login').send({ email, password })).body.token as string;

let adminToken: string;
let supervisorToken: string; // asignado a ['p1']
let lecturaToken: string;    // assigned_project_ids = [] → sin acceso a nada
const unitIds: Record<string, string> = {};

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
  await pool.query(`INSERT INTO projects (id, nombre) VALUES ('p1', 'Proyecto 1'), ('p2', 'Proyecto 2')`);

  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();

  app = (await import('../server')).app;

  adminToken = await login('admin@danacorp.cl', 'admin123');
  supervisorToken = await login('supervisor@danacorp.cl', 'supervisor123');
  lecturaToken = await login('lectura@danacorp.cl', 'lectura123');

  for (const projectId of ['p1', 'p2']) {
    await request(app).post('/api/clients').set(auth(adminToken))
      .send({ projectId, nombre: `Cliente ${projectId}`, rut: '11.111.111-1' });
    const u = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId, numero: `${projectId}-U1`, precioLista: 1000, estado: 'Disponible' });
    unitIds[projectId] = u.body.id;
  }
  process.env.ENFORCE_PROJECT_ACCESS = 'true';
});

afterEach(() => { process.env.ENFORCE_PROJECT_ACCESS = 'true'; });

afterAll(async () => {
  delete process.env.ENFORCE_PROJECT_ACCESS;
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

const precioDe = async (projectId: string) =>
  Number((await pool.query('SELECT precio_lista FROM units WHERE id = $1', [unitIds[projectId]])).rows[0].precio_lista);

describe('ENFORCE_PROJECT_ACCESS=true', () => {
  it('los listados se filtran a los proyectos asignados', async () => {
    const units = await request(app).get('/api/units').set(auth(supervisorToken));
    const clients = await request(app).get('/api/clients').set(auth(supervisorToken));
    const projects = await request(app).get('/api/projects').set(auth(supervisorToken));

    expect(units.status).toBe(200);
    expect(units.body.map((u: { projectId: string }) => u.projectId)).toEqual(['p1']);
    expect(clients.body.every((c: { projectId: string }) => c.projectId === 'p1')).toBe(true);
    expect(clients.body.length).toBe(1);
    expect(projects.body.map((p: { id: string }) => p.id)).toEqual(['p1']);
  });

  it('pedir explícitamente un proyecto no asignado responde 403', async () => {
    const res = await request(app).get('/api/projects/p2/config').set(auth(supervisorToken));
    expect(res.status).toBe(403);
    expect(res.body.codigo).toBe('SIN_ACCESO_PROYECTO');
  });

  it('una escritura sobre un proyecto no asignado responde 403 y no modifica nada', async () => {
    const res = await request(app).patch(`/api/units/${unitIds.p2}`).set(auth(supervisorToken))
      .send({ observaciones: 'no debería guardarse' });
    expect(res.status).toBe(403);
    const { rows } = await pool.query('SELECT observaciones FROM units WHERE id = $1', [unitIds.p2]);
    expect(rows[0].observaciones ?? '').not.toBe('no debería guardarse');
  });

  it('el ajuste masivo de precios con un proyecto ajeno en el lote se rechaza completo, sin aplicar nada', async () => {
    const antesP1 = await precioDe('p1');
    const antesP2 = await precioDe('p2');
    const res = await request(app).post('/api/units/bulk-price-update').set(auth(supervisorToken))
      .send({ unitIds: [unitIds.p1, unitIds.p2], tipo: 'porcentaje', valor: 10 });
    expect(res.status).toBe(403);
    expect(await precioDe('p1')).toBe(antesP1);
    expect(await precioDe('p2')).toBe(antesP2);
  });

  it('el proyecto asignado sigue funcionando', async () => {
    const res = await request(app).post('/api/units/bulk-price-update').set(auth(supervisorToken))
      .send({ unitIds: [unitIds.p1], tipo: 'porcentaje', valor: 10 });
    expect(res.status).toBe(200);
  });

  it('un usuario sin proyectos asignados no ve nada (el riesgo a revisar antes de activar)', async () => {
    const units = await request(app).get('/api/units').set(auth(lecturaToken));
    expect(units.status).toBe(200);
    expect(units.body).toEqual([]);
  });

  it('Admin ve todos los proyectos', async () => {
    const units = await request(app).get('/api/units').set(auth(adminToken));
    expect(new Set(units.body.map((u: { projectId: string }) => u.projectId))).toEqual(new Set(['p1', 'p2']));
  });

  it('con el bloqueo apagado vuelve al modo audit: sin 403 ni filtrado', async () => {
    process.env.ENFORCE_PROJECT_ACCESS = 'false';
    const units = await request(app).get('/api/units').set(auth(supervisorToken));
    const config = await request(app).get('/api/projects/p2/config').set(auth(supervisorToken));
    expect(new Set(units.body.map((u: { projectId: string }) => u.projectId))).toEqual(new Set(['p1', 'p2']));
    expect(config.status).not.toBe(403);
  });

  it('cada bloqueo queda en la Bitácora como BLOQUEADO', async () => {
    const { rows } = await pool.query(
      `SELECT description FROM audit_logs WHERE action = 'Project access audit' AND description LIKE 'BLOQUEADO:%'`,
    );
    expect(rows.length).toBeGreaterThan(0);
  });
});
