import type { Engines, SurrealEngine } from 'surrealdb';

type Sender = SurrealEngine & { send(request: unknown): Promise<unknown> };

// @surrealdb/node 3.0.x ends the whole process when a request reaches the engine after close() emptied it.
// Closing waits for the requests on their way first, and later ones fail like on any closed connection.
export function closeAfterRequests(engines: Engines): Engines {
  return Object.fromEntries(Object.entries(engines).map(([protocol, create]) => [protocol, (...args: Parameters<typeof create>) => {
    const engine = create(...args) as Sender, running = new Set<Promise<unknown>>();
    const { open, send, close } = engine;
    let closing = false;
    engine.open = state => { closing = false; open.call(engine, state); };
    engine.send = async request => {
      if (closing) throw new Error('research database is closed');
      const work = send.call(engine, request);
      running.add(work);
      try { return await work; } finally { running.delete(work); }
    };
    engine.close = async () => {
      closing = true;
      await Promise.allSettled(running);
      await close.call(engine);
    };
    return engine;
  }]));
}
