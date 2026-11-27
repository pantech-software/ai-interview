import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { Server } from 'socket.io';
import { logger } from '../lib/logger.js';
import { isObjectId } from '../lib/util.js';
import { InterviewSession } from '../models/InterviewSession.js';
import { verifyAccessToken } from '../modules/auth/tokens.js';
import { realtimeBus, type RealtimeEvent } from './events.js';

export const sessionRoom = (sessionId: string) => `session:${sessionId}`;

/**
 * Socket.IO is a notification channel only: clients join rooms for sessions they own and
 * receive state-change events. All state changes go through the REST API.
 */
export function initSocket(httpServer: HttpServer, opts: { corsOrigins: string[]; redisUrl?: string }) {
  const io = new Server(httpServer, {
    cors: { origin: opts.corsOrigins, credentials: true },
    serveClient: false,
  });

  if (opts.redisUrl) {
    // Fan events out across multiple API instances.
    const pub = new Redis(opts.redisUrl);
    const sub = pub.duplicate();
    pub.on('error', (err) => logger.error({ err }, 'socket redis pub error'));
    sub.on('error', (err) => logger.error({ err }, 'socket redis sub error'));
    io.adapter(createAdapter(pub, sub));
  }

  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: string } | undefined)?.token;
    const payload = token ? verifyAccessToken(token) : null;
    if (!payload) return next(new Error('UNAUTHORIZED'));
    socket.data.userId = payload.userId;
    next();
  });

  io.on('connection', (socket) => {
    socket.on('session:join', async (data: { sessionId?: string }, ack?: (r: { ok: boolean; error?: string }) => void) => {
      const reply = typeof ack === 'function' ? ack : () => undefined;
      try {
        const sessionId = data?.sessionId;
        if (!isObjectId(sessionId)) return reply({ ok: false, error: 'NOT_FOUND' });
        const owned = await InterviewSession.exists({ _id: sessionId, userId: socket.data.userId });
        if (!owned) return reply({ ok: false, error: 'NOT_FOUND' });
        await socket.join(sessionRoom(sessionId));
        reply({ ok: true });
      } catch (err) {
        logger.error({ err }, 'session:join failed');
        reply({ ok: false, error: 'INTERNAL_ERROR' });
      }
    });

    socket.on('session:leave', async (data: { sessionId?: string }) => {
      if (isObjectId(data?.sessionId)) await socket.leave(sessionRoom(data.sessionId));
    });
  });

  const forward = (evt: RealtimeEvent) => {
    io.to(sessionRoom(evt.sessionId)).emit(evt.event, evt.payload);
  };
  realtimeBus.on('event', forward);

  return {
    io,
    close: async () => {
      realtimeBus.off('event', forward);
      await io.close();
    },
  };
}
