import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { consultaParaGoogle, esquinaDeLaCuadra, esquinaSiguienteDeLaCuadra, haversineKm, leerDireccion } from '@tax/shared';
import { GeocodingService, puntoSobreLaCuadra } from '../modules/pricing/geocoding.service';
import type { ZonesService } from '../modules/pricing/zones.service';

/**
 * La esquina de la cuadra (02/12/2026). En Paipa Google casi nunca tiene el
 * número de la casa: «Calle 19 a # 17 b 15» quedaba «sin ubicar» y el taxi se
 * buscaba desde el centro. Ahora, si la puerta no aparece, se pregunta por el
 * cruce de esa cuadra, y una esquina se le escribe a Google con «&».
 */

const CAJA = { south: 5.703, west: -73.205, north: 5.837, east: -73.046 };
const ESQUINA = { lat: 5.7765, lng: -73.1163 };

const zonas = {
  boundingBox: () => CAJA,
  classify: () => ({ id: 'z1', name: 'Centro' }),
} as unknown as ZonesService;

function hacerRedis(almacen = new Map<string, string>()) {
  return {
    get: async (k: string) => almacen.get(k) ?? null,
    set: async (k: string, v: string) => {
      almacen.set(k, v);
      return 'OK';
    },
    hgetall: async () => ({}),
    multi: () => {
      const m = { hincrby: () => m, expire: () => m, exec: async () => [] };
      return m;
    },
  } as unknown as Redis;
}

/** Google de mentira: contesta según lo que se le pregunta. */
function google(contestar: (pregunta: string) => unknown) {
  const preguntas: string[] = [];
  const fetch = vi.fn(async (url: URL | string) => {
    const pregunta = new URL(String(url)).searchParams.get('address') ?? '';
    preguntas.push(pregunta);
    return { ok: true, status: 200, json: async () => contestar(pregunta) };
  });
  return { fetch: fetch as never, preguntas };
}

const NADA = { status: 'ZERO_RESULTS', results: [] };
const CALLE_ENTERA = {
  status: 'OK',
  results: [{ types: ['route'], formatted_address: 'Cl. 19a, Paipa, Boyacá', geometry: { location: { lat: 5.78, lng: -73.11 }, location_type: 'GEOMETRIC_CENTER' } }],
};
const cruce = (rutaLarga: string, direccion = 'Cl. 19a & Cra. 17b, Paipa, Boyacá, Colombia') => ({
  status: 'OK',
  results: [
    {
      types: ['intersection'],
      formatted_address: direccion,
      address_components: [
        { long_name: rutaLarga, short_name: rutaLarga, types: ['route'] },
        { long_name: 'Paipa', short_name: 'Paipa', types: ['locality', 'political'] },
      ],
      geometry: { location: ESQUINA, location_type: 'GEOMETRIC_CENTER' },
    },
  ],
});

/** La misma respuesta de cruce, en otro punto. */
const conPunto = (respuesta: ReturnType<typeof cruce>, punto: { lat: number; lng: number }) => {
  respuesta.results[0]!.geometry.location = punto;
  return respuesta;
};

const fetchOriginal = globalThis.fetch;

describe('direcciones · esquina de la cuadra', () => {
  it('«Calle 19 a # 17 b 15» → esquina «calle 19a con carrera 17b»', () => {
    const e = esquinaDeLaCuadra(leerDireccion('Calle 19 a # 17 b 15 casa 16 mz G')!);
    expect(e?.nucleo).toBe('calle 19a con carrera 17b');
  });

  it('la carrera cruza con la calle', () => {
    expect(esquinaDeLaCuadra(leerDireccion('Cra 24 A 30 59, San Felipe')!)?.nucleo).toBe('carrera 24a con calle 30');
  });

  it('sin saber qué vía cruza (diagonal) no se inventa la esquina', () => {
    expect(esquinaDeLaCuadra(leerDireccion('Diagonal 3 # 5-10')!)).toBeNull();
  });

  it('con «sur» no se inventa la esquina (caería en la vía del norte)', () => {
    expect(esquinaDeLaCuadra(leerDireccion('Calle 12 # 10-15 sur')!)).toBeNull();
  });

  it('con «bis» en el cruce no se inventa la esquina (sería la cuadra de al lado)', () => {
    const l = leerDireccion('Calle 19 # 17 bis-15')!;
    expect(l.cruce).toEqual({ numero: 17, bis: true });
    expect(l.puerta).toBe(15);
    expect(esquinaDeLaCuadra(l)).toBeNull();
  });

  it('el «bis» no cambia cómo se lee la puerta ni el «sur»', () => {
    expect(leerDireccion('Calle 12 # 10-15 sur')).toMatchObject({ cruce: { numero: 10 }, puerta: 15, via: { cardinal: 'sur' } });
    expect(leerDireccion('Carrera 11a # 14b-20')).toMatchObject({ cruce: { numero: 14, letra: 'b' }, puerta: 20 });
  });

  it('la esquina siguiente de «Calle 19A # 17B-15» es la Carrera 18 (hacia donde crecen los números)', () => {
    expect(esquinaSiguienteDeLaCuadra(leerDireccion('Calle 19A # 17B-15')!)?.nucleo).toBe('calle 19a con carrera 18');
    expect(esquinaSiguienteDeLaCuadra(leerDireccion('Calle 12 # 10-15 sur')!)).toBeNull();
  });

  it('el punto dentro de la cuadra: a los metros pedidos, sin pasar de la otra esquina', () => {
    const a = { lat: 5.7765, lng: -73.1163 };
    const b = { lat: 5.7765, lng: -73.1154 }; // ~100 m
    const m = (p: { lat: number; lng: number }, q: { lat: number; lng: number }) => haversineKm(p, q) * 1000;
    expect(m(puntoSobreLaCuadra(a, b, 15)!, a)).toBeCloseTo(15, 0);
    expect(m(puntoSobreLaCuadra(a, b, 150)!, b)).toBeLessThan(1); // número mayor que la cuadra: no pasa de la otra esquina
    expect(puntoSobreLaCuadra(a, b, 250)).toBeNull(); // número de vereda: se queda en la esquina
    expect(puntoSobreLaCuadra(a, a, 15)).toBeNull();
    expect(puntoSobreLaCuadra(a, { lat: 5.7765, lng: -73.1063 }, 15)).toBeNull(); // ~1,1 km
  });

  it('a Google una esquina se le escribe con «&»', () => {
    expect(consultaParaGoogle('carrera 19 con calle 26')).toBe('carrera 19 & calle 26');
    expect(consultaParaGoogle('calle 19a # 17b-15')).toBe('calle 19a # 17b-15');
  });
});

describe('GeocodingService · esquina de la cuadra', () => {
  beforeEach(() => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'clave-de-prueba-suficientemente-larga';
  });
  afterEach(() => {
    globalThis.fetch = fetchOriginal;
    vi.restoreAllMocks();
  });

  it('la puerta no aparece y la esquina sí (pero no la siguiente): queda en la esquina, marcada como aproximada', async () => {
    const g = google((p) => (p.includes(' con carrera 17b') ? cruce('Calle 19A') : NADA));
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19 a # 17 b 15 casa 16 mz G');
    expect(r).not.toBeNull();
    expect(r!.point).toEqual(ESQUINA);
    expect(r!.exacta).toBe(false);
    expect(r!.aproximada).toBe('esquina');
    expect(g.preguntas).toEqual([
      'calle 19a # 17b-15, Paipa, Boyacá, Colombia',
      'calle 19a con carrera 17b, Paipa, Boyacá, Colombia',
      'calle 19a con carrera 18, Paipa, Boyacá, Colombia',
      'calle 19a & carrera 18, Paipa, Boyacá, Colombia',
    ]);
  });

  it('con las dos esquinas de la cuadra, la casa queda a «puerta» metros de la primera (el caso real: # 17B-15)', async () => {
    // Las dos esquinas de la Calle 19A, a unos 100 m una de otra (hacia el este).
    const SIGUIENTE = { lat: ESQUINA.lat, lng: ESQUINA.lng + 0.0009 };
    const g = google((p) =>
      p.includes(' con carrera 17b') ? cruce('Calle 19A') : p.includes(' con carrera 18') ? conPunto(cruce('Calle 19A', 'Cl. 19a & Cra. 18, Paipa'), SIGUIENTE) : NADA,
    );
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19 a # 17 b 15 casa 16 mz G');
    expect(r?.aproximada).toBe('cuadra');
    const m = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => haversineKm(a, b) * 1000;
    expect(m(r!.point, ESQUINA)).toBeGreaterThan(13);
    expect(m(r!.point, ESQUINA)).toBeLessThan(17);
    expect(m(r!.point, SIGUIENTE)).toBeLessThan(m(ESQUINA, SIGUIENTE));
    expect(g.preguntas).toEqual([
      'calle 19a # 17b-15, Paipa, Boyacá, Colombia',
      'calle 19a con carrera 17b, Paipa, Boyacá, Colombia',
      'calle 19a con carrera 18, Paipa, Boyacá, Colombia',
    ]);
  });

  it('si la esquina siguiente queda lejísimos (no es la cuadra), se queda en la esquina', async () => {
    const LEJOS = { lat: ESQUINA.lat, lng: ESQUINA.lng + 0.01 }; // ~1 km
    const g = google((p) => (p.includes(' con carrera 17b') ? cruce('Calle 19A') : p.includes(' con carrera 18') ? conPunto(cruce('Calle 19A'), LEJOS) : NADA));
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A # 17B-15');
    expect(r?.aproximada).toBe('esquina');
    expect(r?.point).toEqual(ESQUINA);
  });

  it('Google da la calle entera para la puerta: también se prueba la esquina', async () => {
    const g = google((p) => (p.includes('&') || p.includes(' con ') ? cruce('Calle 19A') : CALLE_ENTERA));
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A #17B-15');
    expect(r?.aproximada).toBe('esquina');
  });

  it('si la puerta aparece, no se pregunta por la esquina', async () => {
    const puerta = { ...cruce('Calle 19A', 'Cl. 19a #17b-15, Paipa, Boyacá'), };
    puerta.results[0]!.types = ['street_address'];
    const g = google(() => puerta);
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A #17B-15');
    expect(r?.aproximada).toBeUndefined();
    expect(g.preguntas).toHaveLength(1);
  });

  it('si Google da otra esquina (otra vía), se rechaza y queda sin ubicar', async () => {
    const g = google((p) => (p.includes('&') || p.includes(' con ') ? cruce('Carrera 25', 'Cra. 25 & Cl. 30, Paipa, Boyacá') : NADA));
    globalThis.fetch = g.fetch;
    expect(await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A #17B-15')).toBeNull();
  });

  it('para una esquina, un negocio sobre una de las dos vías no vale: tiene que ser el cruce', async () => {
    const negocio = cruce('Calle 19A', 'Panadería La 19, Paipa, Boyacá');
    negocio.results[0]!.types = ['establishment', 'point_of_interest'];
    const g = google((p) => (p.includes('&') || p.includes(' con ') ? negocio : NADA));
    globalThis.fetch = g.fetch;
    expect(await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A #17B-15')).toBeNull();
  });

  it('una esquina escrita por el cliente acepta una puerta sobre una vía con la otra como cruce (como antes)', async () => {
    const puerta = cruce('Calle 12', 'Cl. 12 #10-02, Paipa, Boyacá');
    puerta.results[0]!.types = ['street_address'];
    const g = google(() => puerta);
    globalThis.fetch = g.fetch;
    expect(await new GeocodingService(hacerRedis(), zonas).resolve('calle 12 con carrera 10')).not.toBeNull();
  });

  it('pero no una puerta de otra cuadra (el cruce no es la otra vía)', async () => {
    const puerta = cruce('Calle 12', 'Cl. 12 #15-02, Paipa, Boyacá');
    puerta.results[0]!.types = ['street_address'];
    globalThis.fetch = google(() => puerta).fetch;
    expect(await new GeocodingService(hacerRedis(), zonas).resolve('calle 12 con carrera 10')).toBeNull();
  });

  it('si tampoco está la esquina (ni con «con» ni con «&»), queda sin ubicar como antes', async () => {
    const g = google(() => NADA);
    globalThis.fetch = g.fetch;
    expect(await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A #17B-15')).toBeNull();
    expect(g.preguntas).toEqual([
      'calle 19a # 17b-15, Paipa, Boyacá, Colombia',
      'calle 19a con carrera 17b, Paipa, Boyacá, Colombia',
      'calle 19a & carrera 17b, Paipa, Boyacá, Colombia',
    ]);
  });

  it('si con «con» no aparece pero con «&» sí, se usa', async () => {
    const g = google((p) => (p.includes('&') ? cruce('Carrera 17', 'Cra. 17 & Cl. 26b, Paipa, Boyacá') : NADA));
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('Carrera 17 con calle 26 b');
    expect(r).not.toBeNull();
    expect(g.preguntas).toEqual(['carrera 17 con calle 26b, Paipa, Boyacá, Colombia', 'carrera 17 & calle 26b, Paipa, Boyacá, Colombia']);
  });

  it('si Google falla (clave, caída), no se gasta otra consulta en la esquina', async () => {
    const g = google(() => ({ status: 'REQUEST_DENIED', error_message: 'clave inválida' }));
    globalThis.fetch = g.fetch;
    expect(await new GeocodingService(hacerRedis(), zonas).resolve('Calle 19A #17B-15')).toBeNull();
    expect(g.preguntas).toHaveLength(1);
  });

  it('una esquina que escribió el cliente («carrera 19 con calle 26») se pregunta primero como la escribió, con «con»', async () => {
    const g = google(() => cruce('Carrera 19', 'Cra. 19 & Cl. 26, Paipa, Boyacá'));
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(), zonas).resolve('carrera 19 con calle 26');
    expect(r).not.toBeNull();
    expect(g.preguntas).toEqual(['carrera 19 con calle 26, Paipa, Boyacá, Colombia']);
  });

  it('una esquina guardada como «no existe» cuando se preguntaba con «con» se vuelve a preguntar', async () => {
    const almacen = new Map<string, string>();
    // Lo que dejó la versión anterior en la caché: la clave con «con», sin resultado.
    for (const k of ['geocode:carrera 19 con calle 26', 'tax:geocode:carrera 19 con calle 26']) almacen.set(k, 'null');
    const g = google(() => cruce('Carrera 19', 'Cra. 19 & Cl. 26, Paipa, Boyacá'));
    globalThis.fetch = g.fetch;
    const r = await new GeocodingService(hacerRedis(almacen), zonas).resolve('carrera 19 con calle 26');
    expect(r).not.toBeNull();
    expect(g.preguntas).toHaveLength(1);
  });

  it('la puerta guardada como «no existe» en la caché: igual se prueba la esquina', async () => {
    const almacen = new Map<string, string>();
    const redis = hacerRedis(almacen);
    globalThis.fetch = google(() => NADA).fetch;
    await new GeocodingService(redis, zonas).resolve('Calle 19A #17B-15');
    const g = google((p) => (p.includes(' con carrera 17b') ? cruce('Calle 19A') : NADA));
    globalThis.fetch = g.fetch;
    // Las esquinas también quedaron «no existe» en la caché: se limpian para simular que Google ya tiene la primera.
    for (const k of [...almacen.keys()]) if (k.includes('&')) almacen.delete(k);
    const r = await new GeocodingService(redis, zonas).resolve('Calle 19A #17B-15');
    expect(r?.aproximada).toBe('esquina');
    expect(g.preguntas[0]).toBe('calle 19a con carrera 17b, Paipa, Boyacá, Colombia');
  });
});
