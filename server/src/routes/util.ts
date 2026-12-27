import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { bad } from '../db.js';

export function intParam(req: FastifyRequest, name = 'id'): number {
  const n = Number((req.params as Record<string, string>)[name]);
  if (!Number.isInteger(n) || n < 1 || n > 2_147_483_647) throw bad('Invalid identifier');
  return n;
}
export const strParam = (req: FastifyRequest, name: string) => String((req.params as Record<string, string>)[name]);
export const query = <T extends z.ZodType>(req: FastifyRequest, schema: T): z.infer<T> => schema.parse(req.query ?? {});
export const body = <T extends z.ZodType>(req: FastifyRequest, schema: T): z.infer<T> => schema.parse(req.body ?? {});

export const date = z.iso.date('Use a date in the form YYYY-MM-DD');
export const money = z.number().min(0).max(1_000_000).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use at most two decimal places');
export const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
export const reason = z.string().trim().min(3, 'Give a short reason').max(200);
export const phone = z.string().trim().min(8).max(20);
