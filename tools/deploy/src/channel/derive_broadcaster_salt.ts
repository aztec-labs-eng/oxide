import { unitSalt } from '../lib/unit_salt.js';

// The public Aztec salt of one channel's Broadcaster in one environment. The Broadcaster is a universal deployment
// with no constructor arguments, so its address follows from this salt and the artifact alone.
export function broadcasterSalt(environment: string, channelId: string): string {
  return unitSalt('broadcaster', environment, 'channel', channelId);
}
