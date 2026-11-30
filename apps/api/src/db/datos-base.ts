import { uuidv7 } from 'uuidv7';
import { RONDAS_DE_DESPACHO, RONDAS_RURALES_DE_DESPACHO, poligonoCircular } from '@tax/shared';
import type { Database } from './db.module';
import * as schema from './schema';

/**
 * Lo que la operación necesita para existir: las zonas de Paipa con su factor
 * de tortuosidad y sus oleadas, y la tabla de tarifas vigente.
 *
 * Vive aparte del sembrado de desarrollo a propósito. Ese otro crea además
 * conductores de mentira con un PIN conocido y un usuario de oficina con una
 * contraseña de ejemplo, y ejecutarlo contra producción sería abrirle la
 * puerta a cualquiera que haya leído el repositorio. Separando los datos, el
 * sembrado de producción no puede crear esas cosas ni por descuido.
 *
 * Las zonas y las tarifas sí son reales y las confirma la empresa; aquí están
 * las vigentes al desplegar.
 */

/** El mismo círculo que dibuja el panel al crear una zona. */
export const circulo = poligonoCircular;

/**
 * Las zonas de Paipa, como círculos.
 *
 * Antes eran rectángulos; cada radio, redondeado a 100 m, da la misma área
 * que tenía su rectángulo, así que la cobertura no crece ni se encoge: solo
 * cambia de forma. Ningún círculo se monta sobre otro.
 *
 * El 30/11/2026 se movieron tres veredas que caían fuera del municipio según
 * el límite de OpenStreetMap: Toibita y Palermo estaban en Sotaquirá y El
 * Salitre en Duitama. Ahora están donde OpenStreetMap ubica cada vereda en
 * Paipa (migración 0040). El hueco más estrecho, entre Lago Sochagota y El
 * Salitre, es de 0,13 km.
 */
export const ZONES = [
  { name: 'Centro', kind: 'urbano' as const, lat: 5.7803, lng: -73.1142, radioKm: 1.3, tortuosity: 1.25 },
  { name: 'Lago Sochagota', kind: 'urbano' as const, lat: 5.756, lng: -73.13, radioKm: 1.2, tortuosity: 1.3 },
  { name: 'Zona termal', kind: 'urbano' as const, lat: 5.735, lng: -73.148, radioKm: 1.2, tortuosity: 1.35 },
  { name: 'Vereda El Salitre', kind: 'rural' as const, lat: 5.74792, lng: -73.11058, radioKm: 1.0, tortuosity: 1.75 },
  { name: 'Vereda Canocas', kind: 'rural' as const, lat: 5.73, lng: -73.07, radioKm: 2.9, tortuosity: 1.9 },
  { name: 'Vereda Toibita', kind: 'rural' as const, lat: 5.80076, lng: -73.10884, radioKm: 0.9, tortuosity: 1.85 },
  { name: 'Vereda Palermo', kind: 'rural' as const, lat: 5.898, lng: -73.19245, radioKm: 2.2, tortuosity: 2.0 },
];

/**
 * Las rondas con que nace una zona: las de toda la ciudad. Desde el
 * 26/11/2026 el despacho es por cercanía y no depende de la zona; la columna
 * `zones.waves` se conserva porque es donde el panel guarda la regla, igual
 * en todas (`CatalogoService.cambiarZona` las mantiene iguales).
 */
export const URBAN_WAVES = RONDAS_DE_DESPACHO;
export const RURAL_WAVES = RONDAS_RURALES_DE_DESPACHO;

export async function sembrarZonas(db: Database): Promise<number> {
  for (const zone of ZONES) {
    await db
      .insert(schema.zones)
      .values({
        id: uuidv7(),
        name: zone.name,
        kind: zone.kind,
        polygon: circulo(zone.lat, zone.lng, zone.radioKm),
        tortuosity: zone.tortuosity,
        waves: zone.kind === 'urbano' ? URBAN_WAVES : RURAL_WAVES,
      })
      .onConflictDoNothing();
  }
  return ZONES.length;
}
