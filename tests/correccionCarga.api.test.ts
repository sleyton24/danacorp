import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

/**
 * Corrección de unidades mal cargadas, de punta a punta contra la API:
 * - PATCH /api/units/:id/carga (solo Admin, motivo obligatorio, bitácora).
 * - Las mismas reglas de vínculos en el PATCH normal (no se pueden saltar por ahí).
 * - Reimportación por Excel, solo con el proyecto 100% limpio.
 * Mismo bootstrap que los otros tests de integración (schema aislado, seedUsers).
 */

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let adminToken = '';
let supervisorToken = '';

const P_FICHA = 'cc-ficha';      // corrección unidad por unidad
const P_LIMPIO = 'cc-limpio';    // reimportación habilitada
const P_SUCIO = 'cc-sucio';      // tiene un cliente: reimportación bloqueada

const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;

async function login(email: string, password: string) {
  return request(app).post('/api/auth/login').send({ email, password });
}

async function proyecto(pid: string) {
  await q('INSERT INTO projects (id, nombre) VALUES ($1, $2)', [pid, pid]);
  await q('INSERT INTO project_configs (id, project_id) VALUES ($1, $2)', [`cfg-${pid}`, pid]);
}

async function unidad(pid: string, id: string, type: string, numero: string, extra: {
  estado?: string; bodegas?: string[]; estacionamientos?: string[]; superficie?: number; piso?: number; precio?: number;
} = {}) {
  await q(
    `INSERT INTO units (id, project_id, type, numero, estado, bodegas, estacionamientos, superficie, piso, precio_lista, precio_venta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
    [id, pid, type, numero, extra.estado ?? (type === 'Departamento' ? 'Disponible' : 'Libre Asignación'),
      JSON.stringify(extra.bodegas ?? []), JSON.stringify(extra.estacionamientos ?? []),
      extra.superficie ?? null, extra.piso ?? null, extra.precio ?? 1000],
  );
}

const fila = async (id: string) => (await q('SELECT * FROM units WHERE id = $1', [id]))[0];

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
  app = (await import('../server')).app;

  adminToken = (await login('admin@danacorp.cl', 'admin123')).body.token;
  supervisorToken = (await login('supervisor@danacorp.cl', 'supervisor123')).body.token;

  // El caso real: depto 101 con el estacionamiento 12; existe además una bodega 12.
  await proyecto(P_FICHA);
  await unidad(P_FICHA, 'f-d101', 'Departamento', '101', { estacionamientos: ['12'], superficie: 50, piso: 1 });
  await unidad(P_FICHA, 'f-e12', 'Estacionamiento', '12', { estado: 'Asignado' });
  await unidad(P_FICHA, 'f-b12', 'Bodega', '12');
  await unidad(P_FICHA, 'f-e13', 'Estacionamiento', '13');
  await unidad(P_FICHA, 'f-d201', 'Departamento', '201', { estado: 'Promesado', estacionamientos: ['20'] });
  await unidad(P_FICHA, 'f-e20', 'Estacionamiento', '20');

  await proyecto(P_LIMPIO);
  await unidad(P_LIMPIO, 'l-d101', 'Departamento', '101', { estacionamientos: ['E1'], superficie: 40, piso: 1, precio: 3000 });
  await unidad(P_LIMPIO, 'l-e1', 'Estacionamiento', 'E1', { estado: 'Asignado', precio: 300 });
  await unidad(P_LIMPIO, 'l-e2', 'Estacionamiento', 'E2', { precio: 300 });

  await proyecto(P_SUCIO);
  await unidad(P_SUCIO, 's-d101', 'Departamento', '101');
  await q(`INSERT INTO clients (id, project_id, nombre, rut) VALUES ('s-c1', $1, 'Cliente', '1-9')`, [P_SUCIO]);
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('PATCH /api/units/:id/carga', () => {
  it('solo Admin', async () => {
    const res = await request(app).patch('/api/units/f-d101/carga').set(auth(supervisorToken))
      .send({ programa: { piso: 2 }, motivo: 'x' });
    expect(res.status).toBe(403);
  });

  it('exige motivo', async () => {
    const res = await request(app).patch('/api/units/f-d101/carga').set(auth(adminToken)).send({ programa: { piso: 2 } });
    expect(res.status).toBe(400);
  });

  it('corrige programa y quita el estacionamiento mal asignado, sin tocar la bodega del mismo número', async () => {
    const res = await request(app).patch('/api/units/f-d101/carga').set(auth(adminToken)).send({
      programa: { superficie: '52,349', piso: '2' },
      estacionamientos: ['13'],
      bodegas: [],
      motivo: 'Estacionamiento mal asignado en la carga',
    });
    expect(res.status).toBe(200);
    expect(res.body.cambios.map((c: { campo: string }) => c.campo).sort()).toEqual(['estacionamientos', 'piso', 'superficie']); // bodegas no cambia ([] → [])

    const d = await fila('f-d101');
    expect(d.superficie).toBe(52.34);
    expect(d.piso).toBe(2);
    expect(JSON.parse(d.estacionamientos)).toEqual(['13']);
    expect((await fila('f-e12')).estado).toBe('Libre Asignación'); // quedó sin depto
    expect((await fila('f-b12')).estado).toBe('Libre Asignación'); // nunca se tocó

    const logs = await q(`SELECT description FROM audit_logs WHERE action = 'Inventario:Corrección de carga' AND entity_id = 'f-d101'`);
    expect(logs).toHaveLength(1);
    expect(logs[0].description).toContain('Motivo: Estacionamiento mal asignado en la carga');
  });

  it('no acepta como estacionamiento un número que solo existe como bodega', async () => {
    await q(`DELETE FROM units WHERE id = 'f-e12'`);
    const res = await request(app).patch('/api/units/f-d101/carga').set(auth(adminToken))
      .send({ estacionamientos: ['13', '12'], motivo: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Estacionamiento 12 no existe');
  });

  it('bloquea los vínculos de un depto Promesado pero permite corregir su programa', async () => {
    const vinc = await request(app).patch('/api/units/f-d201/carga').set(auth(adminToken))
      .send({ estacionamientos: [], motivo: 'x' });
    expect(vinc.status).toBe(409);
    expect(vinc.body.error).toContain('Promesado');

    const prog = await request(app).patch('/api/units/f-d201/carga').set(auth(adminToken))
      .send({ programa: { dormitorios: 3 }, motivo: 'dormitorios mal cargados' });
    expect(prog.status).toBe(200);
    expect((await fila('f-d201')).dormitorios).toBe(3);
  });
});

describe('PATCH /api/units/:id — mismas reglas de vínculos', () => {
  it('rechaza cambiar los vínculos de un depto Promesado', async () => {
    const res = await request(app).patch('/api/units/f-d201').set(auth(adminToken)).send({ estacionamientos: [] });
    expect(res.status).toBe(409);
    expect(JSON.parse((await fila('f-d201')).estacionamientos)).toEqual(['20']);
  });

  it('un guardado que reenvía los mismos vínculos no se rechaza', async () => {
    const res = await request(app).patch('/api/units/f-d201').set(auth(adminToken))
      .send({ estacionamientos: ['20'], bodegas: [], precioVenta: 999 });
    expect(res.status).toBe(200);
  });

  it('rechaza vincular como bodega un número que es de un estacionamiento', async () => {
    const res = await request(app).patch('/api/units/f-d101').set(auth(adminToken)).send({ bodegas: ['13'] });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Bodega 13 no existe');
  });
});

describe('Reimportación por Excel', () => {
  it('bloqueada si el proyecto tiene clientes', async () => {
    const estado = await request(app).get(`/api/projects/${P_SUCIO}/reimportacion`).set(auth(adminToken));
    expect(estado.body.habilitada).toBe(false);
    expect(estado.body.motivos[0]).toContain('cliente');

    const res = await request(app).post(`/api/projects/${P_SUCIO}/reimportar-unidades`).set(auth(adminToken))
      .send({ filas: [{ type: 'Departamento', numero: '101', precioLista: 1 }], aplicar: true, motivo: 'x' });
    expect(res.status).toBe(409);
  });

  it('solo Admin', async () => {
    const res = await request(app).get(`/api/projects/${P_LIMPIO}/reimportacion`).set(auth(supervisorToken));
    expect(res.status).toBe(403);
  });

  const filas = [
    { type: 'Departamento', numero: '101', precioLista: 3100, superficie: 45.5, piso: 1, estacionamientos: ['E2'], bodegas: [] },
  ];

  it('la vista previa no modifica nada', async () => {
    const res = await request(app).post(`/api/projects/${P_LIMPIO}/reimportar-unidades`).set(auth(adminToken))
      .send({ filas, aplicar: false });
    expect(res.status).toBe(200);
    expect(res.body.errores).toEqual([]);
    expect(res.body.cambios).toHaveLength(1);
    expect(res.body.liberadas).toEqual(['l-e1']);
    expect((await fila('l-d101')).superficie).toBe(40);
  });

  it('con errores no aplica nada', async () => {
    const res = await request(app).post(`/api/projects/${P_LIMPIO}/reimportar-unidades`).set(auth(adminToken))
      .send({ filas: [...filas, { type: 'Departamento', numero: '999', precioLista: 1 }], aplicar: true, motivo: 'x' });
    expect(res.status).toBe(400);
    expect((await fila('l-d101')).superficie).toBe(40);
  });

  it('aplica programa, precio y vínculos, y deja historial de precio y bitácora', async () => {
    const res = await request(app).post(`/api/projects/${P_LIMPIO}/reimportar-unidades`).set(auth(adminToken))
      .send({ filas, aplicar: true, motivo: 'Excel original con errores' });
    expect(res.status).toBe(200);
    expect(res.body.aplicados).toBe(1);

    const d = await fila('l-d101');
    expect(d.superficie).toBe(45.5);
    expect(d.precio_lista).toBe(3100);
    expect(d.precio_venta).toBe(3100);
    expect(JSON.parse(d.estacionamientos)).toEqual(['E2']);
    expect((await fila('l-e1')).estado).toBe('Libre Asignación');

    const hist = await q(`SELECT precio_anterior, precio_nuevo FROM price_history WHERE unit_id = 'l-d101'`);
    expect(hist).toEqual([{ precio_anterior: 3000, precio_nuevo: 3100 }]);
    const logs = await q(`SELECT 1 FROM audit_logs WHERE action = 'Inventario:Corrección de carga' AND entity_id = 'l-d101'`);
    expect(logs).toHaveLength(1);
  });
});
