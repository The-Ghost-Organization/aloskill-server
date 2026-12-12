import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type FulfilmentOrder,
  isAwaitingConfirmation,
  isReadyToShip,
  transitionError,
} from './order.fulfilment.logic.js';

const order = (over: Partial<FulfilmentOrder> = {}): FulfilmentOrder => ({
  status: 'PAID',
  paymentMethod: 'ONLINE_PAYMENT',
  totalIsZero: false,
  hasPhysicalItems: true,
  ...over,
});
const cod = (over: Partial<FulfilmentOrder> = {}) =>
  order({ paymentMethod: 'CASH_ON_DELIVERY', status: 'PENDING', ...over });

void test('a paid online order and a new COD order wait for confirmation', () => {
  assert.equal(isAwaitingConfirmation(order()), true);
  assert.equal(isAwaitingConfirmation(cod()), true);
  assert.equal(isAwaitingConfirmation(order({ status: 'PENDING' })), false);
  assert.equal(isAwaitingConfirmation(order({ hasPhysicalItems: false })), false);
  assert.equal(isAwaitingConfirmation(cod({ status: 'CONFIRMED' })), false);
});

void test('admins confirm and advance a paid order, and can step back', () => {
  assert.equal(transitionError(order(), 'CONFIRMED'), null);
  assert.equal(transitionError(order({ status: 'CONFIRMED' }), 'SHIPPED'), null);
  assert.equal(transitionError(order({ status: 'SHIPPED' }), 'PROCESSING'), null);
  assert.equal(transitionError(order({ status: 'OUT_FOR_DELIVERY' }), 'DELIVERED'), null);
});

void test('an unpaid online order cannot be confirmed', () => {
  assert.match(
    transitionError(order({ status: 'PENDING' }), 'CONFIRMED') ?? '',
    /waiting for online payment/
  );
});

void test('digital-only and closed orders have no delivery steps', () => {
  assert.match(transitionError(order({ hasPhysicalItems: false }), 'CONFIRMED') ?? '', /physical/);
  for (const status of ['CANCELLED', 'REFUNDED', 'RETURNED', 'FAILED'] as const) {
    assert.match(transitionError(order({ status }), 'CONFIRMED') ?? '', /cannot be changed/);
  }
});

void test('COD and free orders can be cancelled before shipping; paid ones go through refunds', () => {
  assert.equal(transitionError(cod(), 'CANCELLED'), null);
  assert.equal(transitionError(cod({ status: 'PROCESSING' }), 'CANCELLED'), null);
  assert.equal(transitionError(order({ totalIsZero: true }), 'CANCELLED'), null);
  assert.match(transitionError(order({ status: 'CONFIRMED' }), 'CANCELLED') ?? '', /Refunds/);
  assert.match(transitionError(cod({ status: 'SHIPPED' }), 'CANCELLED') ?? '', /returned/);
});

void test('only shipped or delivered parcels can be returned', () => {
  assert.equal(transitionError(cod({ status: 'OUT_FOR_DELIVERY' }), 'RETURNED'), null);
  assert.equal(transitionError(order({ status: 'DELIVERED' }), 'RETURNED'), null);
  assert.match(transitionError(order({ status: 'CONFIRMED' }), 'RETURNED') ?? '', /Cancel/);
  assert.match(
    transitionError(order({ status: 'DELIVERED' }), 'SHIPPED') ?? '',
    /only be marked returned/
  );
});

void test('same status is allowed so admins can add tracking or a note', () => {
  assert.equal(transitionError(order({ status: 'SHIPPED' }), 'SHIPPED'), null);
});

void test('ready to ship: paid or confirmed, COD before shipping', () => {
  assert.equal(isReadyToShip(order()), true);
  assert.equal(isReadyToShip(order({ status: 'PENDING' })), false);
  assert.equal(isReadyToShip(cod()), true);
  assert.equal(isReadyToShip(cod({ status: 'SHIPPED' })), false);
});
