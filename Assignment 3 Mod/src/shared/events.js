// Asynchronous messaging between services.
//
// A service publishes a fact that has happened ("fault.reported") and carries
// on; it does not know or care who is listening. That is what lets one service
// be down or redeploying without breaking the one that published.
//
// Two transports, same API:
//   EVENT_TRANSPORT=http    fan-out through the registry's bus — no broker to
//                           install, used for the local demo and the tests
//   EVENT_TRANSPORT=rabbit  RabbitMQ, used in the Docker profile
//
// The event names and payloads are the catalogue in docs/architecture.md.

import { config } from './config.js';

export const EVENTS = {
  FAULT_REPORTED: 'fault.reported',
  FAULT_PHOTO_UPLOADED: 'fault.photo.uploaded',
  WORKORDER_CREATED: 'workorder.created',
  WORKORDER_ASSIGNED: 'workorder.assigned',
  WORKORDER_OVERDUE: 'workorder.overdue',
  WORKORDER_RESOLVED: 'workorder.resolved',
  WORKORDER_STATUS_CHANGED: 'workorder.status.changed',
  FAULT_STATUS_CHANGED: 'fault.status.changed',
  CAMPUS_EVENT_REVIEWED: 'campus-event.reviewed',
  MEDICAL_REVIEWED: 'attendance.medical.reviewed',
  METER_READING_SUBMITTED: 'meter.reading.submitted',
  UTILITY_ANOMALY: 'utility.anomaly',
  ENROLMENT_CONFIRMED: 'enrolment.confirmed',
  ENROLMENT_REVIEWED: 'enrolment.reviewed',
  USER_REGISTERED: 'user.registered',
  ATTENDANCE_RECORDED: 'attendance.recorded',
  ATTENDANCE_BELOW_THRESHOLD: 'attendance.below_threshold',
  LOAN_ISSUED: 'library.loan.issued',
  LOAN_OVERDUE: 'library.loan.overdue',
  MEDIA_UPLOADED: 'media.uploaded',
  FEEDBACK_SUBMITTED: 'feedback.submitted',
};

/** Publish an event. Never throws: a broker problem must not fail the caller. */
export async function publish(type, payload, log) {
  const envelope = {
    type,
    payload,
    publishedAt: new Date().toISOString(),
    id: `evt-${Math.random().toString(36).slice(2, 10)}`,
  };
  try {
    if (config.eventTransport === 'rabbit') {
      await publishToRabbit(envelope);
    } else {
      await fetch(`${config.registryUrl}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
      });
    }
    log?.info('event published', { type, eventId: envelope.id });
  } catch (err) {
    log?.warn('event publish failed, continuing', { type, err: String(err) });
  }
  return envelope;
}

async function publishToRabbit(envelope) {
  const amqp = await import('amqplib').catch(() => null);
  if (!amqp) throw new Error('amqplib not installed');
  const conn = await amqp.connect(config.rabbitUrl);
  const ch = await conn.createChannel();
  await ch.assertExchange('smartcampus', 'topic', { durable: true });
  ch.publish('smartcampus', envelope.type, Buffer.from(JSON.stringify(envelope)));
  await ch.close();
  await conn.close();
}

/** Tell the bus which events this service wants delivered to its inbox. */
export async function subscribe({ service, url, eventTypes, log }) {
  if (!eventTypes?.length) return;
  const send = async () => {
    try {
      await fetch(`${config.registryUrl}/subscriptions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ service, url: `${url}/events/inbox`, eventTypes }),
      });
    } catch {
      // Registry not up yet; the heartbeat in registerSelf retries the pair.
    }
  };
  await send();
  const timer = setInterval(send, 10_000);
  timer.unref?.();
  log?.debug('subscribed to events', { eventTypes });
}
