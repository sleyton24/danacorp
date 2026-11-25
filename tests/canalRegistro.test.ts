import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { normalizarCanalRegistro, canalRegistroInvalido } from '../src/utils/canalRegistro';

// Canal de registro del prospecto (Web / Sala de Ventas): normalización compartida y su
// paso por POST, PATCH y carga masiva de clientes. Corre contra Postgres real.

describe('normalizarCanalRegistro', () => {
  it('acepta variantes de mayúsculas, espacios y tildes', () => {
    expect(normalizarCanalRegistro('Web')).toBe('Web');
    expect(normalizarCanalRegistro('  WEB ')).toBe('Web');
    expect(normalizarCanalRegistro('Página Web')).toBe('Web');
    expect(normalizarCanalRegistro('sala de ventas')).toBe('Sala de Ventas');
    expect(normalizarCanalRegistro('Sala  de   Venta')).toBe('Sala de Ventas');
    expect(normalizarCanalRegistro('Sala')).toBe('Sala de Ventas');
  });
  it('devuelve null si está vacío o no se reconoce', () => {
    expect(normalizarCanalRegistro('')).toBeNull();
    expect(normalizarCanalRegistro(undefined)).toBeNull();
    expect(normalizarCanalRegistro('Corredor')).toBeNull();
    expect(normalizarCanalRegistro(3)).toBeNull();
  });
  it('canalRegistroInvalido distingue "sin dato" de "dato malo"', () => {
    expect(canalRegistroInvalido(undefined)).toBe(false);
    expect(canalRegistroInvalido(null)).toBe(false);
    expect(canalRegistroInvalido('  ')).toBe(false);
    expect(canalRegistroInvalido('Web')).toBe(false);
    expect(canalRegistroInvalido('Referido')).toBe(true);
  });
});

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;
let token = '';
const auth = () => ({ Authorization: `Bearer ${token}` });
const canalEnBd = async (id: string) =>
  (await pool.query('SELECT canal_registro FROM clients WHERE id = $1', [id])).rows[0]?.canal_registro as string | null;

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();
  const dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  await pool.query('TRUNCATE clients, projects, users RESTART IDENTITY CASCADE');
  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  const srv = await import('../server');
  app = srv.app;
  token = (await request(app).post('/api/auth/login').send({ email: 'admin@danacorp.cl', password: 'admin123' })).body.token;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('API de clientes — canal de registro', () => {
  it('POST guarda el canal normalizado y GET lo devuelve', async () => {
    const r = await request(app).post('/api/clients').set(auth())
      .send({ id: 'cr-1', projectId: 'p1', nombre: 'Uno', rut: '1-9', canalRegistro: 'sala de ventas' });
    expect(r.status).toBe(200);
    expect(await canalEnBd('cr-1')).toBe('Sala de Ventas');
    const lista = await request(app).get('/api/clients').set(auth());
    expect(lista.body.find((c: { id: string }) => c.id === 'cr-1').canalRegistro).toBe('Sala de Ventas');
  });

  it('POST rechaza un canal no reconocido con 400', async () => {
    const r = await request(app).post('/api/clients').set(auth())
      .send({ id: 'cr-bad', projectId: 'p1', nombre: 'Malo', rut: '2-7', canalRegistro: 'Corredor' });
    expect(r.status).toBe(400);
    expect(await canalEnBd('cr-bad')).toBeUndefined();
  });

  it('POST sin canal no falla (pestaña con build anterior) y queda sin registrar', async () => {
    const r = await request(app).post('/api/clients').set(auth())
      .send({ id: 'cr-old', projectId: 'p1', nombre: 'Antiguo', rut: '3-5' });
    expect(r.status).toBe(200);
    expect(await canalEnBd('cr-old')).toBeNull();
  });

  it('PATCH sobrescribe con el último canal, y no lo borra si no viene', async () => {
    await request(app).patch('/api/clients/cr-1').set(auth()).send({ canalRegistro: 'Web' });
    expect(await canalEnBd('cr-1')).toBe('Web');
    await request(app).patch('/api/clients/cr-1').set(auth()).send({ nombre: 'Uno bis' });
    expect(await canalEnBd('cr-1')).toBe('Web');
    const bad = await request(app).patch('/api/clients/cr-1').set(auth()).send({ canalRegistro: 'X' });
    expect(bad.status).toBe(400);
  });

  it('carga masiva: rechaza filas sin canal y devuelve solo los ids importados', async () => {
    const r = await request(app).post('/api/clients/bulk-import').set(auth()).send({
      projectId: 'p1',
      clients: [
        { id: 'bk-1', nombre: 'Con canal', rut: '4-3', canalRegistro: 'Web' },
        { id: 'bk-2', nombre: 'Sin canal', rut: '5-1' },
        { id: 'bk-3', nombre: 'Canal malo', rut: '6-K', canalRegistro: 'Feria' },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(1);
    expect(r.body.importedIds).toEqual(['bk-1']);
    expect(r.body.errors).toHaveLength(2);
    expect(r.body.errors[0]).toMatch(/Fila 3: canal de registro requerido/);
    const fila = (await pool.query('SELECT project_id, canal_registro FROM clients WHERE id = $1', ['bk-1'])).rows[0];
    expect(fila).toEqual({ project_id: 'p1', canal_registro: 'Web' });
    expect(await canalEnBd('bk-2')).toBeUndefined();
  });
});
