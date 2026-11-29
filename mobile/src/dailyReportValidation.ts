import { normalizeDigits } from './format';
import type { DailyVisitInput } from './types';

/** Shared form rules, kept separate from UI so incomplete rows and dates are testable. */
export function reportDateValid(date: string, today: string): boolean {
  const value = normalizeDigits(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value > today) return false;
  const time = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === value;
}

export function hasIncompleteVisit(visits: DailyVisitInput[]): boolean {
  return visits.some(v => {
    if (v.customerName.trim().length >= 2) return false;
    return !!(v.customerName.trim() || v.governorate.trim() || v.district.trim() || v.village.trim() || v.phone.trim()
      || v.crops.trim() || v.recommendations.trim() || v.outcome.trim()) || v.areaFeddan !== null;
  });
}
