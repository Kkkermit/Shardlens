import type { Event } from '@shardlens/schema';

type Invalid = Extract<Event, { type: 'rest_window' }>['invalid'];

/** Whether a REST window counted a refused request. Most didn't, and those store no record of refused requests. */
export const hasInvalid = (i: Invalid): boolean => i.count401 + i.count403 + i.count429 + i.shared429 > 0;
