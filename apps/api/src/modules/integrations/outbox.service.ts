import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { and, eq, inArray, lte, or, isNull, desc } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { OutboxEventType } from '@tax/shared';
import { nextBackoffSeconds } from '@tax/shared';
import { DB, type Database, type Tx } from '../../db/db.module';
import { outboxEvents } from '../../db/schema';
import { loadEnv } from '../../config/env';

export const OUTBOX_QUEUE = 'outbox';
/** Nombre del trabajo de barrido periódico; lo atiende el mismo procesador. */
export const SWEEP_JOB = 'sweep';

export interface OutboxJobData {
  eventId: string;
}

export interface EnqueueInput {
  type: OutboxEventType;
  rideId?: string;
  rideCode?: string;
  rideVersion?: number;
  payload: Record<string, unknown>;
}

/**
 * Transactional Outbox (ADR-06).
 *
 * `enqueue` SIEMPRE recibe la transacción que está cambiando el dominio: el
 * evento y el cambio se confirman o se descartan juntos. Esa es toda la
 * garantía de la sección 6 del contexto —el agente nunca promete algo que no
 * ocurrió, y nada de lo que ocurrió se queda sin avisar—, y se pierde entera
 * si alguien llama a esto fuera de una transacción.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    @InjectQueue(OUTBOX_QUEUE) private readonly queue: Queue<OutboxJobData>,
  ) {}

  /** Inserta el evento dentro de la transacción del llamador. */
  async enqueue(tx: Tx, input: EnqueueInput): Promise<string> {
    const eventId = uuidv7();

    await tx.insert(outboxEvents).values({
      eventId,
      type: input.type,
      rideId: input.rideId,
      rideCode: input.rideCode,
      rideVersion: input.rideVersion,
      payload: input.payload,
      status: 'pending',
      nextAttemptAt: new Date(),
    });

    return eventId;
  }

  /**
   * Despierta al relay después de confirmar la transacción.
   *
   * Se llama FUERA del `transaction()`: si se encolara dentro, el trabajador
   * podría leer la fila antes del commit y no encontrarla. Y si este aviso se
   * pierde (proceso caído entre el commit y aquí), el barrido periódico lo
   * recoge igual: el aviso es una optimización, no la garantía.
   */
  async notify(eventIds: string[]): Promise<void> {
    await Promise.all(
      eventIds.map((eventId) =>
        // `removeOnFail`: un intento fallido no puede quedarse con este id en
        // Redis, o el barrido de reintentos lo vería «duplicado» y no lo
        // encolaría nunca más (30/11/2026).
        this.queue.add('deliver', { eventId }, { jobId: eventId, removeOnComplete: true, removeOnFail: true }),
      ),
    );
  }

  /**
   * Encola de nuevo lo que el barrido encontró pendiente (02/12/2026).
   *
   * BullMQ ignora en silencio un `add` cuyo id ya existe. Los intentos que
   * fallaron antes del 30/11/2026 quedaron guardados en Redis como «failed»
   * con el id del evento, así que el barrido los volvía a encolar cada 30 s
   * sin que pasara nada: 7 avisos de líneas de WhatsApp se quedaron
   * pendientes para siempre. Si el trabajo viejo ya terminó (falló o se
   * completó), se quita antes de encolar. Uno en espera o en curso se deja:
   * ese sí se va a entregar.
   */
  async reencolar(eventIds: string[]): Promise<void> {
    await Promise.all(
      eventIds.map(async (eventId) => {
        try {
          const viejo = await this.queue.getJob(eventId);
          if (viejo) {
            const estado = await viejo.getState();
            if (estado === 'failed' || estado === 'completed') await viejo.remove();
          }
        } catch (error) {
          // Si no se pudo limpiar, se intenta encolar igual: en el peor caso
          // queda como antes, y el próximo barrido lo vuelve a intentar.
          this.logger.warn({ eventId, err: error instanceof Error ? error.message : String(error) }, 'No se pudo limpiar el trabajo viejo');
        }
      }),
    );
    await this.notify(eventIds);
  }

  /* ------------------------------------------------------- estado del relay */

  async markDelivered(eventId: string): Promise<void> {
    await this.db
      .update(outboxEvents)
      .set({ status: 'delivered', deliveredAt: new Date(), lastError: null })
      .where(eq(outboxEvents.eventId, eventId));
  }

  /**
   * Programa el siguiente intento o entierra el evento.
   * El backoff (1 s → 15 min) está en `@tax/shared`, para que el panel pueda
   * mostrar el mismo cálculo sin duplicarlo.
   */
  async markFailed(eventId: string, attempts: number, error: string): Promise<'retry' | 'dead'> {
    if (attempts >= this.env.OUTBOX_MAX_ATTEMPTS) {
      await this.db
        .update(outboxEvents)
        .set({ status: 'dead', attempts, lastError: error, nextAttemptAt: null })
        .where(eq(outboxEvents.eventId, eventId));

      this.logger.error(
        { eventId, attempts },
        'Evento a cola muerta: el agente no habrá confirmado esta carrera',
      );
      return 'dead';
    }

    const delaySeconds = nextBackoffSeconds(attempts + 1);
    const nextAttemptAt = new Date(Date.now() + delaySeconds * 1000);

    await this.db
      .update(outboxEvents)
      .set({ status: 'pending', attempts, lastError: error, nextAttemptAt })
      .where(eq(outboxEvents.eventId, eventId));

    await this.queue.add(
      'deliver',
      { eventId },
      /*
       * Sin «:» en el id (30/11/2026). BullMQ rechaza un id propio con dos
       * puntos («Custom Id cannot contain :»), así que tras el primer fallo
       * de n8n el reintento nunca se encolaba: el evento quedaba pendiente
       * para siempre y el cliente sin su aviso hasta revivirlo a mano.
       */
      { jobId: `${eventId}-r${attempts}`, delay: delaySeconds * 1000, removeOnComplete: true, removeOnFail: true },
    );

    return 'retry';
  }

  /**
   * Eventos pendientes cuyo turno ya pasó.
   *
   * Es la red de seguridad frente a reinicios: los avisos de `notify` viven
   * en Redis, pero la verdad está en Postgres. Un barrido periódico vuelve a
   * encolar lo que se quedó atrás, también lo que quedó «entregando» más
   * allá de su plazo porque el proceso se cayó a mitad del envío.
   */
  async claimDue(limit = 50): Promise<string[]> {
    const rows = await this.db
      .select({ eventId: outboxEvents.eventId })
      .from(outboxEvents)
      .where(
        and(
          inArray(outboxEvents.status, ['pending', 'delivering']),
          or(isNull(outboxEvents.nextAttemptAt), lte(outboxEvents.nextAttemptAt, new Date())),
        ),
      )
      .orderBy(outboxEvents.createdAt)
      .limit(limit);

    return rows.map((row) => row.eventId);
  }

  /** Reintento manual desde el panel para un evento de la cola muerta. */
  async revive(eventId: string): Promise<void> {
    await this.db
      .update(outboxEvents)
      .set({ status: 'pending', attempts: 0, nextAttemptAt: new Date(), lastError: null })
      .where(eq(outboxEvents.eventId, eventId));

    await this.queue.add('deliver', { eventId }, { removeOnComplete: true });
  }

  async list(status?: 'pending' | 'delivering' | 'delivered' | 'dead', limit = 100) {
    const query = this.db
      .select()
      .from(outboxEvents)
      .orderBy(desc(outboxEvents.createdAt))
      .limit(limit);

    return status ? query.where(eq(outboxEvents.status, status)) : query;
  }
}
