-- 30/11/2026: rondas aparte para las carreras rurales (Tax Turístico). Sin valor
-- valen las de fábrica (5, 10 y 20 km), así que no hace falta llenarla.
ALTER TABLE "dispatch_settings" ADD COLUMN "rondas_rurales" jsonb;