import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

// PUT /api/projects/:id/metas — metas comerciales de la pantalla Gestión del Proyecto.
// Lo crítico: guardar las metas NO debe tocar el resto de project_configs (POST /config
// reescribe la fila completa con defaults, por eso las metas tienen endpoint propio).

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = async (email: string, password: string) =>
  (await request(app).post('/api/auth/login').send({ email, password })).body.token as string;

let adminToken: string;
let supervisorToken: string;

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
  await pool.query(`INSERT INTO projects (id, nombre) VALUES ('p1', 'Proyecto 1'), ('p9', 'Terminado')`);
  await pool.query(`UPDATE projects SET archivado = true WHERE id = 'p9'`);
  await pool.query(
    `INSERT INTO project_configs (id, project_id, bono_pie_pct, reserva_clp, direccion_proyecto)
     VALUES ('cfg_p1', 'p1', 7, 500000, 'Av. Siempre Viva 742'), ('cfg_p9', 'p9', 10, null, null)`,
  );

  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  app = (await import('../server')).app; // init() no corre en tests: las columnas las agrega ensureSchema

  adminToken = await login('admin@danacorp.cl', 'admin123');
  supervisorToken = await login('supervisor@danacorp.cl', 'supervisor123');
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('PUT /api/projects/:id/metas', () => {
  it('guarda las metas y GET /config las devuelve', async () => {
    const put = await request(app).put('/api/projects/p1/metas').set(auth(adminToken))
      .send({ metaUf: 250000, fechaObjetivoVenta: '2027-12-31' });
    expect(put.status).toBe(200);

    const cfg = await request(app).get('/api/projects/p1/config').set(auth(adminToken));
    expect(cfg.body.metaUf).toBe(250000);
    expect(cfg.body.fechaObjetivoVenta).toBe('2027-12-31');
  });

  it('no toca el resto de la configuración del proyecto', async () => {
    const cfg = await request(app).get('/api/projects/p1/config').set(auth(adminToken));
    expect(cfg.body.bonoPiePct).toBe(7);
    expect(cfg.body.reservaCLP).toBe(500000);
    expect(cfg.body.direccionProyecto).toBe('Av. Siempre Viva 742');
  });

  it('null quita la meta', async () => {
    await request(app).put('/api/projects/p1/metas').set(auth(adminToken)).send({ metaUf: null, fechaObjetivoVenta: '2027-12-31' });
    const cfg = await request(app).get('/api/projects/p1/config').set(auth(adminToken));
    expect(cfg.body.metaUf).toBeNull();
    expect(cfg.body.fechaObjetivoVenta).toBe('2027-12-31');
  });

  it('valida los datos', async () => {
    const malaUf = await request(app).put('/api/projects/p1/metas').set(auth(adminToken)).send({ metaUf: -5 });
    const malaFecha = await request(app).put('/api/projects/p1/metas').set(auth(adminToken)).send({ fechaObjetivoVenta: '31-12-2027' });
    expect(malaUf.status).toBe(400);
    expect(malaFecha.status).toBe(400);
  });

  it('solo Admin puede definir metas', async () => {
    const res = await request(app).put('/api/projects/p1/metas').set(auth(supervisorToken)).send({ metaUf: 1 });
    expect(res.status).toBe(403);
  });

  it('un proyecto terminado no admite cambios de metas', async () => {
    const res = await request(app).put('/api/projects/p9/metas').set(auth(adminToken)).send({ metaUf: 1 });
    expect(res.status).toBe(409);
  });

  it('proyecto sin configuración → 404', async () => {
    const res = await request(app).put('/api/projects/no-existe/metas').set(auth(adminToken)).send({ metaUf: 1 });
    expect(res.status).toBe(404);
  });
});
