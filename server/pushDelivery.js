import { TURN_DURATION } from '../shared/rules.js';

const DAY_MS = 86_400_000;
export const ROOM_INVITE_TTL_MS = 30 * 60_000;

// Expo accepts an absolute Unix timestamp in seconds. Round down so retries
// never extend the requested window, even if the request is delayed.
export function pushExpiration(type, deadline, now = Date.now()) {
  let until;
  switch (type) {
    case 'turn':
    case 'roomInvite':
      if (!Number.isSafeInteger(deadline)) return null;
      until = Math.min(deadline, now + (type === 'turn' ? TURN_DURATION : ROOM_INVITE_TTL_MS));
      break;
    case 'autoplay':
      until = now + TURN_DURATION;
      break;
    case 'dailyBonus':
      until = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
      break;
    case 'friendRequest':
    case 'mail':
    case 'custom':
      until = now + DAY_MS;
      break;
    default:
      return null;
  }
  const expiration = Math.floor(until / 1000);
  return expiration * 1000 > now ? expiration : null;
}
