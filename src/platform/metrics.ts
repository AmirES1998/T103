import { collectDefaultMetrics, Counter, Histogram, Registry } from 'prom-client';
import type { FastifyInstance } from 'fastify';

export function installMetrics(app: FastifyInstance) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const common = { registers: [registry], labelNames: ['method', 'route', 'status'] };
  const requests = new Counter({ ...common, name: 'http_requests_total', help: 'Completed HTTP requests' });
  const seconds = new Histogram({
    ...common, name: 'http_request_duration_seconds', help: 'HTTP request duration in seconds',
    buckets: [0.005, 0.025, 0.1, 0.5, 1, 5, 15]
  });
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    if (route === '/metrics') return;
    const labels = { route, method: request.method, status: String(reply.statusCode) };
    requests.inc(labels);
    seconds.observe(labels, reply.elapsedTime / 1000);
  });
  app.get('/metrics', async (_request, reply) =>
    reply.type(registry.contentType).send(await registry.metrics()));
}
