/**
 * Grants a role to a registered account (bootstraps the first admin; afterwards admins can use
 * PATCH /api/v1/admin/users/:userId/role).
 *
 *   npm run user:role -- hr@example.com reviewer
 *   npm run user:role -- admin@example.com admin
 */
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { USER_ROLES, User, type UserRole } from '../src/models/User.js';

const [email, role] = process.argv.slice(2);
if (!email || !role || !USER_ROLES.includes(role as UserRole)) {
  console.error(`Usage: npm run user:role -- <email> <${USER_ROLES.join('|')}>`);
  process.exit(1);
}

await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
try {
  const user = await User.findOneAndUpdate(
    { email: email.toLowerCase().trim(), isGuest: false },
    { $set: { role } },
    { returnDocument: 'after' },
  );
  if (!user) {
    console.error(`No registered account with email ${email}. The person must register first.`);
    process.exitCode = 1;
  } else {
    console.log(`${user.email} is now ${user.role}.`);
  }
} finally {
  await mongoose.disconnect();
}
