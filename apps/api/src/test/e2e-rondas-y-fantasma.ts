import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { hashSecret } from '../common/crypto';

/**
 * Las rondas oficiales de Tax Turístico (01/12/2026) y el taxi fantasma,
 * contra la API de verdad y con conductores de prueba propios (971–978):
 *
 *  1. Límites exactos en el mismo GEOSEARCH que usa el despacho: un punto
 *     5 m antes del borde entra, uno en el borde entra, uno 5 m después no.
 *  2. Despacho urbano: taxis a 0,1 · 0,2 · 0,3 · 0,4 · 0,5 · 0,8 · 1 · 1,2 km
 *     del Centro. Ronda 1 (0,2 km), 2 (0,5 km), 3 (1 km); el de 1,2 nunca.
 *  3. Despacho rural (vereda El Salitre): 0,3 · 0,5 · 0,7 · 1 · 1,5 · 3 ·
 *     3,5 km. Ronda 1 (0,5 km), 2 (1 km), 3 (3 km); el de 3,5 nunca.
 *  4. Sin nadie en las tres rondas: la cuarta («los más cercanos») avisa al
 *     de 5 km y no al de 41 km (tope de 40 km).
 *  5. Dos conductores aceptan a la vez: se la lleva uno solo.
 *  6. Taxi fantasma: 14 min sin ubicación, nada; 15 y 19, aviso sin cierre;
 *     20 y 21, turno cerrado.
 *
 * Deja todos los demás turnos cerrados al empezar: es para la base local.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-rondas-y-fantasma.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const PIN = '4821';
const CENTRO = { lat: 5.7803, lng: -73.1142 };
const SALITRE = { lat: 5.74792, lng: -73.11058 };
/** El radio de la Tierra que usa Redis en GEOSEARCH/GEODIST. */
const R_KM = 6372.797560856;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379', {
  keyPrefix: process.env.REDIS_PREFIX ?? 'tax:',
});

let fallos = 0;
function check(cond: boolean, msg: string, ctx?: unknown): void {
  if (cond) console.log(`  ok ${msg}`);
  else {
    fallos += 1;
    console.error(`  x ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
  }
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** El punto a `km` al norte: sobre un meridiano la distancia haversine es exacta. */
const alNorte = (p: { lat: number; lng: number }, km: number) => ({
  lat: p.lat + ((km / R_KM) * 180) / Math.PI,
  lng: p.lng,
});

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) {
    headers['x-api-key'] = API_KEY!;
    headers['idempotency-key'] = `rondas-${Date.now()}-${Math.random()}`;
  }
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    json = { raw: t };
  }
  return { status: r.status, body: json };
}

interface Conductor {
  code: string;
  plate: string;
  id: string;
  token: string;
}

async function prepararConductor(n: number): Promise<Conductor> {
  const code = String(970 + n);
  const plate = `ZRP${String(970 + n)}`;
  const { rows } = await pool.query<{ id: string }>('select id from drivers where code = $1', [code]);
  if (rows.length === 0) {
    execFileSync(
      process.execPath,
      ['dist/cli/crear-conductor.js', code, `Prueba rondas ${n}`, `+5731000009${String(n).padStart(2, '0')}`, plate, 'sedan'],
      { stdio: 'pipe' },
    );
  }
  // El PIN de desarrollo, para poder entrar: es la base local.
  await pool.query('update drivers set pin_hash = $2, failed_attempts = 0, locked_until = null where code = $1', [
    code,
    await hashSecret(PIN),
  ]);
  const { rows: fila } = await pool.query<{ id: string }>('select id from drivers where code = $1', [code]);
  const login = await call('/v1/auth/driver', {
    body: { code, pin: PIN, device: 'prueba rondas', install: `rondas-${code}` },
  });
  if (login.status >= 400) throw new Error(`conductor ${code} no entra: ${JSON.stringify(login.body)}`);
  const token = (login.body as { token: string }).token;
  await call('/v1/driver/shift/close', { method: 'POST', token });
  const abre = await call('/v1/driver/shift/open', { token, body: { plate } });
  if (abre.status >= 400) throw new Error(`conductor ${code} no abre turno: ${JSON.stringify(abre.body)}`);
  return { code, plate, id: fila[0]!.id, token };
}

async function ubicar(c: Conductor, p: { lat: number; lng: number }) {
  const r = await call('/v1/driver/position', { token: c.token, body: { point: p, accuracyMeters: 8 } });
  if (r.status >= 400) throw new Error(`posición de ${c.code}: ${JSON.stringify(r.body)}`);
}

async function crearCarrera(punto: { lat: number; lng: number }, nota: string) {
  const r = await call('/v1/rides', {
    apiKey: true,
    body: {
      customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      pickup: { text: `Prueba de rondas: ${nota}`, point: punto },
      vehicleType: 'sedan',
      passengers: 1,
      notes: 'PRUEBA RONDAS',
    },
  });
  if (r.status >= 400) throw new Error(`no se creó la carrera: ${JSON.stringify(r.body)}`);
  return (r.body as { id: string }).id;
}

/** Ronda en la que cada conductor recibió la oferta, en el primer intento. */
async function rondasDe(rideId: string): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ driver_id: string; wave: number }>(
    'select driver_id, min(wave) as wave from ride_offers where ride_id = $1 and coalesce(intento, 1) = 1 group by driver_id',
    [rideId],
  );
  return new Map(rows.map((r) => [r.driver_id, Number(r.wave)]));
}

async function esperarRonda(rideId: string, ronda: number, maxSeg: number) {
  for (let i = 0; i < maxSeg; i++) {
    const { rows } = await pool.query<{ w: number | null }>(
      `select max((e->>'wave')::int) as w from rides, jsonb_array_elements(coalesce(wave_log, '[]'::jsonb)) e where rides.id = $1`,
      [rideId],
    );
    const { rows: st } = await pool.query<{ status: string }>('select status from rides where id = $1', [rideId]);
    if ((rows[0]?.w ?? 0) >= ronda || !['PENDING', 'NOTIFIED'].includes(st[0]!.status)) return;
    await esperar(1000);
  }
}

async function cancelar(rideId: string) {
  await call(`/v1/rides/${rideId}/cancel`, { apiKey: true, body: { reason: 'Prueba de rondas terminada' } });
}

async function escenario(
  titulo: string,
  pickup: { lat: number; lng: number },
  conductores: Conductor[],
  distancias: number[],
  esperado: (km: number) => number | undefined,
  segundos: number,
) {
  console.log(`\n${titulo}`);
  for (const [i, km] of distancias.entries()) await ubicar(conductores[i]!, alNorte(pickup, km));
  // Los que sobran, lejos: que no entren en ninguna ronda.
  for (const c of conductores.slice(distancias.length)) await ubicar(c, alNorte(pickup, 90));
  const rideId = await crearCarrera(pickup, titulo);
  await esperarRonda(rideId, 4, segundos);
  const rondas = await rondasDe(rideId);
  for (const [i, km] of distancias.entries()) {
    const real = rondas.get(conductores[i]!.id);
    const quiere = esperado(km);
    check(real === quiere, `taxi a ${String(km).replace('.', ',')} km → ${quiere ? `ronda ${quiere}` : 'ninguna ronda'}`, { recibio: real ?? null });
  }
  const { rows } = await pool.query<{ e: unknown }>(`select wave_log as e from rides where id = $1`, [rideId]);
  const log = (rows[0]?.e ?? []) as { wave: number; radiusKm: number | null }[];
  console.log(`   rondas registradas: ${log.map((e) => `${e.wave}:${e.radiusKm ?? '—'} km`).join(' · ')}`);
  await cancelar(rideId);
  return log;
}

async function main(): Promise<void> {
  if (!API_KEY) throw new Error('Falta la clave de API');
  // Los ajustes vigentes, guardados o de fábrica, son los oficiales.
  const vigentes = (await call('/v1/admin/dispatch')).status; // sin sesión: 401, solo comprueba que existe
  const { rows: aj } = await pool.query<{ u: number[] | null; r: number[] | null }>(
    `select (select array_agg((e->>'radiusKm')::float order by (e->>'wave')::int) from jsonb_array_elements(rondas) e) as u,
            (select array_agg((e->>'radiusKm')::float order by (e->>'wave')::int) from jsonb_array_elements(rondas_rurales) e) as r
       from dispatch_settings limit 1`,
  );
  const urbanas = aj[0]?.u ?? [0.2, 0.5, 1];
  const rurales = aj[0]?.r ?? [0.5, 1, 3];
  check(vigentes === 401, 'los ajustes del despacho piden sesión de oficina');
  check(urbanas.join() === '0.2,0.5,1', `rondas urbanas vigentes 0,2 · 0,5 · 1 km${aj.length ? ' (guardadas)' : ' (de fábrica)'}`, urbanas);
  check(rurales.join() === '0.5,1,3', `rondas rurales vigentes 0,5 · 1 · 3 km${aj.length ? ' (guardadas)' : ' (de fábrica)'}`, rurales);

  // Los demás turnos, cerrados: solo cuentan los de esta prueba.
  await pool.query(
    `update driver_shifts set ended_at = now() where ended_at is null and driver_id not in (select id from drivers where code between '971' and '979')`,
  );
  await pool.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT' and code not between '971' and '979'`);
  await redis.del('geo:drivers');

  console.log('1. Límites exactos en GEOSEARCH (el mismo cálculo y la misma holgura de 1 m del despacho)');
  const clave = 'prueba:limites';
  await redis.del(clave);
  await redis.geoadd(clave, CENTRO.lng, CENTRO.lat, 'origen');
  for (const radio of [0.2, 0.5, 1, 3]) {
    for (const [nombre, d] of [['5 m antes', radio - 0.005], ['en el borde', radio], ['5 m después', radio + 0.005]] as const) {
      const p = alNorte(CENTRO, d);
      const id = `${radio}-${nombre}`;
      await redis.geoadd(clave, p.lng, p.lat, id);
      const guardada = Number(await redis.geodist(clave, 'origen', id, 'M'));
      // Igual que `findCandidates`: el radio de la ronda más un metro.
      const dentro = ((await redis.geosearch(clave, 'FROMLONLAT', CENTRO.lng, CENTRO.lat, 'BYRADIUS', radio + 0.001, 'km')) as string[]).includes(id);
      const quiere = nombre !== '5 m después';
      check(dentro === quiere, `${radio} km, ${nombre} (Redis lo guardó a ${guardada.toFixed(2)} m) → ${quiere ? 'entra' : 'no entra'}`);
    }
  }
  await redis.del(clave);

  const conductores: Conductor[] = [];
  for (let n = 1; n <= 8; n++) conductores.push(await prepararConductor(n));

  await escenario(
    '2. Despacho urbano (Centro): rondas de 0,2 · 0,5 · 1 km',
    CENTRO,
    conductores,
    [0.1, 0.2, 0.3, 0.4, 0.5, 0.8, 1, 1.2],
    (km) => (km <= 0.2 ? 1 : km <= 0.5 ? 2 : km <= 1 ? 3 : undefined),
    130,
  );

  await escenario(
    '3. Despacho rural (vereda El Salitre): rondas de 0,5 · 1 · 3 km',
    SALITRE,
    conductores,
    [0.3, 0.5, 0.7, 1, 1.5, 3, 3.5],
    (km) => (km <= 0.5 ? 1 : km <= 1 ? 2 : km <= 3 ? 3 : undefined),
    320,
  );

  const lejos = await escenario(
    '4. Nadie en las tres rondas urbanas: la cuarta avisa al más cercano, hasta 40 km',
    CENTRO,
    conductores,
    [5, 41],
    (km) => (km <= 40 ? 4 : undefined),
    60,
  );
  check(lejos.some((e) => e.wave === 4), 'se abrió la cuarta ronda («los más cercanos»)', lejos);
  check(lejos.filter((e) => e.wave < 4).every((e) => e.radiusKm !== null), 'antes pasó por las tres rondas, sin saltárselas', lejos);

  console.log('\n5. Dos conductores aceptan a la vez');
  const [a, b] = conductores;
  await ubicar(a!, alNorte(CENTRO, 0.05));
  await ubicar(b!, alNorte(CENTRO, 0.1));
  for (const c of conductores.slice(2)) await ubicar(c, alNorte(CENTRO, 90));
  const carrera = await crearCarrera(CENTRO, 'aceptación simultánea');
  await esperarRonda(carrera, 1, 15);
  const [ra, rb] = await Promise.all([
    call(`/v1/driver/rides/${carrera}/accept`, { method: 'POST', token: a!.token }),
    call(`/v1/driver/rides/${carrera}/accept`, { method: 'POST', token: b!.token }),
  ]);
  const ganadores = [ra, rb].filter((r) => r.status < 300).length;
  check(ganadores === 1, 'solo uno queda con la carrera', { a: ra.status, b: rb.status });
  const { rows: asig } = await pool.query<{ driver_id: string; status: string }>('select driver_id, status from rides where id = $1', [carrera]);
  check(asig[0]!.status === 'ASSIGNED' && [a!.id, b!.id].includes(asig[0]!.driver_id), 'la carrera queda asignada a ese conductor', asig[0]);
  await cancelar(carrera);
  await esperar(1500);
  const { rows: libres } = await pool.query<{ code: string; status: string }>(
    `select code, status from drivers where id = any($1)`,
    [[a!.id, b!.id]],
  );
  check(libres.every((d) => d.status === 'AVAILABLE'), 'al cancelarla, los dos quedan disponibles', libres);

  console.log('\n6. Taxi fantasma: 14 · 15 · 19 · 20 · 21 min sin ubicación');
  const minutos = [14, 15, 19, 20, 21];
  const fantasmas = conductores.slice(0, minutos.length);
  const turnos = new Map<string, string>();
  for (const [i, c] of fantasmas.entries()) {
    await ubicar(c, alNorte(CENTRO, 0.3 + i * 0.1));
    const { rows } = await pool.query<{ id: string }>('select id from driver_shifts where driver_id = $1 and ended_at is null', [c.id]);
    turnos.set(c.id, rows[0]!.id);
  }
  // Se atrasan todos juntos y se mira justo después del siguiente barrido
  // (cada minuto): en ese barrido cada uno lleva entre N y N+1 minutos.
  for (const [i, c] of fantasmas.entries()) {
    const cuando = new Date(Date.now() - minutos[i]! * 60_000);
    await pool.query(`update driver_shifts set started_at = $2::timestamptz - interval '1 minute' where id = $1`, [turnos.get(c.id), cuando]);
    await pool.query(`update driver_positions set recorded_at = $2 where driver_id = $1 and recorded_at > $2`, [c.id, cuando]);
    await redis.hset(`driver:${c.id}:meta`, 'at', String(cuando.getTime()));
  }
  const abierto = async (c: Conductor) =>
    (await pool.query('select 1 from driver_shifts where id = $1 and ended_at is null', [turnos.get(c.id)])).rowCount === 1;
  let barrido = false;
  for (let i = 0; i < 75 && !barrido; i++) {
    barrido = !(await abierto(fantasmas[4]!));
    if (!barrido) await esperar(1000);
  }
  check(barrido, 'pasó un barrido (el de 21 min se cerró)');
  for (const [i, c] of fantasmas.entries()) {
    const m = minutos[i]!;
    const aviso = (await redis.keys(`tax:turno:aviso:${turnos.get(c.id)}:*`)).length > 0;
    const sigue = await abierto(c);
    if (m < 15) check(!aviso && sigue, `${m} min: sin aviso y en turno`, { aviso, sigue });
    else if (m < 20) check(aviso && sigue, `${m} min: aviso preventivo y sigue en turno`, { aviso, sigue });
    else check(!sigue, `${m} min: turno cerrado`, { aviso, sigue });
  }
  const cerrados = fantasmas.slice(3);
  const { rows: estado } = await pool.query<{ code: string; status: string }>('select code, status from drivers where id = any($1)', [cerrados.map((c) => c.id)]);
  check(estado.every((d) => d.status === 'OFF_SHIFT'), 'los cerrados quedan fuera de turno', estado);
  for (const c of cerrados) {
    const me = await call('/v1/driver/rides/me', { token: c.token });
    check(String((me.body as { turnoCerrado?: string }).turnoCerrado ?? '').includes('sin enviar ubicación'), `${c.code} ve el motivo al abrir la aplicación`, me.body);
    const otra = await call('/v1/driver/shift/open', { token: c.token, body: { plate: c.plate } });
    check(otra.status < 400, `${c.code} vuelve a abrir turno sin entrar de nuevo`, otra.body);
  }

  console.log('\n7. Lecturas inválidas no renuevan la ubicación');
  const c = cerrados[0]!;
  const antes = await redis.hget(`driver:${c.id}:meta`, 'at');
  const nula = await call('/v1/driver/position', { token: c.token, body: { point: { lat: 0, lng: 0 } } });
  check(nula.status === 400, 'la posición 0,0 se rechaza', nula);
  const fuera = await call('/v1/driver/position', { token: c.token, body: { point: { lat: 95, lng: -73 } } });
  check(fuera.status === 400, 'una latitud imposible se rechaza', fuera);
  check((await redis.hget(`driver:${c.id}:meta`, 'at')) === antes, 'y la hora de la última ubicación no cambia');

  console.log(fallos ? `\n${fallos} comprobaciones fallaron.` : '\nTodo bien.');
  if (fallos) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.query(`update driver_shifts set ended_at = now() where ended_at is null and driver_id in (select id from drivers where code between '971' and '979')`).catch(() => {});
    await pool.query(`update drivers set status = 'OFF_SHIFT' where code between '971' and '979'`).catch(() => {});
    await pool.end();
    redis.disconnect();
  });
