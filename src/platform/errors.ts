import type { ArgumentsHost } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { logAppError, serializeError } from '../shared/errors/index.js';
import type { AppLogger } from '../shared/log/logger.js';
import type { LogFields } from '../shared/log/logger.js';

export function handleException(error: unknown, host: ArgumentsHost, logger: AppLogger) {
  const http = host.switchToHttp();
  const reply = http.getResponse<FastifyReply>();
  const request = http.getRequest<FastifyRequest>();
  if (reply.sent) return;
  const requestId = request.id === undefined || request.id === null ? undefined : String(request.id);
  const serialized = requestId === undefined ? serializeError(error) : serializeError(error, requestId);
  const fields: LogFields = {};
  if (requestId !== undefined) fields.requestId = requestId;
  if (request.method) fields.method = request.method;
  const route = request.routeOptions?.url;
  if (route) fields.route = route;
  logAppError(request.appLog ?? logger, serialized.appError, fields);
  for (const [name, value] of Object.entries(serialized.headers)) reply.header(name, value);
  return reply.code(serialized.statusCode).send(serialized.body);
}
