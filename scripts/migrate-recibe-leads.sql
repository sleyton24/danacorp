-- Reparto de leads web: marca de "recibe leads" por usuario.
-- Idempotente (se puede correr más de una vez) y NO cambia datos: todas las filas existentes
-- quedan en false, o sea nadie entra al turno hasta que un Admin lo marque en Admin · Perfiles.
-- (El servidor corre este mismo ALTER al arrancar; este archivo sirve para aplicarlo a mano antes.)
ALTER TABLE users ADD COLUMN IF NOT EXISTS recibe_leads BOOLEAN NOT NULL DEFAULT false;
