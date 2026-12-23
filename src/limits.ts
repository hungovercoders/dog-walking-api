import { z } from "zod";

/** The contract's upper limits, counted in characters as JSON Schema does. */
export const LIMITS = { name: 100, email: 254, phone: 32, address: 500, notes: 4000, duration: 1440, dogs: 20 } as const;

/** Text of at most `max` characters. */
export function text(max: number) {
  return z.string().refine((s) => s.length <= max || [...s].length <= max, `must be at most ${max} characters`);
}

export const name = text(LIMITS.name).pipe(z.string().trim().min(1, "name must not be blank"));
export const notes = text(LIMITS.notes);
