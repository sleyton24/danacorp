-- Idempotente: se puede correr más de una vez. No borra datos.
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
ALTER TABLE leads_web OWNER TO danacorp;
