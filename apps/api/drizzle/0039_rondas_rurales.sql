-- 30/11/2026: rondas aparte para las carreras rurales (Tax Turístico). Sin valor
-- valen las de fábrica, así que no hace falta llenarla.
ALTER TABLE "dispatch_settings" ADD COLUMN "rondas_rurales" jsonb;