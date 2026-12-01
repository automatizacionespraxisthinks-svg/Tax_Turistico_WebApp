import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * La lógica del GPS de la PWA con un GPS y un reloj falsos (01/12/2026):
 * qué se envía, cuándo y qué se descarta. No sustituye la prueba en un
 * teléfono (la frecuencia real depende del navegador y del sistema), pero
 * fija las reglas: 2 s entre envíos, 100 m de precisión, 30 s de vigencia
 * de la lectura buena, 20 s de lectura vigente y aviso a los 5 fallos.
 */

const enviados: { point: { lat: number; lng: number }; accuracyMeters?: number; t: number }[] = [];
let modo: 'ok' | 'red' | 'rechazo' = 'ok';

vi.mock('./client', () => {
  class ApiError extends Error {
    constructor(readonly status: number, readonly code: string) {
      super(code);
    }
    get isRetryable() {
      return this.code === 'NETWORK' || this.status === 408 || this.status === 429 || this.status >= 500;
    }
  }
  return {
    ApiError,
    api: {
      post: vi.fn(async (_ruta: string, cuerpo: { point: { lat: number; lng: number }; accuracyMeters?: number }) => {
        if (modo === 'red') throw new ApiError(0, 'NETWORK');
        if (modo === 'rechazo') throw new ApiError(400, 'VALIDATION_FAILED');
        enviados.push({ ...cuerpo, t: Date.now() });
        return { ok: true };
      }),
    },
  };
});

type Exito = (p: { coords: { latitude: number; longitude: number; accuracy: number } }) => void;
type Fallo = (e: { code: number; PERMISSION_DENIED: number }) => void;
let alLeer: Exito | undefined;
let alFallar: Fallo | undefined;
let pedidas = 0;
let respuestaDePedida: { lat: number; acc: number } | null = null;

function lectura(lat: number, acc: number) {
  alLeer!({ coords: { latitude: lat, longitude: -73.1142, accuracy: acc } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
  enviados.length = 0;
  modo = 'ok';
  pedidas = 0;
  respuestaDePedida = null;
  const geolocation = {
    watchPosition: (ok: Exito, mal: Fallo) => {
      alLeer = ok;
      alFallar = mal;
      return 1;
    },
    clearWatch: () => undefined,
    getCurrentPosition: (ok: Exito) => {
      pedidas += 1;
      if (respuestaDePedida) ok({ coords: { latitude: respuestaDePedida.lat, longitude: -73.1142, accuracy: respuestaDePedida.acc } });
    },
  };
  vi.stubGlobal('navigator', { geolocation });
  vi.stubGlobal('window', globalThis);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function vigilante(extra: Partial<Parameters<typeof import('./position').watchPosition>[0]> = {}) {
  const { watchPosition } = await import('./position');
  return watchPosition({ intervals: () => ({ ride: 2, idle: 2 }), ...extra });
}

const avanzar = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

describe('PWA · GPS', () => {
  it('envía como mucho cada 2 s aunque el GPS lea cada segundo', async () => {
    const w = await vigilante();
    for (let s = 0; s < 60; s++) {
      lectura(5.78 + s * 1e-5, 8);
      await avanzar(1000);
    }
    w.stop();
    expect(enviados.length).toBe(30);
    const pasos = enviados.slice(1).map((e, i) => e.t - enviados[i]!.t);
    expect(Math.min(...pasos)).toBe(2000);
    expect(Math.max(...pasos)).toBe(2000);
  });

  it('precisión: 99 y 100 m valen; 101, 150 y 500 m se descartan si hubo una buena en los últimos 30 s', async () => {
    const w = await vigilante();
    lectura(5.7801, 5);
    for (const [acc, lat] of [[99, 5.7802], [100, 5.7803], [101, 5.7804], [150, 5.7805], [500, 5.7806]] as const) {
      await avanzar(2000);
      lectura(lat, acc);
    }
    w.stop();
    expect(enviados.map((e) => e.accuracyMeters)).toEqual([5, 99, 100]);
  });

  it('sin una lectura buena en 30 s, se acepta la aproximada (150 m)', async () => {
    const w = await vigilante();
    lectura(5.7801, 20);
    await avanzar(29_000);
    lectura(5.7809, 150);
    expect(enviados.at(-1)!.accuracyMeters).toBe(20);
    await avanzar(1_500); // ya pasaron 30,5 s desde la buena
    lectura(5.7809, 150);
    w.stop();
    expect(enviados.at(-1)!.accuracyMeters).toBe(150);
  });

  it('alternando buenas e imprecisas, nunca sale una imprecisa', async () => {
    const w = await vigilante();
    for (let i = 0; i < 20; i++) {
      lectura(5.78, i % 2 === 0 ? 10 : 400);
      await avanzar(2000);
    }
    w.stop();
    expect(enviados.every((e) => e.accuracyMeters === 10)).toBe(true);
  });

  it('latido: sin lecturas del GPS, pide una lectura nueva y la envía (taxi parqueado)', async () => {
    const w = await vigilante();
    respuestaDePedida = { lat: 5.7811, acc: 9 };
    await avanzar(60_000);
    w.stop();
    expect(pedidas).toBeGreaterThan(0);
    expect(enviados.length).toBeGreaterThan(0);
    const pasos = enviados.slice(1).map((e, i) => e.t - enviados[i]!.t);
    // Parqueado también cada 2 s: el latido pide la lectura a tiempo.
    console.log(`parqueado: ${enviados.length} envíos en 60 s, cada ${[...new Set(pasos)].join('/')} ms`);
    expect(Math.max(...pasos)).toBeLessThanOrEqual(2000);
    expect(enviados.length).toBeGreaterThanOrEqual(29);
  });

  it('flush con una lectura de más de 20 s no la reenvía: pide una nueva', async () => {
    const w = await vigilante();
    lectura(5.7801, 8);
    const antes = enviados.length;
    await avanzar(21_000);
    w.flush();
    w.stop();
    // No reenvía la vieja, y ya hay una lectura nueva pedida (la pide el
    // latido o el flush; mientras una está en curso no se repite).
    expect(enviados.length).toBe(antes);
    expect(pedidas).toBeGreaterThanOrEqual(1);
  });

  it('flush con una lectura de menos de 20 s sí la envía', async () => {
    const w = await vigilante();
    lectura(5.7801, 8);
    await avanzar(19_000);
    const antes = enviados.length;
    w.flush();
    await avanzar(0);
    w.stop();
    expect(enviados.length).toBe(antes + 1);
  });

  it('5 fallos de red seguidos avisan una sola vez; un envío bueno reinicia la cuenta', async () => {
    const errores: string[] = [];
    const w = await vigilante({ onError: (m) => errores.push(m) });
    modo = 'red';
    for (let i = 0; i < 4; i++) {
      lectura(5.78, 8);
      await avanzar(2000);
    }
    expect(errores).toEqual([]);
    for (let i = 0; i < 6; i++) {
      lectura(5.78, 8);
      await avanzar(2000);
    }
    expect(errores).toEqual(['Tu ubicación no está llegando a la oficina. Revisa los datos del celular.']);
    modo = 'ok';
    lectura(5.78, 8);
    await avanzar(2000);
    modo = 'red';
    for (let i = 0; i < 4; i++) {
      lectura(5.78, 8);
      await avanzar(2000);
    }
    expect(errores.length).toBe(1);
    lectura(5.78, 8);
    await avanzar(2000);
    w.stop();
    expect(errores.length).toBe(2);
  });

  it('un rechazo del servidor (400) no cuenta como falta de señal: pregunta el estado, como mucho cada 30 s', async () => {
    const errores: string[] = [];
    let rechazos = 0;
    const w = await vigilante({ onError: (m) => errores.push(m), onRejected: () => (rechazos += 1) });
    modo = 'rechazo';
    for (let i = 0; i < 10; i++) {
      lectura(5.78, 8);
      await avanzar(2000);
    }
    w.stop();
    expect(errores).toEqual([]);
    expect(rechazos).toBe(1);
  });

  it('sin permiso de ubicación avisa que la oficina no puede ofrecer carreras', async () => {
    const errores: string[] = [];
    const w = await vigilante({ onError: (m) => errores.push(m) });
    alFallar!({ code: 1, PERMISSION_DENIED: 1 });
    w.stop();
    expect(errores[0]).toBe('Sin permiso de ubicación: la oficina no puede ofrecerte carreras.');
  });

  it('tras cerrar el turno (stop) no sale nada más', async () => {
    const w = await vigilante();
    lectura(5.78, 8);
    const antes = enviados.length;
    w.stop();
    for (let i = 0; i < 5; i++) {
      lectura(5.78, 8);
      await avanzar(2000);
    }
    expect(enviados.length).toBe(antes);
  });
});
