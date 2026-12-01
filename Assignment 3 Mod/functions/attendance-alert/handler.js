// ATTENDANCE ALERT — event-triggered on attendance.below_threshold
//
// RUB regulations bar a student below 75% attendance from sitting the end-of-
// semester examination. Today that is discovered when the registers are added
// up at the end of the semester, which is far too late for the student to do
// anything about it.
//
// The attendance service publishes attendance.below_threshold the moment a
// student crosses the line. This function turns that fact into a message to
// the student and their tutor.
//
// Why a function: it fires rarely, runs for milliseconds, and — most
// importantly — it keeps the attendance service out of the business of sending
// e-mail. Attendance publishes a fact. What anyone does about that fact is
// somebody else's problem, and that boundary is what lets the notification
// route change without touching attendance at all.

const NOTIFICATION = process.env.NOTIFICATION_URL || `http://127.0.0.1:${8082 + (Number(process.env.PORT_OFFSET) || 0)}`;
const PROFILE = process.env.PROFILE_URL || `http://127.0.0.1:${8088 + (Number(process.env.PORT_OFFSET) || 0)}`;
// Internal caller: the "system" role, which no sign-in token can carry.
const SYSTEM = { 'x-user-id': 'system:attendance-alert', 'x-user-roles': 'system' };

export async function handle(event = {}) {
  const p = event.payload ?? event;
  const { studentId, moduleCode, percentage, threshold = 75 } = p;

  if (!studentId || !moduleCode) {
    return { function: 'attendance-alert', skipped: true, reason: 'event missing studentId or moduleCode' };
  }

  // Who is the tutor? Only the profile service knows, so ask it rather than
  // expecting the event to carry a copy that can go stale.
  let tutorId = null;
  try {
    const res = await fetch(`${PROFILE}/students/${studentId}`, { headers: SYSTEM });
    if (res.ok) tutorId = (await res.json()).tutorId ?? null;
  } catch {
    // The alert to the student still goes out; a missing tutor is not a reason
    // to drop the whole notification.
  }

  const pct = typeof percentage === 'number' ? percentage.toFixed(1) : '?';
  const messages = [
    {
      to: studentId,
      channel: 'email',
      subject: `Attendance below ${threshold}% in ${moduleCode}`,
      body:
        `Your recorded attendance in ${moduleCode} is ${pct}%, which is below the ` +
        `${threshold}% required to sit the end-of-semester examination.\n\n` +
        `Speak to your module tutor this week. If any session was recorded in ` +
        `error, raise it now rather than at the end of the semester.`,
      // The same student crossing the same threshold in the same module must
      // produce one message, however many times the event is delivered.
      idempotencyKey: `attendance-alert:${studentId}:${moduleCode}`,
    },
  ];

  if (tutorId) {
    messages.push({
      to: tutorId,
      channel: 'email',
      subject: `${studentId} is below ${threshold}% in ${moduleCode}`,
      body: `${studentId} is at ${pct}% attendance in ${moduleCode}.`,
      idempotencyKey: `attendance-alert-tutor:${studentId}:${moduleCode}`,
    });
  }

  const sent = [];
  for (const message of messages) {
    try {
      const res = await fetch(`${NOTIFICATION}/notifications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...SYSTEM },
        body: JSON.stringify(message),
      });
      if (res.ok) sent.push(message.to);
    } catch {
      // Notification is down. The event is not lost — the bus will redeliver,
      // and the idempotency key stops the retry from doubling the message.
    }
  }

  return {
    function: 'attendance-alert',
    studentId, moduleCode, percentage, threshold,
    notified: sent,
    tutorFound: Boolean(tutorId),
  };
}

export default handle;
