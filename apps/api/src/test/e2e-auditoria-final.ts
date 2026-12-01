import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import Redis from 'ioredis';

/**
 * Auditoría final (01/12/2026): los casos límite que pide la auditoría de
 * salida a producción, contra la API de verdad y con una flota de prueba
 * propia (códigos 9001–9104, placas CRG001–CRG104, como `carga.ts`).
 *
 *  1. Bordes exactos de las seis rondas (199,9 / 200 / 200,1 m y así).
 *  2. Cuarta ronda: 39,9 / 40 / 40,1 km, y que NO se abre si hubo a quién avisar.
 *  3. Cuarta ronda: cupo y margen que crecen en el relanzamiento; quien
 *     rechazó no la vuelve a recibir.
 *  4. Llegada a 149 / 150 / 151 m del punto.
 *  5. Elegibilidad que cambia entre la oferta y la aceptación.
 *  6. Aceptar dos veces la propia carrera.
 *  7. Aceptación simultánea con 2, 5, 10, 25, 50 y 104 conductores.
 *  8. Taxi fantasma al segundo: 14:59, 15:00, 15:01, 19:59, 20:00, 20:01,
 *     en pausa, en carrera y uno que recupera el GPS a tiempo.
 *  9. La bitácora no se puede modificar ni borrar.
 *
 * SOLO contra la base local: cierra todos los demás turnos al empezar.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-auditoria-final.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const PIN = '4821';
const CENTRO = { lat: 5.7803, lng: -73.1142 };
const SALITRE = { lat: 5.74792, lng: -73.11058 };
const R_REDIS = 6372.797560856;
const R_SHARED = 6371;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379', { keyPrefix: process.env.REDIS_PREFIX ?? 'tax:' });
const redisSinPrefijo = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379');

let fallos = 0;
const resultados: string[] = [];
function check(cond: boolean, msg: string, ctx?: unknown): void {
  resultados.push(`${cond ? 'APROBADO' : 'FALLIDO '} ${msg}`);
  if (cond) console.log(`  ok ${msg}`);
  else {
    fallos += 1;
    console.error(`  x ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx).slice(0, 600));
  }
}
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alNorte = (p: { lat: number; lng: number }, km: number, r = R_REDIS) => ({ lat: p.lat + ((km / r) * 180) / Math.PI, lng: p.lng });

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) {
    headers['x-api-key'] = API_KEY!;
    headers['idempotency-key'] = `auditoria-${randomUUID()}`;
  }
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, { method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'), headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const t = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    json = { raw: t };
  }
  return { status: r.status, body: json };
}

/** Aquí toda la flota sale de una IP; en la calle cada teléfono tiene la suya. */
async function sinLimite() {
  const claves = await redisSinPrefijo.keys('tax:rl:*');
  if (claves.length) await redisSinPrefijo.del(...claves);
}

interface C { code: string; plate: string; id: string; token: string }
const flota: C[] = [];

async function prepararFlota(n: number) {
  const base = await pool.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  for (let i = 0; i < n; i++) {
    const code = String(9001 + i);
    const plate = `CRG${String(i + 1).padStart(3, '0')}`;
    await pool.query(`insert into vehicles (id, plate, type, capacity) values ($1, $2, 'sedan', 4) on conflict (plate) do update set active = true`, [randomUUID(), plate]);
    await pool.query(
      `insert into drivers (id, code, name, phone, pin_hash, es_prueba) values ($1, $2, $3, $4, $5, true)
       on conflict (code) do update set active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, capacidades = '{}', pin_hash = excluded.pin_hash`,
      [randomUUID(), code, `Auditoría ${code}`, `+57319${code}000`, base.rows[0]!.pin_hash],
    );
    await pool.query(
      `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
       select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3 on conflict do nothing`,
      [randomUUID(), plate, code],
    );
    const { rows } = await pool.query<{ id: string }>('select id from drivers where code = $1', [code]);
    if (i % 20 === 0) await sinLimite();
    const login = await call('/v1/auth/driver', { body: { code, pin: PIN, device: 'auditoría', install: `auditoria-${code}` } });
    if (login.status >= 400) throw new Error(`${code} no entra: ${JSON.stringify(login.body)}`);
    flota.push({ code, plate, id: rows[0]!.id, token: (login.body as { token: string }).token });
  }
}

/**
 * Todos con turno abierto, disponibles y lejos (90 km) salvo que se les ubique.
 * Siempre la flota entera: un taxi que quedó ubicado en el escenario anterior
 * (3 km al norte de El Salitre cae a 0,7 km del Centro) cambia el siguiente.
 */
async function reiniciarFlota(_cuantos = flota.length) {
  const cuantos = flota.length;
  await sinLimite();
  await pool.query(`update drivers set suspendido_hasta = null, active = true where code between '9001' and '9104'`);
  await pool.query(`update vehicles set active = true where plate like 'CRG%'`);
  await Promise.all(
    flota.slice(0, cuantos).map(async (c) => {
      const me = await call('/v1/driver/rides/me', { token: c.token });
      const turno = (me.body as { shift?: unknown }).shift;
      if (!turno) {
        const a = await call('/v1/driver/shift/open', { token: c.token, body: { plate: c.plate } });
        if (a.status >= 400) throw new Error(`${c.code} no abre turno: ${JSON.stringify(a.body)}`);
      } else {
        await call('/v1/driver/shift/resume', { method: 'POST', token: c.token });
      }
      await ubicar(c, alNorte(CENTRO, 90));
    }),
  );
}

async function ubicar(c: C, p: { lat: number; lng: number }) {
  const r = await call('/v1/driver/position', { token: c.token, body: { point: p, accuracyMeters: 5 } });
  if (r.status >= 400) throw new Error(`posición de ${c.code}: ${JSON.stringify(r.body)}`);
}

async function crearCarrera(punto: { lat: number; lng: number }, nota: string) {
  const r = await call('/v1/rides', {
    apiKey: true,
    body: { customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: `Auditoría: ${nota}`, point: punto }, vehicleType: 'sedan', passengers: 1, notes: 'AUDITORIA' },
  });
  if (r.status >= 400) throw new Error(`no se creó la carrera (${nota}): ${JSON.stringify(r.body)}`);
  return (r.body as { id: string }).id;
}

const cancelar = (rideId: string) => call(`/v1/rides/${rideId}/cancel`, { apiKey: true, body: { reason: 'Fin de la prueba de auditoría' } });

async function ofertas(rideId: string) {
  const { rows } = await pool.query<{ driver_id: string; wave: number; intento: number; response: string }>(
    'select driver_id, wave, intento, response from ride_offers where ride_id = $1',
    [rideId],
  );
  return rows;
}

async function hasta(cond: () => Promise<boolean>, maxSeg: number) {
  for (let i = 0; i < maxSeg * 2; i++) {
    if (await cond()) return true;
    await esperar(500);
  }
  return false;
}

async function waveLog(rideId: string) {
  const { rows } = await pool.query<{ e: { wave: number; radiusKm: number | null; intento?: number }[] | null; status: string }>('select wave_log as e, status from rides where id = $1', [rideId]);
  return { log: rows[0]?.e ?? [], status: rows[0]!.status };
}

/* ------------------------------------------------------------------ 1 */
async function bordes(titulo: string, pickup: { lat: number; lng: number }, radios: number[], esperaSeg: number) {
  console.log(`\n${titulo}`);
  await reiniciarFlota(9);
  const casos: { km: number; c: C; quiere: number | undefined }[] = [];
  radios.forEach((radio, r) => {
    for (const d of [-0.0001, 0, 0.0001]) {
      const km = Math.round((radio + d) * 1e4) / 1e4;
      casos.push({ km, c: flota[casos.length]!, quiere: d <= 0 ? r + 1 : r + 2 <= 3 ? r + 2 : undefined });
    }
  });
  for (const caso of casos) await ubicar(caso.c, alNorte(pickup, caso.km));
  const ride = await crearCarrera(pickup, titulo);
  await hasta(async () => (await waveLog(ride)).status !== 'NOTIFIED' && (await waveLog(ride)).status !== 'PENDING', esperaSeg);
  const of = await ofertas(ride);
  for (const caso of casos) {
    const recibio = of.filter((o) => o.driver_id === caso.c.id && o.intento === 1).map((o) => o.wave);
    const primera = recibio.length ? Math.min(...recibio) : undefined;
    check(primera === caso.quiere, `${titulo.split(':')[0]}: taxi a ${(caso.km * 1000).toFixed(1)} m → ${caso.quiere ? `ronda ${caso.quiere}` : 'ninguna'}`, { recibio: primera ?? null });
  }
  await cancelar(ride);
}

async function main() {
  if (!API_KEY) throw new Error('Falta la clave de API');
  await pool.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id not in (select id from drivers where code between '9001' and '9104')`);
  await pool.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT' and code not between '9001' and '9104'`);
  await pool.query(`update rides set status = 'CANCELLED', cancel_reason = 'Limpieza de auditoría', finished_at = now() where status in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')`);
  await redis.del('geo:drivers');
  await sinLimite();
  console.log('Preparando 104 conductores de prueba…');
  await prepararFlota(104);
  await reiniciarFlota();
  console.log(`  ${flota.length} en turno`);

  await bordes('1a. Urbano (Centro): bordes de 0,2 · 0,5 · 1 km', CENTRO, [0.2, 0.5, 1], 120);
  await bordes('1b. Rural (El Salitre): bordes de 0,5 · 1 · 3 km', SALITRE, [0.5, 1, 3], 300);

  /* ---------------------------------------------------------------- 2 */
  console.log('\n2a. Cuarta ronda: límite de 40 km');
  await reiniciarFlota(3);
  const [a, b, c] = flota;
  await ubicar(a!, alNorte(CENTRO, 39.9));
  await ubicar(b!, alNorte(CENTRO, 40.0));
  await ubicar(c!, alNorte(CENTRO, 40.1));
  let ride = await crearCarrera(CENTRO, 'cuarta ronda 40 km');
  await hasta(async () => (await ofertas(ride)).some((o) => o.wave === 4), 20);
  let of = await ofertas(ride);
  check(of.some((o) => o.driver_id === a!.id && o.wave === 4), 'cuarta ronda: el taxi a 39,9 km recibe');
  check(of.some((o) => o.driver_id === b!.id && o.wave === 4), 'cuarta ronda: el taxi a 40,0 km recibe (el borde cuenta)');
  check(!of.some((o) => o.driver_id === c!.id), 'cuarta ronda: el taxi a 40,1 km nunca recibe', of);
  let { log } = await waveLog(ride);
  check(log.filter((e) => e.wave < 4).length === 3 && log.some((e) => e.wave === 4), 'pasó por las rondas 1, 2 y 3 antes de la cuarta', log);
  await cancelar(ride);

  console.log('\n2b. Cuarta ronda: NO se abre si hubo a quién avisar y nadie aceptó');
  await reiniciarFlota(2);
  await ubicar(flota[0]!, alNorte(CENTRO, 0.1));
  await ubicar(flota[1]!, alNorte(CENTRO, 5));
  ride = await crearCarrera(CENTRO, 'sin cuarta ronda');
  await hasta(async () => (await waveLog(ride)).status === 'UNASSIGNED', 120);
  ({ log } = await waveLog(ride));
  of = await ofertas(ride);
  check(!log.some((e) => e.wave === 4), 'no hubo cuarta ronda', log);
  check(!of.some((o) => o.driver_id === flota[1]!.id && (o.intento ?? 1) === 1), 'el taxi a 5 km no recibió en ese intento', of);
  await cancelar(ride);

  /* ---------------------------------------------------------------- 3 */
  console.log('\n3. Cuarta ronda: cupo y margen crecen en el relanzamiento; quien rechazó no vuelve');
  const distancias = [5.0, 5.2, 5.3, 5.5, 6.5, 7.5, 8.6];
  await reiniciarFlota(distancias.length);
  for (const [i, km] of distancias.entries()) await ubicar(flota[i]!, alNorte(CENTRO, km));
  ride = await crearCarrera(CENTRO, 'cuarta ronda crece');
  await hasta(async () => (await ofertas(ride)).some((o) => o.wave === 4), 20);
  of = await ofertas(ride);
  const enVuelta = (v: number) =>
    distancias.filter((_, i) => of.some((o) => o.driver_id === flota[i]!.id && o.wave === 4 && o.intento === v));
  check(JSON.stringify(enVuelta(1)) === JSON.stringify([5.0, 5.2, 5.3]), 'vuelta 1: los 3 más cercanos dentro de 1 km del primero (5,0 · 5,2 · 5,3)', enVuelta(1));
  const rechazo = await call(`/v1/driver/rides/${ride}/reject`, { method: 'POST', token: flota[1]!.token });
  check(rechazo.status < 300, 'el de 5,2 km rechaza', rechazo.body);
  // Vence la cuarta (40 s), queda sin asignar y se relanza sola (20 s).
  const relanzada = await hasta(async () => (await ofertas(ride)).some((o) => o.wave === 4 && o.intento === 2), 150);
  check(relanzada, 'se relanzó sola y abrió otra vez la cuarta ronda');
  of = await ofertas(ride);
  check(JSON.stringify(enVuelta(2)) === JSON.stringify([5.0, 5.3, 5.5, 6.5]), 'vuelta 2: margen 2 km y cupo 6 (5,0 · 5,3 · 5,5 · 6,5); el que rechazó no vuelve; 7,5 y 8,6 no', enVuelta(2));
  await cancelar(ride);

  /* ---------------------------------------------------------------- 4 */
  console.log('\n4. Llegada a 149 · 150 · 151 m del punto');
  for (const metros of [149, 150, 151]) {
    await reiniciarFlota(1);
    const yo = flota[0]!;
    await ubicar(yo, alNorte(CENTRO, 0.05));
    ride = await crearCarrera(CENTRO, `llegada ${metros}`);
    await hasta(async () => (await ofertas(ride)).length > 0, 15);
    const acepta = await call(`/v1/driver/rides/${ride}/accept`, { method: 'POST', token: yo.token });
    const llega = await call(`/v1/driver/rides/${ride}/arrived`, { method: 'POST', token: yo.token, body: { at: alNorte(CENTRO, metros / 1000, R_SHARED) } });
    const { rows } = await pool.query<{ note: string | null }>(`select note from ride_status_history where ride_id = $1 and to_status = 'DRIVER_ARRIVED'`, [ride]);
    const excepcion = (rows[0]?.note ?? '').startsWith('Excepción');
    check(acepta.status < 300 && llega.status < 300 && excepcion === metros > 150, `llegada a ${metros} m: ${metros > 150 ? 'se permite y queda anotada como excepción' : 'normal, sin excepción'}`, { nota: rows[0]?.note ?? null });
    await cancelar(ride);
  }

  /* ---------------------------------------------------------------- 5 */
  console.log('\n5. Elegibilidad que cambia entre la oferta y la aceptación');
  const casosEleg: [string, (c: C) => Promise<unknown>, string][] = [
    ['se pone en pausa', (c) => call('/v1/driver/shift/pause', { method: 'POST', token: c.token }), 'rechazada'],
    ['la oficina lo suspende', (c) => pool.query(`update drivers set suspendido_hasta = now() + interval '30 minutes' where id = $1`, [c.id]), 'DRIVER_SUSPENDED'],
    ['se desactiva su cuenta', (c) => pool.query(`update drivers set active = false where id = $1`, [c.id]), 'DRIVER_BUSY'],
    ['se desactiva su carro', (c) => pool.query(`update vehicles set active = false where plate = $1`, [c.plate]), 'DRIVER_BUSY'],
    ['cierra el turno', (c) => call('/v1/driver/shift/close', { method: 'POST', token: c.token }), 'rechazada'],
  ];
  for (const [que, hacer] of casosEleg) {
    await reiniciarFlota(1);
    const yo = flota[0]!;
    await ubicar(yo, alNorte(CENTRO, 0.05));
    ride = await crearCarrera(CENTRO, `elegibilidad: ${que}`);
    await hasta(async () => (await ofertas(ride)).length > 0, 15);
    await hacer(yo);
    const r = await call(`/v1/driver/rides/${ride}/accept`, { method: 'POST', token: yo.token });
    const { rows } = await pool.query<{ status: string; driver_id: string | null }>('select status, driver_id from rides where id = $1', [ride]);
    check(r.status >= 400 && rows[0]!.driver_id === null, `${que} con la oferta en pantalla → no puede aceptar (HTTP ${r.status} ${String(r.body.code ?? '')})`, rows[0]);
    await cancelar(ride);
  }

  /* ---------------------------------------------------------------- 6 */
  console.log('\n6. Aceptar dos veces la propia carrera (señal mala)');
  await reiniciarFlota(2);
  await ubicar(flota[0]!, alNorte(CENTRO, 0.05));
  ride = await crearCarrera(CENTRO, 'doble aceptar');
  await hasta(async () => (await ofertas(ride)).length > 0, 15);
  const r1 = await call(`/v1/driver/rides/${ride}/accept`, { method: 'POST', token: flota[0]!.token });
  const r2 = await call(`/v1/driver/rides/${ride}/accept`, { method: 'POST', token: flota[0]!.token });
  check(r1.status < 300 && r2.status < 300 && (r2.body as { driverId?: string }).driverId === flota[0]!.id, 'el segundo «Aceptar» confirma que ya es suya, no «otro la tomó»', { r1: r1.status, r2: r2.status, code: r2.body.code });
  await cancelar(ride);

  /* ---------------------------------------------------------------- 7 */
  console.log('\n7. Aceptación simultánea');
  for (const n of [2, 5, 10, 25, 50, 104]) {
    await reiniciarFlota(n);
    const grupo = flota.slice(0, n);
    for (const [i, c2] of grupo.entries()) await ubicar(c2, alNorte(CENTRO, 0.01 + (i % 15) * 0.01));
    ride = await crearCarrera(CENTRO, `simultánea ${n}`);
    await hasta(async () => (await ofertas(ride)).length >= n, 20);
    await sinLimite();
    const respuestas = await Promise.all(grupo.map((c2) => call(`/v1/driver/rides/${ride}/accept`, { method: 'POST', token: c2.token })));
    const ganadores = respuestas.filter((x) => x.status < 300).length;
    const { rows } = await pool.query<{ status: string; driver_id: string }>('select status, driver_id from rides where id = $1', [ride]);
    const { rows: activas } = await pool.query<{ n: number }>(`select count(*)::int as n from rides where driver_id = $1 and status in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')`, [rows[0]!.driver_id]);
    const { rows: vivas } = await pool.query<{ n: number }>(`select count(*)::int as n from ride_offers where ride_id = $1 and response = 'pending'`, [ride]);
    check(ganadores === 1 && rows[0]!.status === 'ASSIGNED' && activas[0]!.n === 1 && vivas[0]!.n === 0, `${n} aceptan a la vez → 1 ganador, ${n - 1} rechazados, sin ofertas vivas`, { ganadores, codigos: [...new Set(respuestas.map((x) => x.status))], vivas: vivas[0]!.n });
    await cancelar(ride);
    await esperar(500);
  }
  const { rows: colgados } = await pool.query<{ n: number }>(`select count(*)::int as n from drivers where status = 'ON_RIDE' and code between '9001' and '9104'`);
  check(colgados[0]!.n === 0, 'después de todo, ningún conductor quedó «en carrera»', colgados[0]);

  /* ---------------------------------------------------------------- 8 */
  console.log('\n8. Taxi fantasma al segundo exacto');
  await reiniciarFlota(10);
  const edades: [string, number][] = [
    ['14:59', 14 * 60 + 59], ['15:00', 15 * 60], ['15:01', 15 * 60 + 1],
    ['19:59', 19 * 60 + 59], ['20:00', 20 * 60], ['20:01', 20 * 60 + 1],
    ['en pausa 20:30', 20 * 60 + 30], ['en carrera 25:00', 25 * 60], ['recupera el GPS a tiempo', 19 * 60 + 30],
  ];
  const f = flota.slice(0, edades.length);
  for (const [i, c2] of f.entries()) await ubicar(c2, alNorte(CENTRO, 0.3 + i * 0.05));
  await call('/v1/driver/shift/pause', { method: 'POST', token: f[6]!.token });
  // El de «en carrera» toma una de verdad.
  await ubicar(f[7]!, alNorte(CENTRO, 0.01));
  ride = await crearCarrera(CENTRO, 'fantasma en carrera');
  await hasta(async () => (await ofertas(ride)).some((o) => o.driver_id === f[7]!.id), 15);
  await call(`/v1/driver/rides/${ride}/accept`, { method: 'POST', token: f[7]!.token });
  const turnos = new Map<string, string>();
  for (const c2 of f) {
    const { rows } = await pool.query<{ id: string }>('select id from driver_shifts where driver_id = $1 and ended_at is null', [c2.id]);
    turnos.set(c2.id, rows[0]!.id);
  }
  // El próximo barrido (BullMQ guarda su hora).
  const repeticiones = (await redisSinPrefijo.call('zrange', 'tax:bull:dispatch:repeat', '0', '-1', 'WITHSCORES')) as string[];
  let proximo = Number(repeticiones[1]);
  while (proximo - Date.now() < 8000) proximo += 60_000;
  console.log(`   próximo barrido en ${Math.round((proximo - Date.now()) / 1000)} s`);
  await esperar(proximo - Date.now() - 5000);
  for (const [i, c2] of f.entries()) {
    const ultima = new Date(proximo - edades[i]![1] * 1000);
    await pool.query(`update driver_shifts set started_at = $2::timestamptz - interval '1 minute' where id = $1`, [turnos.get(c2.id), ultima]);
    await pool.query(`update driver_positions set recorded_at = $2 where driver_id = $1 and recorded_at > $2`, [c2.id, ultima]);
    await redis.hset(`driver:${c2.id}:meta`, 'at', String(ultima.getTime()));
  }
  // El último recupera el GPS dos segundos antes del barrido.
  await esperar(proximo - Date.now() - 2000);
  await ubicar(f[8]!, alNorte(CENTRO, 0.7));
  await esperar(proximo - Date.now() + 4000);
  for (const [i, c2] of f.entries()) {
    const [nombre, seg] = edades[i]!;
    // KEYS no lleva el prefijo automático de ioredis: va escrito.
    const aviso = (await redis.keys(`tax:turno:aviso:${turnos.get(c2.id)}:*`)).length > 0;
    const sigue = (await pool.query('select 1 from driver_shifts where id = $1 and ended_at is null', [turnos.get(c2.id)])).rowCount === 1;
    if (nombre.startsWith('en carrera')) check(sigue, `${nombre}: nunca se cierra con una carrera en curso`, { aviso, sigue });
    else if (nombre.startsWith('recupera')) check(sigue && !aviso, `${nombre}: ni aviso ni cierre`, { aviso, sigue });
    else if (seg < 15 * 60) check(!aviso && sigue, `${nombre}: nada`, { aviso, sigue });
    else if (seg < 20 * 60) check(aviso && sigue, `${nombre}: aviso y sigue en turno`, { aviso, sigue });
    else {
      const { rows } = await pool.query<{ ended_at: Date }>('select ended_at from driver_shifts where id = $1', [turnos.get(c2.id)]);
      const fin = rows[0]!.ended_at;
      const esperada = proximo - seg * 1000;
      check(!sigue && Math.abs(fin.getTime() - esperada) < 1500, `${nombre}: turno cerrado, terminado a la hora de la última ubicación`, { sigue, fin, esperada: new Date(esperada) });
    }
  }
  await cancelar(ride);

  /* ---------------------------------------------------------------- 9 */
  console.log('\n9. La bitácora es de solo inserción');
  const upd = await pool.query(`update audit_log set action = 'alterado' where ctid = (select ctid from audit_log limit 1)`).then(() => 'permitido', (e: Error) => e.message);
  const del = await pool.query(`delete from audit_log where ctid = (select ctid from audit_log limit 1)`).then(() => 'permitido', (e: Error) => e.message);
  check(upd !== 'permitido', `UPDATE en la bitácora se rechaza (${upd.slice(0, 70)})`);
  check(del !== 'permitido', `DELETE en la bitácora se rechaza (${del.slice(0, 70)})`);

  console.log(`\n${resultados.filter((r) => r.startsWith('APROBADO')).length} aprobadas · ${fallos} fallidas`);
  if (fallos) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.query(`update rides set status = 'CANCELLED', cancel_reason = 'Limpieza de auditoría', finished_at = now() where notes = 'AUDITORIA' and status in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS','UNASSIGNED')`).catch(() => undefined);
    await pool.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id in (select id from drivers where code between '9001' and '9104')`).catch(() => undefined);
    await pool.query(`update drivers set status = 'OFF_SHIFT', active = false, suspendido_hasta = null where code between '9001' and '9104'`).catch(() => undefined);
    await pool.query(`update vehicles set active = true where plate like 'CRG%'`).catch(() => undefined);
    await pool.end();
    redis.disconnect();
    redisSinPrefijo.disconnect();
  });
