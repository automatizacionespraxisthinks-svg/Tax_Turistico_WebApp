CREATE TABLE "ride_code_counters" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
-- El año en curso sigue donde iba (01/12/2026): ni repite ni salta números.
-- Arranca en el mayor entre la secuencia de antes y el último código de este
-- año que ya existe. Los años siguientes empiezan solos en 1.
INSERT INTO "ride_code_counters" ("year", "last")
SELECT extract(year from now() at time zone 'America/Bogota')::int,
       greatest(
         coalesce((SELECT last_value FROM ride_code_seq WHERE is_called), 0),
         coalesce((
           SELECT max(substring(code from '([0-9]+)$')::int) FROM rides
            WHERE code LIKE 'R-' || extract(year from now() at time zone 'America/Bogota')::int || '-%'
         ), 0)
       )
ON CONFLICT ("year") DO NOTHING;
