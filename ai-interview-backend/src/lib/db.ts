import mongoose from 'mongoose';
import { logger } from './logger.js';

mongoose.set('strictQuery', true);

export async function connectDB(uri: string) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  logger.info('connected to MongoDB');
  await mongoose.connection.syncIndexes();
}

export async function disconnectDB() {
  await mongoose.disconnect();
}

/** Runs `fn` inside a MongoDB transaction (requires a replica set). Retries transient errors. */
export async function withTransaction<T>(fn: (session: mongoose.ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}
