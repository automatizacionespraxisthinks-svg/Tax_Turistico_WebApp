import { describe, expect, it } from 'vitest';
import { Logger } from '@nestjs/common';
import { OutboxService } from '../modules/integrations/outbox.service';

/**
 * El barrido no puede quedar bloqueado por un trabajo viejo con el mismo id
 * (02/12/2026): BullMQ ignora un `add` cuyo id ya existe.
 */
function colaFalsa(estados: Record<string, string>) {
  const quitados: string[] = [];
  const encolados: string[] = [];
  const cola = {
    async getJob(id: string) {
      if (!(id in estados)) return undefined;
      return {
        getState: async () => estados[id],
        remove: async () => {
          quitados.push(id);
          delete estados[id];
        },
      };
    },
    async add(_n: string, data: { eventId: string }, opts: { jobId: string }) {
      // Como BullMQ: con el id ya presente, no hace nada.
      if (opts.jobId in estados) return;
      estados[opts.jobId] = 'waiting';
      encolados.push(data.eventId);
    },
  };
  const servicio = Object.create(OutboxService.prototype) as OutboxService;
  Object.assign(servicio, { queue: cola, logger: new Logger('prueba') });
  return { servicio, quitados, encolados };
}

describe('OutboxService.reencolar', () => {
  it('quita el trabajo fallado o completado y vuelve a encolar', async () => {
    const { servicio, quitados, encolados } = colaFalsa({ a: 'failed', b: 'completed' });
    await servicio.reencolar(['a', 'b', 'c']);
    expect(quitados.sort()).toEqual(['a', 'b']);
    expect(encolados.sort()).toEqual(['a', 'b', 'c']);
  });

  it('no toca uno que está en espera o en curso', async () => {
    const { servicio, quitados, encolados } = colaFalsa({ a: 'waiting', b: 'active', c: 'delayed' });
    await servicio.reencolar(['a', 'b', 'c']);
    expect(quitados).toEqual([]);
    expect(encolados).toEqual([]);
  });

  it('si Redis falla al revisar, igual intenta encolar', async () => {
    const { servicio, encolados } = colaFalsa({});
    (servicio as unknown as { queue: { getJob: () => Promise<never> } }).queue.getJob = async () => {
      throw new Error('Redis caído');
    };
    await servicio.reencolar(['x']);
    expect(encolados).toEqual(['x']);
  });
});
