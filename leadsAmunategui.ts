/**
 * Receptor público del formulario de cotización de Amunátegui 253
 * (https://danacorp.cl/amunategui253/). No exige JWT: se protege con
 * honeypot, rate limit por IP y CORS restringido al origen del landing.
 */
import type { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { db, withTx, type Db } from './db';
import {
  elegirEjecutivoPorTurno,
  entradaHistorialAsignacion,
  agregarAlHistorial,
  notificarAsignacionesEnApp,
  enviarCorreosAsignacion,
  ensureLeadAssignmentSchema,
  type Ejecutivo,
} from './leadAssignment';
import { formatRut, isValidRut, limpiarRut } from './src/utils/rut';

export const AMU_253_PROJECT_ID = 'a37e9b84-2440-4d80-802a-ab51ec5c472a';
export const CANAL_WEB_AMUNATEGUI = 'web-amunategui253';
export const LEAD_CORS_ORIGINS = ['https://danacorp.cl', 'https://www.danacorp.cl'] as const;
export const TIPOLOGIAS_AMUNATEGUI = ['1-dorm-con-terraza', 'estudio'] as const;
export const RANGOS_RENTA_AMUNATEGUI = [
  'menos-1000000',
  '1000000-1500000',
  '1500000-2500000',
  '2500000-4000000',
  '4000000-6000000',
  'mas-6000000',
] as const;

const MAX = {
  nombre: 120,
  email: 254,
  telefono: 30,
  rut: 20,
  tipologia: 40,
  rango_renta: 40,
  mensaje: 2000,
  honeypot: 200,
} as const;

export type LeadAmunateguiBody = {
  nombre?: unknown;
  email?: unknown;
  telefono?: unknown;
  rut?: unknown;
  tipologia?: unknown;
  rango_renta?: unknown;
  mensaje?: unknown;
  consentimiento?: unknown;
  website?: unknown;
};

export type LeadValidado = {
  nombre: string;
  email: string;
  telefono: string;
  rut: string;
  rutNorm: string;
  tipologia: string;
  rangoRenta: string | null;
  mensaje: string | null;
  consentimiento: true;
};

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function consentimientoAceptado(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'on' || v === 'si' || v === 'sí';
  }
  return false;
}

function emailValido(email: string): boolean {
  // Validación deliberadamente simple: formato básico, sin RFC completo.
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function telefonoValido(telefono: string): boolean {
  const digits = telefono.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15;
}

export function validarLeadAmunategui(body: LeadAmunateguiBody):
  | { ok: true; lead: LeadValidado }
  | { ok: false; error: string } {
  const nombre = asString(body.nombre);
  const email = asString(body.email).toLowerCase();
  const telefono = asString(body.telefono);
  const rutRaw = asString(body.rut);
  const tipologia = asString(body.tipologia);
  const rangoRenta = asString(body.rango_renta);
  const mensaje = asString(body.mensaje);

  if (!nombre) return { ok: false, error: 'El nombre es obligatorio.' };
  if (nombre.length > MAX.nombre) return { ok: false, error: 'El nombre es demasiado largo.' };
  if (!email) return { ok: false, error: 'El correo es obligatorio.' };
  if (email.length > MAX.email || !emailValido(email)) return { ok: false, error: 'El correo no es válido.' };
  if (!telefono) return { ok: false, error: 'El teléfono es obligatorio.' };
  if (telefono.length > MAX.telefono || !telefonoValido(telefono)) {
    return { ok: false, error: 'El teléfono no es válido.' };
  }
  if (!rutRaw) return { ok: false, error: 'El RUT es obligatorio.' };
  const rutNorm = limpiarRut(rutRaw);
  if (rutNorm.length < 8 || rutNorm.length > 9 || !isValidRut(rutRaw)) {
    return { ok: false, error: 'El RUT no es válido.' };
  }
  if (!(TIPOLOGIAS_AMUNATEGUI as readonly string[]).includes(tipologia)) {
    return { ok: false, error: 'Elige una tipología válida.' };
  }
  if (!consentimientoAceptado(body.consentimiento)) {
    return { ok: false, error: 'Debes aceptar ser contactado.' };
  }
  if (rangoRenta && (rangoRenta.length > MAX.rango_renta || !(RANGOS_RENTA_AMUNATEGUI as readonly string[]).includes(rangoRenta))) {
    return { ok: false, error: 'El rango de renta no es válido.' };
  }
  if (mensaje.length > MAX.mensaje) return { ok: false, error: 'El mensaje es demasiado largo.' };

  return {
    ok: true,
    lead: {
      nombre,
      email,
      telefono,
      rut: formatRut(rutRaw),
      rutNorm,
      tipologia,
      rangoRenta: rangoRenta || null,
      mensaje: mensaje || null,
      consentimiento: true,
    },
  };
}

export function honeypotLleno(body: LeadAmunateguiBody): boolean {
  const v = asString(body.website);
  return v.length > 0 && v.length <= MAX.honeypot + 50;
}

export async function ensureLeadsWebSchema(): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS leads_web (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      client_id TEXT,
      origen TEXT NOT NULL DEFAULT 'amunategui253',
      nombre TEXT NOT NULL,
      email TEXT NOT NULL,
      telefono TEXT NOT NULL,
      rut TEXT NOT NULL,
      tipologia TEXT NOT NULL,
      rango_renta TEXT,
      mensaje TEXT,
      consentimiento BOOLEAN NOT NULL DEFAULT TRUE,
      ip TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS leads_web_project_email_idx ON leads_web (project_id, email);
    CREATE INDEX IF NOT EXISTS leads_web_project_rut_idx ON leads_web (project_id, rut);
    CREATE INDEX IF NOT EXISTS leads_web_created_at_idx ON leads_web (created_at);
  `);
}

type ClientRow = {
  id: string;
  historial: string | null;
  email: string | null;
  telefono: string | null;
  ejecutivo_id: string | null;
};

async function buscarClienteDuplicado(exec: Db, email: string, rutNorm: string): Promise<ClientRow | undefined> {
  const rows = await exec.prepare(
    `SELECT id, historial, email, telefono, ejecutivo_id
       FROM clients
      WHERE project_id = ?
        AND (
          (email IS NOT NULL AND email <> '' AND lower(email) = ?)
          OR (
            rut IS NOT NULL AND rut <> ''
            AND upper(regexp_replace(rut, '[^0-9kK]', '', 'g')) = ?
          )
        )
      ORDER BY created_at ASC NULLS LAST
      LIMIT 1`,
  ).all(AMU_253_PROJECT_ID, email, rutNorm) as ClientRow[];
  return rows[0];
}

function appendHistorial(existing: string | null, entrada: Record<string, unknown>): string {
  let arr: unknown[] = [];
  try {
    const parsed = existing ? JSON.parse(existing) : [];
    if (Array.isArray(parsed)) arr = parsed;
  } catch {
    arr = [];
  }
  arr.push(entrada);
  return JSON.stringify(arr);
}

export type LeadPersistido = { id: string; clientId: string; duplicate: boolean; ejecutivoId: string | null };

export async function persistirLeadAmunategui(
  lead: LeadValidado,
  meta: { ip: string | null; userAgent: string | null },
): Promise<LeadPersistido> {
  const project = await db.prepare('SELECT id, nombre FROM projects WHERE id = ?').get(AMU_253_PROJECT_ID) as
    | { id: string; nombre: string }
    | undefined;
  if (!project) {
    throw new Error(`Proyecto AMU 253 (${AMU_253_PROJECT_ID}) no existe en la base`);
  }

  const now = new Date().toISOString();
  const leadId = crypto.randomUUID();
  let clientId = '';
  let duplicate = false;
  let ejecutivo: Ejecutivo | null = null;

  const historialEntrada = {
    tipo: 'lead_web',
    origen: 'amunategui253',
    tipologia: lead.tipologia,
    mensaje: lead.mensaje,
    at: now,
  };

  // Todo el guardado va en UNA transacción: el turno de leads toma un lock por proyecto
  // (pg_advisory_xact_lock) que se suelta recién al COMMIT, así dos formularios casi
  // simultáneos no le asignan el mismo ejecutivo por leer la misma carga.
  await withTx(async (tx) => {
    const existente = await buscarClienteDuplicado(tx, lead.email, lead.rutNorm);

    if (existente) {
      duplicate = true;
      clientId = existente.id;
      let historial = appendHistorial(existente.historial, historialEntrada);
      // Si el cliente repetido ya tiene ejecutivo, se queda con él. Si no, le toca turno.
      let ejecutivoId = existente.ejecutivo_id && existente.ejecutivo_id.trim() ? existente.ejecutivo_id : null;
      if (!ejecutivoId) {
        ejecutivo = await elegirEjecutivoPorTurno(tx, AMU_253_PROJECT_ID);
        if (ejecutivo) {
          ejecutivoId = ejecutivo.id;
          historial = agregarAlHistorial(historial, entradaHistorialAsignacion(ejecutivo));
        }
      }
      // Completa email/teléfono solo si el cliente existente los tiene vacíos.
      const email = (existente.email || '').trim() ? existente.email : lead.email;
      const telefono = (existente.telefono || '').trim() ? existente.telefono : lead.telefono;
      await tx.prepare(
        `UPDATE clients
            SET historial = ?,
                email = ?,
                telefono = ?,
                sueldo_range = COALESCE(sueldo_range, ?),
                canal_registro = COALESCE(canal_registro, ?),
                ejecutivo_id = ?,
                updated_at = ?
          WHERE id = ?`,
      ).run(historial, email, telefono, lead.rangoRenta, CANAL_WEB_AMUNATEGUI, ejecutivoId, now, clientId);
    } else {
      clientId = crypto.randomUUID();
      ejecutivo = await elegirEjecutivoPorTurno(tx, AMU_253_PROJECT_ID);
      const historial = ejecutivo
        ? JSON.stringify([historialEntrada, entradaHistorialAsignacion(ejecutivo)])
        : JSON.stringify([historialEntrada]);
      await tx.prepare(
        `INSERT INTO clients (
            id, project_id, tipo_persona, nombre, rut, sueldo_range, email, telefono,
            ejecutivo_id, estado, fecha_registro, canal_registro, historial, documents, created_at, updated_at
          ) VALUES (?, ?, 'Natural', ?, ?, ?, ?, ?, ?, 'Activo', ?, ?, ?, '[]', ?, ?)`,
      ).run(
        clientId,
        AMU_253_PROJECT_ID,
        lead.nombre,
        lead.rut,
        lead.rangoRenta,
        lead.email,
        lead.telefono,
        ejecutivo?.id ?? null,
        now,
        CANAL_WEB_AMUNATEGUI,
        historial,
        now,
        now,
      );
    }

    await tx.prepare(
      `INSERT INTO leads_web (
          id, project_id, client_id, origen, nombre, email, telefono, rut,
          tipologia, rango_renta, mensaje, consentimiento, ip, user_agent, created_at
        ) VALUES (?, ?, ?, 'amunategui253', ?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?, ?)`,
    ).run(
      leadId,
      AMU_253_PROJECT_ID,
      clientId,
      lead.nombre,
      lead.email,
      lead.telefono,
      lead.rut,
      lead.tipologia,
      lead.rangoRenta,
      lead.mensaje,
      meta.ip,
      meta.userAgent,
      now,
    );
  });

  // Avisos DESPUÉS del commit: ninguno puede hacer fallar ni perder el lead.
  // (TS no ve la asignación hecha dentro del callback de withTx, de ahí el cast.)
  const asignadoA = ejecutivo as Ejecutivo | null;
  await maybeNotifyLead(lead, { clientId, duplicate, leadId, ejecutivoNombre: asignadoA?.name ?? null });
  if (asignadoA) {
    const asignacion = {
      ejecutivo: asignadoA,
      clientId,
      nombre: lead.nombre,
      proyectoId: AMU_253_PROJECT_ID,
      proyecto: project.nombre,
      email: lead.email,
      telefono: lead.telefono,
      rut: lead.rut,
      tipologia: lead.tipologia,
      mensaje: lead.mensaje,
      canal: 'Web (formulario)',
    };
    await notificarAsignacionesEnApp([asignacion]);
    await enviarCorreosAsignacion([asignacion]);
  }
  return { id: leadId, clientId, duplicate, ejecutivoId: asignadoA?.id ?? null };
}

async function maybeNotifyLead(
  lead: LeadValidado,
  info: { clientId: string; duplicate: boolean; leadId: string; ejecutivoNombre?: string | null },
): Promise<void> {
  // Desactivado por defecto. No envía nada a menos que LEADS_NOTIFY_ENABLED=true
  // y haya SMTP configurado. El destinatario por defecto es ventasam253@danacorp.cl.
  if (process.env.LEADS_NOTIFY_ENABLED !== 'true') return;
  const host = process.env.LEADS_SMTP_HOST || process.env.SMTP_HOST;
  if (!host) {
    console.warn('[leads/amunategui253] LEADS_NOTIFY_ENABLED=true pero no hay LEADS_SMTP_HOST/SMTP_HOST; no se envía correo');
    return;
  }
  const to = process.env.LEADS_NOTIFY_EMAIL || 'ventasam253@danacorp.cl';
  try {
    const nodemailer = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host,
      port: Number(process.env.LEADS_SMTP_PORT || process.env.SMTP_PORT || 587),
      secure: process.env.LEADS_SMTP_SECURE === 'true',
      auth: process.env.LEADS_SMTP_USER
        ? { user: process.env.LEADS_SMTP_USER, pass: process.env.LEADS_SMTP_PASS || '' }
        : undefined,
    });
    await transporter.sendMail({
      from: process.env.LEADS_SMTP_FROM || process.env.SMTP_FROM || 'no-reply@danacorp.cl',
      to,
      subject: `Nueva cotización web AMU 253 — ${lead.nombre}`,
      text: [
        `Nombre: ${lead.nombre}`,
        `Email: ${lead.email}`,
        `Teléfono: ${lead.telefono}`,
        `RUT: ${lead.rut}`,
        `Tipología: ${lead.tipologia}`,
        `Rango de renta: ${lead.rangoRenta || '-'}`,
        `Mensaje: ${lead.mensaje || '-'}`,
        `Cliente: ${info.clientId}${info.duplicate ? ' (ya existía)' : ''}`,
        `Lead: ${info.leadId}`,
        `Ejecutivo asignado: ${info.ejecutivoNombre || '(sin asignar)'}`,
      ].join('\n'),
    });
  } catch (err) {
    console.error('[leads/amunategui253] no se pudo enviar el correo de aviso:', (err as Error).message);
  }
}

function clientIp(req: Request): string {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.trim()) return xf.split(',')[0].trim();
  if (Array.isArray(xf) && xf[0]) return String(xf[0]).split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function originPermitido(origin: string | undefined): boolean {
  if (!origin) return true;
  return (LEAD_CORS_ORIGINS as readonly string[]).includes(origin);
}

export function mountLeadsAmunategui(app: Express): void {
  const leadCors = cors({
    origin: [...LEAD_CORS_ORIGINS],
    methods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept'],
    credentials: false,
    maxAge: 86400,
  });

  const windowMs = Number(process.env.LEADS_RATE_WINDOW_MS || 10 * 60 * 1000);
  const max = Number(process.env.LEADS_RATE_MAX || 5);
  const leadLimiter = rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    // No activamos trust proxy global: leemos X-Forwarded-For a mano (nginx lo setea).
    keyGenerator: (req) => clientIp(req),
    validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
    message: { error: 'Hay demasiados envíos seguidos. Inténtalo en unos minutos.' },
  });

  const rejectOrigin = (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (origin && !originPermitido(origin)) {
      res.status(403).json({ error: 'Origen no permitido.' });
      return;
    }
    next();
  };

  const handleLead = async (req: Request, res: Response): Promise<void> => {
    await ensureLeadsWebSchema();
    await ensureLeadAssignmentSchema().catch((err) => {
      console.error('[reparto-leads] no se pudo asegurar users.recibe_leads:', (err as Error).message);
    });
    const body = (req.body || {}) as LeadAmunateguiBody;

    if (honeypotLleno(body)) {
      // Respuesta exitosa falsa: no revelar el trampa ni guardar nada.
      res.status(200).json({ ok: true });
      return;
    }

    const parsed = validarLeadAmunategui(body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    try {
      const saved = await persistirLeadAmunategui(parsed.lead, {
        ip: clientIp(req),
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
      });
      res.status(saved.duplicate ? 200 : 201).json({
        ok: true,
        id: saved.id,
        clientId: saved.clientId,
        duplicate: saved.duplicate,
      });
    } catch (err) {
      console.error('[leads/amunategui253] error al guardar:', (err as Error).message);
      res.status(500).json({ error: 'No pudimos registrar tu cotización. Inténtalo más tarde.' });
    }
  };

  // Se monta ANTES del CORS global en server.ts para que el preflight OPTIONS
  // de danacorp.cl no lo trague el cors() de la app interna.
  app.options('/api/leads/amunategui253', leadCors);
  app.post('/api/leads/amunategui253', leadCors, rejectOrigin, leadLimiter, handleLead);
}
