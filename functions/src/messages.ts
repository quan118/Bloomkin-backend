import type { Locale, LogType } from './model.js';

const LOG_LABELS: Record<Locale, Record<LogType, string>> = {
  vi: {
    breastfeed: 'bú mẹ',
    bottle: 'bú bình',
    pump: 'hút sữa',
    sleep: 'giấc ngủ',
    diaper: 'thay tã',
    measurement: 'số đo',
    temperature: 'nhiệt độ',
    medicine: 'thuốc',
    symptom: 'triệu chứng',
    note: 'ghi chú',
    kick: 'cử động thai',
    contraction: 'cơn gò',
    moment: 'một khoảnh khắc',
  },
  en: {
    breastfeed: 'a breastfeed',
    bottle: 'a bottle feed',
    pump: 'a pumping session',
    sleep: 'a sleep',
    diaper: 'a diaper change',
    measurement: 'measurements',
    temperature: 'a temperature',
    medicine: 'medicine',
    symptom: 'a symptom',
    note: 'a note',
    kick: 'kick counts',
    contraction: 'contractions',
    moment: 'a moment',
  },
};

const TEMPLATES: Record<Locale, (actor: string, label: string) => string> = {
  vi: (actor, label) => `${actor} vừa ghi ${label}`,
  en: (actor, label) => `${actor} logged ${label}`,
};

/**
 * Whether a person wants a push for this log, from the choices on their users/{uid} doc
 * (set in the app under Settings > Notifications). Everything is on unless listed.
 */
export function wantsPush(user: { mutedBabies?: unknown; mutedLogTypes?: unknown } | undefined, babyId: string, type: LogType): boolean {
  const mutedBabies = Array.isArray(user?.mutedBabies) ? user.mutedBabies : [];
  const mutedTypes = Array.isArray(user?.mutedLogTypes) ? user.mutedLogTypes : [];
  return !mutedBabies.includes(babyId) && !mutedTypes.includes(type);
}

export function toLocale(value: unknown): Locale {
  return typeof value === 'string' && value.toLowerCase().startsWith('vi') ? 'vi' : 'en';
}

/** Push notification text sent to the other people who follow a baby. */
export function logNotification(
  locale: Locale,
  input: { actorName: string; babyName: string; type: LogType },
): { title: string; body: string } {
  const label = LOG_LABELS[locale][input.type];
  return { title: input.babyName, body: TEMPLATES[locale](input.actorName, label) };
}
