// What a student must supply to register for an elective, and the rules for
// each field. The web form checks the same things, but this is the check that
// counts: a request that skips the form still has to pass it.

export const STUDENT_TYPES = ['fresher', 'repeater'];
export const YEARS = [1, 2, 3, 4, 5]; // Architecture runs five years

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Bhutanese mobile numbers: 8 digits starting 16, 17 or 77, optional +975.
const PHONE = /^(\+975)?(16|17|77)\d{6}$/;
const MEDIA_ID = /^MED-\w+$/;

/**
 * Returns { value } with the cleaned registration, or { errors } listing every
 * field that is wrong, so the student can fix them all at once.
 */
export function validateRegistration(input) {
  const r = input ?? {};
  const errors = [];
  const text = (v) => (typeof v === 'string' ? v.trim() : '');

  const fullName = text(r.fullName);
  if (fullName.length < 2 || fullName.length > 100) errors.push('fullName: 2 to 100 characters');

  const email = text(r.email).toLowerCase();
  if (!EMAIL.test(email)) errors.push('email: not a valid email address');

  const phone = text(r.phone).replace(/[\s-]/g, '');
  if (!PHONE.test(phone)) errors.push('phone: 8-digit Bhutanese mobile number, e.g. 17123456');

  const studentType = text(r.studentType).toLowerCase();
  if (!STUDENT_TYPES.includes(studentType)) errors.push('studentType: fresher or repeater');

  const year = Number(r.year);
  if (!YEARS.includes(year)) errors.push('year: 1 to 5');

  const paymentReference = text(r.payment?.reference);
  if (paymentReference.length < 4 || paymentReference.length > 40) {
    errors.push('payment.reference: the payment journal/transaction number');
  }
  const paymentReceiptId = text(r.payment?.receiptId);
  if (!MEDIA_ID.test(paymentReceiptId)) errors.push('payment.receiptId: upload the payment receipt');

  const drugTestReportId = text(r.drugTestReportId);
  if (!MEDIA_ID.test(drugTestReportId)) errors.push('drugTestReportId: upload the drug test report');

  if (errors.length) return { errors };
  return {
    value: {
      fullName, email, phone, studentType, year,
      payment: { reference: paymentReference, receiptId: paymentReceiptId },
      drugTestReportId,
    },
  };
}

/** Roles allowed to see other students' registration details and documents. */
export const STAFF_ROLES = ['sysadmin', 'admin-staff'];
export const isStaff = (rolesHeader) =>
  String(rolesHeader ?? '').split(',').some((r) => STAFF_ROLES.includes(r.trim()) || r.trim() === 'system');
