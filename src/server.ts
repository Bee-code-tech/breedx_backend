import http from 'http';
import env from './config/env';
import connectDB from './config/db';
import app from './app';
import User from './models/user.model';
import { initRealtime } from './realtime';
import { flushChatMarkers } from './utils/chat';
import { startReminders } from './utils/reminders';
import { warmUpSpeech } from './utils/speech';
import { warmUpStorage } from './utils/storage';

const PORT = Number(env.PORT);

const start = async (): Promise<void> => {
  await connectDB();
  // Usernames before mixed case: give each its lookup key once
  await User.updateMany({ username: { $type: 'string' }, usernameKey: { $exists: false } }, [
    { $set: { usernameKey: { $toLower: '$username' } } },
  ]).catch((error) => console.error('Username keys failed', error));

  // Live chat shares the API's address and port: no second server
  const server = http.createServer(app);
  initRealtime(server);
  server.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT} [${env.NODE_ENV}]`);
  });
  // pm2 restarts send SIGINT: save waiting read markers before going
  const shutdown = () => {
    void flushChatMarkers().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  startReminders();
  warmUpSpeech();
  warmUpStorage();
};

start();
