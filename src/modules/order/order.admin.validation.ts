import { z } from 'zod';
import { ADMIN_SETTABLE_STATUSES } from './order.fulfilment.logic.js';

export const AdminOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum([
      'ALL',
      'PENDING',
      'CONFIRMED',
      'PROCESSING',
      'SHIPPED',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'PAID',
      'FAILED',
      'CANCELLED',
      'REFUNDED',
      'RETURNED',
    ])
    .default('ALL'),
  /** physical = has at least one physical item; digital = digital items only. */
  kind: z.enum(['all', 'physical', 'digital']).default('all'),
  /** needs_dispatch = paid physical order with no courier tracking code yet. */
  courier: z.enum(['all', 'needs_dispatch', 'failed', 'dispatched']).default('all'),
  /** to_confirm = new physical orders nobody has confirmed; in_delivery = confirmed but not delivered yet. */
  queue: z.enum(['all', 'to_confirm', 'in_delivery']).default('all'),
  search: z.string().trim().max(200).optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

/** Leaving the field out keeps the saved value; an empty string clears it. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform(value => (value === undefined ? undefined : value === '' ? null : value));

/**
 * An admin moves a physical order to the next delivery step, or keeps the
 * same status to add tracking details or a note. Payment states (PAID,
 * FAILED) are set by the payment provider, and refunds of online payments
 * go through Financial → Refunds.
 */
export const AdminOrderStatusSchema = z
  .object({
    status: z.enum(ADMIN_SETTABLE_STATUSES),
    note: optionalText(500),
    /** false keeps the note between admins; the buyer still sees the step. */
    noteVisibleToBuyer: z.boolean().default(true),
    courierName: optionalText(80),
    trackingNumber: optionalText(120),
  })
  .strict();

export const AutoSendSchema = z.object({ autoSendToCourier: z.boolean() }).strict();
