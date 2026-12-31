-- Tabla mínima de estado del sistema para /api/status
-- El barrido del cron guarda aquí su último timestamp (key: 'last_sweep_at')
-- Ejecutar una vez en Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS system_status (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
