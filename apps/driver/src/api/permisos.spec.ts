import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Los permisos obligatorios de la PWA (01/12/2026), con el navegador de
 * mentira: qué falta, cuándo el GPS cuenta como apagado y que nadie quede
 * atrapado sin un paso que seguir.
 */

let ios = false;
let instalada = false;
vi.mock('./instalacion', () => ({ esIOS: () => ios, instalada: () => instalada }));
vi.mock('./push', () => ({ enablePush: vi.fn(async () => 'activo') }));

let estadoUbicacion: PermissionState | 'sin-api' = 'granted';
let avisos: NotificationPermission | 'sin-soporte' = 'granted';
const guardado = new Map<string, string>();

function montar() {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => guardado.get(k) ?? null,
    setItem: (k: string, v: string) => void guardado.set(k, v),
  });
  vi.stubGlobal('navigator', {
    permissions: {
      query: async () => {
        if (estadoUbicacion === 'sin-api') throw new Error('sin api');
        // Cada consulta devuelve el estado de ese momento, como el navegador.
        return {
          get state() {
            return estadoUbicacion;
          },
          onchange: null,
        };
      },
    },
    geolocation: { getCurrentPosition: vi.fn() },
  });
  vi.stubGlobal('window', avisos === 'sin-soporte' ? {} : { Notification: { permission: avisos } });
  vi.stubGlobal('Notification', { permission: avisos, requestPermission: vi.fn(async () => 'granted') });
}

async function cargar() {
  vi.resetModules();
  montar();
  const permisos = await import('./permisos');
  const gps = await import('./gps-estado');
  return { ...permisos, ...gps };
}

beforeEach(() => {
  ios = false;
  instalada = false;
  estadoUbicacion = 'granted';
  avisos = 'granted';
  guardado.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('PWA · permisos obligatorios', () => {
  it('con todo dado no falta nada', async () => {
    const { revisarPermisos } = await cargar();
    const lista = await revisarPermisos({ enTurno: false });
    expect(lista.filter((r) => !r.listo)).toEqual([]);
    expect(lista.map((r) => r.clave)).toEqual(['ubicacion', 'gps', 'notificaciones']);
  });

  it('iPhone pide instalar, la ubicación, el GPS, los avisos y el aviso de la pantalla', async () => {
    ios = true;
    const { revisarPermisos } = await cargar();
    const lista = await revisarPermisos({ enTurno: false });
    expect(lista.map((r) => r.clave)).toEqual(['instalada', 'ubicacion', 'gps', 'notificaciones', 'pantalla']);
    expect(lista[0].listo).toBe(false);
  });

  it('antes de entrar en iPhone solo se pide instalar', async () => {
    ios = true;
    const { revisarPermisos } = await cargar();
    const lista = await revisarPermisos({ enTurno: false, soloInstalar: true });
    expect(lista.map((r) => r.clave)).toEqual(['instalada']);
  });

  it('ubicación negada: hay pasos, y el botón solo vuelve a leer', async () => {
    estadoUbicacion = 'denied';
    const { revisarPermisos } = await cargar();
    const ubicacion = (await revisarPermisos({ enTurno: false })).find((r) => r.clave === 'ubicacion')!;
    expect(ubicacion.listo).toBe(false);
    expect(ubicacion.accion).toBe('Ya la permití');
    expect(ubicacion.pasos?.length).toBeGreaterThan(0);
  });

  it('Firefox sin «recordar» (prompt aunque ya funcionó) no deja atrapado al conductor', async () => {
    estadoUbicacion = 'prompt';
    guardado.set('tax.ubicacionConcedida', '1');
    const { revisarPermisos } = await cargar();
    expect((await revisarPermisos({ enTurno: false })).find((r) => r.clave === 'ubicacion')!.listo).toBe(true);
  });

  it('«prompt» pero el GPS del turno está leyendo: la ubicación cuenta como dada (no se pausa)', async () => {
    estadoUbicacion = 'prompt';
    const { revisarPermisos, marcarGps } = await cargar();
    marcarGps(true);
    expect((await revisarPermisos({ enTurno: true })).find((r) => r.clave === 'ubicacion')!.listo).toBe(true);
  });

  it('sin la API de permisos (iPhone viejo) la revisión no se rompe', async () => {
    const { revisarPermisos } = await cargar();
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: vi.fn() } });
    const lista = await revisarPermisos({ enTurno: false });
    expect(lista.find((r) => r.clave === 'ubicacion')!.listo).toBe(false);
  });

  it('iPhone negado sin diálogo («prompt» pero la lectura dice que no): enseña los pasos', async () => {
    estadoUbicacion = 'prompt';
    const { revisarPermisos, probarGps } = await cargar();
    (navigator.geolocation.getCurrentPosition as ReturnType<typeof vi.fn>).mockImplementation((_ok: unknown, err: (e: unknown) => void) =>
      err({ code: 1, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2 }),
    );
    await probarGps();
    const u = (await revisarPermisos({ enTurno: false })).find((r) => r.clave === 'ubicacion')!;
    expect(u.listo).toBe(false);
    expect(u.pasos?.join(' ')).toMatch(/Ajustes|Información de la app/);
    expect(u.arreglar).toBeDefined();
  });

  it('en turno, antes de la primera lectura del GPS, «prompt» no pausa', async () => {
    estadoUbicacion = 'prompt';
    const { revisarPermisos } = await cargar();
    expect((await revisarPermisos({ enTurno: true })).find((r) => r.clave === 'ubicacion')!.listo).toBe(true);
    expect((await revisarPermisos({ enTurno: false })).find((r) => r.clave === 'ubicacion')!.listo).toBe(false);
  });

  it('si después la niega, se olvida que alguna vez funcionó', async () => {
    guardado.set('tax.ubicacionConcedida', '1');
    estadoUbicacion = 'denied';
    const { revisarPermisos } = await cargar();
    await revisarPermisos({ enTurno: false });
    expect(guardado.get('tax.ubicacionConcedida')).toBe('0');
  });

  it('un navegador sin avisos (Facebook, WhatsApp) tiene pasos, no un botón muerto', async () => {
    avisos = 'sin-soporte';
    const { revisarPermisos } = await cargar();
    const n = (await revisarPermisos({ enTurno: false })).find((r) => r.clave === 'notificaciones')!;
    expect(n.listo).toBe(false);
    expect(n.pasos?.join(' ')).toMatch(/Chrome/);
  });

  it('el GPS no cuenta como apagado por un fallo suelto, sí tras 15 s sin lecturas', async () => {
    const { revisarPermisos, marcarGps, gpsLeyendo, ESPERA_MS } = await cargar();
    const t0 = 1_000_000;
    marcarGps(true, t0);
    marcarGps(false, t0 + 1_000);
    expect(gpsLeyendo(t0 + 5_000)).toBe(true);
    marcarGps(false, t0 + 8_000); // otro fallo no reinicia la cuenta
    expect(gpsLeyendo(t0 + 1_000 + ESPERA_MS)).toBe(false);
    marcarGps(true, t0 + 30_000);
    expect(gpsLeyendo(t0 + 30_000)).toBe(true);
    // Y la lista lo refleja con el reloj real.
    marcarGps(false, Date.now() - ESPERA_MS - 1);
    expect((await revisarPermisos({ enTurno: true })).find((r) => r.clave === 'gps')!.listo).toBe(false);
  });

  it('sin permiso de ubicación, el GPS no se reporta aparte (va primero la ubicación)', async () => {
    estadoUbicacion = 'denied';
    const { revisarPermisos, marcarGps, ESPERA_MS } = await cargar();
    marcarGps(false, Date.now() - ESPERA_MS - 1);
    const lista = await revisarPermisos({ enTurno: true });
    expect(lista.find((r) => r.clave === 'gps')!.listo).toBe(true);
    expect(lista.find((r) => r.clave === 'ubicacion')!.listo).toBe(false);
  });

  it('fuera de turno, con el permiso sin pedir, no se lee el GPS (no sale el diálogo solo)', async () => {
    estadoUbicacion = 'prompt';
    const { probarGpsSiHayPermiso } = await cargar();
    await probarGpsSiHayPermiso();
    expect(navigator.geolocation.getCurrentPosition).not.toHaveBeenCalled();
  });

  it('la ubicación, el GPS y los avisos pausan el turno; instalar y la pantalla no', async () => {
    ios = true;
    const { revisarPermisos } = await cargar();
    const lista = await revisarPermisos({ enTurno: true });
    expect(lista.filter((r) => r.enTurno).map((r) => r.clave)).toEqual(['ubicacion', 'gps', 'notificaciones']);
  });

  it('una sola consulta de permiso para toda la app', async () => {
    const { revisarPermisos } = await cargar();
    const query = vi.spyOn(navigator.permissions, 'query');
    await revisarPermisos({ enTurno: false });
    await revisarPermisos({ enTurno: false });
    await revisarPermisos({ enTurno: false });
    expect(query).toHaveBeenCalledTimes(1); // las siguientes reusan la misma
  });
});
