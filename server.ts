// REGLA PERMANENTE: todo cambio de estado de unidad debe limpiar
// cliente_id + descuento_cliente + reserva_expira en la misma
// transacción cuando estado → Disponible. Ver checkReservasVencidas
// como referencia de implementación correcta.

import express from 'express';
import 'express-async-errors';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import path from 'path';
import fs from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import 'dotenv/config';
import { db, withTx, ping, pool, type Db } from './db';
import { extractTransactionData } from './ai';
import { canAccessProject, getProjectAccessDecision } from './projectAccess';
import { saldosDePlan } from './planPagos';
// Misma función de precio que usa Unit Detail: el backend recalcula precio_venta cuando es
// él quien decide el descuento (solicitudes de descuento), y tiene que dar el mismo número.
import { calcResumenUnidad, descuentoDesdePrecio } from './src/utils/pricingUtils';
import { normalizarCanalRegistro, canalRegistroInvalido, CANALES_REGISTRO } from './src/utils/canalRegistro';
import { mountLeadsAmunategui } from './leadsAmunategui';
import {
  ensureLeadAssignmentSchema, esCanalConTurno, elegirEjecutivoPorTurno,
  entradaHistorialAsignacion, agregarAlHistorial,
  notificarAsignacionesEnApp, enviarCorreosAsignacion,
  type Ejecutivo, type AsignacionLead,
} from './leadAssignment';
import {
  CAMPOS_PROGRAMA, unidadDesdeFila, validarCambioVinculos, unidadesALiberar, vinculosCambiaron,
  normalizarPrograma, diferencias, motivosNoLimpio, planificarReimportacion,
  type UnidadCarga, type FilaReimportacion,
} from './correccionCarga';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ¿El módulo se ejecuta directamente (prod/dev) o se importa (tests)? Cuando se
// importa para testear, NO se debe bindear el puerto ni arrancar los crons.
const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET: string = (() => {
  const s = process.env.JWT_SECRET;
  if (!s) {
    console.error('[FATAL] JWT_SECRET no está definido en .env');
    console.error('Agregar JWT_SECRET=<valor-secreto-32-chars-min> al archivo .env');
    process.exit(1);
  }
  return s;
})();
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
const IS_PROD = process.env.NODE_ENV === 'production';
// Carpeta de uploads: configurable para apuntarla a un volumen persistente en el VPS
// (fuera del árbol de deploy) e incluirla en el backup.
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');

// ── Middleware ──────────────────────────────────────────────────────────────
// helmet: cabeceras de seguridad (CSP se desactiva porque el frontend se sirve aparte;
// el reverse proxy / Vite manejan la app). En prod conviene afinar CSP.
app.use(helmet({ contentSecurityPolicy: false }));

app.use(express.json({ limit: '10mb' }));

// Receptor público del landing Amunátegui 253. Se monta ANTES del cors() global
// (y después de express.json) para parsear el body y para que el preflight de
// danacorp.cl no lo trague la política de la app interna.
mountLeadsAmunategui(app);

// CORS: en producción solo FRONTEND_URL; en dev se permiten los puertos locales de Vite.
const corsOrigins = IS_PROD ? [FRONTEND_URL] : [FRONTEND_URL, 'http://localhost:3000', 'http://localhost:5173'];
app.use(cors({ origin: corsOrigins, credentials: true }));

// Rate limit para el login: frena fuerza bruta (10 intentos / 15 min por IP).
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos de login. Intenta más tarde.' },
});

// Rate limit propio para el cambio de clave: NO reusar loginLimiter — comparten IP y los
// intentos fallidos de cambio consumirían la cuota de login, dejando al usuario afuera
// justo cuando está bloqueado en la pantalla forzada. Cuota más holgada, mensaje propio.
const passwordChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos de cambio de clave. Intenta más tarde.' },
});

// ── Base de datos ─────────────────────────────────────────────────────────────
// El esquema vive en scripts/schema.sql y se aplica con `npm run migrate` (o ensureSchema).
// db, withTx, ping y pool se importan desde ./db (adaptador PostgreSQL).

// ── Helper: upsert unit row ───────────────────────────────────────────────────
async function upsertUnit(u: Record<string, unknown>, stableId: string, now: string) {
  await db.prepare(`INSERT INTO units (id, project_id, type, numero, estado, superficie, terraza, orientacion, piso, dormitorios, banos, gasto_comun, gastos_operacionales, gastos_notariales, gastos_conservador, bodegas, estacionamientos, cliente_id, asignado_por, fecha_asignacion, precio_lista, precio_venta, pie, pie_forma_pago, pie_cuotas, bono_descuento, reserva_monto, reserva_forma_pago, reserva_cuotas, credito_hipotecario, tasa_financiamiento, total_pagado, saldo_por_pagar, canal_venta, intermediario, banco, notaria, repertorio, fecha_reserva, fecha_promesa, fecha_solicitud_credito, fecha_aprobacion_credito, fecha_escritura, fecha_termino_pago, fecha_alzamiento, fecha_entrega, fecha_pago, factura_numero, factura_fecha, recepcion_municipal_numero, recepcion_municipal_fecha, cbr_fojas, cbr_numero, cbr_ano, plan_pagos, observaciones, documents, descuento_pct, descuento_pendiente, descuento_solicitud_id, aplica_bono_pie, dia_pago, promesa_pct, cuotas_pct, escritura_pct, credito_pct, promesa_on, cuotas_on, escritura_on, extras, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET estado = excluded.estado, precio_venta = excluded.precio_venta, cliente_id = excluded.cliente_id, asignado_por = excluded.asignado_por, fecha_asignacion = excluded.fecha_asignacion, descuento_pct = excluded.descuento_pct, descuento_pendiente = excluded.descuento_pendiente, descuento_solicitud_id = excluded.descuento_solicitud_id, updated_at = excluded.updated_at
    WHERE units.project_id = excluded.project_id`
  ).run(
    stableId, (u.projectId as string | undefined) || '',
    (u.type as string | undefined) || 'Departamento',
    (u.numero as string | undefined) || '',
    (u.estado as string | undefined) || 'Disponible',
    (u.superficie as number | undefined) ?? null,
    (u.terraza as number | undefined) ?? null,
    (u.orientacion as string | undefined) ?? null,
    (u.piso as number | undefined) ?? null,
    (u.dormitorios as number | undefined) ?? null,
    (u.banos as number | undefined) ?? null,
    (u.gastoComun as number | undefined) ?? null,
    (u.gastosOperacionales as number | undefined) ?? null,
    (u.gastosNotariales as number | undefined) ?? null,
    (u.gastosConservador as number | undefined) ?? null,
    JSON.stringify(u.bodegas || []),
    JSON.stringify(u.estacionamientos || []),
    (u.clienteId as string | undefined) ?? null,
    (u.asignadoPor as string | undefined) ?? null,
    (u.fechaAsignacion as string | undefined) ?? null,
    (u.precioLista as number | undefined) || 0,
    (u.precioVenta as number | undefined) || 0,
    (u.pie as number | undefined) || 0,
    (u.pieFormaPago as string | undefined) ?? null,
    (u.pieCuotas as number | undefined) ?? null,
    (u.bonoDescuento as number | undefined) || 0,
    (u.reservaMonto as number | undefined) || 0,
    (u.reservaFormaPago as string | undefined) ?? null,
    (u.reservaCuotas as number | undefined) ?? null,
    (u.creditoHipotecario as number | undefined) || 0,
    (u.tasaFinanciamiento as number | undefined) ?? null,
    (u.totalPagado as number | undefined) || 0,
    (u.saldoPorPagar as number | undefined) || 0,
    (u.canalVenta as string | undefined) ?? null,
    (u.intermediario as string | undefined) ?? null,
    (u.banco as string | undefined) ?? null,
    (u.notaria as string | undefined) ?? null,
    (u.repertorio as string | undefined) ?? null,
    (u.fechaReserva as string | undefined) ?? null,
    (u.fechaPromesa as string | undefined) ?? null,
    (u.fechaSolicitudCredito as string | undefined) ?? null,
    (u.fechaAprobacionCredito as string | undefined) ?? null,
    (u.fechaEscritura as string | undefined) ?? null,
    (u.fechaTerminoPago as string | undefined) ?? null,
    (u.fechaAlzamiento as string | undefined) ?? null,
    (u.fechaEntrega as string | undefined) ?? null,
    (u.fechaPago as string | undefined) ?? null,
    (u.facturaNumero as string | undefined) ?? null,
    (u.facturaFecha as string | undefined) ?? null,
    (u.recepcionMunicipalNumero as string | undefined) ?? null,
    (u.recepcionMunicipalFecha as string | undefined) ?? null,
    (u.cbrFojas as string | undefined) ?? null,
    (u.cbrNumero as string | undefined) ?? null,
    (u.cbrAno as string | undefined) ?? null,
    JSON.stringify(u.planPagos || []),
    (u.observaciones as string | undefined) || '',
    JSON.stringify(u.documents || []),
    (u.descuentoPct as number | undefined) ?? null,
    u.descuentoPendiente ? 1 : 0,
    (u.descuentoSolicitudId as string | undefined) ?? null,
    u.aplicaBonoPie ? 1 : 0,
    (u.diaPago as number | undefined) ?? null,
    // Forma de pago: `?? null` conserva el "nunca se declaró" de una unidad recién
    // creada; el false de una componente apagada sí se guarda como false.
    (u.promesaPct as number | undefined) ?? null,
    (u.cuotasPct as number | undefined) ?? null,
    (u.escrituraPct as number | undefined) ?? null,
    (u.creditoPct as number | undefined) ?? null,
    (u.promesaOn as boolean | undefined) ?? null,
    (u.cuotasOn as boolean | undefined) ?? null,
    (u.escrituraOn as boolean | undefined) ?? null,
    '{}', now, now
  );
}

async function syncProjectConfigToTable(projectId: string, cfg: Record<string, unknown>, now: string) {
  try {
    const dc = cfg.discountConfig as Record<string, unknown> | undefined;
    const cfgId = `cfg_${projectId}`;
    await db.prepare(`INSERT INTO project_configs (id, project_id, jefe_max_pct, supervisor_max_pct, bono_pie_pct, vigencia_cotizacion_dias, reserva_clp, nombre_inmobiliaria, direccion_proyecto, comuna_proyecto, ciudad_proyecto, cantidad_cuotas_pie, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET jefe_max_pct = excluded.jefe_max_pct, supervisor_max_pct = excluded.supervisor_max_pct, bono_pie_pct = excluded.bono_pie_pct, vigencia_cotizacion_dias = excluded.vigencia_cotizacion_dias, reserva_clp = excluded.reserva_clp, nombre_inmobiliaria = excluded.nombre_inmobiliaria, direccion_proyecto = excluded.direccion_proyecto, comuna_proyecto = excluded.comuna_proyecto, ciudad_proyecto = excluded.ciudad_proyecto, cantidad_cuotas_pie = excluded.cantidad_cuotas_pie, updated_at = excluded.updated_at`
    ).run(
      cfgId, projectId,
      (dc?.jefeMaxPct as number | undefined) ?? 3,
      (dc?.supervisorMaxPct as number | undefined) ?? 8,
      (cfg.bonoPiePct as number | undefined) ?? 10,
      (dc?.vigenciaCotizacionDias as number | undefined) ?? 7,
      (cfg.reservaCLP as number | undefined) ?? null,
      (cfg.nombreInmobiliaria as string | undefined) ?? null,
      (cfg.direccionProyecto as string | undefined) ?? null,
      (cfg.comunaProyecto as string | undefined) ?? null,
      (cfg.ciudadProyecto as string | undefined) ?? null,
      (cfg.cantidadCuotasPie as number | undefined) ?? null,
      now, now
    );
  } catch (err) {
    console.error('[syncProjectConfigToTable] Error:', err);
  }
}

async function syncAppStateToTables(state: Record<string, unknown>, now: string) {
  try {
    const projects = (state.projects as Array<Record<string, unknown>>) || [];
    const clients = (state.clients as Array<Record<string, unknown>>) || [];
    const units = (state.units as Array<Record<string, unknown>>) || [];

    for (const p of projects) {
      await db.prepare(`INSERT INTO projects (id, nombre, fecha_creacion, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET nombre = excluded.nombre, updated_at = excluded.updated_at`
      ).run(p.id as string, (p.nombre as string | undefined) || '', (p.fechaCreacion as string | undefined) || now, now, now);
    }

    for (const c of clients) {
      await db.prepare(`INSERT INTO clients (id, project_id, tipo_persona, nombre, rut, nacionalidad, profesion, sueldo_range, fecha_nacimiento, email, telefono, direccion, ciudad, comuna, region, ejecutivo_id, estado, fecha_registro, representante_nombre, representante_rut, representante_nacionalidad, representante_email, representante_telefono, representante_direccion, historial, documents, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET nombre = excluded.nombre, rut = excluded.rut, email = excluded.email, telefono = excluded.telefono, estado = excluded.estado, ejecutivo_id = excluded.ejecutivo_id, historial = excluded.historial, documents = excluded.documents, updated_at = excluded.updated_at`
      ).run(
        c.id as string, (c.projectId as string | undefined) || '',
        (c.tipoPersona as string | undefined) || 'Natural',
        (c.nombre as string | undefined) || '', (c.rut as string | undefined) || '',
        (c.nacionalidad as string | undefined) ?? null,
        (c.profesion as string | undefined) ?? null,
        (c.sueldoRange as string | undefined) ?? null,
        (c.fechaNacimiento as string | undefined) ?? null,
        (c.email as string | undefined) || '', (c.telefono as string | undefined) || '',
        (c.direccion as string | undefined) ?? null, (c.ciudad as string | undefined) ?? null,
        (c.comuna as string | undefined) ?? null, (c.region as string | undefined) ?? null,
        (c.ejecutivoId as string | undefined) ?? null,
        (c.estado as string | undefined) || 'Activo',
        (c.fechaRegistro as string | undefined) ?? null,
        (c.representanteNombre as string | undefined) ?? null, (c.representanteRut as string | undefined) ?? null,
        (c.representanteNacionalidad as string | undefined) ?? null, (c.representanteEmail as string | undefined) ?? null,
        (c.representanteTelefono as string | undefined) ?? null, (c.representanteDireccion as string | undefined) ?? null,
        JSON.stringify(c.historial || []), JSON.stringify(c.documents || []),
        now, now
      );
    }

    const unitIdMapping: Record<string, string> = {};
    const mappingRow = await db.prepare("SELECT value FROM app_state WHERE key = 'unit_id_mapping'").get() as { value: string } | undefined;
    if (mappingRow) { try { Object.assign(unitIdMapping, JSON.parse(mappingRow.value)); } catch { /* */ } }

    for (const u of units) {
      const origId = u.id as string;
      let stableId = origId;
      if (origId?.startsWith('new-')) {
        if (!unitIdMapping[origId]) { unitIdMapping[origId] = crypto.randomUUID(); }
        stableId = unitIdMapping[origId];
      }
      upsertUnit(u, stableId, now);
    }

    if (Object.keys(unitIdMapping).length > 0) {
      await db.prepare("INSERT INTO app_state (key, value) VALUES ('unit_id_mapping', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(unitIdMapping));
    }
  } catch (err) {
    console.error('[syncAppStateToTables] Error:', err);
  }
}

async function buildAppStateFromTables(): Promise<Record<string, unknown> | null> {
  const projects = await db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
  if (projects.length === 0) return null;

  const clients = await db.prepare('SELECT * FROM clients ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
  const units = await db.prepare('SELECT * FROM units ORDER BY numero ASC').all() as Array<Record<string, unknown>>;
  const configs = await db.prepare('SELECT * FROM project_configs').all() as Array<Record<string, unknown>>;
  const cfgByProject: Record<string, Record<string, unknown>> = {};
  for (const c of configs) { cfgByProject[c.project_id as string] = c; }

  return {
    projects: projects.map(p => {
      const cfg = cfgByProject[p.id as string];
      return {
        id: p.id, nombre: p.nombre, fechaCreacion: p.fecha_creacion,
        discountConfig: cfg ? {
          jefeMaxPct: cfg.jefe_max_pct, supervisorMaxPct: cfg.supervisor_max_pct,
          bonoPiePct: cfg.bono_pie_pct, vigenciaCotizacionDias: cfg.vigencia_cotizacion_dias,
        } : undefined,
      };
    }),
    clients: clients.map(c => ({
      id: c.id, projectId: c.project_id, tipoPersona: c.tipo_persona,
      nombre: c.nombre, rut: c.rut, nacionalidad: c.nacionalidad,
      profesion: c.profesion, sueldoRange: c.sueldo_range, fechaNacimiento: c.fecha_nacimiento,
      email: c.email, telefono: c.telefono, direccion: c.direccion,
      ciudad: c.ciudad, comuna: c.comuna, region: c.region,
      ejecutivoId: c.ejecutivo_id, estado: c.estado, fechaRegistro: c.fecha_registro,
      canalRegistro: c.canal_registro ?? undefined,
      representanteNombre: c.representante_nombre, representanteRut: c.representante_rut,
      representanteNacionalidad: c.representante_nacionalidad, representanteEmail: c.representante_email,
      representanteTelefono: c.representante_telefono, representanteDireccion: c.representante_direccion,
      historial: JSON.parse((c.historial as string) || '[]'),
      documents: JSON.parse((c.documents as string) || '[]'),
    })),
    units: units.map(u => ({
      id: u.id, projectId: u.project_id, type: u.type, numero: u.numero, estado: u.estado,
      superficie: u.superficie, terraza: u.terraza, orientacion: u.orientacion, piso: u.piso,
      dormitorios: u.dormitorios, banos: u.banos,
      gastoComun: u.gasto_comun, gastosOperacionales: u.gastos_operacionales,
      gastosNotariales: u.gastos_notariales, gastosConservador: u.gastos_conservador,
      bodegas: JSON.parse((u.bodegas as string) || '[]'),
      estacionamientos: JSON.parse((u.estacionamientos as string) || '[]'),
      clienteId: u.cliente_id, asignadoPor: u.asignado_por, ejecutivoId: u.ejecutivo_id, fechaAsignacion: u.fecha_asignacion,
      precioLista: u.precio_lista, precioVenta: u.precio_venta, pie: u.pie,
      pieFormaPago: u.pie_forma_pago, pieCuotas: u.pie_cuotas,
      bonoDescuento: u.bono_descuento, reservaMonto: u.reserva_monto,
      reservaFormaPago: u.reserva_forma_pago, reservaCuotas: u.reserva_cuotas,
      creditoHipotecario: u.credito_hipotecario, tasaFinanciamiento: u.tasa_financiamiento,
      totalPagado: u.total_pagado, saldoPorPagar: u.saldo_por_pagar,
      canalVenta: u.canal_venta, intermediario: u.intermediario,
      banco: u.banco, notaria: u.notaria, repertorio: u.repertorio,
      fechaReserva: u.fecha_reserva, fechaPromesa: u.fecha_promesa,
      fechaSolicitudCredito: u.fecha_solicitud_credito, fechaAprobacionCredito: u.fecha_aprobacion_credito,
      fechaEscritura: u.fecha_escritura, fechaTerminoPago: u.fecha_termino_pago,
      fechaAlzamiento: u.fecha_alzamiento, fechaEntrega: u.fecha_entrega, fechaPago: u.fecha_pago,
      facturaNumero: u.factura_numero, facturaFecha: u.factura_fecha,
      recepcionMunicipalNumero: u.recepcion_municipal_numero, recepcionMunicipalFecha: u.recepcion_municipal_fecha,
      cbrFojas: u.cbr_fojas, cbrNumero: u.cbr_numero, cbrAno: u.cbr_ano,
      planPagos: JSON.parse((u.plan_pagos as string) || '[]'),
      observaciones: u.observaciones,
      documents: JSON.parse((u.documents as string) || '[]'),
      descuentoPct: u.descuento_pct, descuentoPendiente: u.descuento_pendiente === 1,
      descuentoSolicitudId: u.descuento_solicitud_id, aplicaBonoPie: u.aplica_bono_pie === 1,
      descuentoCliente: (u.descuento_cliente as number | null) ?? undefined,
    })),
  };
}

async function migrateFromAppState() {
  const flagRow = await db.prepare("SELECT value FROM app_state WHERE key = 'migration_v1_complete'").get() as { value: string } | undefined;
  if (flagRow?.value === 'true') {
    console.log('[Migration] v1 already complete, skipping.');
    return;
  }

  const stateRow = await db.prepare("SELECT value FROM app_state WHERE key = 'u1:app_state'").get() as { value: string } | undefined;
  if (!stateRow) {
    console.log('[Migration] No u1:app_state blob found, marking v1 complete.');
    await db.prepare("INSERT INTO app_state (key, value) VALUES ('migration_v1_complete', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
    return;
  }

  let appState: Record<string, unknown>;
  try { appState = JSON.parse(stateRow.value) as Record<string, unknown>; }
  catch { console.error('[Migration] Failed to parse app_state JSON'); return; }

  const projects = (appState.projects as Array<Record<string, unknown>>) || [];
  const clients = (appState.clients as Array<Record<string, unknown>>) || [];
  const units = (appState.units as Array<Record<string, unknown>>) || [];
  const now = new Date().toISOString();

  console.log(`[Migration] Starting v1: ${projects.length} projects, ${clients.length} clients, ${units.length} units`);

  for (const p of projects) {
    const pid = p.id as string;
    await db.prepare(`INSERT INTO projects (id, nombre, fecha_creacion, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(pid, (p.nombre as string | undefined) || '', (p.fechaCreacion as string | undefined) || now, now, now);

    const cfgRow = await db.prepare("SELECT value FROM app_state WHERE key = ?").get(`u1:project_config_${pid}`) as { value: string } | undefined;
    if (cfgRow) {
      try { syncProjectConfigToTable(pid, JSON.parse(cfgRow.value) as Record<string, unknown>, now); } catch { /* */ }
    }
  }

  for (const c of clients) {
    await db.prepare(`INSERT INTO clients (id, project_id, tipo_persona, nombre, rut, nacionalidad, profesion, sueldo_range, fecha_nacimiento, email, telefono, direccion, ciudad, comuna, region, ejecutivo_id, estado, fecha_registro, representante_nombre, representante_rut, representante_nacionalidad, representante_email, representante_telefono, representante_direccion, historial, documents, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(
        c.id as string, (c.projectId as string | undefined) || '',
        (c.tipoPersona as string | undefined) || 'Natural',
        (c.nombre as string | undefined) || '', (c.rut as string | undefined) || '',
        (c.nacionalidad as string | undefined) ?? null,
        (c.profesion as string | undefined) ?? null,
        (c.sueldoRange as string | undefined) ?? null,
        (c.fechaNacimiento as string | undefined) ?? null,
        (c.email as string | undefined) || '', (c.telefono as string | undefined) || '',
        (c.direccion as string | undefined) ?? null, (c.ciudad as string | undefined) ?? null,
        (c.comuna as string | undefined) ?? null, (c.region as string | undefined) ?? null,
        (c.ejecutivoId as string | undefined) ?? null,
        (c.estado as string | undefined) || 'Activo',
        (c.fechaRegistro as string | undefined) ?? null,
        (c.representanteNombre as string | undefined) ?? null, (c.representanteRut as string | undefined) ?? null,
        (c.representanteNacionalidad as string | undefined) ?? null, (c.representanteEmail as string | undefined) ?? null,
        (c.representanteTelefono as string | undefined) ?? null, (c.representanteDireccion as string | undefined) ?? null,
        JSON.stringify(c.historial || []), JSON.stringify(c.documents || []),
        now, now
      );
  }

  const unitIdMapping: Record<string, string> = {};
  const mappingRow = await db.prepare("SELECT value FROM app_state WHERE key = 'unit_id_mapping'").get() as { value: string } | undefined;
  if (mappingRow) { try { Object.assign(unitIdMapping, JSON.parse(mappingRow.value)); } catch { /* */ } }

  for (const u of units) {
    const origId = u.id as string;
    let stableId = origId;
    if (origId?.startsWith('new-')) {
      if (!unitIdMapping[origId]) { unitIdMapping[origId] = crypto.randomUUID(); }
      stableId = unitIdMapping[origId];
    }
    upsertUnit(u, stableId, now);
  }

  if (Object.keys(unitIdMapping).length > 0) {
    await db.prepare("INSERT INTO app_state (key, value) VALUES ('unit_id_mapping', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(unitIdMapping));
  }

  await db.prepare("INSERT INTO app_state (key, value) VALUES ('migration_v1_complete', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
  console.log(`[Migration] ✓ v1 complete: ${projects.length} projects, ${clients.length} clients, ${units.length} units`);
}
// migrateFromAppState/ensureProjectConfigs/migrateReservas se ejecutan en init() (abajo, solo isMain).

async function ensureProjectConfigs() {
  const orphans = await db.prepare(`
    SELECT p.id FROM projects p
    LEFT JOIN project_configs pc ON pc.project_id = p.id
    WHERE pc.id IS NULL
  `).all() as Array<{ id: string }>;
  for (const p of orphans) {
    await db.prepare(`
      INSERT INTO project_configs (
        id, project_id, jefe_max_pct, supervisor_max_pct,
        bono_pie_pct, vigencia_cotizacion_dias, reserva_clp,
        nombre_inmobiliaria, direccion_proyecto, comuna_proyecto,
        ciudad_proyecto, cantidad_cuotas_pie
      ) VALUES (?, ?, 3, 8, 10, 7, 300000, '', '', '', '', 36)
      ON CONFLICT (id) DO NOTHING
    `).run('cfg_' + p.id, p.id);
  }
  if (orphans.length > 0) {
    console.log(`[ensureProjectConfigs] Created default config for ${orphans.length} project(s)`);
  }
}


async function migrateReservas() {
  const sinReserva = await db.prepare(`
    SELECT u.id, u.project_id, u.cliente_id, u.type, u.numero
    FROM units u
    WHERE u.estado = 'Reservado'
    AND u.reserva_vendedor_id IS NULL
  `).all() as Array<{ id: string; project_id: string; cliente_id: string | null; type: string; numero: string }>;

  for (const unit of sinReserva) {
    const config = await db.prepare(
      'SELECT dias_duracion_reserva FROM project_configs WHERE project_id = ?'
    ).get(unit.project_id) as { dias_duracion_reserva?: number } | undefined;
    const dias = config?.dias_duracion_reserva ?? 10;
    const expira = new Date(Date.now() + dias * 24 * 60 * 60 * 1000).toISOString();

    const cliente = unit.cliente_id ? await db.prepare(
      'SELECT ejecutivo_id FROM clients WHERE id = ?'
    ).get(unit.cliente_id) as { ejecutivo_id?: string } | undefined : undefined;

    await db.prepare(`
      UPDATE units SET reserva_vendedor_id = ?, reserva_expira = ? WHERE id = ?
    `).run(cliente?.ejecutivo_id || 'system', expira, unit.id);
  }

  if (sinReserva.length > 0) {
    console.log(`[Migración] ${sinReserva.length} reservas pre-existentes migradas`);
  }
}

// Libera una unidad a Disponible. Reusado por: vencimiento de reserva (10d),
// vencimiento de aprobación de reserva (72h) y rechazo explícito de reserva.
// Cierra la última entrada abierta del historial, deja al cliente como Prospecto y
// devuelve datos de la unidad para notificar. `q` permite correrla dentro de una tx.
async function liberarUnidad(unitId: string, motivo: string, q: Db = db): Promise<{ numero: string; type: string; cliente_id: string | null; reserva_vendedor_id: string | null; cliente_nombre: string | null } | null> {
  const u = await q.prepare(`SELECT u.numero, u.type, u.cliente_id, u.reserva_vendedor_id, u.historial_ocupacion, c.nombre AS cliente_nombre
    FROM units u LEFT JOIN clients c ON c.id = u.cliente_id WHERE u.id = ?`).get(unitId) as
    { numero: string; type: string; cliente_id: string | null; reserva_vendedor_id: string | null; historial_ocupacion: string; cliente_nombre: string | null } | undefined;
  if (!u) return null;
  const nowISO = new Date().toISOString();
  type HistEntry = { fechaFin?: string; [k: string]: unknown };
  const hist = (() => { try { return JSON.parse(u.historial_ocupacion || '[]') as HistEntry[]; } catch { return [] as HistEntry[]; } })();
  const updHist = hist.map((h, idx) => idx === hist.length - 1 && !h.fechaFin ? { ...h, fechaFin: nowISO, motivo } : h);
  // El descuento pendiente era de la ocupación que se cierra: su solicitud queda sin efecto.
  await cancelarDescuentoPendienteDeUnidad(q, unitId);
  // P2.1: vaciar plan_pagos al liberar (mismo criterio que el reset de descuentos): el
  // cronograma pertenecía a la ocupación que se está cerrando; no debe quedar pegado a la unidad.
  await q.prepare(`UPDATE units SET estado='Disponible', cliente_id=NULL, asignado_por=NULL, fecha_asignacion=NULL, descuento_cliente=NULL, descuento_pct=0, descuento_pendiente=0, reserva_vendedor_id=NULL, reserva_expira=NULL, fecha_reserva=NULL, fecha_promesa=NULL, fecha_escritura=NULL, fecha_solicitud_credito=NULL, fecha_aprobacion_credito=NULL, fecha_termino_pago=NULL, fecha_alzamiento=NULL, fecha_entrega=NULL, fecha_pago=NULL, plan_pagos='[]', total_pagado=0, saldo_por_pagar=0, historial_ocupacion=?, updated_at=? WHERE id=?`)
    .run(JSON.stringify(updHist), nowISO, unitId);
  if (u.cliente_id) await q.prepare(`UPDATE clients SET estado='Prospecto' WHERE id=?`).run(u.cliente_id);
  return u;
}

// Asigna (o reasigna) un cliente a una unidad dejándola Reservada. Compartido por
// PATCH /api/units/:id/assign y por la aprobación de una solicitud de reasignación,
// para que ambos caminos escriban exactamente lo mismo. Corre dentro de la tx del llamador.
async function asignarClienteEnTx(tx: Db, unit: { id: string; cliente_id: string | null; project_id: string; historial_ocupacion: string }, o: {
  clienteId: string; vendedorId: string; vendedorNombre: string; asignadoPor: string; fechaAsignacion: string; fechaReserva: string; now: string;
}): Promise<{ clienteNombre: string; clienteRut: string }> {
  const cliente = await tx.prepare('SELECT id, nombre, rut FROM clients WHERE id = ?').get(o.clienteId) as { id: string; nombre: string; rut?: string } | undefined;
  const clienteNombre = cliente?.nombre || '';
  const clienteRut = cliente?.rut || '';

  const config = await getProjectDiscountConfig(unit.project_id);
  const expira = new Date(new Date(o.now).getTime() + config.duracionReservaDias * 24 * 60 * 60 * 1000).toISOString();

  type HistEntry = { fechaFin?: string; [k: string]: unknown };
  const hist = (() => { try { return JSON.parse(unit.historial_ocupacion || '[]') as HistEntry[]; } catch { return [] as HistEntry[]; } })();
  if (unit.cliente_id && unit.cliente_id !== o.clienteId) {
    const lastIdx = hist.length - 1;
    if (lastIdx >= 0 && !hist[lastIdx].fechaFin) {
      hist[lastIdx] = { ...hist[lastIdx], fechaFin: o.now, motivo: 'Reasignación' };
    }
  }
  const yaExisteEntradaActiva = hist.length > 0 && !hist[hist.length - 1].fechaFin && (hist[hist.length - 1] as { clienteId?: string }).clienteId === o.clienteId;
  if (!yaExisteEntradaActiva) {
    hist.push({ tipo: 'Reserva', clienteId: o.clienteId, clienteNombre, clienteRut, vendedorId: o.vendedorId, vendedorNombre: o.vendedorNombre, fechaInicio: o.now });
  }

  // La asignación reinicia los descuentos: un descuento pendiente de aprobación queda sin efecto.
  await cancelarDescuentoPendienteDeUnidad(tx, unit.id);
  await tx.prepare(`
    UPDATE units SET
      cliente_id = ?,
      asignado_por = ?,
      fecha_asignacion = ?,
      fecha_reserva = COALESCE(fecha_reserva, ?),
      estado = 'Reservado',
      reserva_vendedor_id = ?,
      reserva_expira = ?,
      historial_ocupacion = ?,
      fecha_promesa = NULL,
      fecha_escritura = NULL,
      fecha_solicitud_credito = NULL,
      fecha_aprobacion_credito = NULL,
      fecha_termino_pago = NULL,
      fecha_alzamiento = NULL,
      fecha_entrega = NULL,
      fecha_pago = NULL,
      descuento_cliente = NULL,
      descuento_pct = 0,
      descuento_pendiente = 0,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(o.clienteId, o.asignadoPor, o.fechaAsignacion, o.fechaReserva, o.vendedorId, expira, JSON.stringify(hist), unit.id);
  return { clienteNombre, clienteRut };
}

// ── Bloque D: decisión ÚNICA de aprobación de reserva ──────────────────────────
// Compartida por PATCH /api/units/:id y PATCH /api/units/:id/assign para que los dos
// caminos que reservan una unidad no puedan divergir (Ventas/JefeSala siempre requieren
// aprobación; Admin/Supervisor reservan directo).
function requiereAprobacionReserva(estadoAnterior: string | undefined, estadoNuevo: string | undefined, userRole: string | undefined): boolean {
  return estadoNuevo === 'Reservado' && estadoAnterior !== 'Reservado'
    && (userRole === 'Ventas' || userRole === 'JefeSala');
}
// INSERT de la solicitud DENTRO de una transacción (atómico con el UPDATE de la unidad).
// datos.clienteId fija PARA QUIÉN se pidió la reserva: rechazo y vencimiento solo liberan
// la unidad si sigue reservada para ese mismo cliente (ver reservaSigueVigente).
async function insertarSolicitudReserva(tx: Db, o: { id: string; userId: string; userName: string; unitId: string; projectId: string | null; tipo: string; numero: string; clienteId: string | null }) {
  const desc = `Reserva de ${o.tipo} ${o.numero} requiere aprobación`;
  await tx.prepare(`INSERT INTO approval_requests (id, tipo, estado, solicitado_por, solicitado_nombre, unit_id, project_id, descripcion, datos)
    VALUES (?, 'reserva', 'pendiente', ?, ?, ?, ?, ?, ?)`).run(o.id, o.userId, o.userName, o.unitId, o.projectId, desc, JSON.stringify({ clienteId: o.clienteId }));
}
// Notifica a Supervisor y Admin (fuera de la tx) que hay una solicitud pendiente de aprobación.
function notificarReservaPendiente(o: { approvalId: string; userName: string; tipo: string; numero: string; clienteNombre?: string | null }) {
  for (const rol of ['Supervisor', 'Admin']) {
    createNotification({
      paraRol: rol, titulo: 'Solicitud de reserva pendiente',
      mensaje: `${o.userName} reservó ${o.tipo} ${o.numero}${o.clienteNombre ? ` — Cliente: ${o.clienteNombre}` : ''} — requiere tu aprobación`,
      tipo: 'warning', linkView: 'approvals', relatedId: o.approvalId,
    });
  }
}

// datos llega como objeto (JSONB) o string según el driver/ruta: normalizar.
function datosDeSolicitud(ar: { datos?: unknown }): Record<string, unknown> | null {
  const d = ar.datos;
  if (d == null) return null;
  if (typeof d === 'string') { try { return JSON.parse(d) as Record<string, unknown>; } catch { return null; } }
  return d as Record<string, unknown>;
}

// ¿La unidad sigue reservada PARA EL CLIENTE de la solicitud? Si avanzó (Promesado/
// Escriturado), se liberó o cambió de cliente, la solicitud ya no tiene nada que decidir:
// rechazarla o dejarla vencer NO debe liberar la unidad. Las solicitudes previas a este
// cambio no traen clienteId: para ellas basta con que la unidad siga Reservada.
function reservaSigueVigente(u: { estado: string; cliente_id: string | null } | undefined, datos: Record<string, unknown> | null): boolean {
  if (!u || u.estado !== 'Reservado') return false;
  const clienteId = datos?.clienteId as string | null | undefined;
  return !clienteId || u.cliente_id === clienteId;
}

// Solicitud de reserva pendiente de una unidad (como mucho hay una: la crea la transición
// a Reservado y la cierra cualquier salida de ese estado).
async function solicitudReservaPendiente(q: Db, unitId: string): Promise<{ id: string; solicitado_por: string } | undefined> {
  await ensureApprovalsTable();
  return await q.prepare(`SELECT id, solicitado_por FROM approval_requests WHERE unit_id = ? AND tipo = 'reserva' AND estado = 'pendiente' LIMIT 1`)
    .get(unitId) as { id: string; solicitado_por: string } | undefined;
}

// Una reasignación solo existe mientras la reserva que reemplaza siga pendiente: cuando
// esa reserva se resuelve por cualquier vía, las reasignaciones pendientes se cancelan.
async function cancelarReasignacionesPendientes(q: Db, unitId: string): Promise<void> {
  await q.prepare(`UPDATE approval_requests SET estado='cancelado', resuelto_at=? WHERE unit_id=? AND tipo='reasignacion' AND estado='pendiente'`)
    .run(new Date().toISOString(), unitId);
}

// Bloque D: al liberar una unidad por una vía distinta a rechazo/timeout (/liberar, /unassign,
// PATCH estado→Disponible, vencimiento normal), cancela su solicitud de reserva pendiente
// para no dejarla huérfana.
// 'cancelado' ≠ 'vencido': vencido = expiró el plazo de 72h; cancelado = interrumpida por otra vía.
async function cancelarSolicitudReservaPendiente(unitId: string, q: Db = db): Promise<void> {
  await ensureApprovalsTable();
  await q.prepare(`UPDATE approval_requests SET estado='cancelado', resuelto_at=? WHERE unit_id=? AND tipo='reserva' AND estado='pendiente'`)
    .run(new Date().toISOString(), unitId);
  await cancelarReasignacionesPendientes(q, unitId);
}

// Bloque D: libera unidades cuya solicitud de aprobación de reserva (tipo='reserva',
// pendiente) superó horas_solicitud_aprobacion_reserva (72h por defecto) sin resolverse.
// Deadline computado desde solicitado_at + config — no requiere columna nueva.
// También barre las solicitudes que quedaron sin objeto (la unidad ya no está reservada
// para ese cliente): se cancelan sin tocar la unidad.
export async function checkAprobacionesReservaVencidas() {
  try {
    await ensureApprovalsTable();
    const nowMs = Date.now();
    const pend = await db.prepare(`
      SELECT ar.id, ar.unit_id, ar.solicitado_por, ar.solicitado_at, ar.datos,
             pc.horas_solicitud_aprobacion_reserva AS horas
      FROM approval_requests ar
      LEFT JOIN project_configs pc ON pc.project_id = ar.project_id
      WHERE ar.tipo = 'reserva' AND ar.estado = 'pendiente'
    `).all() as Array<{ id: string; unit_id: string; solicitado_por: string; solicitado_at: string; datos: unknown; horas: number | null }>;

    for (const ar of pend) {
      const horas = ar.horas ?? 72;
      const deadlineMs = new Date(ar.solicitado_at).getTime() + horas * 60 * 60 * 1000;
      const liberada = await withTx(async (tx) => {
        const u = await tx.prepare('SELECT estado, cliente_id FROM units WHERE id = ? FOR UPDATE').get(ar.unit_id) as { estado: string; cliente_id: string | null } | undefined;
        if (!reservaSigueVigente(u, datosDeSolicitud(ar))) {
          const c = await tx.prepare(`UPDATE approval_requests SET estado='cancelado', resuelto_at=? WHERE id=? AND estado='pendiente'`).run(new Date().toISOString(), ar.id);
          if (c.changes) await cancelarReasignacionesPendientes(tx, ar.unit_id);
          return null;
        }
        if (nowMs <= deadlineMs) return null;
        // Reclamar la solicitud antes de liberar: si otro proceso ya la resolvió, no se toca la unidad.
        const c = await tx.prepare(`UPDATE approval_requests SET estado='vencido', resuelto_at=? WHERE id=? AND estado='pendiente'`).run(new Date().toISOString(), ar.id);
        if (!c.changes) return null;
        await cancelarReasignacionesPendientes(tx, ar.unit_id);
        return await liberarUnidad(ar.unit_id, 'Aprobación de reserva vencida', tx);
      });
      if (!liberada) continue;
      const suf = liberada.cliente_nombre ? ` (${liberada.cliente_nombre})` : '';
      createNotification({ paraUserId: ar.solicitado_por, titulo: 'Reserva liberada', mensaje: `La solicitud de reserva de ${liberada.type} ${liberada.numero}${suf} venció sin aprobación (${horas}h) y la unidad fue liberada`, tipo: 'error', linkView: 'inventory', relatedId: ar.unit_id });
      createNotification({ paraRol: 'Supervisor', titulo: 'Solicitud de reserva vencida', mensaje: `${liberada.type} ${liberada.numero}${suf} se liberó por no resolverse en ${horas}h`, tipo: 'warning', linkView: 'inventory', relatedId: ar.unit_id });
    }
    if (pend.length) console.log(`[checkAprobacionesReservaVencidas] revisadas ${pend.length} solicitud(es) de reserva pendientes`);
  } catch (err) {
    console.error('[checkAprobacionesReservaVencidas]', err);
  }
}

export async function checkReservasVencidas() {
  try {
    const nowDate = new Date();
    const nowISO = nowDate.toISOString();
    const in24h = new Date(nowDate.getTime() + 24 * 60 * 60 * 1000).toISOString();

    // Pre-expiry alerts: reservations expiring in next 24h, not already alerted
    const expiringSoon = await db.prepare(`
      SELECT u.id, u.numero, u.type, u.reserva_vendedor_id, u.reserva_expira, c.nombre AS cliente_nombre
      FROM units u
      LEFT JOIN clients c ON c.id = u.cliente_id
      WHERE u.reserva_expira IS NOT NULL
        AND u.reserva_expira > ?
        AND u.reserva_expira <= ?
        AND u.estado = 'Reservado'
        AND NOT EXISTS (
          SELECT 1 FROM notifications
          WHERE related_id = u.id AND titulo = 'Reserva próxima a vencer'
        )
    `).all(nowISO, in24h) as Array<{ id: string; numero: string; type: string; reserva_vendedor_id: string | null; reserva_expira: string; cliente_nombre: string | null }>;

    for (const u of expiringSoon) {
      const fechaStr = new Date(u.reserva_expira).toLocaleDateString('es-CL');
      const clienteSuffix = u.cliente_nombre ? ` (${u.cliente_nombre})` : '';
      if (u.reserva_vendedor_id) {
        createNotification({ paraUserId: u.reserva_vendedor_id, titulo: 'Reserva próxima a vencer', mensaje: `La reserva de ${u.type} ${u.numero}${clienteSuffix} vence el ${fechaStr}`, tipo: 'warning', linkView: 'inventory', relatedId: u.id });
      }
      createNotification({ paraRol: 'JefeSala', titulo: 'Reserva próxima a vencer', mensaje: `${u.type} ${u.numero}${clienteSuffix} vence reserva el ${fechaStr}`, tipo: 'warning', linkView: 'inventory', relatedId: u.id });
    }

    // Auto-release expired reservations
    const expired = await db.prepare(`
      SELECT u.id, u.numero, u.type, u.cliente_id, u.reserva_vendedor_id, u.historial_ocupacion, c.nombre AS cliente_nombre
      FROM units u
      LEFT JOIN clients c ON c.id = u.cliente_id
      WHERE u.reserva_expira IS NOT NULL AND u.reserva_expira < ? AND u.estado = 'Reservado'
    `).all(nowISO) as Array<{ id: string; numero: string; type: string; cliente_id: string | null; reserva_vendedor_id: string | null; historial_ocupacion: string; cliente_nombre: string | null }>;

    for (const u of expired) {
      await liberarUnidad(u.id, 'Vencimiento');
      await cancelarSolicitudReservaPendiente(u.id); // no dejar la solicitud huérfana
      const clienteSuffix = u.cliente_nombre ? ` (${u.cliente_nombre})` : '';
      if (u.reserva_vendedor_id) {
        createNotification({ paraUserId: u.reserva_vendedor_id, titulo: 'Reserva vencida', mensaje: `La reserva de ${u.type} ${u.numero}${clienteSuffix} ha vencido y fue liberada automáticamente`, tipo: 'error', linkView: 'inventory', relatedId: u.id });
      }
      createNotification({ paraRol: 'JefeSala', titulo: 'Reserva vencida', mensaje: `${u.type} ${u.numero}${clienteSuffix} fue liberada por vencimiento`, tipo: 'warning', linkView: 'inventory', relatedId: u.id });
    }
    if (expired.length > 0) {
      console.log(`[checkReservasVencidas] Liberadas ${expired.length} reserva(s) vencida(s)`);
    }
  } catch (err) {
    console.error('[checkReservasVencidas]', err);
  }
  checkFollowUpAlerts();
}

async function checkFollowUpAlerts() {
  try {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    const items = await db.prepare(`
      SELECT qd.id, qd.user_id, qd.cliente_nombre, u.type, u.numero
      FROM quotation_drafts qd
      JOIN units u ON u.numero = (
        SELECT elem->>'numero'
        FROM json_array_elements((qd.data::json)->'selectedUnits') AS elem
        LIMIT 1
      ) AND u.project_id = qd.project_id
      WHERE qd.estado = 'generada'
        AND qd.fecha_generada < ?
        AND qd.fecha_generada > ?
        AND u.estado = 'Disponible'
        AND NOT EXISTS (
          SELECT 1 FROM notifications
          WHERE related_id = qd.id
            AND titulo = 'Seguimiento cotización'
        )
    `).all(threeDaysAgo, fourDaysAgo) as Array<{ id: string; user_id: string; cliente_nombre: string; type: string; numero: string }>;
    for (const item of items) {
      createNotification({
        paraUserId: item.user_id,
        titulo: 'Seguimiento cotización',
        mensaje: `¿Cómo te ha ido con la cotización de ${item.type} ${item.numero} para ${item.cliente_nombre || 'sin cliente'}?`,
        tipo: 'info',
        relatedId: item.id,
      });
    }
    if (items.length > 0) {
      console.log(`[checkFollowUpAlerts] Enviadas ${items.length} alerta(s) de seguimiento`);
    }
  } catch (err) {
    console.error('[checkFollowUpAlerts]', err);
  }
}

// El cron y las migraciones de arranque corren en init() (abajo), solo cuando isMain.

// ── UF Cache ────────────────────────────────────────────────────────────────
let ufCache: { value: number; fecha: string; cachedAt: number } | null = null;
const UF_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora

// Salvaguarda: asegura la tabla de caché de indicadores aunque el server ya estuviera arriba.
let indicadoresCacheReady = false;
async function ensureIndicadoresCache() {
  if (indicadoresCacheReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS indicadores_cache (
    clave TEXT PRIMARY KEY,
    valor NUMERIC,
    fecha TEXT,
    actualizado_at TIMESTAMPTZ DEFAULT NOW()
  )`).run();
  indicadoresCacheReady = true;
}

// Intenta varias fuentes públicas de la UF; devuelve null si todas fallan.
// Fuente principal: CMF Chile (oficial, sin API key). Fallbacks: mindicador.cl.
async function fetchUFExterno(): Promise<{ valor: number; fecha: string } | null> {
  const hoy = new Date();
  const dd = String(hoy.getDate()).padStart(2, '0');
  const mm = String(hoy.getMonth() + 1).padStart(2, '0');
  const yyyy = hoy.getFullYear();

  // Fuente 1 — CMF Chile (oficial, sin API key). Formato: { UFs: [{ Valor: "40.823,03", Fecha }] }
  try {
    const r = await fetch(
      `https://api.cmfchile.cl/api-sbifv3/recursos/v1/uf/dias/d/${dd}/m/${mm}/a/${yyyy}?formato=json`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (r.ok) {
      const d = await r.json() as { UFs?: Array<{ Valor?: string; Fecha?: string }> };
      const raw = d?.UFs?.[0]?.Valor;
      if (raw) {
        const valor = parseFloat(raw.replace(/\./g, '').replace(',', '.'));
        if (!isNaN(valor) && valor > 0) return { valor, fecha: d.UFs?.[0]?.Fecha ?? hoy.toISOString() };
      }
    }
  } catch { /* siguiente fuente */ }

  // Fuente 2 — mindicador.cl /api/uf/hoy
  try {
    const r = await fetch('https://mindicador.cl/api/uf/hoy', { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const d = await r.json() as { serie?: Array<{ valor: number; fecha: string }> };
      const valor = d.serie?.[0]?.valor;
      if (typeof valor === 'number' && valor > 0) return { valor, fecha: d.serie?.[0]?.fecha ?? hoy.toISOString() };
    }
  } catch { /* siguiente fuente */ }

  // Fuente 3 — mindicador.cl /api/uf (más reciente, sin fecha específica)
  try {
    const r = await fetch('https://mindicador.cl/api/uf', { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const d = await r.json() as { serie?: Array<{ valor: number; fecha: string }> };
      const valor = d.serie?.[0]?.valor;
      if (typeof valor === 'number' && valor > 0) return { valor, fecha: d.serie?.[0]?.fecha ?? hoy.toISOString() };
    }
  } catch { /* sin fuentes disponibles */ }

  return null;
}

// ── Usuarios (en tabla `users`, con hash bcrypt; seed en scripts/seed-users.ts) ─
type AppUser = { id: string; name: string; email: string; role: string; company: string; telefono: string; assignedProjectIds: string[]; passwordTemporal: boolean; recibeLeads?: boolean; activo?: boolean };

// Roles válidos del sistema (fuente autoritativa para validar la creación de usuarios).
const ROLES_VALIDOS = ['Admin', 'Supervisor', 'Ventas', 'Lectura', 'JefeSala'] as const;

// Genera la clave provisoria sugerida a partir del nombre: primer nombre normalizado
// (sin diacríticos ni caracteres no alfabéticos) + '12345'. Pura y exportada para testear.
// Si el primer nombre queda con menos de 2 letras, cae al prefijo del email.
export function sugerirPasswordProvisoria(nombreCompleto: string, email: string): string {
  const primerNombre = (nombreCompleto || '')
    .trim()
    .split(/\s+/)[0]
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')           // quita diacríticos (U+0300–U+036F); ñ → n, á → a
    .replace(/[^a-zA-Z]/g, '')         // quita guiones, puntos, dígitos
    .toLowerCase();
  const base = primerNombre.length >= 2
    ? primerNombre
    : (email.split('@')[0] || 'usuario')
        .normalize('NFD')
        .replace(/\p{Mn}/gu, '')
        .replace(/[^a-zA-Z0-9]/g, '')
        .toLowerCase();
  return `${base}12345`;
}

// Busca un usuario por id en la BD (reemplaza el viejo USERS.find). assigned_project_ids
// es JSONB y pg lo devuelve ya parseado como array.
async function getUserById(id: string): Promise<AppUser | undefined> {
  const r = await db.prepare(
    'SELECT id, name, email, role, company, telefono, assigned_project_ids, password_temporal FROM users WHERE id = ?'
  ).get(id) as Record<string, unknown> | undefined;
  if (!r) return undefined;
  return {
    id: r.id as string,
    name: r.name as string,
    email: r.email as string,
    role: r.role as string,
    company: (r.company as string) ?? '',
    telefono: (r.telefono as string) ?? '',
    assignedProjectIds: (r.assigned_project_ids as string[]) ?? [],
    passwordTemporal: r.password_temporal === true,
  };
}

type AuthenticatedRequest = express.Request & { userId: string; userRole: string };

// ── Auth Middleware ─────────────────────────────────────────────────────────
const requireAuth = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Token requerido' });
    return;
  }
  try {
    const payload = jwt.verify(authHeader.slice(7), JWT_SECRET, { algorithms: ['HS256'] }) as { userId: string; role: string };
    (req as AuthenticatedRequest).userId = payload.userId;
    (req as AuthenticatedRequest).userRole = payload.role;
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido o expirado' });
  }
};

const requireRole = (...roles: string[]) => (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const userRole = (req as AuthenticatedRequest).userRole;
  if (!userRole || !roles.includes(userRole)) {
    res.status(403).json({ error: `Rol ${userRole ?? 'desconocido'} no tiene permiso para esta acción` });
    return;
  }
  next();
};

// ── Bloqueo de escritura en proyectos terminados ─────────────────────────────
/**
 * Un proyecto terminado (projects.archivado = true) sigue siendo consultable y sus
 * reportes descargables, pero no admite ninguna modificación. El bloqueo vive acá, en el
 * backend: la UI que deshabilita botones es cortesía, no la garantía.
 *
 * Responde 409 y no 403 a propósito: no es un problema de permisos del usuario sino de
 * estado del recurso. El mismo usuario con el mismo rol puede editar otro proyecto.
 */
type ResolverProyecto = (req: express.Request) => Promise<string | null | undefined>;

const bloquearSiTerminado = (resolver: ResolverProyecto) =>
  async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const projectId = await resolver(req);
    // Sin projectId resoluble no hay nada que bloquear: la validación del handler decide.
    if (!projectId) { next(); return; }
    const row = await db.prepare('SELECT archivado, nombre FROM projects WHERE id = ?').get(projectId) as
      { archivado: boolean; nombre: string } | undefined;
    if (row?.archivado === true) {
      res.status(409).json({
        error: `El proyecto "${row.nombre}" está terminado y no admite modificaciones. Reábrelo para editarlo.`,
        codigo: 'PROYECTO_TERMINADO',
        projectId,
      });
      return;
    }
    next();
  };

/** El projectId viene en el body (creaciones y operaciones masivas). */
const desdeBody = (campo = 'projectId'): ResolverProyecto =>
  async (req) => {
    const v = (req.body as Record<string, unknown> | undefined)?.[campo];
    return typeof v === 'string' && v.length > 0 ? v : null;
  };

/** El :id de la ruta ES el projectId. */
const desdeParams = (campo = 'id'): ResolverProyecto =>
  async (req) => {
    const v = req.params[campo];
    return typeof v === 'string' && v.length > 0 ? v : null;
  };

/**
 * El :id de la ruta identifica una entidad; su proyecto se busca en la tabla.
 * La lista de tablas es cerrada: el nombre se interpola en el SQL, así que no puede
 * venir de la request.
 */
type TablaConProyecto = 'units' | 'clients' | 'quotation_drafts' | 'discount_requests' | 'approval_requests';
const desdeTabla = (tabla: TablaConProyecto, campo = 'id'): ResolverProyecto =>
  async (req) => {
    const entityId = req.params[campo];
    if (!entityId) return null;
    const row = await db.prepare(`SELECT project_id FROM ${tabla} WHERE id = ?`).get(entityId) as
      { project_id: string | null } | undefined;
    return row?.project_id ?? null;
  };

/**
 * POST /api/units/bulk-price-update no recibe projectId: su body es { unitIds, tipo,
 * valor, motivo }. El proyecto se resuelve desde las unidades, y el ORDER BY archivado
 * DESC hace que un lote mixto devuelva el proyecto TERMINADO — así el request se rechaza
 * completo en vez de aplicar el cambio a una parte.
 */
const desdeUnitIdsDelBody = (campo = 'unitIds'): ResolverProyecto =>
  async (req) => {
    const crudo = (req.body as Record<string, unknown> | undefined)?.[campo];
    if (!Array.isArray(crudo)) return null;
    const ids = crudo.filter((x): x is string => typeof x === 'string' && x.length > 0);
    if (ids.length === 0) return null;
    const placeholders = ids.map(() => '?').join(',');
    const row = await db.prepare(
      `SELECT u.project_id FROM units u JOIN projects p ON p.id = u.project_id
       WHERE u.id IN (${placeholders}) ORDER BY p.archivado DESC LIMIT 1`,
    ).get(...ids) as { project_id: string } | undefined;
    return row?.project_id ?? null;
  };

/**
 * Caso especial de POST /api/quotations/documents: no recibe projectId ni id de entidad,
 * solo project_name como query param (escribe un archivo, no una fila). Se resuelve por
 * nombre, que NO tiene restricción de unicidad en la tabla — si dos proyectos comparten
 * nombre el bloqueo es ambiguo, y si el nombre no coincide con ninguno no bloquea nada.
 * Es la mejor resolución disponible sin cambiar el contrato del endpoint.
 */
const desdeNombreProyectoEnQuery = (campo = 'project_name'): ResolverProyecto =>
  async (req) => {
    const nombre = (req.query as Record<string, string | undefined>)[campo];
    if (!nombre) return null;
    const row = await db.prepare('SELECT id FROM projects WHERE nombre = ? ORDER BY archivado DESC LIMIT 1').get(nombre) as
      { id: string } | undefined;
    return row?.id ?? null;
  };

/**
 * Bloqueo por proyecto asignado. Apagado por defecto: mientras ENFORCE_PROJECT_ACCESS no
 * sea 'true' solo se audita ("habria sido bloqueado"), igual que antes. Se lee en cada
 * llamada (no al arrancar) para que los tests puedan activarlo y desactivarlo.
 *
 * Antes de encenderlo en producción: revisar en la Bitácora las entradas 'Project access
 * audit' — un usuario no-Admin con assigned_project_ids = [] pierde acceso a TODO.
 */
const accesoPorProyectoActivo = () => process.env.ENFORCE_PROJECT_ACCESS === 'true';

class AccesoProyectoDenegado extends Error {
  constructor(public projectId: string, public reason: string) {
    super(`Sin acceso al proyecto ${projectId} (${reason})`);
  }
}

/** Usuario actual si NO puede acceder al proyecto (null si puede o no hay nada que evaluar). */
async function usuarioSinAcceso(req: express.Request, projectId: string | null | undefined) {
  if (!projectId) return null;
  const userId = (req as AuthenticatedRequest).userId;
  if (!userId) return null;
  const user = await getUserById(userId);
  if (!user || canAccessProject(user, projectId)) return null;
  return { user, reason: getProjectAccessDecision(user, projectId).reason };
}

async function registrarAccesoDenegado(
  req: express.Request, user: NonNullable<Awaited<ReturnType<typeof getUserById>>>,
  projectId: string, reason: string, context: string,
) {
  const description = accesoPorProyectoActivo()
    ? `BLOQUEADO: ${context} para projectId=${projectId} (${reason})`
    : `AUDIT: ${context} habria sido bloqueado para projectId=${projectId} (${reason})`;
  console.warn(`[project-access:${accesoPorProyectoActivo() ? 'block' : 'audit'}] user=${user.email} role=${user.role} projectId=${projectId} context="${context}" reason=${reason}`);
  await createAuditLog(user.id, user.name, user.role, 'Project access audit', 'Project', projectId, description, req.ip);
}

/**
 * Operación sobre UN proyecto. Con el bloqueo activo lanza AccesoProyectoDenegado, que el
 * middleware de errores responde con 403. Tiene que llamarse ANTES de escribir y FUERA de
 * cualquier try/catch que convierta errores en 500.
 */
async function auditProjectAccess(req: express.Request, projectId: string | null | undefined, context: string) {
  const denegado = await usuarioSinAcceso(req, projectId);
  if (!denegado) return;
  await registrarAccesoDenegado(req, denegado.user, projectId as string, denegado.reason, context);
  if (accesoPorProyectoActivo()) throw new AccesoProyectoDenegado(projectId as string, denegado.reason);
}

/** Operación sobre VARIOS proyectos (escrituras masivas): se rechaza completa si falta alguno. */
async function auditProjectAccessForProjectIds(req: express.Request, projectIds: Array<string | null | undefined>, context: string) {
  const uniqueIds = [...new Set(projectIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  for (const projectId of uniqueIds) {
    await auditProjectAccess(req, projectId, context);
  }
}

/**
 * Listados: no se rechaza la respuesta entera (la app pide todas las unidades/clientes de
 * una vez), se filtran las filas de proyectos sin acceso. Con el bloqueo apagado devuelve
 * las filas tal cual y solo audita.
 */
async function filtrarPorAccesoProyecto<T>(
  req: express.Request, rows: T[], proyectoDe: (row: T) => unknown, context: string,
): Promise<T[]> {
  const ids = [...new Set(rows.map(proyectoDe).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const sinAcceso = new Set<string>();
  for (const projectId of ids) {
    const denegado = await usuarioSinAcceso(req, projectId);
    if (!denegado) continue;
    sinAcceso.add(projectId);
    await registrarAccesoDenegado(req, denegado.user, projectId, denegado.reason, context);
  }
  if (!accesoPorProyectoActivo() || sinAcceso.size === 0) return rows;
  return rows.filter(r => !sinAcceso.has(proyectoDe(r) as string));
}

const proyectoDeFila = (r: Record<string, unknown>) => r.project_id ?? r.projectId;

// Los errores de los handlers async los captura `express-async-errors` (importado
// arriba) y los enruta al middleware de errores global definido al final del archivo.

// Protected uploads route (auth required, path traversal prevented)
app.use('/uploads', requireAuth, (req: express.Request, res: express.Response) => {
  const uploadsDir = path.resolve(UPLOADS_DIR);
  const filePath = path.resolve(path.join(uploadsDir, req.path));
  if (!filePath.startsWith(uploadsDir + path.sep) && filePath !== uploadsDir) {
    res.status(403).json({ error: 'Acceso denegado' });
    return;
  }
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Archivo no encontrado' });
    return;
  }
  res.sendFile(filePath);
});

// ═══════════════════════════════════════════════════════════════════════════
// ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════

// ── 0. GET /api/health ────────────────────────────────────────────────────────
// Para el reverse proxy / process manager: 200 si PostgreSQL responde, 503 si no.
app.get('/api/health', async (_req, res) => {
  try {
    await ping();
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'db-unavailable' });
  }
});

// ── 1. GET /api/uf-hoy ──────────────────────────────────────────────────────
app.get('/api/uf-hoy', async (_req, res) => {
  await ensureIndicadoresCache();

  // 1. Leer caché persistente en BD
  const cached = await db.prepare(
    `SELECT valor, fecha, actualizado_at FROM indicadores_cache WHERE clave = 'uf_hoy'`
  ).get() as { valor: number | string; fecha: string | null; actualizado_at: string } | undefined;
  const cachedValor = cached ? Number(cached.valor) : NaN;
  const cachedEdadMs = cached ? Date.now() - new Date(cached.actualizado_at).getTime() : Infinity;

  // 2. Si la caché tiene menos de 1 hora → usarla directamente
  if (cached && cachedValor > 0 && cachedEdadMs < UF_CACHE_TTL_MS) {
    ufCache = { value: cachedValor, fecha: cached.fecha ?? new Date().toISOString(), cachedAt: Date.now() - cachedEdadMs };
    res.json({ uf: cachedValor, fecha: cached.fecha ?? new Date().toISOString() });
    return;
  }

  // 3. Caché vencida o inexistente → intentar fuentes externas
  const fresh = await fetchUFExterno();
  if (fresh) {
    await db.prepare(`
      INSERT INTO indicadores_cache (clave, valor, fecha, actualizado_at)
      VALUES ('uf_hoy', ?, ?, NOW())
      ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor, fecha = excluded.fecha, actualizado_at = NOW()
    `).run(fresh.valor, fresh.fecha);
    ufCache = { value: fresh.valor, fecha: fresh.fecha, cachedAt: Date.now() };
    res.json({ uf: fresh.valor, fecha: fresh.fecha });
    return;
  }

  // 4. Fetch falló → servir el último valor cacheado aunque sea antiguo
  if (cached && cachedValor > 0) {
    res.json({ uf: cachedValor, fecha: cached.fecha ?? new Date().toISOString(), cached: true, stale: true });
    return;
  }
  if (ufCache) {
    res.json({ uf: ufCache.value, fecha: ufCache.fecha, cached: true, stale: true });
    return;
  }
  res.status(503).json({ error: 'Servicio UF no disponible temporalmente' });
});

// ── 1b. POST /api/ai/extract-transaction ──────────────────────────────────────
// La extracción con Gemini corre en el backend (la API key nunca llega al navegador).
app.post('/api/ai/extract-transaction', requireAuth, async (req, res) => {
  const { base64Image } = req.body as { base64Image?: string };
  if (!base64Image) { res.status(400).json({ error: 'base64Image requerido' }); return; }
  try {
    const data = await extractTransactionData(base64Image);
    res.json(data);
  } catch (err) {
    console.error('[ai extract]', err);
    res.status(502).json({ error: 'No se pudo extraer datos con IA' });
  }
});

// ── 2. POST /api/auth/login ──────────────────────────────────────────────────
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body as { email: string; password: string };
  const row = await db.prepare(
    'SELECT id, name, email, role, company, telefono, assigned_project_ids, password_hash, activo, password_temporal FROM users WHERE email = ?'
  ).get(email) as Record<string, unknown> | undefined;
  if (!row || !(await bcrypt.compare(password || '', row.password_hash as string))) {
    res.status(401).json({ error: 'Credenciales incorrectas' });
    return;
  }
  // 4.1: cuenta desactivada → mismo error genérico (no revelar que la cuenta existe).
  // Orden intacto: bcrypt primero, luego activo. La clave temporal SÍ permite login exitoso;
  // el bloqueo (pantalla de cambio forzado) es posterior, en el frontend.
  if (row.activo === false) {
    res.status(401).json({ error: 'Credenciales incorrectas' });
    return;
  }
  const user: AppUser = {
    id: row.id as string,
    name: row.name as string,
    email: row.email as string,
    role: row.role as string,
    company: (row.company as string) ?? '',
    telefono: (row.telefono as string) ?? '',
    assignedProjectIds: (row.assigned_project_ids as string[]) ?? [],
    passwordTemporal: row.password_temporal === true,
  };
  const token = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '8h', algorithm: 'HS256' });
  createAuditLog(user.id, user.name, user.role, 'Login', 'Auth', user.id, `Login exitoso desde ${req.ip || 'IP desconocida'}`);
  res.json({ token, user });
});

// ── 3. GET /api/me ───────────────────────────────────────────────────────────
app.get('/api/me', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const user = await getUserById(userId);
  if (!user) {
    res.status(404).json({ error: 'Usuario no encontrado' });
    return;
  }
  res.json({ user });
});

// ── 3b. GET /api/users (FIX P2-4) ────────────────────────────────────────────
// Lista de usuarios reales (para selectores como el de Ejecutivo). Requiere JWT.
app.get('/api/users', requireAuth, async (_req, res) => {
  const rows = await db.prepare(
    'SELECT id, name, email, role, company, telefono, assigned_project_ids, password_temporal, recibe_leads, activo FROM users ORDER BY name'
  ).all() as Record<string, unknown>[];
  res.json(rows.map(r => ({
    id: r.id as string,
    name: r.name as string,
    email: r.email as string,
    role: r.role as string,
    company: (r.company as string) ?? '',
    telefono: (r.telefono as string) ?? '',
    assignedProjectIds: (r.assigned_project_ids as string[]) ?? [],
    passwordTemporal: r.password_temporal === true,
    recibeLeads: r.recibe_leads === true,
    activo: r.activo !== false,
  })));
});

// ── 3c. POST /api/users — crear usuario (Admin) con clave provisoria ──────────
// El servidor determina la clave (sugerirPasswordProvisoria) y nace con
// password_temporal=true. Nunca acepta password/password_hash/password_temporal del cliente.
app.post('/api/users', requireAuth, requireRole('Admin'), async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const company = typeof body.company === 'string' ? body.company.trim() : '';
  // Punto 9: teléfono de contacto del ejecutivo; sale en la firma de la cotización.
  const telefono = typeof body.telefono === 'string' ? body.telefono.trim() : '';
  const role = typeof body.role === 'string' ? body.role : '';

  if (!name) { res.status(400).json({ error: 'El nombre es obligatorio' }); return; }
  if (!email) { res.status(400).json({ error: 'El correo es obligatorio' }); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'El correo no tiene un formato válido' }); return;
  }
  if (!(ROLES_VALIDOS as readonly string[]).includes(role)) {
    res.status(400).json({ error: 'Rol inválido' }); return;
  }

  // assignedProjectIds: arreglo de strings, default [].
  let assigned: string[] = [];
  if (body.assignedProjectIds !== undefined) {
    if (!Array.isArray(body.assignedProjectIds) || !body.assignedProjectIds.every(x => typeof x === 'string')) {
      res.status(400).json({ error: 'assignedProjectIds debe ser un arreglo de strings' }); return;
    }
    assigned = body.assignedProjectIds as string[];
  }
  // Regla autoritativa: Admin y Supervisor ven/operan TODOS los proyectos → nunca se
  // restringen por assigned_project_ids. Para JefeSala/Ventas/Lectura, [] es "sin acceso".
  if (role === 'Admin' || role === 'Supervisor') assigned = [];

  // Reparto de leads web: opcional, default false. El rol Lectura (solo ver) no puede recibir leads.
  let recibeLeads = false;
  if (body.recibeLeads !== undefined) {
    if (typeof body.recibeLeads !== 'boolean') {
      res.status(400).json({ error: 'recibeLeads debe ser verdadero o falso' }); return;
    }
    recibeLeads = body.recibeLeads;
  }
  if (recibeLeads && role === 'Lectura') {
    res.status(400).json({ error: 'El rol Lectura no puede recibir leads' }); return;
  }

  // Email duplicado → 409. Verificación explícita (la columna es UNIQUE de todos modos).
  const dup = await db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string } | undefined;
  if (dup) { res.status(409).json({ error: 'Ya existe un usuario con ese correo' }); return; }

  const plain = sugerirPasswordProvisoria(name, email);
  const hash = await bcrypt.hash(plain, 10);
  const id = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO users (id, name, email, password_hash, role, company, telefono, assigned_project_ids, activo, password_temporal, recibe_leads)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, true, true, ?)
  `).run(id, name, email, hash, role, company, telefono, JSON.stringify(assigned), recibeLeads);

  const actorId = (req as AuthenticatedRequest).userId;
  const actor = await getUserById(actorId);
  // Fire-and-forget; jamás la clave en claro en el description.
  createAuditLog(actorId, actor?.name ?? 'Admin', (req as AuthenticatedRequest).userRole,
    'Crear usuario', 'User', id, `Creó al usuario ${name} <${email}> con rol ${role}`, req.ip);

  const user: AppUser = { id, name, email, role, company, telefono, assignedProjectIds: assigned, passwordTemporal: true, recibeLeads, activo: true };
  res.status(201).json({ user, passwordProvisoria: plain }); // única vez que la clave en claro sale del servidor
});

// ── 3c-bis. PATCH /api/users/:id — editar usuario (Admin) ────────────────────
/**
 * Punto 9. Hasta ahora la edición de perfiles era SOLO estado local del frontend: lo que
 * se cambiaba en "Admin · Perfiles" no tocaba la BD y se perdía al recargar. Este endpoint
 * la hace real.
 *
 * Nunca acepta password, password_hash, password_temporal ni activo: para la clave están
 * reset-password y el cambio forzado; para activo, su propio flujo.
 *
 * Cuidado con la clave provisoria: GET /api/users/:id/provisional-password la RECALCULA
 * desde el name/email vigentes. Si acá se cambia el nombre de un usuario que todavía no
 * definió su clave, el hash guardado quedaría atado al nombre viejo y esa clave dejaría de
 * servir. Por eso, cuando password_temporal sigue en true y cambia name o email, se
 * recalcula y re-hashea la provisoria: la invariante "la clave es derivable del nombre
 * actual" se mantiene.
 */
app.patch('/api/users/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  const targetId = req.params.id;
  const actorId = (req as AuthenticatedRequest).userId;
  const body = req.body as Record<string, unknown>;

  const target = await db.prepare(
    'SELECT id, name, email, role, company, telefono, assigned_project_ids, password_temporal, recibe_leads, activo FROM users WHERE id = ?'
  ).get(targetId) as Record<string, unknown> | undefined;
  if (!target) { res.status(404).json({ error: 'Usuario no encontrado' }); return; }

  const name = body.name !== undefined
    ? (typeof body.name === 'string' ? body.name.trim() : '')
    : (target.name as string);
  if (!name) { res.status(400).json({ error: 'El nombre es obligatorio' }); return; }

  const email = body.email !== undefined
    ? (typeof body.email === 'string' ? body.email.trim().toLowerCase() : '')
    : (target.email as string);
  if (!email) { res.status(400).json({ error: 'El correo es obligatorio' }); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'El correo no tiene un formato válido' }); return;
  }
  if (email !== (target.email as string)) {
    const dup = await db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(email, targetId) as { id: string } | undefined;
    if (dup) { res.status(409).json({ error: 'Ya existe un usuario con ese correo' }); return; }
  }

  const company = body.company !== undefined
    ? (typeof body.company === 'string' ? body.company.trim() : '')
    : ((target.company as string) ?? '');
  const telefono = body.telefono !== undefined
    ? (typeof body.telefono === 'string' ? body.telefono.trim() : '')
    : ((target.telefono as string) ?? '');

  const role = body.role !== undefined
    ? (typeof body.role === 'string' ? body.role : '')
    : (target.role as string);
  if (!(ROLES_VALIDOS as readonly string[]).includes(role)) {
    res.status(400).json({ error: 'Rol inválido' }); return;
  }
  // Guarda anti-bloqueo: un Admin no puede quitarse a sí mismo el rol Admin. Si fuera el
  // único, el sistema quedaría sin nadie capaz de administrarlo.
  if (targetId === actorId && (target.role as string) === 'Admin' && role !== 'Admin') {
    res.status(409).json({ error: 'No puedes quitarte a ti mismo el rol Admin. Pídeselo a otro administrador.' });
    return;
  }

  let assigned: string[] = (target.assigned_project_ids as string[]) ?? [];
  if (body.assignedProjectIds !== undefined) {
    if (!Array.isArray(body.assignedProjectIds) || !body.assignedProjectIds.every(x => typeof x === 'string')) {
      res.status(400).json({ error: 'assignedProjectIds debe ser un arreglo de strings' }); return;
    }
    assigned = body.assignedProjectIds as string[];
  }
  // Misma regla autoritativa que en POST: Admin y Supervisor operan TODOS los proyectos.
  if (role === 'Admin' || role === 'Supervisor') assigned = [];

  // Reparto de leads web. Si no viene, se conserva. El rol Lectura nunca recibe leads: si
  // se le cambia el rol a Lectura, la marca se apaga sola.
  let recibeLeads = target.recibe_leads === true;
  if (body.recibeLeads !== undefined) {
    if (typeof body.recibeLeads !== 'boolean') {
      res.status(400).json({ error: 'recibeLeads debe ser verdadero o falso' }); return;
    }
    if (body.recibeLeads && role === 'Lectura') {
      res.status(400).json({ error: 'El rol Lectura no puede recibir leads' }); return;
    }
    recibeLeads = body.recibeLeads;
  }
  if (role === 'Lectura') recibeLeads = false;

  const identidadCambio = name !== (target.name as string) || email !== (target.email as string);
  if (target.password_temporal === true && identidadCambio) {
    const plain = sugerirPasswordProvisoria(name, email);
    const hash = await bcrypt.hash(plain, 10);
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, targetId);
  }

  await db.prepare(`
    UPDATE users
       SET name = ?, email = ?, company = ?, telefono = ?, role = ?,
           assigned_project_ids = ?, recibe_leads = ?, updated_at = now()
     WHERE id = ?
  `).run(name, email, company, telefono, role, JSON.stringify(assigned), recibeLeads, targetId);

  const cambios: string[] = [];
  if (name !== (target.name as string)) cambios.push(`nombre → ${name}`);
  if (email !== (target.email as string)) cambios.push(`correo → ${email}`);
  if (company !== (((target.company as string)) ?? '')) cambios.push(`empresa → ${company || '(vacío)'}`);
  if (telefono !== (((target.telefono as string)) ?? '')) cambios.push(`teléfono → ${telefono || '(vacío)'}`);
  if (role !== (target.role as string)) cambios.push(`rol ${target.role as string} → ${role}`);
  if (JSON.stringify(assigned) !== JSON.stringify((target.assigned_project_ids as string[]) ?? [])) {
    cambios.push(`proyectos asignados (${assigned.length})`);
  }
  if (recibeLeads !== (target.recibe_leads === true)) cambios.push(`recibe leads → ${recibeLeads ? 'sí' : 'no'}`);

  const actor = await getUserById(actorId);
  createAuditLog(actorId, actor?.name ?? 'Admin', (req as AuthenticatedRequest).userRole,
    'Editar usuario', 'User', targetId,
    cambios.length ? `Editó a ${target.name as string}: ${cambios.join(', ')}` : `Guardó a ${target.name as string} sin cambios`,
    req.ip);

  const user: AppUser = {
    id: targetId, name, email, role, company, telefono,
    assignedProjectIds: assigned,
    passwordTemporal: target.password_temporal === true,
    recibeLeads,
    activo: target.activo !== false,
  };
  res.json({ user });
});

// ── 3d. POST /api/users/:id/reset-password — regenerar clave provisoria (Admin) ─
// Recalcula la clave sugerida a partir del name/email actuales y vuelve a marcar
// password_temporal=true. Un Admin puede resetear su propia clave (caerá en la pantalla forzada).
app.post('/api/users/:id/reset-password', requireAuth, requireRole('Admin'), async (req, res) => {
  const targetId = req.params.id;
  const target = await db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(targetId) as Record<string, unknown> | undefined;
  if (!target) { res.status(404).json({ error: 'Usuario no encontrado' }); return; }

  const plain = sugerirPasswordProvisoria(target.name as string, target.email as string);
  const hash = await bcrypt.hash(plain, 10);
  await db.prepare('UPDATE users SET password_hash = ?, password_temporal = true, updated_at = now() WHERE id = ?').run(hash, targetId);

  const actorId = (req as AuthenticatedRequest).userId;
  const actor = await getUserById(actorId);
  createAuditLog(actorId, actor?.name ?? 'Admin', (req as AuthenticatedRequest).userRole,
    'Reset de contraseña', 'User', targetId, `Regeneró la clave provisoria de ${target.name as string} <${target.email as string}>`, req.ip);

  res.json({ passwordProvisoria: plain });
});

// ── 3d-bis. GET /api/users/:id/provisional-password — ver la clave vigente (Admin) ─
// Solo posible mientras el usuario no cambió su clave (en BD solo hay hash bcrypt, irreversible).
// Recalcula la clave desde el name/email vigentes reusando sugerirPasswordProvisoria — no se
// duplica la normalización en el frontend para que patrón y hash no se desincronicen.
app.get('/api/users/:id/provisional-password', requireAuth, requireRole('Admin'), async (req, res) => {
  const targetId = req.params.id;
  const target = await db.prepare('SELECT id, name, email, password_temporal FROM users WHERE id = ?').get(targetId) as Record<string, unknown> | undefined;
  if (!target) { res.status(404).json({ error: 'Usuario no encontrado' }); return; }

  // 409 (estado del recurso, no permisos): el usuario ya definió su propia clave.
  if (target.password_temporal !== true) {
    res.status(409).json({ error: 'El usuario ya definió su propia clave; no es recuperable' });
    return;
  }

  // NOTA: se recalcula desde el `name` ACTUAL. La invariante que lo hace seguro es que el
  // hash guardado siempre derive del nombre vigente. PATCH /api/users/:id la sostiene:
  // cuando edita name/email de un usuario con password_temporal=true, re-hashea la clave
  // provisoria con el nombre nuevo. Cualquier otra vía que edite el nombre tiene que hacer
  // lo mismo, o esta clave deja de servir sin aviso.
  const actorId = (req as AuthenticatedRequest).userId;
  const actor = await getUserById(actorId);
  createAuditLog(actorId, actor?.name ?? 'Admin', (req as AuthenticatedRequest).userRole,
    'Consulta de clave provisoria', 'User', targetId, `Consultó la clave provisoria de ${target.name as string} <${target.email as string}>`, req.ip);

  res.json({ passwordProvisoria: sugerirPasswordProvisoria(target.name as string, target.email as string) });
});

// ── 3e. POST /api/auth/change-password — el usuario cambia su propia clave ─────
// requireAuth solamente: cualquier rol cambia SU propia clave. Limiter propio (no login).
app.post('/api/auth/change-password', passwordChangeLimiter, requireAuth, async (req, res) => {
  const { passwordActual, passwordNueva } = req.body as { passwordActual?: string; passwordNueva?: string };
  const userId = (req as AuthenticatedRequest).userId;
  const row = await db.prepare('SELECT id, name, email, role, password_hash FROM users WHERE id = ?').get(userId) as Record<string, unknown> | undefined;
  if (!row) { res.status(404).json({ error: 'Usuario no encontrado' }); return; }

  if (!passwordActual || !(await bcrypt.compare(passwordActual, row.password_hash as string))) {
    res.status(401).json({ error: 'La contraseña actual es incorrecta' }); return;
  }
  const nueva = passwordNueva || '';
  if (nueva.length < 8) {
    res.status(400).json({ error: 'La nueva contraseña debe tener al menos 8 caracteres' }); return;
  }
  if (nueva === passwordActual) {
    res.status(400).json({ error: 'La nueva contraseña debe ser distinta de la actual' }); return;
  }
  // No permitir dejar la clave provisoria sugerida como definitiva.
  if (nueva === sugerirPasswordProvisoria(row.name as string, row.email as string)) {
    res.status(400).json({ error: 'La nueva contraseña no puede ser la clave provisoria sugerida' }); return;
  }

  const hash = await bcrypt.hash(nueva, 10);
  await db.prepare('UPDATE users SET password_hash = ?, password_temporal = false, updated_at = now() WHERE id = ?').run(hash, userId);
  createAuditLog(userId, row.name as string, row.role as string,
    'Cambio de contraseña', 'Auth', userId, 'El usuario cambió su contraseña', req.ip);

  res.json({ ok: true });
});

// ── 4. Borradores de Cotización ──────────────────────────────────────────────

app.post('/api/quotation-drafts', requireAuth, bloquearSiTerminado(desdeBody('projectId')), async (req, res) => {
  const { id, projectId, clienteRut, clienteNombre, clienteId, ...rest } = req.body as Record<string, unknown>;
  const userId = (req as AuthenticatedRequest).userId;
  const draftId = (id as string) || crypto.randomUUID();
  const now = new Date().toISOString();
  const data = JSON.stringify({ projectId, clienteRut, clienteNombre, clienteId, ...rest });
  await auditProjectAccess(req, projectId as string | undefined, 'POST /api/quotation-drafts');

  await db.prepare(`
    INSERT INTO quotation_drafts (id, project_id, user_id, cliente_rut, cliente_nombre, cliente_id, data, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      data           = excluded.data,
      cliente_rut    = excluded.cliente_rut,
      cliente_nombre = excluded.cliente_nombre,
      cliente_id     = excluded.cliente_id,
      updated_at     = excluded.updated_at
  `).run(draftId, (projectId as string) || null, userId, (clienteRut as string) || null, (clienteNombre as string) || null, (clienteId as string) || null, data, now, now);

  res.json({ id: draftId, projectId, clienteRut, clienteNombre, clienteId, updatedAt: now });
});

app.get('/api/quotation-drafts', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const { unitNumero, projectId: qProjectId } = req.query as { unitNumero?: string; projectId?: string };
  await auditProjectAccess(req, qProjectId, 'GET /api/quotation-drafts');

  let rows: Array<Record<string, unknown>>;

  if (unitNumero && qProjectId) {
    rows = await db.prepare(
      `SELECT * FROM quotation_drafts
       WHERE estado = 'generada'
         AND project_id = ?
         AND (
           data LIKE '%"numero":"' || ? || '",%'
           OR data LIKE '%"numero":"' || ? || '"}%'
         )
       ORDER BY updated_at DESC`
    ).all(qProjectId, unitNumero, unitNumero) as Array<Record<string, unknown>>;
  } else if (userRole === 'Admin' || userRole === 'Supervisor') {
    if (qProjectId) {
      rows = await db.prepare(
        'SELECT * FROM quotation_drafts WHERE project_id = ? ORDER BY updated_at DESC'
      ).all(qProjectId) as Array<Record<string, unknown>>;
    } else {
      rows = await db.prepare(
        'SELECT * FROM quotation_drafts ORDER BY updated_at DESC'
      ).all() as Array<Record<string, unknown>>;
    }
  } else if (userRole === 'JefeSala') {
    if (qProjectId) {
      rows = await db.prepare(
        'SELECT * FROM quotation_drafts WHERE project_id = ? ORDER BY updated_at DESC'
      ).all(qProjectId) as Array<Record<string, unknown>>;
    } else {
      const jefe = await getUserById(userId);
      const projectIds = (jefe?.assignedProjectIds ?? []) as readonly string[];
      if (projectIds.length === 0) {
        rows = await db.prepare(
          'SELECT * FROM quotation_drafts WHERE user_id = ? ORDER BY updated_at DESC'
        ).all(userId) as Array<Record<string, unknown>>;
      } else {
        const placeholders = projectIds.map(() => '?').join(',');
        rows = await db.prepare(
          `SELECT * FROM quotation_drafts WHERE project_id IN (${placeholders}) ORDER BY updated_at DESC`
        ).all(...(projectIds as string[])) as Array<Record<string, unknown>>;
      }
    }
  } else {
    if (qProjectId) {
      rows = await db.prepare(
        'SELECT * FROM quotation_drafts WHERE user_id = ? AND project_id = ? ORDER BY updated_at DESC'
      ).all(userId, qProjectId) as Array<Record<string, unknown>>;
    } else {
      rows = await db.prepare(
        'SELECT * FROM quotation_drafts WHERE user_id = ? ORDER BY updated_at DESC'
      ).all(userId) as Array<Record<string, unknown>>;
    }
  }

  const visibles = await filtrarPorAccesoProyecto(req, rows, proyectoDeFila, 'GET /api/quotation-drafts');
  res.json(visibles.map(r => ({
    ...r,
    clienteNombre: r.cliente_nombre,
    clienteRut: r.cliente_rut,
    clienteId: r.cliente_id,
    data: JSON.parse((r.data as string) || '{}'),
  })));
});

app.delete('/api/quotation-drafts/:id', requireAuth, bloquearSiTerminado(desdeTabla('quotation_drafts')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const existing = await db.prepare(
    'SELECT project_id FROM quotation_drafts WHERE id = ? AND user_id = ?'
  ).get(req.params.id, userId) as { project_id: string | null } | undefined;
  await auditProjectAccess(req, existing?.project_id, 'DELETE /api/quotation-drafts/:id');
  const result = await db.prepare(
    'DELETE FROM quotation_drafts WHERE id = ? AND user_id = ?'
  ).run(req.params.id, userId);

  if (result.changes === 0) {
    res.status(404).json({ error: 'Borrador no encontrado o sin permisos' });
    return;
  }
  res.json({ ok: true });
});

app.post('/api/quotation-drafts/:id/generate', requireAuth, bloquearSiTerminado(desdeTabla('quotation_drafts')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const { id } = req.params;
  const { vendedorId } = req.body as { vendedorId?: string };
  const now = new Date().toISOString();
  // Antes de la transacción y fuera del try: el catch de abajo convertiría el 403 en 500.
  await auditProjectAccess(req, await desdeTabla('quotation_drafts')(req), 'POST /api/quotation-drafts/:id/generate');

  try {
    const draft = await withTx(async (tx) => {
      const d = await tx.prepare(
        `SELECT id, project_id, cliente_id, cliente_nombre, cliente_rut, data FROM quotation_drafts WHERE id = ? AND user_id = ?`
      ).get(id, userId) as { id: string; project_id: string; cliente_id: string; cliente_nombre: string; cliente_rut: string; data: string } | undefined;

      if (!d) throw new Error('DRAFT_NOT_FOUND');

      const data = (() => {
        try { return JSON.parse(d.data || '{}') as { selectedUnits?: Array<{ id: string; numero: string; precioLista: number }>; adjustments?: Array<{ key: string; value: Record<string, unknown> }>; adjustDrafts?: Record<string, { type: '%' | 'UF'; rawValue: string; applied: boolean }> }; }
        catch { return {}; }
      })();

      await tx.prepare(
        `UPDATE quotation_drafts SET estado = 'generada', fecha_generada = ?, generada_por = ? WHERE id = ?`
      ).run(now, vendedorId ?? userId, id);

      const paymentConfig = (data.adjustments ?? []).find(a => a.key === 'paymentConfig')?.value as Record<string, unknown> | undefined;

      if (paymentConfig?.includePaymentPlan) {
        const promesaPct   = parseFloat(String(paymentConfig.promesaPct   ?? 0));
        const cuotasPct    = parseFloat(String(paymentConfig.cuotasPct    ?? 0));
        const escrituraPct = parseFloat(String(paymentConfig.escrituraPct ?? 0));
        const cuotasN      = parseInt(String(paymentConfig.nCuotasNew     ?? 0), 10);
        const bonoPiePct   = parseFloat(String(paymentConfig.bonoPct      ?? 0));
        const creditoPct   = Math.max(0, 100 - promesaPct - cuotasPct - escrituraPct);
        const bonoPieUnits: string[] = Array.isArray(paymentConfig.bonoPieUnits) ? (paymentConfig.bonoPieUnits as string[]) : [];

        // id es un UUID nuevo en cada iteración: no hay conflicto, basta INSERT (antes INSERT OR REPLACE).
        const insertPlan = tx.prepare(`
          INSERT INTO payment_plans
            (id, quotation_id, unit_numero, project_id, cliente_id, cliente_rut, cliente_nombre,
             precio_venta_final, promesa_pct, cuotas_pct, cuotas_n, escritura_pct, credito_pct,
             bono_pie_pct, aplica_bono_pie, descuento_pct, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const unit of (data.selectedUnits ?? [])) {
          const adj = data.adjustDrafts?.[unit.id];
          let descuentoPct = 0;
          if (adj?.applied) {
            if (adj.type === '%') descuentoPct = parseFloat(adj.rawValue) || 0;
            else if (adj.type === 'UF' && unit.precioLista > 0) {
              descuentoPct = (parseFloat(adj.rawValue) / unit.precioLista) * 100;
            }
          }
          await insertPlan.run(
            crypto.randomUUID(), d.id, unit.numero, d.project_id,
            d.cliente_id || null, d.cliente_rut || null, d.cliente_nombre || null,
            unit.precioLista * (1 - descuentoPct / 100),
            promesaPct, cuotasPct, cuotasN, escrituraPct, creditoPct,
            bonoPiePct, bonoPieUnits.includes(unit.id) ? 1 : 0, descuentoPct, now
          );
        }
      }

      return d;
    });

    const genUser = await getUserById(userId);
    const parsedDataForAudit = (() => { try { return JSON.parse(draft.data || '{}') as { selectedUnits?: Array<{ numero: string }> }; } catch { return {}; } })();
    const unidadesStr = parsedDataForAudit.selectedUnits?.map(u => u.numero).join(', ') || 'sin unidades';
    createAuditLog(userId, genUser?.name || '', genUser?.role || '', 'Cotización generada', 'Quotation', id,
      `Cotización para ${draft.cliente_nombre || 'sin cliente'} (${draft.cliente_rut || '—'}) — unidades: ${unidadesStr} — por ${genUser?.name || ''}`);
    createNotification({
      paraRol: 'JefeSala',
      titulo: 'Nueva cotización generada',
      mensaje: `${genUser?.name || 'Vendedor'} cotizó [${unidadesStr}] para ${draft.cliente_nombre || 'sin cliente'}`,
      tipo: 'info',
      linkView: 'inventory',
      relatedId: id,
    });
    res.json({ ok: true, fechaGenerada: now });
  } catch (err: unknown) {
    const msg = (err as Error).message;
    if (msg === 'DRAFT_NOT_FOUND') { res.status(404).json({ error: 'Borrador no encontrado o sin permisos' }); return; }
    console.error('[generate quotation]', err);
    res.status(500).json({ error: 'Error al generar la cotización' });
  }
});

app.post('/api/quotation-drafts/:id/pdf', requireAuth, bloquearSiTerminado(desdeTabla('quotation_drafts')), async (req, res) => {
  const { id } = req.params;
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const { pdfBase64 } = req.body as { pdfBase64?: string };

  if (!pdfBase64) {
    res.status(400).json({ error: 'pdfBase64 es requerido' });
    return;
  }

  const draft = (['Admin', 'Supervisor', 'JefeSala'].includes(userRole))
    ? await db.prepare('SELECT id, user_id, cliente_nombre, project_id FROM quotation_drafts WHERE id = ?').get(id) as { id: string; user_id: string; cliente_nombre: string; project_id: string | null } | undefined
    : await db.prepare('SELECT id, user_id, cliente_nombre, project_id FROM quotation_drafts WHERE id = ? AND user_id = ?').get(id, userId) as { id: string; user_id: string; cliente_nombre: string; project_id: string | null } | undefined;

  if (!draft) {
    res.status(404).json({ error: 'Borrador no encontrado o sin permisos' });
    return;
  }
  await auditProjectAccess(req, draft.project_id, 'POST /api/quotation-drafts/:id/pdf');

  const dir = path.join(UPLOADS_DIR, 'cotizaciones');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const filename = `cot_${id}_${Date.now()}.pdf`;
  const filepath = path.join(dir, filename);
  fs.writeFileSync(filepath, Buffer.from(pdfBase64, 'base64'));

  const pdfPath = `cotizaciones/${filename}`;
  await db.prepare('UPDATE quotation_drafts SET pdf_path = ? WHERE id = ?').run(pdfPath, id);

  res.json({ ok: true, pdfPath });
});

app.get('/api/payment-plans', requireAuth, async (req, res) => {
  const { unitNumero, projectId, clienteRut, quotationId } = req.query as Record<string, string>;

  const mapRow = (r: Record<string, unknown>) => ({
    id:               r.id,
    quotationId:      r.quotation_id,
    unitNumero:       r.unit_numero,
    projectId:        r.project_id,
    clienteId:        r.cliente_id,
    clienteRut:       r.cliente_rut,
    clienteNombre:    r.cliente_nombre,
    precioVentaFinal: r.precio_venta_final,
    promesaPct:       r.promesa_pct,
    cuotasPct:        r.cuotas_pct,
    cuotasN:          r.cuotas_n,
    escrituraPct:     r.escritura_pct,
    creditoPct:       r.credito_pct,
    bonoPiePct:       r.bono_pie_pct,
    aplicaBonoPie:    Boolean(r.aplica_bono_pie),
    descuentoPct:     r.descuento_pct,
    createdAt:        r.created_at,
  });

  const SELECT = `SELECT id, quotation_id, unit_numero, project_id, cliente_id, cliente_rut, cliente_nombre,
          precio_venta_final, promesa_pct, cuotas_pct, cuotas_n, escritura_pct, credito_pct,
          bono_pie_pct, aplica_bono_pie, descuento_pct, created_at FROM payment_plans`;

  if (quotationId) {
    const rows = await db.prepare(
      `${SELECT} WHERE quotation_id = ? ORDER BY created_at ASC`
    ).all(quotationId) as Array<Record<string, unknown>>;
    const visibles = await filtrarPorAccesoProyecto(req, rows, proyectoDeFila, 'GET /api/payment-plans');
    res.json(visibles.map(mapRow));
    return;
  }

  if (!unitNumero || !projectId) {
    res.status(400).json({ error: 'unitNumero y projectId son requeridos' });
    return;
  }
  await auditProjectAccess(req, projectId, 'GET /api/payment-plans');
  const conditions: string[] = ['unit_numero = ?', 'project_id = ?'];
  const params: string[] = [unitNumero, projectId];
  if (clienteRut) {
    conditions.push('cliente_rut = ?');
    params.push(clienteRut);
  }
  const rows = await db.prepare(
    `${SELECT} WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`
  ).all(...params) as Array<Record<string, unknown>>;

  const visibles = await filtrarPorAccesoProyecto(req, rows, proyectoDeFila, 'GET /api/payment-plans');
  res.json(visibles.map(mapRow));
});

// Revalida el estado real de los descuentos solicitados para las unidades de un
// borrador (respaldo server-side: el frontend ya no puede confiar solo en su
// propio estado en memoria, que se pierde al recargar la página).
app.get('/api/quotation-drafts/:id/check-approvals', requireAuth, async (req, res) => {
  const { id } = req.params;
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;

  const draft = (['Admin', 'Supervisor', 'JefeSala'].includes(userRole))
    ? await db.prepare('SELECT id, project_id, user_id, data FROM quotation_drafts WHERE id = ?').get(id) as { id: string; project_id: string | null; user_id: string; data: string } | undefined
    : await db.prepare('SELECT id, project_id, user_id, data FROM quotation_drafts WHERE id = ? AND user_id = ?').get(id, userId) as { id: string; project_id: string | null; user_id: string; data: string } | undefined;
  if (!draft) { res.status(404).json({ error: 'Borrador no encontrado o sin permisos' }); return; }

  const data = (() => { try { return JSON.parse(draft.data || '{}'); } catch { return {}; } })() as
    { selectedUnits?: Array<{ id: string }> };
  const unitIds = (data.selectedUnits ?? []).map(u => u.id).filter(Boolean);
  if (unitIds.length === 0) { res.json({ pending: [], rejected: [] }); return; }

  const placeholders = unitIds.map(() => '?').join(',');
  const rows = await db.prepare(
    `SELECT * FROM discount_requests WHERE unit_id IN (${placeholders}) AND project_id = ? AND vendedor_id = ? ORDER BY created_at DESC`
  ).all(...unitIds, draft.project_id, draft.user_id) as Array<Record<string, unknown>>;

  const latestByUnit = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const uid = r.unit_id as string;
    if (!latestByUnit.has(uid)) latestByUnit.set(uid, r);
  }

  const pending: Array<{ unitId: string; id: string; estado: string }> = [];
  const rejected: Array<{ unitId: string; id: string; estado: string }> = [];
  for (const [unitId, r] of latestByUnit) {
    const estado = r.estado as string;
    if (estado === 'Pendiente' || estado === 'AprobadoJefe') pending.push({ unitId, id: r.id as string, estado });
    else if (estado === 'Rechazado') rejected.push({ unitId, id: r.id as string, estado });
  }
  res.json({ pending, rejected });
});

// ── Helper: Notification factory ─────────────────────────────────────────────
async function createNotification(opts: {
  paraUserId?: string;
  paraRol?: string;
  titulo: string;
  mensaje: string;
  tipo?: 'info' | 'success' | 'warning' | 'error';
  linkView?: string;
  relatedId?: string;
}) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    await db.prepare(`
      INSERT INTO notifications (id, para_user_id, para_rol, titulo, mensaje, tipo, leida, link_view, related_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      id,
      opts.paraUserId || null,
      opts.paraRol || null,
      opts.titulo,
      opts.mensaje,
      opts.tipo || 'info',
      opts.linkView || null,
      opts.relatedId || null,
      now,
    );
  } catch (err) { console.error('[createNotification]', err); /* no romper la operación principal */ }
  return id;
}

// Helper: Audit log automático — silencioso, no rompe la operación principal
async function createAuditLog(
  userId: string,
  userName: string,
  userRole: string,
  action: string,
  entityType: string,
  entityId: string,
  description: string,
  ipAddress?: string
) {
  try {
    await db.prepare(`
      INSERT INTO audit_logs (id, user_id, user_name, user_role, action, entity_type, entity_id, description, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), userId, userName, userRole, action, entityType, entityId, description, ipAddress || null);
  } catch (err) {
    // No rompe la operación principal, pero deja rastro: una bitácora que falla en silencio no se detecta.
    console.error('[createAuditLog]', action, entityType, entityId, err);
  }
}

// Helper: Get project discount config — real table first, fall back to app_state blob
async function getProjectDiscountConfig(projectId: string): Promise<{
  jefeMaxPct: number; supervisorMaxPct: number; bonoPiePct: number; vigenciaCotizacionDias: number; duracionReservaDias: number;
}> {
  const cfgRow = await db.prepare('SELECT * FROM project_configs WHERE project_id = ?').get(projectId) as Record<string, unknown> | undefined;
  if (cfgRow) {
    return {
      jefeMaxPct: (cfgRow.jefe_max_pct as number | undefined) ?? 3,
      supervisorMaxPct: (cfgRow.supervisor_max_pct as number | undefined) ?? 8,
      bonoPiePct: (cfgRow.bono_pie_pct as number | undefined) ?? 10,
      vigenciaCotizacionDias: (cfgRow.vigencia_cotizacion_dias as number | undefined) ?? 7,
      duracionReservaDias: (cfgRow.dias_duracion_reserva as number | undefined) ?? 10,
    };
  }
  // Fall back to app_state blob
  const adminRows = await db.prepare(`SELECT key, value FROM app_state WHERE key LIKE '%project_config_${projectId}'`)
    .all() as Array<{ key: string; value: string }>;
  if (adminRows.length > 0) {
    try {
      const cfg = JSON.parse(adminRows[0].value) as { discountConfig?: { jefeMaxPct?: number; supervisorMaxPct?: number }; bonoPiePct?: number; vigenciaCotizacionDias?: number };
      return {
        jefeMaxPct: cfg.discountConfig?.jefeMaxPct ?? 3,
        supervisorMaxPct: cfg.discountConfig?.supervisorMaxPct ?? 8,
        bonoPiePct: cfg.bonoPiePct ?? 10,
        vigenciaCotizacionDias: cfg.vigenciaCotizacionDias ?? 7,
        duracionReservaDias: 15,
      };
    } catch { /* fall through */ }
  }
  return { jefeMaxPct: 3, supervisorMaxPct: 8, bonoPiePct: 10, vigenciaCotizacionDias: 7, duracionReservaDias: 15 };
}

// ── 5. Solicitudes de Descuento ──────────────────────────────────────────────

// ── Descuento de cliente en Unit Detail ──────────────────────────────────────
// En Unit Detail el descuento de cada unidad es un % sobre su precio de lista ORIGINAL
// (precio_lista_original), guardado en descuento_cliente. Si no hay override de cliente,
// rige el descuento implícito del Price Manager (lista vigente vs original). Estas
// funciones replican EXACTAMENTE lo que hace la pantalla (descuentoVigenteUnidad y
// totalPrecioVentaNuevo en UnitDetail.tsx) para que el backend decida y recalcule igual.
type FilaPrecioUnidad = {
  id: string; type: string; numero: string; project_id: string;
  precio_lista: unknown; precio_lista_original: unknown; descuento_cliente: unknown;
  aplica_bono_pie: unknown; bodegas: unknown; estacionamientos: unknown;
};
/** Columnas de precio/descuento que leen los helpers (opcionales: aceptan una fila cruda de units). */
type ColsDescuento = { precio_lista?: unknown; precio_lista_original?: unknown; descuento_cliente?: unknown };
const numONull = (v: unknown): number | null => (v == null || v === '' ? null : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;

function descuentoPMDeFila(u: ColsDescuento): number {
  const pl = numONull(u.precio_lista);
  const plo = numONull(u.precio_lista_original);
  return (plo && pl && plo !== pl) ? Math.round((1 - pl / plo) * 100 * 10) / 10 : 0;
}
function descuentoVigenteDeFila(u: ColsDescuento): number {
  const dc = numONull(u.descuento_cliente);
  return dc != null && dc > 0 ? dc : descuentoPMDeFila(u);
}
function precioBaseDeFila(u: ColsDescuento): number {
  return numONull(u.precio_lista_original) ?? numONull(u.precio_lista) ?? 0;
}
/** Precio al que se vende la unidad con un descuento total `dcto` (antes del bono pie). */
function precioConDescuentoDeFila(u: ColsDescuento, dcto: number): number {
  return r2(precioBaseDeFila(u) * (1 - dcto / 100));
}
/**
 * El mismo descuento expresado sobre el precio de lista VIGENTE: es la base del Cotizador y
 * de las bandas de aprobación (JefeSala / Supervisor). El descuento del Price Manager ya
 * está en el precio de lista, así que no cuenta como descuento a aprobar.
 */
function descuentoSobreListaVigente(u: ColsDescuento, dcto: number): number {
  const pl = numONull(u.precio_lista) ?? 0;
  if (!(pl > 0)) return 0;
  return Math.round(((pl - precioConDescuentoDeFila(u, dcto)) / pl) * 10000) / 100;
}
const listaDeFila = (v: unknown): string[] => {
  try { const a = Array.isArray(v) ? v : JSON.parse((v as string) || '[]'); return (a as unknown[]).map(String); } catch { return []; }
};
const COLS_PRECIO = 'id, type, numero, project_id, precio_lista, precio_lista_original, descuento_cliente, aplica_bono_pie, bodegas, estacionamientos';

/**
 * Recalcula precio_venta de una unidad "cabecera" (normalmente el departamento): suma el
 * valor total (con bono pie si aplica) de ella y de sus bodegas/estacionamientos vinculados,
 * igual que el "Total Precio de Venta" de Unit Detail. Se usa cuando el backend decide el
 * descuento (solicitud creada, aprobada o descartada) y el precio que mandó el cliente ya no
 * sirve.
 */
async function recalcularPrecioVenta(q: Db, cabecera: FilaPrecioUnidad): Promise<void> {
  const cfg = await q.prepare('SELECT bono_pie_pct FROM project_configs WHERE project_id = ?').get(cabecera.project_id) as { bono_pie_pct: unknown } | undefined;
  // Sin fila de config la pantalla usa bono 0 (no el default 10 de getProjectDiscountConfig).
  const bonoPct = cfg ? (numONull(cfg.bono_pie_pct) ?? 0) : 0;
  const bodegas = listaDeFila(cabecera.bodegas);
  const estacs = listaDeFila(cabecera.estacionamientos);
  const vinculadas = (bodegas.length || estacs.length)
    ? (await q.prepare(`SELECT ${COLS_PRECIO} FROM units WHERE project_id = ? AND type IN ('Bodega', 'Estacionamiento')`).all(cabecera.project_id) as FilaPrecioUnidad[])
        .filter(u => (u.type === 'Bodega' && bodegas.includes(String(u.numero))) || (u.type === 'Estacionamiento' && estacs.includes(String(u.numero))))
    : [];
  const valor = (u: FilaPrecioUnidad) => r2(calcResumenUnidad({
    precioListaOriginal: precioBaseDeFila(u), dctoPct: descuentoVigenteDeFila(u), bonoPct, aplicaBono: Number(u.aplica_bono_pie) === 1 || u.aplica_bono_pie === true,
  }).valorTotal);
  const total = r2([cabecera, ...vinculadas].reduce((acc, u) => acc + valor(u), 0));
  const precioVenta = total > 0 ? total : (numONull(cabecera.precio_lista) ?? 0);
  await q.prepare('UPDATE units SET precio_venta = ? WHERE id = ?').run(precioVenta, cabecera.id);
}

/**
 * Recalcula los precios de venta que dependen del descuento de una unidad. Igual que la
 * pantalla: un depto (o una unidad suelta) guarda su propio total; una bodega/estac
 * VINCULADA no tiene precio propio que mantener, su valor vive en el total del depto.
 */
async function recalcularPrecioVentaAfectado(q: Db, unitId: string): Promise<void> {
  const u = await q.prepare(`SELECT ${COLS_PRECIO} FROM units WHERE id = ?`).get(unitId) as FilaPrecioUnidad | undefined;
  if (!u) return;
  if (u.type === 'Bodega' || u.type === 'Estacionamiento') {
    const col = u.type === 'Bodega' ? 'bodegas' : 'estacionamientos';
    const deptos = (await q.prepare(`SELECT ${COLS_PRECIO} FROM units WHERE project_id = ? AND type = 'Departamento'`).all(u.project_id) as FilaPrecioUnidad[])
      .filter(d => listaDeFila(d[col]).includes(String(u.numero)));
    if (deptos.length > 0) {
      for (const d of deptos) await recalcularPrecioVenta(q, d);
      return;
    }
  }
  await recalcularPrecioVenta(q, u);
}

/**
 * Una solicitud de descuento de Unit Detail se resolvió (aprobada, rechazada o cancelada):
 * la unidad deja de estar "pendiente". Si se aprobó, recién ahora se aplica el descuento
 * pedido y se recalculan los precios. Solo actúa si la unidad sigue esperando ESA solicitud
 * (las del Cotizador nunca marcan la unidad, y una unidad liberada o reasignada ya la soltó).
 */
async function resolverDescuentoEnUnidad(q: Db, dr: Record<string, unknown>, aprobado: boolean): Promise<void> {
  const u = await q.prepare(`SELECT ${COLS_PRECIO}, descuento_pendiente, descuento_solicitud_id FROM units WHERE id = ? FOR UPDATE`).get(dr.unit_id as string) as
    (FilaPrecioUnidad & { descuento_pendiente: unknown; descuento_solicitud_id: string | null }) | undefined;
  if (!u || Number(u.descuento_pendiente) !== 1 || u.descuento_solicitud_id !== dr.id) return;
  if (aprobado) {
    // El % total pedido se reconstruye del precio solicitado (precio_solicitado = base × (1 − d)).
    const dcto = Math.round(descuentoDesdePrecio(precioBaseDeFila(u), Number(dr.precio_solicitado)) * 10000) / 10000;
    await q.prepare('UPDATE units SET descuento_cliente = ?, descuento_pct = ?, descuento_pendiente = 0, updated_at = ? WHERE id = ?')
      .run(dcto, dcto, new Date().toISOString(), u.id);
    await recalcularPrecioVentaAfectado(q, u.id);
  } else {
    await q.prepare('UPDATE units SET descuento_pendiente = 0, updated_at = ? WHERE id = ?').run(new Date().toISOString(), u.id);
  }
}

/**
 * ¿Ya hay una aprobación que cubra este descuento? Por ejemplo, el vendedor cargó en Unit
 * Detail la cotización cuyo descuento ya le aprobaron. Cuenta solo una solicitud APROBADA
 * para esta unidad, de al menos ese %, y creada durante la ocupación vigente (no la de un
 * cliente anterior).
 */
async function descuentoYaAprobado(q: Db, u: Record<string, unknown>, descuentoSobreLista: number): Promise<boolean> {
  type Hist = { fechaInicio?: string; fechaFin?: string };
  const hist = (() => { try { return JSON.parse((u.historial_ocupacion as string) || '[]') as Hist[]; } catch { return [] as Hist[]; } })();
  const desde = [...hist].reverse().find(h => !h.fechaFin)?.fechaInicio;
  const rows = await q.prepare(`SELECT descuento_pct, created_at FROM discount_requests WHERE unit_id = ? AND estado = 'Aprobado'`)
    .all(u.id as string) as Array<{ descuento_pct: unknown; created_at: unknown }>;
  return rows.some(r => Number(r.descuento_pct) + 0.005 >= descuentoSobreLista
    && (!desde || new Date(String(r.created_at)).getTime() >= new Date(desde).getTime()));
}

/** Cancela la solicitud de descuento que una unidad tenga pendiente (al liberarla, reasignarla o al aplicar Admin otro descuento). */
async function cancelarDescuentoPendienteDeUnidad(q: Db, unitId: string): Promise<void> {
  await q.prepare(`UPDATE discount_requests SET estado = 'Cancelado', updated_at = ?
    WHERE id = (SELECT descuento_solicitud_id FROM units WHERE id = ? AND descuento_pendiente = 1)
      AND estado IN ('Pendiente', 'AprobadoJefe')`).run(new Date().toISOString(), unitId);
}

// Create discount request
app.post('/api/discount-requests', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeBody('projectId')), async (req, res) => {
  const { projectId, unitId, unitNumero, precioSolicitado, cotizacionId } = req.body as Record<string, unknown>;
  const userId = (req as AuthenticatedRequest).userId;
  const user = await getUserById(userId);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  const unit = await db.prepare('SELECT precio_lista FROM units WHERE id = ?').get(unitId as string) as { precio_lista: number } | undefined;
  if (!unit) { res.status(404).json({ error: 'Unidad no encontrada' }); return; }

  const precioOriginal = unit.precio_lista;
  const precioSol = precioSolicitado as number;
  const descuentoPct = Math.round(((precioOriginal - precioSol) / precioOriginal) * 10000) / 100;
  const descuentoMonto = Math.round((precioOriginal - precioSol) * 100) / 100;

  const config = await getProjectDiscountConfig(projectId as string);
  if (descuentoPct > config.supervisorMaxPct) {
    res.status(403).json({ error: `Descuento ${descuentoPct}% supera el límite permitido (${config.supervisorMaxPct}%)` });
    return;
  }

  await db.prepare(`
    INSERT INTO discount_requests
      (id, project_id, unit_id, unit_numero, vendedor_id, vendedor_nombre,
       cotizacion_id, precio_original, precio_solicitado, descuento_pct,
       descuento_monto, estado, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pendiente', ?, ?)
  `).run(id, projectId as string, unitId as string, unitNumero as string, userId, user?.name || '',
         (cotizacionId as string) || null,
         precioOriginal, precioSol, descuentoPct, descuentoMonto, now, now);

  // Notify JefeSala
  createNotification({
    paraRol: 'JefeSala',
    titulo: 'Nueva solicitud de descuento',
    mensaje: `${user?.name || 'Vendedor'} solicita ${descuentoPct.toFixed(1)}% descuento en unidad ${unitNumero}`,
    tipo: 'warning',
    linkView: 'approvals',
    relatedId: id,
  });

  res.json({ id, estado: 'Pendiente', projectId, unitId, createdAt: now });
});

// Get pending requests (filtered by role)
app.get('/api/discount-requests/pending', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;

  let rows: unknown[];
  if (userRole === 'Admin') {
    rows = await db.prepare(
      `SELECT * FROM discount_requests WHERE estado NOT IN ('Cancelado') ORDER BY created_at DESC`
    ).all();
  } else if (userRole === 'JefeSala') {
    rows = await db.prepare(
      `SELECT * FROM discount_requests WHERE estado = 'Pendiente' ORDER BY created_at DESC`
    ).all();
  } else if (userRole === 'Supervisor') {
    rows = await db.prepare(
      `SELECT * FROM discount_requests WHERE estado = 'AprobadoJefe' ORDER BY created_at DESC`
    ).all();
  } else {
    // Ventas: only own requests
    rows = await db.prepare(
      `SELECT * FROM discount_requests WHERE vendedor_id = ? ORDER BY created_at DESC`
    ).all(userId);
  }

  res.json(rows);
});

// Get single discount request
app.get('/api/discount-requests/:id', requireAuth, async (req, res) => {
  const row = await db.prepare('SELECT * FROM discount_requests WHERE id = ?').get(req.params.id);
  if (!row) { res.status(404).json({ error: 'No encontrado' }); return; }
  res.json(row);
});

// Approve discount request. El cambio de estado es condicional (WHERE estado = el leído):
// dos aprobaciones simultáneas no pueden avanzar la misma solicitud dos veces, y el efecto
// sobre la unidad (descuento de Unit Detail) va en la misma transacción.
app.post('/api/discount-requests/:id/approve', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor'), bloquearSiTerminado(desdeTabla('discount_requests')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const now = new Date().toISOString();

  const dr = await db.prepare('SELECT * FROM discount_requests WHERE id = ?')
    .get(req.params.id) as Record<string, unknown> | undefined;
  if (!dr) { res.status(404).json({ error: 'Solicitud no encontrada' }); return; }

  // IDOR: JefeSala/Supervisor solo aprueban en proyectos asignados (Admin: todos).
  if (!(await puedeOperarProyecto(userId, userRole, dr.project_id as string))) {
    res.status(403).json({ error: 'No tienes permiso sobre este proyecto' });
    return;
  }

  const fullCfg = await getProjectDiscountConfig(dr.project_id as string);
  const descuentoPct = dr.descuento_pct as number;
  const estadoLeido = dr.estado as string;

  // Decidir la transición según rol y banda.
  let newEstado = '';
  let campos = '';
  if (userRole === 'Admin') {
    if (!['Pendiente', 'AprobadoJefe'].includes(estadoLeido)) { res.status(409).json({ error: 'La solicitud ya fue resuelta o cancelada' }); return; }
    newEstado = 'Aprobado'; campos = 'aprobado_supervisor_id = ?, aprobado_supervisor_at = ?';
  } else if (userRole === 'JefeSala') {
    if (estadoLeido !== 'Pendiente') { res.status(409).json({ error: 'La solicitud ya fue procesada' }); return; }
    if (descuentoPct <= fullCfg.jefeMaxPct) { newEstado = 'Aprobado'; campos = 'aprobado_jefe_id = ?, aprobado_jefe_at = ?'; }      // Banda 1
    else if (descuentoPct <= fullCfg.supervisorMaxPct) { newEstado = 'AprobadoJefe'; campos = 'aprobado_jefe_id = ?, aprobado_jefe_at = ?'; } // Banda 2
    else { res.status(400).json({ error: 'Descuento supera el límite permitido para este rol' }); return; }
  } else if (userRole === 'Supervisor') {
    if (estadoLeido !== 'AprobadoJefe') { res.status(400).json({ error: 'La solicitud debe estar en estado AprobadoJefe' }); return; }
    newEstado = 'Aprobado'; campos = 'aprobado_supervisor_id = ?, aprobado_supervisor_at = ?';
  }

  const aplicado = await withTx(async (tx) => {
    const r = await tx.prepare(`UPDATE discount_requests SET estado = ?, ${campos}, updated_at = ? WHERE id = ? AND estado = ?`)
      .run(newEstado, userId, now, now, req.params.id, estadoLeido);
    if (!r.changes) return false;
    if (newEstado === 'Aprobado') await resolverDescuentoEnUnidad(tx, dr, true);
    return true;
  });
  if (!aplicado) { res.status(409).json({ error: 'La solicitud ya fue resuelta o cancelada' }); return; }

  if (newEstado === 'AprobadoJefe') {
    createNotification({
      paraRol: 'Supervisor',
      titulo: 'Solicitud visada por Jefe — requiere aprobación',
      mensaje: `Descuento ${descuentoPct.toFixed(1)}% en unidad ${dr.unit_numero} visado por JefeSala. Pendiente tu aprobación.`,
      tipo: 'warning',
      linkView: 'approvals',
      relatedId: req.params.id,
    });
  }
  if (newEstado === 'Aprobado') {
    createNotification({
      paraUserId: dr.vendedor_id as string,
      titulo: '✓ Descuento aprobado',
      mensaje: `Tu solicitud de ${descuentoPct.toFixed(1)}% descuento en unidad ${dr.unit_numero} fue aprobada.`,
      tipo: 'success',
      linkView: 'quoter',
      relatedId: req.params.id,
    });
  }

  const userName = (await getUserById(userId))?.name || '';
  createAuditLog(userId, userName, userRole, `Aprobación descuento (${newEstado})`, 'Discount', req.params.id,
    `Descuento ${(dr.descuento_pct as number).toFixed(1)}% en unidad ${dr.unit_numero} → ${newEstado}`);
  const updated = await db.prepare('SELECT * FROM discount_requests WHERE id = ?').get(req.params.id);
  res.json({ ok: true, estado: newEstado, dr: updated });
});

// Reject discount request
app.post('/api/discount-requests/:id/reject', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor'), bloquearSiTerminado(desdeTabla('discount_requests')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const { motivo } = req.body as { motivo?: string };
  const now = new Date().toISOString();

  const dr = await db.prepare('SELECT * FROM discount_requests WHERE id = ?')
    .get(req.params.id) as Record<string, unknown> | undefined;
  if (!dr) { res.status(404).json({ error: 'No encontrado' }); return; }

  // IDOR: JefeSala/Supervisor solo rechazan en proyectos asignados (Admin: todos).
  if (!(await puedeOperarProyecto(userId, userRole, dr.project_id as string))) {
    res.status(403).json({ error: 'No tienes permiso sobre este proyecto' });
    return;
  }

  const aplicado = await withTx(async (tx) => {
    const r = await tx.prepare(`
      UPDATE discount_requests SET estado = 'Rechazado',
        rechazado_por_id = ?, rechazado_por_at = ?, rechazo_motivo = ?, updated_at = ?
      WHERE id = ? AND estado IN ('Pendiente', 'AprobadoJefe')
    `).run(userId, now, motivo || '', now, req.params.id);
    if (!r.changes) return false;
    await resolverDescuentoEnUnidad(tx, dr, false);
    return true;
  });
  if (!aplicado) { res.status(409).json({ error: 'La solicitud ya fue resuelta o cancelada' }); return; }

  const userName = (await getUserById(userId))?.name || '';
  createAuditLog(userId, userName, userRole, 'Rechazo descuento', 'Discount', req.params.id,
    `Rechazado por ${userName}: ${motivo || 'sin motivo'}`);

  // Notify vendedor
  createNotification({
    paraUserId: dr.vendedor_id as string,
    titulo: '✗ Descuento rechazado',
    mensaje: `Tu solicitud de descuento en unidad ${dr.unit_numero} fue rechazada.${motivo ? ` Motivo: ${motivo}` : ''}`,
    tipo: 'error',
    linkView: 'quoter',
    relatedId: req.params.id,
  });

  res.json({ ok: true });
});

// Cancel discount request (vendedor only). Solo mientras siga pendiente: una solicitud ya
// aprobada o rechazada queda como registro de esa decisión.
app.post('/api/discount-requests/:id/cancel', requireAuth, bloquearSiTerminado(desdeTabla('discount_requests')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const now = new Date().toISOString();
  const dr = await db.prepare('SELECT * FROM discount_requests WHERE id = ? AND vendedor_id = ?')
    .get(req.params.id, userId) as Record<string, unknown> | undefined;
  if (!dr) { res.status(404).json({ error: 'No encontrado o sin permisos' }); return; }
  const aplicado = await withTx(async (tx) => {
    const r = await tx.prepare(`UPDATE discount_requests SET estado = 'Cancelado', updated_at = ? WHERE id = ? AND estado IN ('Pendiente', 'AprobadoJefe')`)
      .run(now, req.params.id);
    if (!r.changes) return false;
    await resolverDescuentoEnUnidad(tx, dr, false);
    return true;
  });
  if (!aplicado) { res.status(409).json({ error: 'La solicitud ya fue resuelta: no se puede cancelar' }); return; }
  res.json({ ok: true });
});

// ── 4c. Solicitudes de aprobación genéricas (FIX 3) ──────────────────────────
// Salvaguarda: asegura la tabla aunque el server llevara rato corriendo.
let approvalsTableReady = false;
async function ensureApprovalsTable() {
  if (approvalsTableReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS approval_requests (
    id TEXT PRIMARY KEY, tipo TEXT NOT NULL, estado TEXT NOT NULL DEFAULT 'pendiente',
    solicitado_por TEXT NOT NULL, solicitado_nombre TEXT, solicitado_at TIMESTAMPTZ DEFAULT NOW(),
    resuelto_por TEXT, resuelto_at TIMESTAMPTZ, unit_id TEXT, project_id TEXT,
    descripcion TEXT, datos JSONB
  )`).run();
  approvalsTableReady = true;
}

// Acceso por proyecto a las solicitudes: Admin ve y resuelve todas; el resto solo las de sus
// proyectos asignados. Se aplica SIEMPRE (no depende de ENFORCE_PROJECT_ACCESS), igual que
// en los descuentos: resolver una solicitud cambia datos comerciales de otro proyecto.
async function puedeOperarProyecto(userId: string, userRole: string, projectId: string | null | undefined): Promise<boolean> {
  if (userRole === 'Admin') return true;
  if (!projectId) return false;
  const u = await getUserById(userId);
  return !!u && u.assignedProjectIds.includes(projectId);
}

// Crear solicitud. Por API solo se crean solicitudes de cronograma: las de reserva y
// reasignación las genera el propio backend al reservar/reasignar (si se pudieran crear a
// mano, rechazar una 'reserva' inventada liberaría la unidad de otro vendedor).
const ACCIONES_CRONOGRAMA = ['agregar', 'eliminar', 'modificar'];
app.post('/api/approval-requests', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeBody('projectId')), async (req, res) => {
  await ensureApprovalsTable();
  const { tipo, unitId, descripcion, datos } = req.body as Record<string, unknown>;
  if (tipo !== 'cronograma_pago') { res.status(400).json({ error: "tipo no admitido: solo 'cronograma_pago'" }); return; }
  const d = datos as { accion?: unknown; pago?: unknown } | null | undefined;
  if (!unitId || typeof unitId !== 'string' || !d || !ACCIONES_CRONOGRAMA.includes(d.accion as string) || !d.pago || typeof d.pago !== 'object') {
    res.status(400).json({ error: 'Solicitud de cronograma incompleta (unitId, datos.accion y datos.pago son obligatorios)' });
    return;
  }
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  // El proyecto y el cliente salen de la UNIDAD, no del body: así no se puede declarar un
  // proyecto propio para una unidad ajena.
  const unit = await db.prepare('SELECT id, project_id, cliente_id FROM units WHERE id = ?').get(unitId) as { id: string; project_id: string; cliente_id: string | null } | undefined;
  if (!unit) { res.status(404).json({ error: 'Unidad no encontrada' }); return; }
  if (!(await puedeOperarProyecto(userId, userRole, unit.project_id))) {
    res.status(403).json({ error: 'No tienes permiso sobre este proyecto' });
    return;
  }
  const user = await getUserById(userId);
  const id = crypto.randomUUID();
  // clienteId fija para qué ocupación se pidió el cambio: si la unidad se libera o cambia de
  // cliente antes de resolverla, la aprobación ya no la aplica (ver aprobar).
  const datosGuardados = { ...(d as Record<string, unknown>), clienteId: unit.cliente_id };
  await db.prepare(`
    INSERT INTO approval_requests (id, tipo, estado, solicitado_por, solicitado_nombre, unit_id, project_id, descripcion, datos)
    VALUES (?, ?, 'pendiente', ?, ?, ?, ?, ?, ?)
  `).run(id, tipo, userId, user?.name || '', unit.id, unit.project_id, (descripcion as string) ?? null, JSON.stringify(datosGuardados));
  createNotification({
    paraRol: 'Supervisor', titulo: 'Nueva solicitud de aprobación',
    mensaje: `${user?.name || 'Usuario'}: ${(descripcion as string) || tipo}`,
    tipo: 'warning', linkView: 'approvals', relatedId: id,
  });
  res.json({ id, estado: 'pendiente' });
});

// Listar solicitudes (solo Admin/Supervisor), filtro opcional ?tipo= y ?estado=.
// Supervisor solo ve las de sus proyectos asignados.
app.get('/api/approval-requests', requireAuth, requireRole('Admin', 'Supervisor'), async (req, res) => {
  await ensureApprovalsTable();
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const { tipo, estado } = req.query as Record<string, string>;
  let sql = 'SELECT * FROM approval_requests WHERE 1=1';
  const params: string[] = [];
  if (tipo) { sql += ' AND tipo = ?'; params.push(tipo); }
  if (estado) { sql += ' AND estado = ?'; params.push(estado); }
  sql += ' ORDER BY solicitado_at DESC';
  const rows = await db.prepare(sql).all(...params) as Array<{ project_id: string | null }>;
  if (userRole === 'Admin') { res.json(rows); return; }
  const asignados = (await getUserById(userId))?.assignedProjectIds ?? [];
  res.json(rows.filter(r => r.project_id != null && asignados.includes(r.project_id)));
});

// Aprobar / rechazar una solicitud genérica. Todo ocurre en UNA transacción con la fila de
// la solicitud bloqueada (FOR UPDATE): dos resoluciones simultáneas no pueden aplicar el
// efecto dos veces, y el efecto sobre la unidad es atómico con el cambio de estado.
//  - reserva:        aprobar → sigue Reservada; rechazar → libera la unidad.
//  - reasignacion:   aprobar → la unidad pasa al cliente nuevo y la reserva anterior se cancela;
//                    rechazar → no cambia nada.
//  - cronograma_pago: aprobar → aplica el cambio a plan_pagos.
// Si la unidad ya no está en la situación que la solicitud supone (avanzó, se liberó o
// cambió de cliente), la solicitud se cierra como 'cancelado' SIN tocar la unidad y se
// responde 409.
type ResolucionSolicitud =
  | { status: 200; ar: Record<string, unknown>; estado: string; extra?: { reemplazadaPor?: string; reservaAnteriorDe?: string; unidad?: string } }
  | { status: 403 | 404 | 409; error: string };

const SIN_PERMISO_PROYECTO = 'No tienes permiso sobre este proyecto';

const SOLICITUD_SIN_OBJETO = 'La unidad ya no está en la situación de esta solicitud (avanzó, se liberó o cambió de cliente). La solicitud se cerró sin modificar la unidad.';

async function cerrarSinObjeto(tx: Db, ar: Record<string, unknown>): Promise<ResolucionSolicitud> {
  const now = new Date().toISOString();
  await tx.prepare(`UPDATE approval_requests SET estado='cancelado', resuelto_at=? WHERE id=?`).run(now, ar.id as string);
  if (ar.tipo === 'reserva' && ar.unit_id) await cancelarReasignacionesPendientes(tx, ar.unit_id as string);
  return { status: 409, error: SOLICITUD_SIN_OBJETO };
}

app.post('/api/approval-requests/:id/aprobar', requireAuth, requireRole('Admin', 'Supervisor'), bloquearSiTerminado(desdeTabla('approval_requests')), async (req, res) => {
  await ensureApprovalsTable();
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();

  const r: ResolucionSolicitud = await withTx(async (tx) => {
    const ar = await tx.prepare('SELECT * FROM approval_requests WHERE id = ? FOR UPDATE').get(req.params.id) as Record<string, unknown> | undefined;
    if (!ar) return { status: 404, error: 'Solicitud no encontrada' };
    if (!(await puedeOperarProyecto(userId, userRole, ar.project_id as string | null))) return { status: 403, error: SIN_PERMISO_PROYECTO };
    if (ar.estado !== 'pendiente') return { status: 409, error: 'La solicitud ya fue resuelta' };
    const datos = datosDeSolicitud(ar);
    const unitId = ar.unit_id as string | null;
    let extra: { reemplazadaPor?: string; reservaAnteriorDe?: string; unidad?: string } | undefined;

    if (ar.tipo === 'reserva' && unitId) {
      const u = await tx.prepare('SELECT estado, cliente_id FROM units WHERE id = ? FOR UPDATE').get(unitId) as { estado: string; cliente_id: string | null } | undefined;
      if (!reservaSigueVigente(u, datos)) return await cerrarSinObjeto(tx, ar);
      // Aprobada la reserva, deja de estar "pendiente": ya no hay reasignación que pedir.
      await cancelarReasignacionesPendientes(tx, unitId);
    } else if (ar.tipo === 'reasignacion' && unitId) {
      const u = await tx.prepare('SELECT id, estado, cliente_id, project_id, numero, type, historial_ocupacion FROM units WHERE id = ? FOR UPDATE').get(unitId) as
        { id: string; estado: string; cliente_id: string | null; project_id: string; numero: string; type: string; historial_ocupacion: string } | undefined;
      const reserva = await solicitudReservaPendiente(tx, unitId);
      const clienteAnterior = datos?.clienteIdAnterior as string | undefined;
      const clienteNuevo = datos?.clienteIdNuevo as string | undefined;
      if (!u || !reserva || !clienteNuevo || u.estado !== 'Reservado' || u.cliente_id !== clienteAnterior) return await cerrarSinObjeto(tx, ar);
      await asignarClienteEnTx(tx, u, {
        clienteId: clienteNuevo, vendedorId: ar.solicitado_por as string, vendedorNombre: (ar.solicitado_nombre as string) || '',
        asignadoPor: (ar.solicitado_nombre as string) || (ar.solicitado_por as string), fechaAsignacion: now, fechaReserva: now, now,
      });
      // La reserva anterior queda reemplazada por la reasignación aprobada.
      await tx.prepare(`UPDATE approval_requests SET estado='cancelado', resuelto_por=?, resuelto_at=? WHERE id=?`).run(userId, now, reserva.id);
      extra = { reservaAnteriorDe: reserva.solicitado_por, unidad: `${u.type} ${u.numero}` };
    } else if (ar.tipo === 'cronograma_pago' && unitId) {
      const d = datos as { accion?: string; clienteId?: string | null; pago?: { id: string; uid?: string; [k: string]: unknown } } | null;
      const unitRow = await tx.prepare('SELECT plan_pagos, estado, cliente_id FROM units WHERE id = ? FOR UPDATE').get(unitId) as { plan_pagos: string; estado: string; cliente_id: string | null } | undefined;
      // El cronograma pertenece a la ocupación para la que se pidió el cambio: si la unidad
      // se liberó o cambió de cliente, aplicarlo escribiría cuotas en una venta que no es.
      // (Solicitudes previas a este control no traen clienteId: basta con que no esté libre.)
      const ocupacionVigente = !!unitRow && unitRow.estado !== 'Disponible'
        && (!d || !('clienteId' in d) || d.clienteId == null || unitRow.cliente_id === d.clienteId);
      if (!ocupacionVigente) return await cerrarSinObjeto(tx, ar);
      if (unitRow && d?.accion) {
        type Pago = { id: string; uid?: string; [k: string]: unknown };
        const plan = (() => { try { return JSON.parse(unitRow.plan_pagos || '[]') as Pago[]; } catch { return [] as Pago[]; } })();
        // Las filas se identifican por uid (identidad estable), no por id: el id es el label
        // editable ("Cuota 3") y puede repetirse. Solo las filas viejas sin uid caen al id,
        // y en ese caso se toca UNA sola fila.
        const pago = d.pago as Pago | undefined;
        const esLaFila = (p: Pago) => pago?.uid ? p.uid === pago.uid : (!p.uid && p.id === pago?.id);
        let nextPlan = plan;
        if (d.accion === 'agregar' && pago) nextPlan = [...plan, pago];
        else if (d.accion === 'eliminar' && pago) {
          const idx = plan.findIndex(esLaFila);
          nextPlan = idx >= 0 ? plan.filter((_, i) => i !== idx) : plan;
        }
        else if (d.accion === 'modificar' && pago) nextPlan = plan.map(p => (pago.uid && p.uid === pago.uid) ? { ...p, ...pago } : p);
        const s = saldosDePlan(nextPlan);
        await tx.prepare('UPDATE units SET plan_pagos = ?, total_pagado = ?, saldo_por_pagar = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(nextPlan), s.totalPagado, s.saldoPorPagar, now, unitId);
      }
    }

    await tx.prepare(`UPDATE approval_requests SET estado = 'aprobado', resuelto_por = ?, resuelto_at = ? WHERE id = ?`).run(userId, now, req.params.id);
    return { status: 200, ar, estado: 'aprobado', extra };
  });

  if (r.status !== 200) { res.status(r.status).json({ error: r.error }); return; }
  const ar = r.ar;
  createNotification({
    paraUserId: ar.solicitado_por as string, titulo: 'Solicitud aprobada',
    mensaje: `${(ar.descripcion as string) || ar.tipo} fue aprobada`, tipo: 'success', linkView: 'inventory', relatedId: (ar.unit_id as string) || undefined,
  });
  if (ar.tipo === 'reasignacion') {
    createAuditLog(userId, userName, userRole, 'Reasignación aprobada', 'Unit', ar.unit_id as string, `${(ar.descripcion as string) || 'Reasignación'} — aprobada por ${userName}`);
    if (r.extra?.reservaAnteriorDe && r.extra.reservaAnteriorDe !== ar.solicitado_por) {
      createNotification({
        paraUserId: r.extra.reservaAnteriorDe, titulo: 'Reserva reasignada',
        mensaje: `Tu reserva pendiente de ${r.extra.unidad ?? 'la unidad'} fue reasignada a otro cliente`, tipo: 'warning', linkView: 'inventory', relatedId: ar.unit_id as string,
      });
    }
  }
  res.json({ ok: true, estado: 'aprobado' });
});

app.post('/api/approval-requests/:id/rechazar', requireAuth, requireRole('Admin', 'Supervisor'), bloquearSiTerminado(desdeTabla('approval_requests')), async (req, res) => {
  await ensureApprovalsTable();
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const now = new Date().toISOString();

  const r: ResolucionSolicitud = await withTx(async (tx) => {
    const ar = await tx.prepare('SELECT * FROM approval_requests WHERE id = ? FOR UPDATE').get(req.params.id) as Record<string, unknown> | undefined;
    if (!ar) return { status: 404, error: 'Solicitud no encontrada' };
    if (!(await puedeOperarProyecto(userId, userRole, ar.project_id as string | null))) return { status: 403, error: SIN_PERMISO_PROYECTO };
    if (ar.estado !== 'pendiente') return { status: 409, error: 'La solicitud ya fue resuelta' };
    const unitId = ar.unit_id as string | null;

    if (ar.tipo === 'reserva' && unitId) {
      // Bloque D: rechazar una reserva libera la unidad de inmediato (no espera el timeout),
      // pero SOLO si sigue reservada para el cliente de la solicitud.
      const u = await tx.prepare('SELECT estado, cliente_id FROM units WHERE id = ? FOR UPDATE').get(unitId) as { estado: string; cliente_id: string | null } | undefined;
      if (!reservaSigueVigente(u, datosDeSolicitud(ar))) return await cerrarSinObjeto(tx, ar);
      await tx.prepare(`UPDATE approval_requests SET estado = 'rechazado', resuelto_por = ?, resuelto_at = ? WHERE id = ?`).run(userId, now, req.params.id);
      await cancelarReasignacionesPendientes(tx, unitId);
      await liberarUnidad(unitId, 'Reserva rechazada', tx);
    } else {
      // reasignacion / cronograma_pago: rechazar no aplica nada.
      await tx.prepare(`UPDATE approval_requests SET estado = 'rechazado', resuelto_por = ?, resuelto_at = ? WHERE id = ?`).run(userId, now, req.params.id);
    }
    return { status: 200, ar, estado: 'rechazado' };
  });

  if (r.status !== 200) { res.status(r.status).json({ error: r.error }); return; }
  createNotification({
    paraUserId: r.ar.solicitado_por as string, titulo: 'Solicitud rechazada',
    mensaje: `${(r.ar.descripcion as string) || r.ar.tipo} fue rechazada`, tipo: 'error', linkView: 'inventory', relatedId: (r.ar.unit_id as string) || undefined,
  });
  res.json({ ok: true, estado: 'rechazado' });
});

// ── 5b. Notificaciones ────────────────────────────────────────────────────────

app.get('/api/notifications', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;

  const rows = await db.prepare(`
    SELECT * FROM notifications
    WHERE (para_user_id = ? OR para_rol = ? OR para_rol = 'All')
      AND COALESCE(eliminada, 0) = 0
    ORDER BY created_at DESC
    LIMIT 50
  `).all(userId, userRole);

  res.json(rows);
});

app.post('/api/notifications/:id/read', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  // 3.2: solo el destinatario (por usuario, por rol, o 'All') puede marcarla leída — evita IDOR.
  const r = await db.prepare(`UPDATE notifications SET leida = 1 WHERE id = ? AND (para_user_id = ? OR para_rol = ? OR para_rol = 'All')`)
    .run(req.params.id, userId, userRole);
  if (r.changes === 0) { res.status(404).json({ error: 'Notificación no encontrada' }); return; }
  res.json({ ok: true });
});

// Soft-delete: la notificación desaparece de la bandeja y no reaparece al re-fetch
app.delete('/api/notifications/:id', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  // 3.2: solo el destinatario puede eliminarla — evita IDOR.
  const r = await db.prepare(`UPDATE notifications SET eliminada = 1 WHERE id = ? AND (para_user_id = ? OR para_rol = ? OR para_rol = 'All')`)
    .run(req.params.id, userId, userRole);
  if (r.changes === 0) { res.status(404).json({ error: 'Notificación no encontrada' }); return; }
  res.json({ ok: true });
});

app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  await db.prepare(`
    UPDATE notifications SET leida = 1
    WHERE para_user_id = ? OR para_rol = ? OR para_rol = 'All'
  `).run(userId, userRole);
  res.json({ ok: true });
});

// ── 5c. Audit Logs ───────────────────────────────────────────────────────────

// 4.2: allowlist cerrada de tipos de evento que el frontend puede registrar (formato "seccion:accion").
// Sin texto libre arbitrario en el tipo. entityId/description sí son datos (nombre de unidad, detalle).
const ALLOWED_AUDIT_ACTIONS = new Set([
  'Inventario:Cambio Estado', 'Inventario:Actualización', 'Inventario:Desasignación',
  'Clientes:Actualización', 'Clientes:Creación', 'Clientes:Asignación',
  'Ventas:Desistimiento', 'Ventas:Cotización', 'Administración:Crear Proyecto',
]);

app.post('/api/audit-logs', requireAuth, async (req, res) => {
  const { action, entityType, entityId, description } = req.body as Record<string, string>;
  // 4.2: el tipo de evento debe estar en la allowlist; identidad SIEMPRE de la sesión (no del payload).
  if (!ALLOWED_AUDIT_ACTIONS.has(action)) { res.status(400).json({ error: 'Tipo de evento no permitido' }); return; }
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const user = await getUserById(userId);
  const id = crypto.randomUUID();
  const ip = req.ip || req.socket.remoteAddress || null;
  await db.prepare(`
    INSERT INTO audit_logs (id, user_id, user_name, user_role, action, entity_type, entity_id, description, ip_address)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, user?.name || '', userRole, action || '', entityType || null, entityId || null, description || null, ip);
  res.json({ ok: true, id });
});

app.get('/api/audit-logs', requireAuth, requireRole('Admin', 'Supervisor'), async (req, res) => {
  const { entityType, entityId, userId: filterUserId, limit = '100' } = req.query as Record<string, string>;
  let sql = 'SELECT * FROM audit_logs WHERE 1=1';
  const params: Array<string | number | null> = [];
  if (entityType) { sql += ' AND entity_type = ?'; params.push(entityType); }
  if (entityId) { sql += ' AND entity_id = ?'; params.push(entityId); }
  if (filterUserId) { sql += ' AND user_id = ?'; params.push(filterUserId); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.min(Math.max(parseInt(limit) || 100, 1), 1000));
  res.json(await db.prepare(sql).all(...params));
});

// ── 6. Documentos de Cotización ──────────────────────────────────────────────

const UPLOAD_MAX_BYTES = 15 * 1024 * 1024; // 15 MB
const UPLOAD_ALLOWED_EXT = ['.pdf', '.png', '.jpg', '.jpeg', '.xlsx', '.xls'];

app.post('/api/quotations/documents', requireAuth, bloquearSiTerminado(desdeNombreProyectoEnQuery()), async (req, res) => {
  const { client_rut, client_name, project_name, file_name, created_by } =
    req.query as Record<string, string>;

  // El nombre se sanea (evita path traversal) y la extensión se valida contra una allowlist.
  const safeFileName = (file_name || `doc_${Date.now()}.pdf`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const ext = path.extname(safeFileName).toLowerCase();
  if (!UPLOAD_ALLOWED_EXT.includes(ext)) {
    res.status(415).json({ error: `Tipo de archivo no permitido (${ext || 'sin extensión'})` });
    return;
  }

  const dateFolder = new Date().toISOString().split('T')[0];
  const uploadDir = path.join(UPLOADS_DIR, 'quotations', dateFolder);
  if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
  const filePath = path.join(uploadDir, safeFileName);

  const chunks: Buffer[] = [];
  let total = 0;
  let aborted = false;
  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    total += chunk.length;
    if (total > UPLOAD_MAX_BYTES) {
      aborted = true;
      res.status(413).json({ error: 'Archivo demasiado grande (máx 15 MB)' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (aborted) return;
    try {
      fs.writeFileSync(filePath, Buffer.concat(chunks));
      res.json({
        url: `/uploads/quotations/${dateFolder}/${safeFileName}`,
        clientRut: client_rut,
        clientName: client_name,
        projectName: project_name,
        createdBy: created_by,
      });
    } catch {
      res.status(500).json({ error: 'Error al escribir archivo' });
    }
  });
  req.on('error', () => { if (!aborted) res.status(500).json({ error: 'Error al recibir archivo' }); });
});

// ── 7. Email (stub) ──────────────────────────────────────────────────────────
app.post('/api/quotations/send-email', requireAuth, async (req, res) => {
  const { to, clientName, projectName, fileName } = req.body as Record<string, string>;
  // TODO: configurar SMTP con Nodemailer
  // import nodemailer from 'nodemailer';
  // const transporter = nodemailer.createTransport({ host: process.env.SMTP_HOST, ... });
  console.log(`[EMAIL STUB] Para: ${to} | Cliente: ${clientName} | Proyecto: ${projectName} | Archivo: ${fileName}`);
  res.json({ ok: true, message: 'Email en cola (SMTP no configurado)' });
});

// ── 8. Projects ──────────────────────────────────────────────────────────────

app.get('/api/projects', requireAuth, async (req, res) => {
  const rows = await db.prepare(`
    SELECT p.*, pc.jefe_max_pct, pc.supervisor_max_pct, pc.bono_pie_pct,
      pc.vigencia_cotizacion_dias, pc.reserva_clp, pc.nombre_inmobiliaria,
      pc.direccion_proyecto, pc.comuna_proyecto, pc.ciudad_proyecto, pc.cantidad_cuotas_pie,
      (SELECT COUNT(*) FROM units u WHERE u.project_id = p.id) AS unidades_count,
      (SELECT COUNT(*) FROM clients c WHERE c.project_id = p.id) AS clientes_count
    FROM projects p
    LEFT JOIN project_configs pc ON pc.project_id = p.id
    ORDER BY p.archivado ASC, p.created_at DESC
  `).all() as Array<Record<string, unknown>>;
  const visibles = await filtrarPorAccesoProyecto(req, rows, r => r.id, 'GET /api/projects');
  res.json(visibles.map(r => ({
    id: r.id,
    nombre: r.nombre,
    fechaCreacion: r.fecha_creacion,
    archivado: r.archivado === true,
    archivadoAt: (r.archivado_at as string | null) ?? undefined,
    archivadoPor: (r.archivado_por as string | null) ?? undefined,
    unidadesCount: Number(r.unidades_count ?? 0),
    clientesCount: Number(r.clientes_count ?? 0),
    ...(r.jefe_max_pct != null ? {
      discountConfig: {
        jefeMaxPct: r.jefe_max_pct,
        supervisorMaxPct: r.supervisor_max_pct,
        bonoPiePct: r.bono_pie_pct,
        vigenciaCotizacionDias: r.vigencia_cotizacion_dias,
      }
    } : {}),
  })));
});

app.post('/api/projects', requireAuth, requireRole('Admin'), async (req, res) => {
  const recentProjects = await db.prepare(
    `SELECT COUNT(*) as cnt FROM projects WHERE created_at > now() - interval '60 seconds'`
  ).get() as { cnt: number };
  if (recentProjects.cnt >= 3) {
    return res.status(429).json({ error: 'Demasiadas creaciones de proyecto. Espera un momento.' });
  }

  const { id, nombre, fechaCreacion } = req.body as Record<string, string>;
  const now = new Date().toISOString();
  const pid = id || crypto.randomUUID();
  await db.prepare(`INSERT INTO projects (id, nombre, fecha_creacion, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET nombre = excluded.nombre, updated_at = excluded.updated_at`)
    .run(pid, nombre, fechaCreacion || now, now, now);
  await db.prepare(`
    INSERT INTO project_configs (
      id, project_id, jefe_max_pct, supervisor_max_pct,
      bono_pie_pct, vigencia_cotizacion_dias, reserva_clp,
      nombre_inmobiliaria, direccion_proyecto, comuna_proyecto,
      ciudad_proyecto, cantidad_cuotas_pie
    ) VALUES (?, ?, 3, 8, 10, 7, 300000, '', '', '', '', 36)
    ON CONFLICT (id) DO NOTHING
  `).run('cfg_' + pid, pid);
  res.json({ id: pid, nombre, fechaCreacion: fechaCreacion || now });
});

app.patch('/api/projects/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  const { nombre } = req.body as { nombre: string };
  const now = new Date().toISOString();
  await db.prepare('UPDATE projects SET nombre = ?, updated_at = ? WHERE id = ?').run(nombre, now, req.params.id);
  res.json({ ok: true });
});

/**
 * Terminar / reabrir un proyecto. Reversible y no destructivo.
 *
 * Un proyecto terminado sigue siendo consultable y seleccionable — hay que poder descargar
 * sus reportes — pero ningún endpoint de escritura lo acepta (ver bloquearSiTerminado).
 * Este endpoint es deliberadamente la ÚNICA puerta de reapertura, y por eso NO lleva el
 * middleware de bloqueo: si lo llevara, un proyecto terminado no se podría reabrir nunca.
 */
app.patch('/api/projects/:id/archivar', requireAuth, requireRole('Admin'), async (req, res) => {
  const { id } = req.params;
  const { archivado } = req.body as { archivado?: unknown };
  if (typeof archivado !== 'boolean') {
    res.status(400).json({ error: 'archivado debe ser booleano' });
    return;
  }

  const project = await db.prepare('SELECT id, nombre FROM projects WHERE id = ?').get(id) as { id: string; nombre: string } | undefined;
  if (!project) { res.status(404).json({ error: 'Proyecto no encontrado' }); return; }

  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();

  // Al terminar se sella quién y cuándo; al reabrir se limpia, para que el sello siempre
  // describa el cierre vigente y no uno anterior.
  await db.prepare('UPDATE projects SET archivado = ?, archivado_at = ?, archivado_por = ?, updated_at = ? WHERE id = ?')
    .run(archivado, archivado ? now : null, archivado ? (userName || userId) : null, now, id);

  await createAuditLog(
    userId, userName, userRole,
    archivado ? 'Terminar proyecto' : 'Reabrir proyecto',
    'Project', id,
    `Proyecto "${project.nombre}" ${archivado ? 'marcado como terminado (solo lectura)' : 'reabierto para edición'}`,
  );

  res.json({ ok: true, archivado });
});

app.delete('/api/projects/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  const { id } = req.params;
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;

  const project = await db.prepare('SELECT id, nombre, archivado FROM projects WHERE id = ?').get(id) as
    { id: string; nombre: string; archivado: boolean } | undefined;
  if (!project) { res.status(404).json({ error: 'Proyecto no encontrado' }); return; }
  await auditProjectAccess(req, id, 'DELETE /api/projects/:id');

  // Flujo obligatorio de dos pasos: terminar y después eliminar. Evita que un click
  // accidental borre un proyecto en operación.
  if (project.archivado !== true) {
    res.status(409).json({
      error: `El proyecto "${project.nombre}" está activo. Márcalo como terminado antes de eliminarlo.`,
      codigo: 'PROYECTO_NO_TERMINADO',
    });
    return;
  }

  // Venta notariada = valor de retención legal. Esas filas cargan fecha_escritura,
  // notaria, repertorio, cbr_* y factura_numero; no se borran por API.
  const notariadas = await db.prepare(
    `SELECT estado, COUNT(*)::int AS n FROM units
     WHERE project_id = ? AND estado IN ('Escriturado', 'Promesado') GROUP BY estado`,
  ).all(id) as Array<{ estado: string; n: number }>;
  if (notariadas.length > 0) {
    const detalle = notariadas.map(r => `${r.n} ${r.estado}`).join(' y ');
    res.status(409).json({
      error: `El proyecto "${project.nombre}" tiene ${detalle}. Una venta con promesa o escritura no se puede eliminar: ` +
        'esos registros tienen valor legal de retención.',
      codigo: 'UNIDADES_CON_VALOR_LEGAL',
      detalle: notariadas,
    });
    return;
  }

  // Conteos previos: van al audit log, que es el único rastro que sobrevive al borrado.
  const previo = await db.prepare(`
    SELECT (SELECT COUNT(*) FROM units WHERE project_id = ?) AS unidades,
           (SELECT COUNT(*) FROM clients WHERE project_id = ?) AS clientes
  `).get(id, id) as { unidades: string; clientes: string };

  /**
   * Rutas de archivos a borrar, recolectadas y validadas ANTES de la transacción: un
   * fs.unlink no se revierte con ROLLBACK, así que el unlink va después del COMMIT.
   * Cada ruta se valida contra UPLOADS_DIR con la misma lógica del guard de traversal
   * de /uploads — un `url` guardado en documents es dato de entrada, no confiable.
   */
  const uploadsDir = path.resolve(UPLOADS_DIR);
  const archivosABorrar = new Set<string>();
  const agregarRuta = (relativa: unknown) => {
    if (typeof relativa !== 'string' || relativa.trim() === '') return;
    const limpia = relativa.replace(/^\/?uploads\//, '').replace(/^\/+/, '');
    if (limpia === '') return;
    const absoluta = path.resolve(path.join(uploadsDir, limpia));
    if (!absoluta.startsWith(uploadsDir + path.sep)) return; // fuera de UPLOADS_DIR: se ignora
    archivosABorrar.add(absoluta);
  };

  for (const r of await db.prepare('SELECT pdf_path FROM quotation_drafts WHERE project_id = ? AND pdf_path IS NOT NULL').all(id) as Array<{ pdf_path: string }>) {
    agregarRuta(r.pdf_path);
  }
  for (const tabla of ['clients', 'units'] as const) {
    for (const r of await db.prepare(`SELECT documents FROM ${tabla} WHERE project_id = ?`).all(id) as Array<{ documents: unknown }>) {
      try {
        const docs = typeof r.documents === 'string' ? JSON.parse(r.documents || '[]') : (r.documents ?? []);
        if (Array.isArray(docs)) for (const d of docs) agregarRuta((d as { url?: unknown })?.url);
      } catch { /* documents corrupto: no se borra ningún archivo por esa fila */ }
    }
  }

  try {
    await withTx(async (tx) => {
      // Las notificaciones se borran ANTES que sus entidades padre: los subselects
      // necesitan que discount_requests / approval_requests / units / clients existan aún.
      await tx.prepare(`
        DELETE FROM notifications WHERE related_id IN (
          SELECT id FROM discount_requests WHERE project_id = ?
          UNION ALL SELECT id FROM approval_requests WHERE project_id = ?
          UNION ALL SELECT id FROM units WHERE project_id = ?
          UNION ALL SELECT id FROM clients WHERE project_id = ?
        )`).run(id, id, id, id);
      await tx.prepare('DELETE FROM payment_plans WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM approval_requests WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM discount_requests WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM price_history WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM quotation_drafts WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM units WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM clients WHERE project_id = ?').run(id);
      await tx.prepare('DELETE FROM project_configs WHERE project_id = ?').run(id);
      // Sin esto los usuarios quedan con el id de un proyecto inexistente en su
      // allowlist, y canAccessProject compara contra basura. El operador `-` es no-op
      // cuando el elemento no está, así que no hace falta filtrar con WHERE. NO usar el
      // operador de existencia jsonb `?`: db.ts reescribe todo '?' como placeholder.
      await tx.prepare(`UPDATE users SET assigned_project_ids = COALESCE(assigned_project_ids, '[]'::jsonb) - ?::text`)
        .run(id);
      await tx.prepare('DELETE FROM projects WHERE id = ?').run(id);
    });
  } catch (err) {
    // Sin esto el error caía al handler genérico y el Admin solo veía "Error al eliminar":
    // el detalle queda en el log del servidor y en la respuesta. El ROLLBACK ya dejó todo intacto.
    console.error(`[delete-project] falló la eliminación de ${id}:`, err);
    res.status(500).json({
      error: `No se pudo eliminar el proyecto "${project.nombre}" (no se borró nada): ${(err as Error).message}`,
      codigo: 'ERROR_ELIMINACION',
    });
    return;
  }

  // Después del COMMIT: un unlink no se revierte con ROLLBACK, así que si la transacción
  // hubiera fallado los archivos siguen ahí junto a sus filas. Cada uno en su try/catch
  // porque un archivo ya inexistente no debe abortar el resto.
  let archivosBorrados = 0;
  for (const ruta of archivosABorrar) {
    try {
      if (fs.existsSync(ruta)) { fs.unlinkSync(ruta); archivosBorrados++; }
    } catch (err) {
      console.warn(`[delete-project] no se pudo borrar ${ruta}:`, (err as Error).message);
    }
  }

  const userName = (await getUserById(userId))?.name || '';
  await createAuditLog(
    userId, userName, userRole, 'Eliminar proyecto', 'Project', id,
    `Proyecto "${project.nombre}" eliminado con cascada (${previo.unidades} unidades, ${previo.clientes} clientes, ` +
    `${archivosBorrados}/${archivosABorrar.size} archivos)`,
  );

  res.json({ ok: true, archivosBorrados });
});

app.get('/api/projects/:id/config', requireAuth, async (req, res) => {
  await auditProjectAccess(req, req.params.id, 'GET /api/projects/:id/config');
  const row = await db.prepare('SELECT * FROM project_configs WHERE project_id = ?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) { res.status(404).json({ error: 'Config no encontrada' }); return; }
  res.json({
    projectId: row.project_id,
    bonoPiePct: row.bono_pie_pct,
    discountConfig: {
      jefeMaxPct: row.jefe_max_pct,
      supervisorMaxPct: row.supervisor_max_pct,
      bonoPiePct: row.bono_pie_pct,
      vigenciaCotizacionDias: row.vigencia_cotizacion_dias,
    },
    reservaCLP: row.reserva_clp,
    direccionProyecto: row.direccion_proyecto,
    comunaProyecto: row.comuna_proyecto,
    ciudadProyecto: row.ciudad_proyecto,
    nombreInmobiliaria: row.nombre_inmobiliaria,
    cantidadCuotasPie: row.cantidad_cuotas_pie,
    duracionReservaDias: row.dias_duracion_reserva,
    maxCuotas: row.max_cuotas,
    horasSolicitudAprobacionReserva: row.horas_solicitud_aprobacion_reserva,
    metaUf: row.meta_uf ?? null,
    fechaObjetivoVenta: row.fecha_objetivo_venta ?? null,
  });
});

/**
 * Metas comerciales del proyecto (pantalla Gestión del Proyecto). Endpoint propio y no
 * POST /config: aquel reescribe TODA la fila con defaults para lo que no viene en el body,
 * así que guardar solo las metas por ahí borraría dirección, reserva, bono pie, etc.
 * null en un campo = quitar esa meta.
 */
app.put('/api/projects/:id/metas', requireAuth, requireRole('Admin'), bloquearSiTerminado(desdeParams('id')), async (req, res) => {
  await auditProjectAccess(req, req.params.id, 'PUT /api/projects/:id/metas');
  const { metaUf, fechaObjetivoVenta } = req.body as { metaUf?: unknown; fechaObjetivoVenta?: unknown };

  if (metaUf !== null && metaUf !== undefined && !(typeof metaUf === 'number' && Number.isFinite(metaUf) && metaUf > 0)) {
    res.status(400).json({ error: 'metaUf debe ser un número mayor que 0, o null' }); return;
  }
  if (fechaObjetivoVenta !== null && fechaObjetivoVenta !== undefined
    && !(typeof fechaObjetivoVenta === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fechaObjetivoVenta)
      && !isNaN(new Date(`${fechaObjetivoVenta}T00:00:00`).getTime()))) {
    res.status(400).json({ error: 'fechaObjetivoVenta debe tener formato AAAA-MM-DD, o null' }); return;
  }

  const result = await db.prepare(
    'UPDATE project_configs SET meta_uf = ?, fecha_objetivo_venta = ?, updated_at = ? WHERE project_id = ?',
  ).run(metaUf ?? null, fechaObjetivoVenta ?? null, new Date().toISOString(), req.params.id);
  if (!result.changes) { res.status(404).json({ error: 'Config no encontrada' }); return; }

  const userId = (req as AuthenticatedRequest).userId;
  const user = await getUserById(userId);
  createAuditLog(userId, user?.name || '', user?.role || '', 'Metas del proyecto', 'Project', req.params.id,
    `Meta UF: ${metaUf ?? '—'} · Fecha objetivo de venta: ${fechaObjetivoVenta ?? '—'}`);
  res.json({ ok: true, metaUf: metaUf ?? null, fechaObjetivoVenta: fechaObjetivoVenta ?? null });
});

app.post('/api/projects/:id/config', requireAuth, requireRole('Admin', 'Supervisor'), bloquearSiTerminado(desdeParams('id')), async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const now = new Date().toISOString();
  await auditProjectAccess(req, req.params.id, 'POST /api/projects/:id/config');
  await syncProjectConfigToTable(req.params.id, body, now);
  if (body.duracionReservaDias != null) {
    await db.prepare('UPDATE project_configs SET dias_duracion_reserva = ? WHERE project_id = ?')
      .run(body.duracionReservaDias as number, req.params.id);
  }
  if (body.horasSolicitudAprobacionReserva != null) {
    await db.prepare('UPDATE project_configs SET horas_solicitud_aprobacion_reserva = ? WHERE project_id = ?')
      .run(body.horasSolicitudAprobacionReserva as number, req.params.id);
  }
  res.json({ ok: true });
});

// ── 9. Clients ────────────────────────────────────────────────────────────────

app.get('/api/clients', requireAuth, async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const { projectId, estado, ejecutivoId } = req.query as Record<string, string>;
  await auditProjectAccess(req, projectId, 'GET /api/clients');

  let sql = 'SELECT * FROM clients WHERE 1=1';
  const params: Array<string | number | null> = [];

  if (projectId) { sql += ' AND project_id = ?'; params.push(projectId); }
  if (estado) { sql += ' AND estado = ?'; params.push(estado); }
  if (userRole === 'Ventas') {
    sql += ' AND ejecutivo_id = ?'; params.push(userId);
  } else if (ejecutivoId) {
    sql += ' AND ejecutivo_id = ?'; params.push(ejecutivoId);
  }
  sql += ' ORDER BY created_at DESC';

  const rows = await db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const visibles = await filtrarPorAccesoProyecto(req, rows, proyectoDeFila, 'GET /api/clients');
  res.json(visibles.map(r => ({
    id: r.id,
    projectId: r.project_id,
    tipoPersona: r.tipo_persona,
    nombre: r.nombre,
    rut: r.rut,
    nacionalidad: r.nacionalidad,
    profesion: r.profesion,
    sueldoRange: r.sueldo_range,
    fechaNacimiento: r.fecha_nacimiento,
    email: r.email,
    telefono: r.telefono,
    direccion: r.direccion,
    ciudad: r.ciudad,
    comuna: r.comuna,
    region: r.region,
    ejecutivoId: r.ejecutivo_id,
    estado: r.estado,
    fechaRegistro: r.fecha_registro,
    canalRegistro: (r.canal_registro as string | null) ?? undefined,
    historial: JSON.parse((r.historial as string) || '[]'),
    documents: JSON.parse((r.documents as string) || '[]'),
    representanteNombre: r.representante_nombre,
    representanteRut: r.representante_rut,
    representanteNacionalidad: r.representante_nacionalidad,
    representanteEmail: r.representante_email,
    representanteTelefono: r.representante_telefono,
    representanteDireccion: r.representante_direccion,
  })));
});

app.post('/api/clients', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeBody('projectId')), async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const now = new Date().toISOString();
  const id = (body.id as string | undefined) || crypto.randomUUID();
  // El canal es obligatorio en la UI (Cotizador y ficha). Acá solo se rechaza un valor
  // inválido: createClient() del frontend se traga los errores, así que exigirlo en el
  // backend haría perder en silencio el cliente de una pestaña con el build anterior.
  if (canalRegistroInvalido(body.canalRegistro)) {
    res.status(400).json({ error: `Canal de registro inválido. Valores permitidos: ${CANALES_REGISTRO.join(', ')}.` });
    return;
  }
  const canalRegistro = normalizarCanalRegistro(body.canalRegistro);
  await auditProjectAccess(req, body.projectId as string | undefined, 'POST /api/clients');
  const proyectoId = (body.projectId as string | undefined) || '';
  const ejecutivoSolicitado = (body.ejecutivoId as string | undefined) || null;

  const guardarCliente = (ex: Db, ejecutivoId: string | null, historial: unknown) => ex.prepare(`INSERT INTO clients (id, project_id, tipo_persona, nombre, rut, nacionalidad, profesion, sueldo_range, fecha_nacimiento, email, telefono, direccion, ciudad, comuna, region, ejecutivo_id, estado, fecha_registro, representante_nombre, representante_rut, representante_nacionalidad, representante_email, representante_telefono, representante_direccion, historial, documents, created_at, updated_at, canal_registro)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET nombre = excluded.nombre, rut = excluded.rut, email = excluded.email, telefono = excluded.telefono, estado = excluded.estado, ejecutivo_id = COALESCE(excluded.ejecutivo_id, clients.ejecutivo_id), historial = excluded.historial, documents = excluded.documents, canal_registro = COALESCE(excluded.canal_registro, clients.canal_registro), updated_at = excluded.updated_at`)
    .run(
      id, proyectoId,
      (body.tipoPersona as string | undefined) || 'Natural',
      (body.nombre as string | undefined) || '', (body.rut as string | undefined) || '',
      (body.nacionalidad as string | undefined) ?? null, (body.profesion as string | undefined) ?? null,
      (body.sueldoRange as string | undefined) ?? null, (body.fechaNacimiento as string | undefined) ?? null,
      (body.email as string | undefined) || '', (body.telefono as string | undefined) || '',
      (body.direccion as string | undefined) ?? null, (body.ciudad as string | undefined) ?? null,
      (body.comuna as string | undefined) ?? null, (body.region as string | undefined) ?? null,
      ejecutivoId,
      (body.estado as string | undefined) || 'Activo',
      (body.fechaRegistro as string | undefined) ?? now,
      (body.representanteNombre as string | undefined) ?? null, (body.representanteRut as string | undefined) ?? null,
      (body.representanteNacionalidad as string | undefined) ?? null, (body.representanteEmail as string | undefined) ?? null,
      (body.representanteTelefono as string | undefined) ?? null, (body.representanteDireccion as string | undefined) ?? null,
      JSON.stringify(historial || []), JSON.stringify(body.documents || []),
      now, now, canalRegistro
    );

  // Reparto de leads web: SOLO canal Web, SOLO cliente nuevo y SOLO si quien lo crea no
  // indicó ejecutivo. Sala de Ventas queda con quien lo registra (lo manda el frontend).
  // Pool vacío o proyecto excluido → no se asigna nada (queda como siempre).
  let asignado: Ejecutivo | null = null;
  const existe = proyectoId && esCanalConTurno(canalRegistro) && !ejecutivoSolicitado
    ? await db.prepare('SELECT id FROM clients WHERE id = ?').get(id)
    : undefined;
  if (proyectoId && esCanalConTurno(canalRegistro) && !ejecutivoSolicitado && !existe) {
    await withTx(async (tx) => {
      asignado = await elegirEjecutivoPorTurno(tx, proyectoId);
      const historial = asignado
        ? [...((body.historial as unknown[] | undefined) || []), entradaHistorialAsignacion(asignado)]
        : body.historial;
      await guardarCliente(tx, asignado ? asignado.id : null, historial);
    });
  } else {
    await guardarCliente(db, ejecutivoSolicitado, body.historial);
  }

  if (asignado) {
    const ej: Ejecutivo = asignado;
    const proy = await db.prepare('SELECT nombre FROM projects WHERE id = ?').get(proyectoId) as { nombre: string } | undefined;
    const asignacion: AsignacionLead = {
      ejecutivo: ej, clientId: id, nombre: (body.nombre as string | undefined) || '',
      proyectoId, proyecto: proy?.nombre ?? proyectoId,
      email: (body.email as string | undefined) || null, telefono: (body.telefono as string | undefined) || null,
      rut: (body.rut as string | undefined) || null, canal: canalRegistro,
    };
    await notificarAsignacionesEnApp([asignacion]);
    void enviarCorreosAsignacion([asignacion]);
  }
  res.json({ id, ...body, canalRegistro: canalRegistro ?? undefined, ...(asignado ? { ejecutivoId: (asignado as Ejecutivo).id } : {}) });
});

app.patch('/api/clients/:id', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeTabla('clients')), async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const now = new Date().toISOString();
  const existing = await db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id) as Record<string, string | null> | undefined;
  if (!existing) { res.status(404).json({ error: 'Cliente no encontrado' }); return; }
  await auditProjectAccess(req, existing.project_id, 'PATCH /api/clients/:id');
  // IDOR: un rol Ventas solo puede editar clientes de los que es ejecutivo.
  if (userRole === 'Ventas' && existing.ejecutivo_id !== userId) {
    res.status(403).json({ error: 'No puedes editar clientes de otro ejecutivo' });
    return;
  }
  if (canalRegistroInvalido(body.canalRegistro)) {
    res.status(400).json({ error: `Canal de registro inválido. Valores permitidos: ${CANALES_REGISTRO.join(', ')}.` });
    return;
  }

  // Reasignación de ejecutivo: solo Admin/JefeSala/Supervisor eligen a otra persona, y el
  // destino tiene que ser un usuario activo (que no sea de solo lectura).
  const nuevoEjecutivoId = typeof body.ejecutivoId === 'string' && body.ejecutivoId.trim() ? body.ejecutivoId.trim() : null;
  const ejecutivoCambia = nuevoEjecutivoId !== null && nuevoEjecutivoId !== (existing.ejecutivo_id ?? null);
  if (ejecutivoCambia) {
    if (userRole === 'Ventas') {
      res.status(403).json({ error: 'No puedes reasignar clientes a otro ejecutivo' });
      return;
    }
    const destino = await db.prepare('SELECT id, role, activo FROM users WHERE id = ?').get(nuevoEjecutivoId) as
      { id: string; role: string; activo: boolean } | undefined;
    if (!destino || destino.activo === false || destino.role === 'Lectura') {
      res.status(400).json({ error: 'El ejecutivo indicado no existe o no está activo' });
      return;
    }
  }

  // Un canal ausente o vacío no borra el que ya tiene: la ficha manda el cliente entero
  // y los clientes antiguos llegan sin el campo.
  await db.prepare(`UPDATE clients SET tipo_persona = ?, nombre = ?, rut = ?, nacionalidad = ?, profesion = ?, sueldo_range = ?,
    fecha_nacimiento = ?, email = ?, telefono = ?, direccion = ?, ciudad = ?, comuna = ?, region = ?,
    ejecutivo_id = ?, estado = ?, representante_nombre = ?, representante_rut = ?,
    representante_nacionalidad = ?, representante_email = ?, representante_telefono = ?,
    representante_direccion = ?, historial = ?, documents = ?, canal_registro = ?, updated_at = ? WHERE id = ?`)
    .run(
      (body.tipoPersona as string | undefined) ?? existing.tipo_persona,
      (body.nombre as string | undefined) ?? existing.nombre,
      (body.rut as string | undefined) ?? existing.rut,
      (body.nacionalidad as string | undefined) ?? existing.nacionalidad,
      (body.profesion as string | undefined) ?? existing.profesion,
      (body.sueldoRange as string | undefined) ?? existing.sueldo_range,
      (body.fechaNacimiento as string | undefined) ?? existing.fecha_nacimiento,
      (body.email as string | undefined) ?? existing.email,
      (body.telefono as string | undefined) ?? existing.telefono,
      (body.direccion as string | undefined) ?? existing.direccion,
      (body.ciudad as string | undefined) ?? existing.ciudad,
      (body.comuna as string | undefined) ?? existing.comuna,
      (body.region as string | undefined) ?? existing.region,
      (body.ejecutivoId as string | undefined) ?? existing.ejecutivo_id,
      (body.estado as string | undefined) ?? existing.estado,
      (body.representanteNombre as string | undefined) ?? existing.representante_nombre,
      (body.representanteRut as string | undefined) ?? existing.representante_rut,
      (body.representanteNacionalidad as string | undefined) ?? existing.representante_nacionalidad,
      (body.representanteEmail as string | undefined) ?? existing.representante_email,
      (body.representanteTelefono as string | undefined) ?? existing.representante_telefono,
      (body.representanteDireccion as string | undefined) ?? existing.representante_direccion,
      body.historial ? JSON.stringify(body.historial) : existing.historial as string,
      body.documents ? JSON.stringify(body.documents) : existing.documents as string,
      normalizarCanalRegistro(body.canalRegistro) ?? existing.canal_registro ?? null,
      now, req.params.id
    );

  // Aviso en la app al nuevo ejecutivo (si no fue él mismo quien se lo asignó).
  if (ejecutivoCambia && nuevoEjecutivoId !== userId) {
    const proy = existing.project_id
      ? await db.prepare('SELECT nombre FROM projects WHERE id = ?').get(existing.project_id) as { nombre: string } | undefined
      : undefined;
    await notificarAsignacionesEnApp([{
      ejecutivo: { id: nuevoEjecutivoId as string, name: '', email: '', telefono: '' },
      clientId: req.params.id,
      nombre: ((body.nombre as string | undefined) ?? existing.nombre) || '',
      proyectoId: existing.project_id || '',
      proyecto: proy?.nombre ?? '',
      motivo: 'reasignacion',
    }]);
  }
  res.json({ ok: true });
});

// GET /api/clients/:id/quotations — ACCIÓN 1: cotizaciones generadas del cliente
app.get('/api/clients/:id/quotations', requireAuth, async (req, res) => {
  const client = await db.prepare('SELECT id, rut, nombre, project_id FROM clients WHERE id = ?').get(req.params.id) as { id: string; rut: string; nombre: string; project_id: string | null } | undefined;
  if (!client) { res.status(404).json({ error: 'Cliente no encontrado' }); return; }
  await auditProjectAccess(req, client.project_id, 'GET /api/clients/:id/quotations');

  /**
   * Punto 3: el cruce era por igualdad EXACTA de cliente_rut / cliente_nombre, así que
   * "12.345.678-9" en la ficha y "123456789" tecleado en el cotizador no se encontraban
   * y la ficha mostraba "Sin cotizaciones generadas". Se compara normalizado por ambos
   * lados: RUT sin puntos ni guión y en mayúscula, nombre sin espacios extremos y sin
   * distinguir mayúsculas. Un RUT o nombre vacío no debe hacer match con otro vacío, de
   * ahí los guardas <> ''.
   */
  const rutNorm = (client.rut || '').replace(/[^0-9kK]/g, '').toUpperCase();
  const nombreNorm = (client.nombre || '').trim().toLowerCase();

  const rows = await db.prepare(`
    SELECT * FROM quotation_drafts
    WHERE estado = 'generada'
      AND (
        (? <> '' AND cliente_rut IS NOT NULL
          AND upper(replace(replace(cliente_rut, '.', ''), '-', '')) = ?)
        OR (? <> '' AND cliente_nombre IS NOT NULL
          AND lower(btrim(cliente_nombre)) = ?)
        OR (cliente_id IS NOT NULL AND cliente_id = ?)
      )
    ORDER BY fecha_generada DESC
  `).all(rutNorm, rutNorm, nombreNorm, nombreNorm, client.id) as Array<Record<string, unknown>>;

  const result = rows.map(r => {
    let parsedData: Record<string, unknown> = {};
    try { parsedData = JSON.parse((r.data as string) || '{}'); } catch { /* datos corruptos, usar vacío */ }

    const selectedUnits = parsedData.selectedUnits as Array<Record<string, unknown>> | undefined;
    const unitsResumen = selectedUnits
      ? selectedUnits.map(u => ({ id: u.id, numero: u.numero, type: u.type }))
      : [];

    return {
      id: r.id,
      projectId: r.project_id,
      clienteRut: r.cliente_rut,
      clienteNombre: r.cliente_nombre,
      clienteId: r.cliente_id,
      fechaGenerada: r.fecha_generada,
      generadaPor: r.generada_por,
      pdfPath: (r.pdf_path as string | null) ?? null,
      selectedUnits: unitsResumen,
      data: parsedData,
    };
  });

  res.json(result);
});

app.post('/api/clients/bulk-import', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeBody('projectId')), async (req, res) => {
  const { clients: clientList, projectId } = req.body as { clients: Array<Record<string, unknown>>; projectId: string };

  if (!Array.isArray(clientList) || clientList.length === 0) {
    res.status(400).json({ error: 'Lista de clientes vacía' });
    return;
  }
  await auditProjectAccess(req, projectId, 'POST /api/clients/bulk-import');

  // importedIds: el frontend agrega a la lista solo lo que realmente entró, no las filas
  // rechazadas (antes las sumaba todas y además las re-POSTeaba una por una).
  // ejecutivoPorCliente: el reparto de leads web decide el ejecutivo en el servidor; el
  // frontend lo necesita para no mostrar (ni re-guardar) estos clientes como "sin asignar".
  const results = { success: 0, errors: [] as string[], importedIds: [] as string[], ejecutivoPorCliente: {} as Record<string, string> };
  const asignaciones: AsignacionLead[] = [];
  const now = new Date().toISOString();
  const proyectoNombre = projectId
    ? ((await db.prepare('SELECT nombre FROM projects WHERE id = ?').get(projectId) as { nombre: string } | undefined)?.nombre ?? projectId)
    : '';

  // Import best-effort por fila: cada INSERT es independiente (sin transacción única)
  // para preservar el "continúa ante error". En PostgreSQL un error dentro de una
  // transacción la aborta entera, por eso NO se envuelve TODO en withTx. Solo las filas de
  // canal Web usan una transacción PROPIA (lock del turno + INSERT) para repartirse.
  // ON CONFLICT (id) DO NOTHING ignora duplicados (antes INSERT OR IGNORE).
  for (let idx = 0; idx < clientList.length; idx++) {
    const c = clientList[idx];
    try {
      if (!c.nombre || !(c.nombre as string).trim()) {
        results.errors.push(`Fila ${idx + 2}: nombre requerido`);
        continue;
      }
      const canalRegistro = normalizarCanalRegistro(c.canalRegistro);
      if (!canalRegistro) {
        results.errors.push(`Fila ${idx + 2}: canal de registro requerido (${CANALES_REGISTRO.join(' o ')})`);
        continue;
      }
      const id = (c.id as string | undefined) || crypto.randomUUID();
      const filaProyecto = (projectId || c.projectId) as string;
      const insertar = (ex: Db, ejecutivoId: string | null, historial: unknown) => ex.prepare(`
        INSERT INTO clients (
          id, project_id, tipo_persona, nombre, rut,
          email, telefono, direccion, ciudad, comuna,
          region, profesion, sueldo_range, fecha_nacimiento,
          nacionalidad, representante_nombre, representante_rut,
          estado, fecha_registro, historial, documents, created_at, updated_at,
          canal_registro, ejecutivo_id
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT (id) DO NOTHING
      `).run(
        id, filaProyecto,
        (c.tipoPersona as string | undefined) || 'Natural',
        (c.nombre as string).trim(),
        (c.rut as string | undefined) || '',
        (c.email as string | undefined) || '',
        (c.telefono as string | undefined) || '',
        (c.direccion as string | undefined) || null,
        (c.ciudad as string | undefined) || null,
        (c.comuna as string | undefined) || null,
        (c.region as string | undefined) || null,
        (c.profesion as string | undefined) || null,
        (c.sueldoRange as string | undefined) || null,
        (c.fechaNacimiento as string | undefined) || null,
        (c.nacionalidad as string | undefined) || 'Chilena',
        (c.representanteNombre as string | undefined) || null,
        (c.representanteRut as string | undefined) || null,
        (c.estado as string | undefined) || 'Prospecto',
        now,
        JSON.stringify(historial || []),
        JSON.stringify(c.documents || []),
        now, now,
        canalRegistro,
        ejecutivoId
      );

      let ins: { changes: number };
      let asignado: Ejecutivo | null = null;
      if (esCanalConTurno(canalRegistro) && filaProyecto) {
        ins = await withTx(async (tx) => {
          const elegido = await elegirEjecutivoPorTurno(tx, filaProyecto);
          const historial = elegido
            ? [...((c.historial as unknown[] | undefined) || []), entradaHistorialAsignacion(elegido)]
            : c.historial;
          const r = await insertar(tx, elegido ? elegido.id : null, historial);
          if (r.changes > 0) asignado = elegido;
          return r;
        });
      } else {
        ins = await insertar(db, null, c.historial);
      }
      if (ins.changes === 0) {
        results.errors.push(`Fila ${idx + 2}: ya existía un cliente con ese id`);
        continue;
      }
      results.success++;
      results.importedIds.push(id);
      if (asignado) {
        const ej: Ejecutivo = asignado;
        results.ejecutivoPorCliente[id] = ej.id;
        asignaciones.push({
          ejecutivo: ej, clientId: id, nombre: (c.nombre as string).trim(),
          proyectoId: filaProyecto, proyecto: proyectoNombre,
          email: (c.email as string | undefined) || null, telefono: (c.telefono as string | undefined) || null,
          rut: (c.rut as string | undefined) || null, canal: canalRegistro,
        });
      }
    } catch (err) {
      results.errors.push(`Fila ${idx + 2}: ${(err as Error).message}`);
    }
  }
  if (asignaciones.length > 0) {
    await notificarAsignacionesEnApp(asignaciones);
    void enviarCorreosAsignacion(asignaciones); // un correo por ejecutivo (resumen si son varios)
  }
  res.json(results);
});

app.delete('/api/clients/:id', requireAuth, requireRole('Admin', 'Supervisor'), bloquearSiTerminado(desdeTabla('clients')), async (req, res) => {
  const existing = await db.prepare('SELECT project_id FROM clients WHERE id = ?').get(req.params.id) as { project_id: string | null } | undefined;
  await auditProjectAccess(req, existing?.project_id, 'DELETE /api/clients/:id');
  const result = await db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  if (result.changes === 0) { res.status(404).json({ error: 'Cliente no encontrado' }); return; }
  res.json({ ok: true });
});

// ── 10. Units ─────────────────────────────────────────────────────────────────

app.get('/api/units', requireAuth, async (req, res) => {
  const { projectId, estado, type } = req.query as Record<string, string>;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userId = (req as AuthenticatedRequest).userId;
  await auditProjectAccess(req, projectId, 'GET /api/units');

  let rows: Array<Record<string, unknown>>;
  if (userRole === 'Ventas') {
    let ventasSql = `SELECT u.* FROM units u WHERE (u.estado IN ('Disponible', 'Libre Asignación') OR u.cliente_id IN (SELECT id FROM clients WHERE ejecutivo_id = ?))`;
    const ventasParams: Array<string | number | null> = [userId];
    if (projectId) { ventasSql += ' AND u.project_id = ?'; ventasParams.push(projectId); }
    if (estado) { ventasSql += ' AND u.estado = ?'; ventasParams.push(estado); }
    if (type) { ventasSql += ' AND u.type = ?'; ventasParams.push(type); }
    ventasSql += ' ORDER BY u.numero ASC';
    rows = await db.prepare(ventasSql).all(...ventasParams) as Array<Record<string, unknown>>;
  } else {
    let sql = 'SELECT * FROM units WHERE 1=1';
    const params: Array<string | number | null> = [];
    if (projectId) { sql += ' AND project_id = ?'; params.push(projectId); }
    if (estado) { sql += ' AND estado = ?'; params.push(estado); }
    if (type) { sql += ' AND type = ?'; params.push(type); }
    sql += ' ORDER BY numero ASC';
    rows = await db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  }
  const visibles = await filtrarPorAccesoProyecto(req, rows, proyectoDeFila, 'GET /api/units');
  // Solicitudes pendientes que condicionan qué se puede hacer con la unidad (la UI bloquea
  // el avance y la reasignación directa mientras la reserva espera aprobación).
  await ensureApprovalsTable();
  const pendientes = await db.prepare(`SELECT unit_id, tipo FROM approval_requests WHERE estado = 'pendiente' AND tipo IN ('reserva', 'reasignacion') AND unit_id IS NOT NULL`)
    .all() as Array<{ unit_id: string; tipo: string }>;
  const reservaPend = new Set(pendientes.filter(p => p.tipo === 'reserva').map(p => p.unit_id));
  const reasignPend = new Set(pendientes.filter(p => p.tipo === 'reasignacion').map(p => p.unit_id));
  // Descuento pedido (y aún no aplicado) de las unidades con solicitud pendiente, en la
  // misma escala que descuento_cliente (% sobre la lista original).
  const idsSolicitud = visibles.filter(r => Number(r.descuento_pendiente) === 1 && r.descuento_solicitud_id).map(r => r.descuento_solicitud_id as string);
  const precioSolicitado = new Map<string, number>();
  if (idsSolicitud.length > 0) {
    const drs = await db.prepare(`SELECT id, precio_solicitado FROM discount_requests WHERE id IN (${idsSolicitud.map(() => '?').join(',')})`)
      .all(...idsSolicitud) as Array<{ id: string; precio_solicitado: unknown }>;
    for (const d of drs) precioSolicitado.set(d.id, Number(d.precio_solicitado));
  }
  const descuentoSolicitadoDe = (r: Record<string, unknown>): number | undefined => {
    const ps = Number(r.descuento_pendiente) === 1 ? precioSolicitado.get(r.descuento_solicitud_id as string) : undefined;
    return ps == null ? undefined : Math.round(descuentoDesdePrecio(precioBaseDeFila(r), ps) * 100) / 100;
  };
  res.json(visibles.map(r => ({
    id: r.id,
    projectId: r.project_id,
    numero: r.numero,
    type: r.type,
    estado: r.estado,
    reservaPendienteAprobacion: reservaPend.has(r.id as string),
    reasignacionPendiente: reasignPend.has(r.id as string),
    superficie: r.superficie,
    terraza: r.terraza,
    orientacion: r.orientacion,
    piso: r.piso,
    dormitorios: r.dormitorios,
    banos: r.banos,
    gastoComun: r.gasto_comun,
    gastosOperacionales: r.gastos_operacionales,
    gastosNotariales: r.gastos_notariales,
    gastosConservador: r.gastos_conservador,
    bodegas: (() => { try { const v = r.bodegas; if (Array.isArray(v)) return v; return JSON.parse((v as string) || '[]'); } catch { return []; } })(),
    estacionamientos: (() => { try { const v = r.estacionamientos; if (Array.isArray(v)) return v; return JSON.parse((v as string) || '[]'); } catch { return []; } })(),
    clienteId: r.cliente_id,
    asignadoPor: r.asignado_por,
    ejecutivoId: r.ejecutivo_id,
    fechaAsignacion: r.fecha_asignacion,
    precioLista: r.precio_lista,
    precioVenta: r.precio_venta,
    pie: r.pie,
    pieFormaPago: r.pie_forma_pago,
    pieCuotas: r.pie_cuotas,
    diaPago: (r.dia_pago as number | null) ?? undefined,
    // Forma de pago persistida. undefined (no null) para que UnitDetail distinga
    // "nunca se declaró" y caiga al plan de la cotización / default del proyecto.
    promesaPct: (r.promesa_pct as number | null) ?? undefined,
    cuotasPct: (r.cuotas_pct as number | null) ?? undefined,
    escrituraPct: (r.escritura_pct as number | null) ?? undefined,
    creditoPct: (r.credito_pct as number | null) ?? undefined,
    promesaOn: (r.promesa_on as boolean | null) ?? undefined,
    cuotasOn: (r.cuotas_on as boolean | null) ?? undefined,
    escrituraOn: (r.escritura_on as boolean | null) ?? undefined,
    bonoDescuento: r.bono_descuento,
    reservaMonto: r.reserva_monto,
    reservaFormaPago: r.reserva_forma_pago,
    reservaCuotas: r.reserva_cuotas,
    creditoHipotecario: r.credito_hipotecario,
    tasaFinanciamiento: r.tasa_financiamiento,
    totalPagado: r.total_pagado,
    saldoPorPagar: r.saldo_por_pagar,
    canalVenta: r.canal_venta,
    intermediario: r.intermediario,
    banco: r.banco,
    notaria: r.notaria,
    repertorio: r.repertorio,
    fechaReserva: r.fecha_reserva,
    fechaPromesa: r.fecha_promesa,
    fechaSolicitudCredito: r.fecha_solicitud_credito,
    fechaAprobacionCredito: r.fecha_aprobacion_credito,
    fechaEscritura: r.fecha_escritura,
    fechaTerminoPago: r.fecha_termino_pago,
    fechaAlzamiento: r.fecha_alzamiento,
    fechaEntrega: r.fecha_entrega,
    fechaPago: r.fecha_pago,
    facturaNumero: r.factura_numero,
    facturaFecha: r.factura_fecha,
    recepcionMunicipalNumero: r.recepcion_municipal_numero,
    recepcionMunicipalFecha: r.recepcion_municipal_fecha,
    cbrFojas: r.cbr_fojas,
    cbrNumero: r.cbr_numero,
    cbrAno: r.cbr_ano,
    formaFinanciamiento: r.forma_financiamiento,
    plazoCreditoAnios: r.plazo_credito_anios,
    fechaIngresoCBR: r.fecha_ingreso_cbr,
    fechaInscripcionCBR: r.fecha_inscripcion_cbr,
    planPagos: (() => { try { const v = r.plan_pagos; if (Array.isArray(v)) return v; return JSON.parse((v as string) || '[]'); } catch { return []; } })(),
    observaciones: (r.observaciones as string) || '',
    documents: JSON.parse((r.documents as string) || '[]'),
    descuentoPct: r.descuento_pct,
    // descuento_cliente existía en la BD pero no se mapeaba, así que nunca llegaba al
    // navegador aunque el tipo RealEstateUnit ya lo declaraba. Number() es necesario:
    // la columna es NUMERIC(5,2) y node-postgres devuelve NUMERIC como string ("7.50"),
    // así que sin convertir el campo violaría su propio tipo `number`.
    descuentoCliente: r.descuento_cliente != null ? Number(r.descuento_cliente) : undefined,
    descuentoPendiente: r.descuento_pendiente === 1,
    descuentoSolicitudId: r.descuento_solicitud_id,
    descuentoSolicitadoPct: descuentoSolicitadoDe(r),
    aplicaBonoPie: r.aplica_bono_pie === 1,
    reservaVendedorId: r.reserva_vendedor_id,
    reservaExpira: r.reserva_expira,
    historialOcupacion: (() => { try { return JSON.parse((r.historial_ocupacion as string) || '[]'); } catch { return []; } })(),
    precioListaOriginal: (r.precio_lista_original as number | null) ?? undefined,
  })));
});

// ── Price History ─────────────────────────────────────────────────────────────

app.get('/api/units/:id/price-history', requireAuth, async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM price_history WHERE unit_id = ? ORDER BY created_at DESC'
  ).all(req.params.id) as Array<Record<string, unknown>>;
  const visibles = await filtrarPorAccesoProyecto(req, rows, proyectoDeFila, 'GET /api/units/:id/price-history');
  res.json(visibles.map(r => ({
    id: r.id,
    unitId: r.unit_id,
    projectId: r.project_id,
    precioAnterior: r.precio_anterior,
    precioNuevo: r.precio_nuevo,
    variacionPct: r.variacion_pct,
    motivo: r.motivo ?? undefined,
    usuarioId: r.usuario_id,
    usuarioNombre: r.usuario_nombre,
    createdAt: r.created_at,
  })));
});

app.post('/api/units/bulk-price-update', requireAuth, requireRole('Admin', 'Supervisor'), bloquearSiTerminado(desdeUnitIdsDelBody()), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const { unitIds, tipo, valor, motivo } = req.body as {
    unitIds: string[];
    tipo: 'porcentaje' | 'uf';
    valor: number;
    motivo?: string;
  };

  if (!Array.isArray(unitIds) || unitIds.length === 0) {
    res.status(400).json({ error: 'unitIds es requerido y no puede estar vacío' });
    return;
  }
  if (tipo !== 'porcentaje' && tipo !== 'uf') {
    res.status(400).json({ error: 'tipo debe ser "porcentaje" o "uf"' });
    return;
  }
  if (typeof valor !== 'number') {
    res.status(400).json({ error: 'valor debe ser un número' });
    return;
  }

  // Acceso por proyecto ANTES de la transacción: un lote que toca un proyecto no asignado
  // se rechaza completo, sin aplicar ningún precio.
  const idsValidos = unitIds.filter((x): x is string => typeof x === 'string' && x.length > 0);
  const proyectosDelLote = idsValidos.length === 0 ? [] : await db.prepare(
    `SELECT DISTINCT project_id FROM units WHERE id IN (${idsValidos.map(() => '?').join(',')})`,
  ).all(...idsValidos) as Array<{ project_id: string }>;
  await auditProjectAccessForProjectIds(req, proyectosDelLote.map(r => r.project_id), 'POST /api/units/bulk-price-update');

  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();
  const errors: Array<{ unitId: string; error: string }> = [];
  const historyEntries: Array<{ unitId: string; projectId: string; anterior: number; nuevo: number; pct: number }> = [];

  await withTx(async (tx) => {
    for (const unitId of unitIds) {
      const row = await tx.prepare(
        'SELECT precio_lista, project_id FROM units WHERE id = ?'
      ).get(unitId) as { precio_lista: number; project_id: string } | undefined;

      if (!row) { errors.push({ unitId, error: 'Unidad no encontrada' }); continue; }

      const precioAnterior = row.precio_lista;
      const precioNuevo = tipo === 'porcentaje'
        ? Math.round(precioAnterior * (1 - valor / 100) * 100) / 100
        : Math.round((precioAnterior - valor) * 100) / 100;

      if (precioNuevo <= 0) { errors.push({ unitId, error: `Precio resultante ${precioNuevo} inválido` }); continue; }

      const variacionPct = Math.round(((precioNuevo - precioAnterior) / precioAnterior) * 10000) / 100;

      await tx.prepare(
        'UPDATE units SET precio_lista_original = COALESCE(precio_lista_original, precio_lista), precio_lista = ?, updated_at = ? WHERE id = ?'
      ).run(precioNuevo, now, unitId);

      await tx.prepare(
        'INSERT INTO price_history (id, unit_id, project_id, precio_anterior, precio_nuevo, variacion_pct, motivo, usuario_id, usuario_nombre, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(crypto.randomUUID(), unitId, row.project_id, precioAnterior, precioNuevo, variacionPct, motivo ?? null, userId, userName, now);

      historyEntries.push({ unitId, projectId: row.project_id, anterior: precioAnterior, nuevo: precioNuevo, pct: variacionPct });
    }
  });

  const updated = historyEntries.length;
  for (const e of historyEntries) {
    createAuditLog(userId, userName, userRole, 'Ajuste masivo precio', 'Unit', e.unitId,
      `Precio lista: ${e.anterior} → ${e.nuevo} UF (${e.pct > 0 ? '+' : ''}${e.pct}%)${motivo ? ` — ${motivo}` : ''}`);
  }

  res.json({ updated, errors });
});

app.post('/api/units', requireAuth, requireRole('Admin'), bloquearSiTerminado(desdeBody('projectId')), async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const now = new Date().toISOString();
  const id = (body.id as string | undefined) || crypto.randomUUID();
  await auditProjectAccess(req, body.projectId as string | undefined, 'POST /api/units');
  // Nunca pisar una unidad de otro proyecto con el mismo id (incidente 03-11: ids new-N repetidos).
  const existente = await db.prepare('SELECT project_id FROM units WHERE id = ?').get(id) as { project_id: string } | undefined;
  if (existente && existente.project_id !== ((body.projectId as string | undefined) || '')) {
    res.status(409).json({ error: 'El id de unidad ya existe en otro proyecto' }); return;
  }
  await upsertUnit(body, id, now);
  res.json({ id, ...body });
});

// ── Corrección de datos de carga (correccionCarga.ts) ──────────────────────────

/** Unidades del proyecto con lo que necesitan las validaciones de carga. */
async function unidadesParaCarga(projectId: string, q: Db = db) {
  const rows = await q.prepare(
    `SELECT id, type, numero, estado, cliente_id, bodegas, estacionamientos, superficie, terraza,
            piso, orientacion, dormitorios, banos, precio_lista
       FROM units WHERE project_id = ?`,
  ).all(projectId) as Array<Record<string, unknown>>;
  return rows.map(r => ({
    ...unidadDesdeFila(r),
    superficie: r.superficie, terraza: r.terraza, piso: r.piso, orientacion: r.orientacion,
    dormitorios: r.dormitorios, banos: r.banos,
    precioLista: r.precio_lista,
  })) as Array<UnidadCarga & Record<string, unknown>>;
}

/** Bodegas/estacionamientos que quedan sin departamento: 'Asignado' → 'Libre Asignación'. */
async function liberarUnidades(q: Db, ids: string[], now: string) {
  for (const id of ids) {
    await q.prepare(`UPDATE units SET estado = 'Libre Asignación', updated_at = ? WHERE id = ? AND estado = 'Asignado'`).run(now, id);
  }
}

/** SET de columnas para los campos corregidos (claves JS de programa y vínculos). */
function setDeCorreccion(valores: Record<string, unknown>) {
  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  for (const [campo, valor] of Object.entries(valores)) {
    if (campo === 'bodegas' || campo === 'estacionamientos') {
      updates.push(`${campo} = ?`); params.push(JSON.stringify(valor));
    } else if (campo === 'precioLista') {
      updates.push('precio_lista = ?', 'precio_venta = ?'); params.push(valor as number, valor as number);
    } else if (CAMPOS_PROGRAMA[campo]) {
      updates.push(`${CAMPOS_PROGRAMA[campo]} = ?`); params.push(valor as string | number | null);
    }
  }
  return { updates, params };
}

const describirCambios = (cambios: Array<{ campo: string; antes: unknown; despues: unknown }>) =>
  cambios.map(c => `${c.campo}: ${JSON.stringify(c.antes)} → ${JSON.stringify(c.despues)}`).join('; ');

/**
 * Corrección de una unidad mal cargada: datos de programa y vínculos. Solo Admin, con
 * motivo obligatorio y registro antes → después en la bitácora. Las reglas de vínculos
 * son las mismas que aplica el PATCH normal.
 */
app.patch('/api/units/:id/carga', requireAuth, requireRole('Admin'), bloquearSiTerminado(desdeTabla('units')), async (req, res) => {
  const body = req.body as { programa?: Record<string, unknown>; bodegas?: unknown[]; estacionamientos?: unknown[]; motivo?: string };
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const motivo = typeof body.motivo === 'string' ? body.motivo.trim() : '';
  if (!motivo) { res.status(400).json({ error: 'El motivo de la corrección es obligatorio.' }); return; }

  const existing = await db.prepare('SELECT project_id FROM units WHERE id = ?').get(req.params.id) as { project_id: string } | undefined;
  if (!existing) { res.status(404).json({ error: 'Unidad no encontrada' }); return; }
  await auditProjectAccess(req, existing.project_id, 'PATCH /api/units/:id/carga');

  const { valores, errores: errPrograma } = normalizarPrograma(body.programa ?? {});
  if (errPrograma.length > 0) { res.status(400).json({ error: errPrograma.join(' ') }); return; }

  const proyecto = await unidadesParaCarga(existing.project_id);
  const actual = proyecto.find(u => u.id === req.params.id)!;
  const despues: Record<string, unknown> = { ...valores };
  let liberar: string[] = [];
  if ('bodegas' in body || 'estacionamientos' in body) {
    const nuevos = {
      bodegas: 'bodegas' in body ? (body.bodegas ?? []).map(String) : actual.bodegas,
      estacionamientos: 'estacionamientos' in body ? (body.estacionamientos ?? []).map(String) : actual.estacionamientos,
    };
    const errores = validarCambioVinculos(actual, nuevos, proyecto);
    if (errores.length > 0) { res.status(409).json({ error: errores.join(' ') }); return; }
    if (vinculosCambiaron(actual, nuevos)) {
      despues.bodegas = nuevos.bodegas;
      despues.estacionamientos = nuevos.estacionamientos;
      liberar = unidadesALiberar(actual, nuevos, proyecto);
    }
  }

  const cambios = diferencias(actual, despues);
  if (cambios.length === 0) { res.json({ ok: true, cambios: [], unidades: [] }); return; }

  const now = new Date().toISOString();
  const { updates, params } = setDeCorreccion(Object.fromEntries(cambios.map(c => [c.campo, c.despues])));
  await withTx(async (tx) => {
    await tx.prepare(`UPDATE units SET ${updates.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, now, req.params.id);
    await liberarUnidades(tx, liberar, now);
  });

  const userName = (await getUserById(userId))?.name || '';
  createAuditLog(userId, userName, userRole, 'Inventario:Corrección de carga', 'Unit', req.params.id,
    `${actual.type} ${actual.numero} — ${describirCambios(cambios)} — Motivo: ${motivo}`);

  res.json({
    ok: true,
    cambios,
    unidades: [
      { id: req.params.id, ...Object.fromEntries(cambios.map(c => [c.campo, c.despues])) },
      ...liberar.map(id => ({ id, estado: 'Libre Asignación' })),
    ],
  });
});

/** Conteos que deciden si el proyecto sigue "100% limpio" para reimportar. */
async function motivosProyectoNoLimpio(projectId: string): Promise<string[]> {
  await ensureApprovalsTable();
  const contar = async (sql: string) => Number((await db.prepare(sql).get(projectId) as { n: unknown }).n);
  return motivosNoLimpio({
    clientes: await contar('SELECT COUNT(*) AS n FROM clients WHERE project_id = ?'),
    unidadesConCliente: await contar('SELECT COUNT(*) AS n FROM units WHERE project_id = ? AND cliente_id IS NOT NULL'),
    unidadesVendidas: await contar(`SELECT COUNT(*) AS n FROM units WHERE project_id = ? AND estado IN ('Reservado', 'Promesado', 'Escriturado')`),
    cotizaciones: await contar('SELECT COUNT(*) AS n FROM quotation_drafts WHERE project_id = ?'),
    solicitudesDescuento: await contar('SELECT COUNT(*) AS n FROM discount_requests WHERE project_id = ?'),
    solicitudesAprobacion: await contar('SELECT COUNT(*) AS n FROM approval_requests WHERE project_id = ?'),
  });
}

app.get('/api/projects/:id/reimportacion', requireAuth, requireRole('Admin'), async (req, res) => {
  const motivos = await motivosProyectoNoLimpio(req.params.id);
  res.json({ habilitada: motivos.length === 0, motivos });
});

/**
 * Reimportación de la carga de modelos sobre un proyecto existente. Solo con el proyecto
 * 100% limpio (sin clientes ni ventas). `aplicar: false` devuelve el plan (vista previa);
 * `aplicar: true` lo aplica entero en una transacción, o nada si hay errores.
 */
app.post('/api/projects/:id/reimportar-unidades', requireAuth, requireRole('Admin'), bloquearSiTerminado(desdeParams('id')), async (req, res) => {
  const { filas, aplicar, motivo } = req.body as { filas?: FilaReimportacion[]; aplicar?: boolean; motivo?: string };
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  if (!Array.isArray(filas) || filas.length === 0) { res.status(400).json({ error: 'El Excel no trae filas.' }); return; }

  const motivos = await motivosProyectoNoLimpio(req.params.id);
  if (motivos.length > 0) {
    res.status(409).json({ error: `La reimportación solo se permite con el proyecto limpio. Hay: ${motivos.join(', ')}.`, motivos });
    return;
  }

  const plan = planificarReimportacion(
    filas.map(f => ({ ...f, type: String(f.type), numero: String(f.numero).trim() })),
    await unidadesParaCarga(req.params.id),
  );
  if (!aplicar) { res.json(plan); return; }

  if (plan.errores.length > 0) { res.status(400).json({ error: 'El Excel tiene errores; no se aplicó ningún cambio.', ...plan }); return; }
  const motivoTxt = typeof motivo === 'string' ? motivo.trim() : '';
  if (!motivoTxt) { res.status(400).json({ error: 'El motivo de la corrección es obligatorio.' }); return; }

  const now = new Date().toISOString();
  const userName = (await getUserById(userId))?.name || '';
  await withTx(async (tx) => {
    for (const c of plan.cambios) {
      const { updates, params } = setDeCorreccion(c.valores);
      await tx.prepare(`UPDATE units SET ${updates.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, now, c.unitId);
      const precio = c.cambios.find(x => x.campo === 'precioLista');
      if (precio) {
        const anterior = Number(precio.antes) || 0, nuevo = Number(precio.despues);
        const pct = anterior > 0 ? Math.round(((nuevo - anterior) / anterior) * 10000) / 100 : 0;
        await tx.prepare(
          'INSERT INTO price_history (id, unit_id, project_id, precio_anterior, precio_nuevo, variacion_pct, motivo, usuario_id, usuario_nombre, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(crypto.randomUUID(), c.unitId, req.params.id, anterior, nuevo, pct, `Reimportación de carga — ${motivoTxt}`, userId, userName, now);
      }
    }
    await liberarUnidades(tx, plan.liberadas, now);
  });

  for (const c of plan.cambios) {
    createAuditLog(userId, userName, userRole, 'Inventario:Corrección de carga', 'Unit', c.unitId,
      `${c.type} ${c.numero} (reimportación Excel) — ${describirCambios(c.cambios)} — Motivo: ${motivoTxt}`);
  }
  res.json({ ok: true, aplicados: plan.cambios.length, liberadas: plan.liberadas.length });
});

// REGLA: todo cambio en UnitDetail debe pasar por performSave(). Este mapa debe incluir
// TODOS los campos editables de la unidad: lo que no está acá se descarta EN SILENCIO
// (el PATCH responde 200 y el dato nunca llega a la BD). Nunca eliminar campos del mapa
// sin verificar que no hay UI que los use, y verificar el modal conservar/descartar
// después de cualquier cambio en UnitDetail.
//
// Se exporta para que tests/unitFieldMap.test.ts pueda recorrerlo y verificar el
// round-trip PATCH → GET de cada campo: el comentario de arriba dejó de ser la única
// garantía de la regla.
export const UNIT_PATCH_FIELD_MAP: Record<string, string> = {
    estado: 'estado', precioLista: 'precio_lista', precioVenta: 'precio_venta',
    pie: 'pie', pieFormaPago: 'pie_forma_pago', pieCuotas: 'pie_cuotas',
    diaPago: 'dia_pago',
    bonoDescuento: 'bono_descuento', reservaMonto: 'reserva_monto',
    reservaFormaPago: 'reserva_forma_pago', reservaCuotas: 'reserva_cuotas',
    creditoHipotecario: 'credito_hipotecario', tasaFinanciamiento: 'tasa_financiamiento',
    totalPagado: 'total_pagado', saldoPorPagar: 'saldo_por_pagar',
    canalVenta: 'canal_venta', intermediario: 'intermediario',
    banco: 'banco', notaria: 'notaria', repertorio: 'repertorio',
    fechaReserva: 'fecha_reserva', fechaPromesa: 'fecha_promesa',
    fechaSolicitudCredito: 'fecha_solicitud_credito', fechaAprobacionCredito: 'fecha_aprobacion_credito',
    fechaEscritura: 'fecha_escritura', fechaTerminoPago: 'fecha_termino_pago',
    fechaAlzamiento: 'fecha_alzamiento', fechaEntrega: 'fecha_entrega', fechaPago: 'fecha_pago',
    facturaNumero: 'factura_numero', facturaFecha: 'factura_fecha',
    recepcionMunicipalNumero: 'recepcion_municipal_numero', recepcionMunicipalFecha: 'recepcion_municipal_fecha',
    cbrFojas: 'cbr_fojas', cbrNumero: 'cbr_numero', cbrAno: 'cbr_ano',
    formaFinanciamiento: 'forma_financiamiento', plazoCreditoAnios: 'plazo_credito_anios',
    fechaIngresoCBR: 'fecha_ingreso_cbr', fechaInscripcionCBR: 'fecha_inscripcion_cbr',
    observaciones: 'observaciones', descuentoPct: 'descuento_pct',
    descuentoCliente: 'descuento_cliente',
    // descuentoSolicitudId / descuentoPendiente NO están: los fija la solicitud de descuento
    // y los limpia su resolución (backend). El PATCH los lee solo para detectar una foto vieja.
    clienteId: 'cliente_id',
    asignadoPor: 'asignado_por', fechaAsignacion: 'fecha_asignacion',
    ejecutivoId: 'ejecutivo_id',
    // Gastos editables en el bloque Hitos de UnitDetail. Las columnas y el mapeo del GET
    // existían desde el INSERT original, pero faltaban acá: el PATCH los descartaba en
    // silencio y al reabrir la ficha volvían al valor viejo.
    gastosOperacionales: 'gastos_operacionales',
    gastosNotariales: 'gastos_notariales',
    gastosConservador: 'gastos_conservador',
    // Forma de pago del cuadro financiero (Distribución del Pago). null = "nunca se
    // declaró": ahí UnitDetail cae al plan de la cotización y después al default.
    promesaPct: 'promesa_pct', cuotasPct: 'cuotas_pct',
    escrituraPct: 'escritura_pct', creditoPct: 'credito_pct',
    promesaOn: 'promesa_on', cuotasOn: 'cuotas_on', escrituraOn: 'escritura_on',
};

app.patch('/api/units/:id', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeTabla('units')), async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();
  const existing = await db.prepare('SELECT * FROM units WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!existing) { res.status(404).json({ error: 'Unidad no encontrada' }); return; }
  await auditProjectAccess(req, existing.project_id as string | undefined, 'PATCH /api/units/:id');
  const clienteNombreUnit = existing.cliente_id
    ? (await db.prepare('SELECT nombre FROM clients WHERE id = ?').get(existing.cliente_id as string) as { nombre: string } | undefined)?.nombre || null
    : null;

  if (userRole === 'Ventas') {
    if (body.estado === 'Escriturado') {
      res.status(403).json({ error: 'Ventas no puede marcar una unidad como Escriturada' });
      return;
    }
    if ('precioLista' in body && body.precioLista !== existing.precio_lista) {
      res.status(403).json({ error: 'Ventas no puede modificar el precio de lista' });
      return;
    }
  }

  // ── Hitos: orden de las fechas CBR ──────────────────────────────────────────
  // Respaldo server-side de la validación inline de UnitDetail (validarOrdenCBR en
  // src/utils/hitosCredito.ts — se reimplementa acá porque server.ts no importa de src/;
  // si cambia una regla hay que tocar los dos lados). Se valida el estado RESULTANTE
  // (body sobre existing), no solo lo que viene en el body: un PATCH que manda una sola
  // fecha igual puede violar el orden contra la que ya está guardada.
  // Ambas fechas son opcionales: una vacía no valida nada contra ella.
  {
    const resultante = (jsKey: string, col: string) =>
      ((jsKey in body ? body[jsKey] : existing[col]) as string | null) || '';
    const escritura = resultante('fechaEscritura', 'fecha_escritura');
    const ingreso = resultante('fechaIngresoCBR', 'fecha_ingreso_cbr');
    const inscripcion = resultante('fechaInscripcionCBR', 'fecha_inscripcion_cbr');
    // Comparación lexicográfica de 'YYYY-MM-DD' (válida para ISO). "No anterior" admite igual.
    if (ingreso && escritura && ingreso < escritura) {
      res.status(400).json({ error: 'La fecha de ingreso al CBR no puede ser anterior a la Escritura.' });
      return;
    }
    if (inscripcion && ingreso && inscripcion < ingreso) {
      res.status(400).json({ error: 'La fecha de inscripción CBR no puede ser anterior al ingreso al CBR.' });
      return;
    }
  }

  // ── Hitos: Contado no admite datos de crédito ───────────────────────────────
  // El frontend ya los limpia al guardar; esto cubre las llamadas directas a la API.
  // Se normaliza en vez de rechazar: el dato de crédito no aplica, no es un error del
  // usuario. creditoHipotecario va a 0 y no a null porque su columna es NOT NULL.
  if ((('formaFinanciamiento' in body ? body.formaFinanciamiento : existing.forma_financiamiento)) === 'Contado') {
    for (const jsKey of ['banco', 'fechaSolicitudCredito', 'fechaAprobacionCredito', 'plazoCreditoAnios', 'tasaFinanciamiento']) {
      body[jsKey] = null;
    }
    body.creditoHipotecario = 0;
  }

  // Restrict resciliación (Promesado → Disponible) to Admin/Supervisor
  if ('estado' in body && body.estado === 'Disponible' && existing.estado === 'Promesado') {
    if (!['Admin', 'Supervisor'].includes(userRole)) {
      res.status(403).json({ error: 'Solo Admin o Supervisor pueden resciliar una unidad Promesada' });
      return;
    }
  }

  // Reserva PENDIENTE de aprobación: solo Admin puede avanzarla a Promesado/Escriturado
  // (y al hacerlo la aprueba), y el cliente no se cambia por esta vía: la reasignación la
  // pide JefeSala por /assign y la aprueba Supervisor/Admin.
  // Ventas/JefeSala no saltan de Disponible a Promesado/Escriturado: tienen que reservar
  // primero, que es lo que genera la solicitud de aprobación. Admin/Supervisor sí pueden.
  if (['Disponible', 'Libre Asignación'].includes(existing.estado as string)
    && 'estado' in body && (body.estado === 'Promesado' || body.estado === 'Escriturado')
    && (userRole === 'Ventas' || userRole === 'JefeSala')) {
    res.status(409).json({ error: 'Una unidad disponible primero debe reservarse (y aprobarse la reserva) antes de pasar a Promesado o Escriturado.', code: 'RESERVA_REQUERIDA' });
    return;
  }

  let reservaAprobadaPorAvance: { id: string; solicitado_por: string } | undefined;
  if ((existing.estado as string) === 'Reservado') {
    const reservaPend = await solicitudReservaPendiente(db, req.params.id);
    if (reservaPend) {
      const avanza = 'estado' in body && (body.estado === 'Promesado' || body.estado === 'Escriturado');
      if (avanza && userRole !== 'Admin') {
        res.status(409).json({ error: 'La reserva de esta unidad está pendiente de aprobación: solo un Administrador puede avanzarla a Promesado o Escriturado.', code: 'RESERVA_PENDIENTE' });
        return;
      }
      if ('clienteId' in body && body.clienteId != null && body.clienteId !== existing.cliente_id) {
        res.status(409).json({ error: 'La reserva de esta unidad está pendiente de aprobación: el cambio de cliente debe solicitarlo Jefe de Sala ("Reasignar Cliente").', code: 'RESERVA_PENDIENTE' });
        return;
      }
      if (avanza) reservaAprobadaPorAvance = reservaPend;
    }
  }

  // Respaldo server-side: modificar una cuota existente del cronograma en una unidad
  // Escriturada requiere aprobación (igual que agregar/eliminar). El frontend ya revierte
  // los ítems modificados a su original antes de enviar, así que un guardado legítimo llega
  // acá con el mismo contenido — solo se rechaza si de verdad difiere.
  if ('planPagos' in body && (existing.estado as string) === 'Escriturado' && !['Admin', 'Supervisor'].includes(userRole)) {
    const existingPlan = (() => { try { return JSON.parse((existing.plan_pagos as string) || '[]'); } catch { return []; } })() as Array<Record<string, unknown>>;
    const sent = body.planPagos as Array<Record<string, unknown>>;
    const byUid = (arr: typeof sent) => new Map(arr.map(p => [p.uid, p]));
    const a = byUid(existingPlan), b = byUid(sent);
    const sameKeys = a.size === b.size && [...a.keys()].every(k => b.has(k));
    const sameContent = sameKeys && [...a.entries()].every(([k, v]) => JSON.stringify(v) === JSON.stringify(b.get(k)));
    if (!sameContent) {
      res.status(403).json({ error: 'El cronograma de una unidad Escriturada requiere aprobación (usa "Solicitar cambio")' });
      return;
    }
  }

  // ── Vínculos bodega/estacionamiento ────────────────────────────────────────
  // Mismas reglas que la corrección de carga (correccionCarga.ts): tipo correcto, unidad
  // existente y libre, y bloqueo en deptos Promesados/Escriturados. Solo se evalúa si los
  // vínculos realmente cambian: un guardado que los reenvía iguales no se rechaza.
  let liberarIds: string[] = [];
  if ('bodegas' in body || 'estacionamientos' in body) {
    const antes = unidadDesdeFila(existing);
    const nuevos = {
      bodegas: 'bodegas' in body ? (body.bodegas as unknown[] ?? []).map(String) : antes.bodegas,
      estacionamientos: 'estacionamientos' in body ? (body.estacionamientos as unknown[] ?? []).map(String) : antes.estacionamientos,
    };
    if (vinculosCambiaron(antes, nuevos)) {
      const proyecto = await unidadesParaCarga(existing.project_id as string);
      const errores = validarCambioVinculos(antes, nuevos, proyecto);
      if (errores.length > 0) { res.status(409).json({ error: errores.join(' ') }); return; }
      liberarIds = unidadesALiberar(antes, nuevos, proyecto);
    }
  }

  const updates: string[] = [];
  // boolean además de string|number|null: las columnas *_on de la forma de pago son
  // BOOLEAN en Postgres y node-postgres necesita recibir el booleano, no 1/0.
  const params: Array<string | number | boolean | null> = [];

  const fieldMap = UNIT_PATCH_FIELD_MAP;

  // REGLA: la limpieza de fechas SOLO ocurre en transiciones de estado (o al quitar el
  // cliente), NUNCA en un guardado normal — así un guardado que no cambia el estado
  // preserva todas las fechas de hito que el usuario editó. (Ver REGLA al pie del archivo.)
  const estadoFinal = (body.estado ?? existing.estado) as string;
  const transicionADisponible = 'estado' in body && body.estado === 'Disponible' && (existing.estado as string) !== 'Disponible';
  const clienteRemovido = 'clienteId' in body && body.clienteId == null && existing.cliente_id != null;
  if (transicionADisponible) {
    // Transición → Disponible: limpiar TODAS las fechas de hito
    const hitoJsKeys = ['fechaReserva', 'fechaPromesa', 'fechaEscritura', 'fechaSolicitudCredito',
      'fechaAprobacionCredito', 'fechaTerminoPago', 'fechaAlzamiento', 'fechaEntrega', 'fechaPago'];
    for (const k of hitoJsKeys) delete body[k];
    const hitoSqlCols = ['fecha_reserva', 'fecha_promesa', 'fecha_escritura', 'fecha_solicitud_credito',
      'fecha_aprobacion_credito', 'fecha_termino_pago', 'fecha_alzamiento', 'fecha_entrega', 'fecha_pago'];
    for (const col of hitoSqlCols) updates.push(`${col} = NULL`);
    // Los datos de la reserva también mueren con la transición. UnitDetail ya los pone en
    // undefined al pasar a Disponible, pero undefined se omite en JSON.stringify y no hay
    // columna en el fieldMap, así que sin esto quedaban pegados: una reserva_expira vieja
    // hace que el bloque de más abajo (`!existing.reserva_expira`) NO calcule una fecha de
    // vencimiento nueva cuando la unidad se vuelve a reservar. Es el mismo barrido que
    // hace liberarUnidad() cuando la reserva vence sola.
    updates.push('reserva_vendedor_id = NULL', 'reserva_expira = NULL');
  } else if (clienteRemovido) {
    // Se quitó el cliente: limpiar fechas asociadas a la ocupación
    delete body.fechaReserva;
    delete body.fechaPromesa;
    delete body.fechaEscritura;
    updates.push('fecha_reserva = NULL', 'fecha_promesa = NULL', 'fecha_escritura = NULL');
  }
  // Nueva regla: estado no puede pasar de Disponible a Reservado/Promesado sin cliente
  if ('estado' in body && (body.estado === 'Reservado' || body.estado === 'Promesado')) {
    if ((existing.estado as string) === 'Disponible') {
      const clienteFinalCheck = (body.clienteId ?? existing.cliente_id) as string | null;
      if (!clienteFinalCheck) {
        res.status(400).json({ error: 'Se requiere cliente para cambiar el estado de una unidad disponible' });
        return;
      }
    }
  }
  // FIX 2: descuento_cliente debe ser NULL al pasar a Disponible o cuando CAMBIA el
  // cliente (asignar nuevo o quitar). También se cero el descuento_pct/pendiente.
  const prevClienteId = existing.cliente_id as string | null;
  const clienteIdChanged = 'clienteId' in body && body.clienteId !== prevClienteId;

  // ── Descuento de cliente: lo decide el backend ─────────────────────────────
  // Reglas (por unidad: depto, bodega y estacionamiento se evalúan cada uno):
  //  - Bajar el descuento: siempre directo.
  //  - Subirlo: Admin directo y sin tope; Supervisor directo hasta el máximo del proyecto;
  //    JefeSala directo hasta su máximo y, por sobre eso, solicitud al Supervisor (ya visada
  //    por él mismo); Ventas siempre por solicitud. Nadie salvo Admin pasa del máximo.
  //    Si ya hay una aprobación que lo cubre (p. ej. la de la cotización), va directo.
  //  - Con una solicitud pendiente, solo Admin cambia el descuento (y la solicitud se cancela).
  // Cuando el descuento queda como solicitud, la unidad conserva el vigente y el precio de
  // venta lo recalcula el backend: el que mandó la pantalla ya traía el descuento pedido.
  // descuento_pendiente / descuento_solicitud_id son del backend: nunca se toman del body.
  const solicitudVista = 'descuentoSolicitudId' in body ? ((body.descuentoSolicitudId as string | null | undefined) ?? null) : undefined;
  const pendienteVisto = 'descuentoPendiente' in body ? !!body.descuentoPendiente : undefined;
  delete body.descuentoPendiente;
  delete body.descuentoSolicitudId;
  const pendienteActual = Number(existing.descuento_pendiente) === 1;
  const solicitudActual = (existing.descuento_solicitud_id as string | null) ?? null;
  const reinicioDescuento = estadoFinal === 'Disponible' || clienteIdChanged;
  let recalcularPrecio = false;
  let cancelarDescuentoPendiente = reinicioDescuento && pendienteActual;
  let descuentoSolicitado: { id: string; dcto: number; sobreLista: number; estado: 'Pendiente' | 'AprobadoJefe' } | null = null;
  const descartarDescuentoDelBody = () => {
    delete body.descuentoCliente; delete body.descuentoPct; delete body.precioVenta;
    recalcularPrecio = true;
  };
  if ('descuentoCliente' in body) {
    // La pantalla editó la unidad con una foto del descuento anterior a la última solicitud
    // (se creó o se resolvió mientras tanto): su descuento y su precio ya no valen.
    const desactualizado = (solicitudVista !== undefined && solicitudVista !== solicitudActual)
      || (pendienteVisto !== undefined && pendienteVisto !== pendienteActual);
    if (desactualizado && !reinicioDescuento) {
      descartarDescuentoDelBody();
    } else {
      const actual = reinicioDescuento ? descuentoPMDeFila(existing) : descuentoVigenteDeFila(existing);
      const raw = body.descuentoCliente;
      const nuevo = raw != null && Number(raw) > 0 ? Number(raw) : descuentoPMDeFila(existing);
      const cambia = Math.abs(nuevo - actual) > 0.0001;
      if (cambia && pendienteActual && !reinicioDescuento) {
        if (userRole !== 'Admin') {
          res.status(409).json({ error: 'Esta unidad tiene un descuento pendiente de aprobación: no se puede cambiar hasta que se resuelva.', code: 'DESCUENTO_PENDIENTE' });
          return;
        }
        cancelarDescuentoPendiente = true; // Admin decide otro descuento: la solicitud queda sin efecto
      }
      if (cambia && nuevo > actual && userRole !== 'Admin') {
        const cfgDesc = await getProjectDiscountConfig(existing.project_id as string);
        const sobreLista = descuentoSobreListaVigente(existing, nuevo);
        if (sobreLista > cfgDesc.supervisorMaxPct + 1e-9) {
          res.status(403).json({ error: `El descuento de ${existing.type as string} ${existing.numero as string} (${sobreLista}% sobre la lista) supera el máximo del proyecto (${cfgDesc.supervisorMaxPct}%).`, code: 'DESCUENTO_SOBRE_MAXIMO' });
          return;
        }
        const limiteDirecto = userRole === 'Supervisor' ? cfgDesc.supervisorMaxPct : userRole === 'JefeSala' ? cfgDesc.jefeMaxPct : 0;
        if (sobreLista > limiteDirecto + 1e-9 && !(await descuentoYaAprobado(db, existing, sobreLista))) {
          descuentoSolicitado = { id: crypto.randomUUID(), dcto: nuevo, sobreLista, estado: userRole === 'JefeSala' ? 'AprobadoJefe' : 'Pendiente' };
          descartarDescuentoDelBody();
          updates.push('descuento_pendiente = 1', 'descuento_solicitud_id = ?');
          params.push(descuentoSolicitado.id);
        }
      }
    }
  }
  if (cancelarDescuentoPendiente && !descuentoSolicitado && !reinicioDescuento) updates.push('descuento_pendiente = 0');
  // Bodega/estacionamiento: su descuento y su bono forman parte del total del depto que la
  // vincula, que la pantalla ya guardó ANTES (con estos valores aún sin confirmar).
  if ((existing.type as string) !== 'Departamento' && ('descuentoCliente' in body || 'aplicaBonoPie' in body)) recalcularPrecio = true;

  if (estadoFinal === 'Disponible' || clienteIdChanged) {
    if (!('descuentoCliente' in body)) {
      updates.push('descuento_cliente = ?');
      params.push(null);
    }
    if (!('descuentoPct' in body)) { updates.push('descuento_pct = 0'); }
    // Salvo que en este mismo guardado se haya pedido un descuento nuevo (que la marca pendiente).
    if (!descuentoSolicitado) { updates.push('descuento_pendiente = 0'); }
  }

  // ISSUE 2: Auto-set/clear fecha hitos on estado transition
  if ('estado' in body && body.estado !== existing.estado) {
    const newEstado = body.estado as string;
    if (newEstado === 'Promesado') {
      if (!body.fechaPromesa && !(existing.fecha_promesa as string | null)) {
        updates.push('fecha_promesa = ?'); params.push(now);
        delete body.fechaPromesa; // evitar doble asignación a fecha_promesa en el fieldMap
      }
      for (const [jsKey, col] of [['fechaEscritura','fecha_escritura'],['fechaSolicitudCredito','fecha_solicitud_credito'],['fechaAprobacionCredito','fecha_aprobacion_credito'],['fechaTerminoPago','fecha_termino_pago'],['fechaAlzamiento','fecha_alzamiento'],['fechaEntrega','fecha_entrega'],['fechaPago','fecha_pago']] as [string,string][]) {
        delete body[jsKey]; updates.push(`${col} = NULL`);
      }
    } else if (newEstado === 'Escriturado') {
      if (!body.fechaEscritura && !(existing.fecha_escritura as string | null)) {
        updates.push('fecha_escritura = ?'); params.push(now);
        delete body.fechaEscritura; // evitar doble asignación a fecha_escritura en el fieldMap
      }
    } else if (newEstado === 'Reservado') {
      // FIX 1: al pasar a Reservado, garantizar fecha_reserva (avance Disponible→Reservado
      // o reactivación), sin depender del frontend.
      if (!body.fechaReserva && !(existing.fecha_reserva as string | null)) {
        updates.push('fecha_reserva = ?'); params.push(now);
        delete body.fechaReserva; // evitar doble asignación a fecha_reserva en el fieldMap
      }
      // Limpiar fechas aguas abajo (aplica tanto en avance como en retroceso desde Promesado/Escriturado)
      for (const [jsKey, col] of [['fechaPromesa','fecha_promesa'],['fechaEscritura','fecha_escritura'],['fechaSolicitudCredito','fecha_solicitud_credito'],['fechaAprobacionCredito','fecha_aprobacion_credito'],['fechaTerminoPago','fecha_termino_pago'],['fechaAlzamiento','fecha_alzamiento'],['fechaEntrega','fecha_entrega'],['fechaPago','fecha_pago']] as [string,string][]) {
        delete body[jsKey]; updates.push(`${col} = NULL`);
      }
    }
  }

  for (const [jsKey, sqlCol] of Object.entries(fieldMap)) {
    // `?? null` y no `|| null`: false es un valor válido de las columnas *_on
    // (componente apagada) y no debe degradarse a null ("nunca se declaró").
    if (jsKey in body) { updates.push(`${sqlCol} = ?`); params.push((body[jsKey] as string | number | boolean | null | undefined) ?? null); }
  }
  if ('aplicaBonoPie' in body) { updates.push('aplica_bono_pie = ?'); params.push(body.aplicaBonoPie ? 1 : 0); }
  if ('bodegas' in body) { updates.push('bodegas = ?'); params.push(JSON.stringify(body.bodegas)); }
  if ('estacionamientos' in body) { updates.push('estacionamientos = ?'); params.push(JSON.stringify(body.estacionamientos)); }
  if ('planPagos' in body) { updates.push('plan_pagos = ?'); params.push(JSON.stringify(body.planPagos)); }
  if ('documents' in body) { updates.push('documents = ?'); params.push(JSON.stringify(body.documents)); }

  // When estado → Reservado, ensure reserva_expira is set in the same transaction
  if ('estado' in body && body.estado === 'Reservado' && !existing.reserva_expira) {
    const cfgForReserva = await getProjectDiscountConfig(existing.project_id as string);
    const expira = new Date(new Date(now).getTime() + cfgForReserva.duracionReservaDias * 24 * 60 * 60 * 1000).toISOString();
    updates.push('reserva_expira = ?');
    params.push(expira);
  }

  if (updates.length === 0) { res.json({ ok: true }); return; }
  updates.push('updated_at = ?'); params.push(now); params.push(req.params.id);
  // Bloque D: transición Disponible → Reservado por Ventas/JefeSala crea una solicitud de
  // aprobación EN LA MISMA TRANSACCIÓN que el UPDATE de la unidad. Si el INSERT falla, se
  // revierte el UPDATE — la unidad nunca queda Reservada sin solicitud (lo que la dejaría
  // bloqueada sin notificación ni liberación automática). Admin/Supervisor son la autoridad
  // aprobadora: su transición aplica directo, sin solicitud.
  const needsReservaApproval = requiereAprobacionReserva(existing.estado as string, body.estado as string, userRole);
  let reservaApprovalId: string | null = null;
  if (needsReservaApproval) {
    await ensureApprovalsTable(); // DDL idempotente, fuera de la transacción
    reservaApprovalId = crypto.randomUUID();
  }

  await withTx(async (tx) => {
    // Antes del UPDATE: la cancelación ubica la solicitud por la unidad aún marcada pendiente.
    if (cancelarDescuentoPendiente) await cancelarDescuentoPendienteDeUnidad(tx, req.params.id);
    if (descuentoSolicitado) {
      const precioLista = numONull(existing.precio_lista) ?? 0;
      const precioSolicitado = precioConDescuentoDeFila(existing, descuentoSolicitado.dcto);
      const visadoPorJefe = descuentoSolicitado.estado === 'AprobadoJefe';
      await tx.prepare(`
        INSERT INTO discount_requests
          (id, project_id, unit_id, unit_numero, vendedor_id, vendedor_nombre, cotizacion_id,
           precio_original, precio_solicitado, descuento_pct, descuento_monto, estado,
           aprobado_jefe_id, aprobado_jefe_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(descuentoSolicitado.id, existing.project_id as string, req.params.id, existing.numero as string, userId, userName,
        precioLista, precioSolicitado, descuentoSolicitado.sobreLista, r2(precioLista - precioSolicitado), descuentoSolicitado.estado,
        visadoPorJefe ? userId : null, visadoPorJefe ? now : null, now, now);
    }
    await tx.prepare(`UPDATE units SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    if (recalcularPrecio) await recalcularPrecioVentaAfectado(tx, req.params.id);
    await liberarUnidades(tx, liberarIds, now);
    // Los totales salen del plan guardado, no de lo que mande el cliente (planPagos.ts).
    if ('planPagos' in body) {
      const s = saldosDePlan(body.planPagos);
      await tx.prepare('UPDATE units SET total_pagado = ?, saldo_por_pagar = ? WHERE id = ?').run(s.totalPagado, s.saldoPorPagar, req.params.id);
    }
    if (needsReservaApproval && reservaApprovalId) {
      const clienteDeLaReserva = ((body.clienteId ?? existing.cliente_id) as string | null) ?? null;
      await insertarSolicitudReserva(tx, { id: reservaApprovalId, userId, userName, unitId: req.params.id, projectId: existing.project_id as string | null, tipo: existing.type as string, numero: existing.numero as string, clienteId: clienteDeLaReserva });
    }
    // Admin avanzó una reserva pendiente: eso la aprueba (atómico con el avance).
    if (reservaAprobadaPorAvance) {
      await tx.prepare(`UPDATE approval_requests SET estado='aprobado', resuelto_por=?, resuelto_at=? WHERE id=? AND estado='pendiente'`).run(userId, now, reservaAprobadaPorAvance.id);
      await cancelarReasignacionesPendientes(tx, req.params.id);
    }
  });

  if (needsReservaApproval && reservaApprovalId) {
    notificarReservaPendiente({ approvalId: reservaApprovalId, userName, tipo: existing.type as string, numero: existing.numero as string, clienteNombre: clienteNombreUnit });
  }
  if (reservaAprobadaPorAvance) {
    createNotification({
      paraUserId: reservaAprobadaPorAvance.solicitado_por, titulo: 'Solicitud aprobada',
      mensaje: `La reserva de ${existing.type as string} ${existing.numero as string} fue aprobada al avanzarla a ${body.estado as string} (por ${userName})`,
      tipo: 'success', linkView: 'inventory', relatedId: req.params.id,
    });
  }

  // Notify JefeSala when estado changes (Paso 11)
  if ('estado' in body && body.estado !== existing.estado) {
    createNotification({
      paraRol: 'JefeSala',
      titulo: 'Cambio de estado en unidad',
      mensaje: `${existing.type as string} ${existing.numero as string} cambió a ${body.estado as string}${clienteNombreUnit ? ` — Cliente: ${clienteNombreUnit}` : ''} (por ${userName})`,
      tipo: 'info',
      linkView: 'inventory',
    });
  }

  // Handle resciliación: Promesado → Disponible (close historial, unlink client)
  if ('estado' in body && body.estado === 'Disponible' && existing.estado === 'Promesado') {
    type HistEntry = { fechaFin?: string; [k: string]: unknown };
    const hist = (() => { try { return JSON.parse((existing.historial_ocupacion as string) || '[]') as HistEntry[]; } catch { return [] as HistEntry[]; } })();
    const updHist = hist.map((h, idx) => idx === hist.length - 1 && !h.fechaFin ? { ...h, fechaFin: now, motivo: 'Resciliación' } : h);
    await db.prepare(`UPDATE units SET historial_ocupacion = ?, cliente_id = NULL, asignado_por = NULL, fecha_asignacion = NULL, descuento_cliente = NULL, reserva_vendedor_id = NULL, reserva_expira = NULL, fecha_promesa = NULL, fecha_escritura = NULL, fecha_solicitud_credito = NULL, fecha_aprobacion_credito = NULL, fecha_termino_pago = NULL, fecha_alzamiento = NULL, fecha_entrega = NULL, fecha_pago = NULL, plan_pagos = '[]', total_pagado = 0, saldo_por_pagar = 0, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(updHist), now, req.params.id);
    createAuditLog(userId, userName, userRole, 'Resciliación', 'Unit', req.params.id, `Unidad ${existing.type as string} ${existing.numero as string} resciliada por ${userName}${clienteNombreUnit ? ` — cliente: ${clienteNombreUnit}` : ''}`);
    createNotification({ paraRol: 'JefeSala', titulo: 'Resciliación registrada', mensaje: `${existing.type as string} ${existing.numero as string} fue resciliada por ${userName}${clienteNombreUnit ? ` — Cliente: ${clienteNombreUnit}` : ''}`, tipo: 'warning', linkView: 'inventory', relatedId: req.params.id });
  }

  // Handle liberación: Reservado → Disponible (close historial, unlink client)
  if ('estado' in body && body.estado === 'Disponible' && existing.estado === 'Reservado') {
    type HistEntry = { fechaFin?: string; [k: string]: unknown };
    const hist = (() => { try { return JSON.parse((existing.historial_ocupacion as string) || '[]') as HistEntry[]; } catch { return [] as HistEntry[]; } })();
    const updHist = hist.map((h, idx) => idx === hist.length - 1 && !h.fechaFin ? { ...h, fechaFin: now, motivo: 'Liberación' } : h);
    await db.prepare(`UPDATE units SET historial_ocupacion = ?, cliente_id = NULL, asignado_por = NULL, fecha_asignacion = NULL, descuento_cliente = NULL, reserva_vendedor_id = NULL, reserva_expira = NULL, fecha_promesa = NULL, fecha_escritura = NULL, fecha_solicitud_credito = NULL, fecha_aprobacion_credito = NULL, fecha_termino_pago = NULL, fecha_alzamiento = NULL, fecha_entrega = NULL, fecha_pago = NULL, plan_pagos = '[]', total_pagado = 0, saldo_por_pagar = 0, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(updHist), now, req.params.id);
    createAuditLog(userId, userName, userRole, 'Liberación', 'Unit', req.params.id, `Unidad ${existing.type as string} ${existing.numero as string} liberada por ${userName}${clienteNombreUnit ? ` — cliente: ${clienteNombreUnit}` : ''}`);
    createNotification({ paraRol: 'JefeSala', titulo: 'Liberación de reserva', mensaje: `${existing.type as string} ${existing.numero as string} fue liberada por ${userName}${clienteNombreUnit ? ` — Cliente: ${clienteNombreUnit}` : ''}`, tipo: 'warning', linkView: 'inventory', relatedId: req.params.id });
    await cancelarSolicitudReservaPendiente(req.params.id); // no dejar la solicitud huérfana
  }

  // Notify JefeSala when a planPagos item is marked Pagado (Paso 11)
  if ('planPagos' in body && Array.isArray(body.planPagos)) {
    type PlanItem = { id: string; status: string };
    const prevPlan = (() => { try { return JSON.parse((existing.plan_pagos as string) || '[]') as PlanItem[]; } catch { return [] as PlanItem[]; } })();
    const newPlan = body.planPagos as PlanItem[];
    const newlyPaid = newPlan.filter(item => item.status === 'Pagado' && prevPlan.find(p => p.id === item.id)?.status !== 'Pagado');
    if (newlyPaid.length > 0) {
      createNotification({ paraRol: 'JefeSala', titulo: 'Pago registrado', mensaje: `Se registró ${newlyPaid.length} pago(s) en ${existing.type as string} ${existing.numero as string}`, tipo: 'success', linkView: 'inventory', relatedId: req.params.id });
    }
  }

  if (descuentoSolicitado) {
    const unidadTxt = `${existing.type as string} ${existing.numero as string}`;
    createNotification(descuentoSolicitado.estado === 'AprobadoJefe'
      ? { paraRol: 'Supervisor', titulo: 'Solicitud visada por Jefe — requiere aprobación', mensaje: `${userName} solicita ${descuentoSolicitado.sobreLista.toFixed(1)}% de descuento en ${unidadTxt}. Pendiente tu aprobación.`, tipo: 'warning', linkView: 'approvals', relatedId: descuentoSolicitado.id }
      : { paraRol: 'JefeSala', titulo: 'Nueva solicitud de descuento', mensaje: `${userName} solicita ${descuentoSolicitado.sobreLista.toFixed(1)}% descuento en unidad ${existing.numero as string}`, tipo: 'warning', linkView: 'approvals', relatedId: descuentoSolicitado.id });
    createAuditLog(userId, userName, userRole, 'Solicitud descuento', 'Discount', descuentoSolicitado.id, `${unidadTxt}: ${descuentoSolicitado.sobreLista}% sobre la lista solicitado por ${userName}`);
  }

  // Si el backend decidió el descuento (quedó como solicitud, o la pantalla traía una foto
  // vieja), devuelve los valores que quedaron guardados para que la pantalla se alinee.
  if (descuentoSolicitado || recalcularPrecio || cancelarDescuentoPendiente) {
    const f = await db.prepare('SELECT descuento_cliente, descuento_pct, descuento_pendiente, descuento_solicitud_id, precio_venta FROM units WHERE id = ?')
      .get(req.params.id) as { descuento_cliente: unknown; descuento_pct: unknown; descuento_pendiente: unknown; descuento_solicitud_id: string | null; precio_venta: unknown };
    res.json({
      ok: true,
      descuentoSolicitado: descuentoSolicitado
        ? { id: descuentoSolicitado.id, descuentoPct: descuentoSolicitado.dcto, sobreLista: descuentoSolicitado.sobreLista, estado: descuentoSolicitado.estado }
        : undefined,
      unidad: {
        descuentoCliente: numONull(f.descuento_cliente) ?? undefined,
        descuentoPct: numONull(f.descuento_pct) ?? 0,
        descuentoPendiente: Number(f.descuento_pendiente) === 1,
        descuentoSolicitudId: f.descuento_solicitud_id,
        descuentoSolicitadoPct: descuentoSolicitado ? descuentoSolicitado.dcto : undefined,
        precioVenta: numONull(f.precio_venta) ?? 0,
      },
    });
    return;
  }
  res.json({ ok: true });
});

app.patch('/api/units/:id/assign', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeTabla('units')), async (req, res) => {
  const body = req.body as { clienteId: string; asignadoPor?: string; fechaAsignacion?: string; fechaReserva?: string };
  const { id } = req.params;
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();
  await ensureApprovalsTable(); // Bloque D: garantizar tabla antes de la transacción
  // Antes de la transacción y fuera del try: el catch de abajo convertiría el 403 en 500.
  await auditProjectAccess(req, await desdeTabla('units')(req), 'PATCH /api/units/:id/assign');

  type ResultadoAsignacion =
    | { tipo: 'asignada'; numero: string; type: string; clienteNombre: string; clienteRut: string; reservaApprovalId: string | null }
    | { tipo: 'reasignacion_solicitada'; numero: string; type: string; clienteNombre: string; approvalId: string };

  try {
    const r: ResultadoAsignacion = await withTx(async (tx) => {
      const unit = await tx.prepare(
        'SELECT id, estado, cliente_id, project_id, numero, type, historial_ocupacion FROM units WHERE id = ? FOR UPDATE'
      ).get(id) as { id: string; estado: string; cliente_id: string | null; project_id: string; numero: string; type: string; historial_ocupacion: string } | undefined;

      if (!unit) throw new Error('UNIT_NOT_FOUND');

      const isAvailable = ['Disponible', 'Libre Asignación'].includes(unit.estado);
      const isSameClient = unit.cliente_id === body.clienteId;
      const canReassign = ['Admin', 'JefeSala', 'Supervisor'].includes(userRole);

      if (!isAvailable && !isSameClient && !(canReassign && unit.estado === 'Reservado')) {
        throw new Error(`UNIT_NOT_AVAILABLE:${unit.estado}`);
      }

      // Reasignación de una reserva PENDIENTE de aprobación: solo la puede pedir JefeSala,
      // y queda como solicitud hasta que Supervisor/Admin la apruebe. La unidad no cambia.
      if (unit.estado === 'Reservado' && !isSameClient) {
        const reservaPend = await solicitudReservaPendiente(tx, id);
        if (reservaPend) {
          if (userRole !== 'JefeSala') throw new Error('RESERVA_PENDIENTE');
          const yaPedida = await tx.prepare(`SELECT 1 FROM approval_requests WHERE unit_id = ? AND tipo = 'reasignacion' AND estado = 'pendiente' LIMIT 1`).get(id);
          if (yaPedida) throw new Error('REASIGNACION_PENDIENTE');
          const nombres = await tx.prepare('SELECT id, nombre FROM clients WHERE id IN (?, ?)').all(unit.cliente_id, body.clienteId) as Array<{ id: string; nombre: string }>;
          const nombreDe = (cid: string | null) => nombres.find(n => n.id === cid)?.nombre || '';
          const approvalId = crypto.randomUUID();
          await tx.prepare(`INSERT INTO approval_requests (id, tipo, estado, solicitado_por, solicitado_nombre, unit_id, project_id, descripcion, datos)
            VALUES (?, 'reasignacion', 'pendiente', ?, ?, ?, ?, ?, ?)`).run(
            approvalId, userId, userName, id, unit.project_id,
            `Reasignación de ${unit.type} ${unit.numero}: ${nombreDe(unit.cliente_id) || 'cliente actual'} → ${nombreDe(body.clienteId) || 'cliente nuevo'}`,
            JSON.stringify({ clienteIdAnterior: unit.cliente_id, clienteIdNuevo: body.clienteId, reservaApprovalId: reservaPend.id }),
          );
          return { tipo: 'reasignacion_solicitada', numero: unit.numero, type: unit.type, clienteNombre: nombreDe(body.clienteId), approvalId };
        }
      }

      const { clienteNombre, clienteRut } = await asignarClienteEnTx(tx, unit, {
        clienteId: body.clienteId, vendedorId: userId, vendedorNombre: userName,
        asignadoPor: body.asignadoPor ?? userId, fechaAsignacion: body.fechaAsignacion ?? now, fechaReserva: body.fechaReserva ?? now, now,
      });

      // Bloque D: si Ventas/JefeSala reserva por este camino, crea la solicitud de aprobación
      // en la MISMA transacción (misma decisión que PATCH /api/units/:id — sin bypass).
      let reservaApprovalId: string | null = null;
      if (requiereAprobacionReserva(unit.estado, 'Reservado', userRole)) {
        reservaApprovalId = crypto.randomUUID();
        await insertarSolicitudReserva(tx, { id: reservaApprovalId, userId, userName, unitId: id, projectId: unit.project_id, tipo: unit.type, numero: unit.numero, clienteId: body.clienteId });
      }

      return { tipo: 'asignada', numero: unit.numero, type: unit.type, clienteNombre, clienteRut, reservaApprovalId };
    });

    if (r.tipo === 'reasignacion_solicitada') {
      createAuditLog(userId, userName, userRole, 'Solicitud de reasignación', 'Unit', id, `${r.type} ${r.numero}: reasignación a ${r.clienteNombre} solicitada por ${userName}`);
      for (const rol of ['Supervisor', 'Admin']) {
        createNotification({
          paraRol: rol, titulo: 'Solicitud de reasignación pendiente',
          mensaje: `${userName} pide reasignar ${r.type} ${r.numero} a ${r.clienteNombre} — requiere tu aprobación`,
          tipo: 'warning', linkView: 'approvals', relatedId: r.approvalId,
        });
      }
      res.status(202).json({ ok: true, pendienteAprobacion: true, approvalId: r.approvalId });
      return;
    }

    createAuditLog(userId, userName, userRole, 'Asignación', 'Unit', id, `${r.type} ${r.numero} asignada a ${r.clienteNombre} (RUT: ${r.clienteRut}) por ${userName}`);
    createNotification({ paraRol: 'JefeSala', titulo: 'Unidad reservada', mensaje: `${userName} reservó ${r.type} ${r.numero} para ${r.clienteNombre}`, tipo: 'info', linkView: 'inventory', relatedId: id });
    if (r.reservaApprovalId) notificarReservaPendiente({ approvalId: r.reservaApprovalId, userName, tipo: r.type, numero: r.numero, clienteNombre: r.clienteNombre });
    res.json({ ok: true });
  } catch (err: unknown) {
    const msg = (err as Error).message;
    if (msg === 'UNIT_NOT_FOUND') { res.status(404).json({ error: 'Unidad no encontrada' }); return; }
    if (msg?.startsWith('UNIT_NOT_AVAILABLE')) {
      const estado = msg.split(':')[1];
      res.status(409).json({ error: `La unidad ya no está disponible (estado: ${estado})`, code: 'UNIT_NOT_AVAILABLE' });
      return;
    }
    if (msg === 'RESERVA_PENDIENTE') {
      res.status(409).json({ error: 'La reserva de esta unidad está pendiente de aprobación: solo Jefe de Sala puede solicitar la reasignación.', code: 'RESERVA_PENDIENTE' });
      return;
    }
    if (msg === 'REASIGNACION_PENDIENTE') {
      res.status(409).json({ error: 'Ya hay una solicitud de reasignación pendiente para esta unidad.', code: 'REASIGNACION_PENDIENTE' });
      return;
    }
    throw err;
  }
});

app.patch('/api/units/:id/unassign', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor', 'Ventas'), bloquearSiTerminado(desdeTabla('units')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();
  // Fetch unit info before clearing, for audit log + historial
  const unitBeforeUnassign = await db.prepare('SELECT numero, type, cliente_id, project_id, historial_ocupacion FROM units WHERE id = ?')
    .get(req.params.id) as { numero: string; type: string; cliente_id: string | null; project_id: string | null; historial_ocupacion: string } | undefined;
  await auditProjectAccess(req, unitBeforeUnassign?.project_id, 'PATCH /api/units/:id/unassign');
  const clienteBeforeUnassign = unitBeforeUnassign?.cliente_id
    ? (await db.prepare('SELECT nombre FROM clients WHERE id = ?').get(unitBeforeUnassign.cliente_id) as { nombre: string } | undefined)?.nombre || ''
    : '';
  // FIX P2-2: cerrar la última entrada abierta del historial de ocupación
  type HistEntryU = { fechaFin?: string; [k: string]: unknown };
  const histU = (() => { try { return JSON.parse(unitBeforeUnassign?.historial_ocupacion || '[]') as HistEntryU[]; } catch { return [] as HistEntryU[]; } })();
  const updHistU = histU.map((h, idx) => idx === histU.length - 1 && !h.fechaFin ? { ...h, fechaFin: now, motivo: 'Desasignación' } : h);
  // Al desistir/desasignar también se limpian los datos de reserva (fecha, vendedor, expiración),
  // si no la fecha de reserva quedaba pegada (bug reportado).
  // FIX P2-1: limpiar también descuento_pct y descuento_pendiente (igual que /liberar).
  await cancelarDescuentoPendienteDeUnidad(db, req.params.id); // su solicitud queda sin efecto
  const result = await db.prepare(`UPDATE units SET cliente_id = NULL, asignado_por = NULL, fecha_asignacion = NULL, fecha_reserva = NULL, reserva_vendedor_id = NULL, reserva_expira = NULL, descuento_cliente = NULL, descuento_pct = 0, descuento_pendiente = 0, estado = 'Disponible', fecha_promesa = NULL, fecha_escritura = NULL, fecha_solicitud_credito = NULL, fecha_aprobacion_credito = NULL, fecha_termino_pago = NULL, fecha_alzamiento = NULL, fecha_entrega = NULL, fecha_pago = NULL, plan_pagos = '[]', total_pagado = 0, saldo_por_pagar = 0, historial_ocupacion = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(updHistU), now, req.params.id);
  if (result.changes === 0) { res.status(404).json({ error: 'Unidad no encontrada' }); return; }
  const unitDesc = unitBeforeUnassign ? `${unitBeforeUnassign.type} ${unitBeforeUnassign.numero}` : req.params.id;
  createAuditLog(userId, userName, userRole, 'Desasignación', 'Unit', req.params.id, `${unitDesc} desasignada${clienteBeforeUnassign ? ` de ${clienteBeforeUnassign}` : ''} por ${userName}`);
  createNotification({ paraRol: 'JefeSala', titulo: 'Unidad desasignada', mensaje: `${userName} desasignó ${unitDesc}${clienteBeforeUnassign ? ` (cliente: ${clienteBeforeUnassign})` : ''}`, tipo: 'info', linkView: 'inventory', relatedId: req.params.id });
  await cancelarSolicitudReservaPendiente(req.params.id); // no dejar la solicitud huérfana
  res.json({ ok: true });
});

app.post('/api/units/:id/liberar', requireAuth, requireRole('Admin', 'JefeSala', 'Supervisor'), bloquearSiTerminado(desdeTabla('units')), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;
  const userRole = (req as AuthenticatedRequest).userRole;
  const userName = (await getUserById(userId))?.name || '';
  const now = new Date().toISOString();

  const unit = await db.prepare('SELECT id, estado, numero, type, cliente_id, project_id, reserva_vendedor_id, historial_ocupacion FROM units WHERE id = ?')
    .get(req.params.id) as { id: string; estado: string; numero: string; type: string; cliente_id: string | null; project_id: string | null; reserva_vendedor_id: string | null; historial_ocupacion: string } | undefined;
  if (!unit) { res.status(404).json({ error: 'Unidad no encontrada' }); return; }
  await auditProjectAccess(req, unit.project_id, 'POST /api/units/:id/liberar');
  if (unit.estado !== 'Reservado') { res.status(400).json({ error: 'La unidad no está en estado Reservado' }); return; }

  type HistEntry = { fechaFin?: string; [k: string]: unknown };
  const hist = (() => { try { return JSON.parse(unit.historial_ocupacion || '[]') as HistEntry[]; } catch { return [] as HistEntry[]; } })();
  const updHist = hist.map((h, idx) => idx === hist.length - 1 && !h.fechaFin ? { ...h, fechaFin: now, motivo: 'Liberación manual' } : h);

  await cancelarDescuentoPendienteDeUnidad(db, req.params.id); // su solicitud queda sin efecto
  await db.prepare(`
    UPDATE units SET
      estado = 'Disponible',
      cliente_id = NULL,
      asignado_por = NULL,
      fecha_asignacion = NULL,
      fecha_reserva = NULL,
      fecha_promesa = NULL,
      fecha_escritura = NULL,
      fecha_solicitud_credito = NULL,
      fecha_aprobacion_credito = NULL,
      fecha_termino_pago = NULL,
      fecha_alzamiento = NULL,
      fecha_entrega = NULL,
      fecha_pago = NULL,
      descuento_pct = 0,
      descuento_pendiente = 0,
      descuento_cliente = NULL,
      reserva_vendedor_id = NULL,
      reserva_expira = NULL,
      plan_pagos = '[]', total_pagado = 0, saldo_por_pagar = 0,
      historial_ocupacion = ?,
      updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(updHist), now, req.params.id);

  const clienteNombreLiberar = unit.cliente_id
    ? (await db.prepare('SELECT nombre FROM clients WHERE id = ?').get(unit.cliente_id) as { nombre: string } | undefined)?.nombre || ''
    : '';

  if (unit.cliente_id) {
    await db.prepare(`UPDATE clients SET estado = 'Prospecto' WHERE id = ?`).run(unit.cliente_id);
  }

  createAuditLog(userId, userName, userRole, 'Liberación reserva', 'Unit', req.params.id,
    `Reserva liberada manualmente en ${unit.type} ${unit.numero}${clienteNombreLiberar ? ` (cliente: ${clienteNombreLiberar})` : ''} por ${userName}`);

  if (unit.reserva_vendedor_id) {
    createNotification({ paraUserId: unit.reserva_vendedor_id, titulo: 'Reserva liberada', mensaje: `${unit.type} ${unit.numero} fue liberada por ${userName}`, tipo: 'warning', linkView: 'inventory', relatedId: req.params.id });
  }
  createNotification({ paraRol: 'JefeSala', titulo: 'Reserva liberada manualmente', mensaje: `${unit.type} ${unit.numero} fue liberada por ${userName}`, tipo: 'info', linkView: 'inventory', relatedId: req.params.id });
  await cancelarSolicitudReservaPendiente(req.params.id); // no dejar la solicitud huérfana

  res.json({ ok: true });
});

// ── 11. Sincronización de Estado ─────────────────────────────────────────────

app.post('/api/sync', requireAuth, requireRole('Admin'), async (req, res) => {
  const { key, value } = req.body as { key: string; value: unknown };
  if (!key) { res.status(400).json({ error: 'Key requerida' }); return; }
  const userId = (req as AuthenticatedRequest).userId;
  const now = new Date().toISOString();

  if (key === 'app_state') {
    const projects = ((value as Record<string, unknown>)?.projects ?? []) as Array<Record<string, unknown>>;
    await auditProjectAccessForProjectIds(req, projects.map(p => p.id as string | undefined), 'POST /api/sync app_state');
  } else if (key.startsWith('project_config_')) {
    await auditProjectAccess(req, key.replace('project_config_', ''), 'POST /api/sync project_config');
  }

  /**
   * Este endpoint escribe snapshots del estado completo y puede sobrescribir o resucitar
   * datos de cualquier proyecto, así que no alcanza con el middleware por endpoint: hay
   * que mirar el payload. Si toca aunque sea una entidad de un proyecto terminado se
   * rechaza el request COMPLETO y se nombran los proyectos — un filtrado silencioso
   * dejaría al cliente creyendo que su snapshot se aplicó entero.
   */
  const proyectosDelPayload = new Set<string>();
  if (key === 'app_state') {
    const state = (value ?? {}) as Record<string, unknown>;
    const listas: Array<[string, string]> = [['projects', 'id'], ['clients', 'projectId'], ['units', 'projectId']];
    for (const [lista, campo] of listas) {
      for (const fila of (state[lista] as Array<Record<string, unknown>> | undefined) ?? []) {
        const pid = fila?.[campo];
        if (typeof pid === 'string' && pid.length > 0) proyectosDelPayload.add(pid);
      }
    }
  } else if (key.startsWith('project_config_')) {
    const pid = key.replace('project_config_', '');
    if (pid) proyectosDelPayload.add(pid);
  }

  if (proyectosDelPayload.size > 0) {
    const ids = [...proyectosDelPayload];
    const terminados = await db.prepare(
      `SELECT nombre FROM projects WHERE archivado = true AND id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids) as Array<{ nombre: string }>;
    if (terminados.length > 0) {
      const nombres = terminados.map(p => `"${p.nombre}"`).join(', ');
      res.status(409).json({
        error: `El payload incluye datos de ${terminados.length === 1 ? 'un proyecto terminado' : 'proyectos terminados'} (${nombres}). ` +
          'Reábrelo para sincronizar, o quitá esas entidades del snapshot.',
        codigo: 'PROYECTO_TERMINADO',
        proyectosTerminados: terminados.map(p => p.nombre),
      });
      return;
    }
  }

  await db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(`${userId}:${key}`, JSON.stringify(value), now);

  if (key === 'app_state') {
    // 4.3: await — el sync a tablas debe completarse ANTES de responder (mismo bug que Checkpoint B:
    // sin await, la respuesta vuelve antes de persistir y una lectura inmediata puede no ver los datos).
    await syncAppStateToTables(value as Record<string, unknown>, now);
  } else if (key.startsWith('project_config_')) {
    const projectId = key.replace('project_config_', '');
    await syncProjectConfigToTable(projectId, value as Record<string, unknown>, now);
  }

  res.json({ ok: true });
});

// Restringido a Admin: este sync expone el estado completo (todos los proyectos).
// El frontend no lo usa; se mantiene solo para administración/depuración.
app.get('/api/sync/:key', requireAuth, requireRole('Admin'), async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId;

  if (req.params.key === 'app_state') {
    const fromTables = await buildAppStateFromTables();
    if (fromTables) {
      res.json({ key: 'app_state', value: fromTables, updatedAt: new Date().toISOString() });
      return;
    }
  }

  const row = await db.prepare('SELECT value, updated_at FROM app_state WHERE key = ?')
    .get(`${userId}:${req.params.key}`) as { value: string; updated_at: string } | undefined;
  if (!row) { res.status(404).json({ error: 'No encontrado' }); return; }
  res.json({ key: req.params.key, value: JSON.parse(row.value), updatedAt: row.updated_at });
});

// ── Manejo global de errores ──────────────────────────────────────────────────
// 404 JSON para rutas /api no encontradas (en vez del HTML por defecto de Express).
app.use('/api', (_req: express.Request, res: express.Response) => {
  if (res.headersSent) return;
  res.status(404).json({ error: 'Endpoint no encontrado' });
});

// ── Servir el frontend (producción) ───────────────────────────────────────────
// Si existe el build (dist/), Express sirve los estáticos y hace fallback SPA a
// index.html, same-origin (elimina CORS y simplifica el proxy, que solo termina TLS).
// En dev, Vite sirve el frontend y dist/ no existe, así que este bloque no aplica.
const DIST_DIR = path.join(__dirname, 'dist');
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.get('*', (_req: express.Request, res: express.Response) => {
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

// Error handler global (4 argumentos). Captura lo que propaga asyncHandler y
// cualquier throw síncrono. Responde 500 genérico SIN filtrar el stack al cliente.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof AccesoProyectoDenegado) {
    if (!res.headersSent) res.status(403).json({ error: 'No tienes acceso a este proyecto', codigo: 'SIN_ACCESO_PROYECTO', projectId: err.projectId });
    return;
  }
  console.error('[ERROR no controlado]', err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Error interno del servidor' });
});

// Red de seguridad a nivel de proceso: evita que una promesa rechazada o una
// excepción no capturada que se escape de los handlers tumbe el servidor.
// NOTA: cuando exista el process manager (systemd Restart=always, Fase 3), conviene
// que uncaughtException haga un cierre ordenado + exit(1) en vez de seguir vivo.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

// ── Arranque ─────────────────────────────────────────────────────────────────
// Solo arranca cuando se ejecuta directamente; al importarlo (tests) se exporta `app`.
// init() verifica la conexión, corre migraciones idempotentes y recién ahí escucha.
if (isMain) {
  void (async () => {
    try {
      await ping();
      await db.prepare(`ALTER TABLE quotation_drafts ADD COLUMN IF NOT EXISTS pdf_path TEXT`).run();
      // Canal de registro del prospecto ('Web' | 'Sala de Ventas'). NULL = cliente anterior al campo.
      await db.prepare(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS canal_registro TEXT`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS precio_lista_original REAL`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS descuento_cliente NUMERIC(5,2)`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS ejecutivo_id TEXT`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS terraza DOUBLE PRECISION`).run();
      // ── Hitos: forma de financiamiento + plazo + fechas CBR ────────────────
      // SIN DEFAULT a propósito: en Postgres un DEFAULT rellenaría TODAS las filas
      // existentes, inventando una declaración que nadie hizo para las unidades ya
      // cargadas (incluidas las pagadas al contado). null = "no declarado" y el bloque
      // de crédito se sigue mostrando, así ninguna unidad pierde de vista datos que ya
      // tiene. Solo 'Contado' explícito lo oculta (aplicaCredito en hitosCredito.ts).
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS forma_financiamiento TEXT`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS plazo_credito_anios INTEGER`).run();
      // ── Cronograma: día de pago de las cuotas ──────────────────────────────
      // SIN DEFAULT: null = "nunca se declaró" y la UI cae en DIA_PAGO_DEFAULT (1),
      // que es la fecha que usaba el generador anterior. Así ninguna unidad ya cargada
      // cambia de comportamiento por la migración.
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS dia_pago INTEGER`).run();
      // ── Forma de pago persistida por unidad ───────────────────────────────
      // Mismo criterio que dia_pago: SIN DEFAULT. null = "nunca se declaró" y UnitDetail
      // cae al plan de la última cotización y después al default del proyecto. Con un
      // DEFAULT, toda unidad ya cargada quedaría con una forma de pago que nadie declaró.
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS promesa_pct DOUBLE PRECISION`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS cuotas_pct DOUBLE PRECISION`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS escritura_pct DOUBLE PRECISION`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS credito_pct DOUBLE PRECISION`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS promesa_on BOOLEAN`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS cuotas_on BOOLEAN`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS escritura_on BOOLEAN`).run();
      // El descuento pasa a poder derivarse de un precio tipeado a mano, que puede dar
      // un porcentaje no representable en 2 decimales (16,666…%). NUMERIC(5,2) lo
      // truncaba y el precio no sobrevivía al guardar; DOUBLE PRECISION lo conserva,
      // igual que descuento_pct. Ensancha el tipo: ninguna fila existente se pierde.
      await db.prepare(`ALTER TABLE units ALTER COLUMN descuento_cliente TYPE DOUBLE PRECISION`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS fecha_ingreso_cbr TEXT`).run();
      await db.prepare(`ALTER TABLE units ADD COLUMN IF NOT EXISTS fecha_inscripcion_cbr TEXT`).run();
      await db.prepare(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS eliminada INTEGER DEFAULT 0`).run();
      // ── 4.1: flag `activo` en users + desactivar la cuenta muerta lectura@danacorp.cl ──
      await db.prepare(`ALTER TABLE users ADD COLUMN IF NOT EXISTS activo BOOLEAN NOT NULL DEFAULT true`).run();
      // ── Clave provisoria: flag de cambio forzado en el primer ingreso ──
      // DEFAULT false cubre las filas existentes (seed incluido): sus claves ya son conocidas
      // y no deben rotarse. Solo los usuarios creados vía POST /api/users nacen con true.
      await db.prepare(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_temporal BOOLEAN NOT NULL DEFAULT false`).run();
      // ── Punto 9: teléfono de contacto del ejecutivo, para la firma de la cotización ──
      await db.prepare(`ALTER TABLE users ADD COLUMN IF NOT EXISTS telefono TEXT`).run();
      // ── Reparto de leads web: marca "recibe leads" (default false: nadie reparte hasta que un Admin lo marque) ──
      await ensureLeadAssignmentSchema();
      {
        // Una sola vez (flag): permite que un Admin reactive la cuenta luego sin que el arranque la vuelva a apagar.
        const done = await db.prepare("SELECT value FROM app_state WHERE key = 'migration_lectura_desactivada'").get() as { value: string } | undefined;
        if (!done) {
          await db.prepare("UPDATE users SET activo = false WHERE email = 'lectura@danacorp.cl'").run();
          await db.prepare("INSERT INTO app_state (key, value) VALUES ('migration_lectura_desactivada', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
        }
      }
      // ── Checkpoint A: parámetros de cuotas y reserva ──────────────────────
      await db.prepare(`ALTER TABLE project_configs ADD COLUMN IF NOT EXISTS max_cuotas INTEGER NOT NULL DEFAULT 36`).run();
      await db.prepare(`ALTER TABLE project_configs ADD COLUMN IF NOT EXISTS dias_duracion_reserva INTEGER NOT NULL DEFAULT 10`).run();
      await db.prepare(`ALTER TABLE project_configs ADD COLUMN IF NOT EXISTS horas_solicitud_aprobacion_reserva INTEGER NOT NULL DEFAULT 72`).run();
      // ── Metas comerciales (Gestión del Proyecto) ─────────────────────────
      await db.prepare(`ALTER TABLE project_configs ADD COLUMN IF NOT EXISTS meta_uf DOUBLE PRECISION`).run();
      await db.prepare(`ALTER TABLE project_configs ADD COLUMN IF NOT EXISTS fecha_objetivo_venta TEXT`).run();
      // ── Saldos del plan de pagos: corrección única de lo ya guardado ─────
      // Desde ahora el servidor recalcula total_pagado / saldo_por_pagar en cada escritura
      // del plan; esto alinea una sola vez las filas viejas (solo las que difieren).
      {
        const done = await db.prepare("SELECT value FROM app_state WHERE key = 'migration_saldos_plan_v1'").get() as { value: string } | undefined;
        if (!done) {
          const filas = await db.prepare('SELECT id, plan_pagos, total_pagado, saldo_por_pagar FROM units').all() as
            Array<{ id: string; plan_pagos: unknown; total_pagado: number | null; saldo_por_pagar: number | null }>;
          let corregidas = 0;
          for (const f of filas) {
            const s = saldosDePlan(f.plan_pagos);
            const igual = (a: number | null, b: number) => Math.abs((Number(a) || 0) - b) < 0.005;
            if (igual(f.total_pagado, s.totalPagado) && igual(f.saldo_por_pagar, s.saldoPorPagar)) continue;
            await db.prepare('UPDATE units SET total_pagado = ?, saldo_por_pagar = ? WHERE id = ?').run(s.totalPagado, s.saldoPorPagar, f.id);
            corregidas++;
          }
          console.log(`[Migration] saldos del plan de pagos: ${corregidas} de ${filas.length} unidades corregidas`);
          await db.prepare("INSERT INTO app_state (key, value) VALUES ('migration_saldos_plan_v1', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
        }
      }
      // Port ÚNICO del dato de reserva desde la columna mal nombrada duracion_cotizacion_dias.
      // Guardado con flag para no re-machacar ediciones futuras (init() corre en cada arranque).
      {
        const done = await db.prepare("SELECT value FROM app_state WHERE key = 'migration_checkpoint_a_reserva'").get() as { value: string } | undefined;
        if (!done) {
          await db.prepare(`UPDATE project_configs SET dias_duracion_reserva = duracion_cotizacion_dias WHERE duracion_cotizacion_dias IS NOT NULL`).run();
          await db.prepare("INSERT INTO app_state (key, value) VALUES ('migration_checkpoint_a_reserva', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
        }
      }
      // ── Proyecto terminado ────────────────────────────────────────────────
      // Congelamiento reversible: el proyecto terminado sigue consultable y se pueden
      // descargar sus reportes, pero ningún endpoint de escritura lo acepta.
      // DEFAULT false deja los proyectos existentes editables como hasta ahora.
      await db.prepare(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS archivado BOOLEAN NOT NULL DEFAULT false`).run();
      // Sello de quién y cuándo lo terminó: es lo primero que se pregunta cuando alguien
      // se topa con un proyecto cerrado. Se limpia a NULL al reabrir.
      await db.prepare(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS archivado_at TIMESTAMPTZ`).run();
      await db.prepare(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS archivado_por TEXT`).run();
      // ── Truncado de superficies a 2 decimales ─────────────────────────────
      // La carga masiva ya trunca Superficie/Terraza al parsear el Excel; esto normaliza
      // las filas que entraron antes de esa regla. trunc() de Postgres corta sin redondear
      // (12.349 → 12.34), igual que truncar2Decimales en ProjectCreationWizard.
      // Con flag: init() corre en cada arranque y no debe re-machacar ediciones posteriores.
      {
        const done = await db.prepare("SELECT value FROM app_state WHERE key = 'migration_trunc_superficies'").get() as { value: string } | undefined;
        if (!done) {
          const r = await db.prepare(`
            UPDATE units SET
              superficie = trunc(superficie::numeric, 2),
              terraza = trunc(terraza::numeric, 2)
            WHERE (superficie IS NOT NULL AND superficie <> trunc(superficie::numeric, 2))
               OR (terraza IS NOT NULL AND terraza <> trunc(terraza::numeric, 2))
          `).run();
          console.log(`[Migration] ✓ superficies truncadas a 2 decimales: ${r.changes} unidad(es)`);
          await db.prepare("INSERT INTO app_state (key, value) VALUES ('migration_trunc_superficies', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
        }
      }
      await db.prepare(`CREATE TABLE IF NOT EXISTS indicadores_cache (
        clave TEXT PRIMARY KEY,
        valor NUMERIC,
        fecha TEXT,
        actualizado_at TIMESTAMPTZ DEFAULT NOW()
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS price_history (
        id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        precio_anterior REAL NOT NULL,
        precio_nuevo REAL NOT NULL,
        variacion_pct REAL NOT NULL,
        motivo TEXT,
        usuario_id TEXT NOT NULL,
        usuario_nombre TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )`).run();
      // FIX 3: solicitudes de aprobación genéricas (p.ej. cronograma_pago)
      await db.prepare(`CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        tipo TEXT NOT NULL,
        estado TEXT NOT NULL DEFAULT 'pendiente',
        solicitado_por TEXT NOT NULL,
        solicitado_nombre TEXT,
        solicitado_at TIMESTAMPTZ DEFAULT NOW(),
        resuelto_por TEXT,
        resuelto_at TIMESTAMPTZ,
        unit_id TEXT,
        project_id TEXT,
        descripcion TEXT,
        datos JSONB
      )`).run();
      await migrateFromAppState();
      await ensureProjectConfigs();
      await migrateReservas();
      await checkReservasVencidas();
      await checkAprobacionesReservaVencidas();
      setInterval(() => { void checkReservasVencidas(); }, 60 * 60 * 1000);
      setInterval(() => { void checkAprobacionesReservaVencidas(); }, 60 * 60 * 1000);
      const server = app.listen(PORT, '127.0.0.1', () => {
        console.log(`\n[DanaWorks Server] ✓ Escuchando en http://localhost:${PORT}`);
        console.log(`[DanaWorks Server] ✓ BD: PostgreSQL/${process.env.PGDATABASE || 'danacorp'}`);
        console.log(`[DanaWorks Server] ✓ CORS: ${FRONTEND_URL}\n`);
      });

      // Graceful shutdown: deja de aceptar conexiones, cierra el pool y sale.
      const shutdown = (sig: string) => {
        console.log(`\n[${sig}] cerrando ordenadamente...`);
        server.close(() => { void pool.end().then(() => process.exit(0)); });
        setTimeout(() => process.exit(1), 10000).unref(); // tope si algo cuelga
      };
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));
    } catch (err) {
      console.error('[FATAL] Error de arranque (¿PostgreSQL accesible? ¿esquema aplicado?):', err);
      process.exit(1);
    }
  })();
}

export { app };
