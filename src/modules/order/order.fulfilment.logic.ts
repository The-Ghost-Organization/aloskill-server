import { OrderStatus, PaymentMethod } from '../../generated/enums.js';
import type { Prisma } from '../../generated/client.js';

/** Order states that mean the buyer has paid (or needs to pay nothing). */
export const PAID_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PAID,
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

/**
 * Orders whose digital items the buyer may open. Online and free orders count
 * once paid. Cash on Delivery orders count only when delivered, because that
 * is when the money is collected; confirming a COD order unlocks nothing.
 */
export const digitalAccessOrderWhere: Prisma.OrderWhereInput = {
  OR: [
    { status: OrderStatus.DELIVERED },
    {
      status: { in: PAID_ORDER_STATUSES },
      OR: [{ paymentMethod: null }, { paymentMethod: { not: PaymentMethod.CASH_ON_DELIVERY } }],
    },
  ],
};

/** Statuses an admin can pick for a physical order. */
export const ADMIN_SETTABLE_STATUSES = [
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
  'RETURNED',
] as const;
export type AdminSettableStatus = (typeof ADMIN_SETTABLE_STATUSES)[number];

/** Nothing more happens to an order in one of these states. */
export const CLOSED_STATUSES: OrderStatus[] = [
  OrderStatus.FAILED,
  OrderStatus.CANCELLED,
  OrderStatus.REFUNDED,
  OrderStatus.RETURNED,
];

export type FulfilmentOrder = {
  status: OrderStatus;
  paymentMethod: PaymentMethod | null;
  totalIsZero: boolean;
  hasPhysicalItems: boolean;
};

const words = (status: string): string => status.toLowerCase().replaceAll('_', ' ');

export const isCashOnDelivery = (order: Pick<FulfilmentOrder, 'paymentMethod'>): boolean =>
  order.paymentMethod === PaymentMethod.CASH_ON_DELIVERY;

/**
 * A new physical order waiting for an admin to confirm it: paid online (or
 * free), or Cash on Delivery that nobody has looked at yet.
 */
export const isAwaitingConfirmation = (order: FulfilmentOrder): boolean =>
  order.hasPhysicalItems &&
  (order.status === OrderStatus.PAID ||
    (isCashOnDelivery(order) && order.status === OrderStatus.PENDING));

/** True while the order can be handed to a courier (API or by hand). */
export const isReadyToShip = (order: Pick<FulfilmentOrder, 'status' | 'paymentMethod'>): boolean =>
  isCashOnDelivery(order)
    ? (
        [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING] as OrderStatus[]
      ).includes(order.status)
    : ([OrderStatus.PAID, OrderStatus.CONFIRMED, OrderStatus.PROCESSING] as OrderStatus[]).includes(
        order.status
      );

/**
 * Why an admin may not move this order to `next`, or null when they may.
 * `next` equal to the current status means "update tracking or add a note".
 * Steps between Confirmed and Out for delivery can go back as well as forward
 * so a wrong click can be corrected.
 */
export function transitionError(order: FulfilmentOrder, next: AdminSettableStatus): string | null {
  const current = order.status;
  if (!order.hasPhysicalItems) {
    return 'Only orders with physical items have delivery steps.';
  }
  if (CLOSED_STATUSES.includes(current)) {
    return `This order is ${words(current)}, so it cannot be changed.`;
  }
  if (current === OrderStatus.PENDING && !isCashOnDelivery(order)) {
    return 'This order is still waiting for online payment. Confirm it after the payment arrives.';
  }
  if (next === current) {
    return null;
  }
  if (current === OrderStatus.DELIVERED && next !== 'RETURNED') {
    return 'This order is delivered. It can only be marked returned now.';
  }
  if (next === 'CANCELLED') {
    if (current === OrderStatus.SHIPPED || current === OrderStatus.OUT_FOR_DELIVERY) {
      return 'The parcel is already with the courier. Mark it returned when it comes back.';
    }
    if (!isCashOnDelivery(order) && !order.totalIsZero) {
      return 'This order was paid online. Record the refund in Financial → Refunds, which cancels it and keeps the money records right.';
    }
  }
  if (next === 'RETURNED') {
    const shipped: OrderStatus[] = [
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
    ];
    if (!shipped.includes(current)) {
      return 'Only a parcel that was shipped can be marked returned. Cancel the order instead.';
    }
  }
  return null;
}

/** States after which the parcel's stock goes back on the shelf. */
export const restocksOn = (next: AdminSettableStatus): boolean =>
  next === 'CANCELLED' || next === 'RETURNED';

export const STATUS_HEADLINE: Record<AdminSettableStatus, string> = {
  CONFIRMED: 'Order confirmed',
  PROCESSING: 'Order is being packed',
  SHIPPED: 'Order handed to the courier',
  OUT_FOR_DELIVERY: 'Order is out for delivery',
  DELIVERED: 'Order delivered',
  CANCELLED: 'Order cancelled',
  RETURNED: 'Order returned',
};
