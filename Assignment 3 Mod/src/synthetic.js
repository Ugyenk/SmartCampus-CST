// Synthetic registration details for the seed, the demo and the tests.
//
// IMPORTANT: none of this is real. The names are generic, the email domain is
// reserved for examples (RFC 2606) and the documents are placeholder IDs.

const NAMES = ['Student A', 'Student B', 'Student C', 'Student D', 'Student E'];

export function syntheticRegistration(n = 0) {
  return {
    fullName: `${NAMES[n % NAMES.length]} ${n}`,
    email: `student${n}@example.edu`,
    phone: `17${String(100000 + (n % 900000)).padStart(6, '0')}`,
    studentType: n % 7 === 0 ? 'repeater' : 'fresher',
    year: (n % 4) + 1,
    payment: { reference: `JRNL${String(n).padStart(6, '0')}`, receiptId: 'MED-SYNTHETIC' },
    drugTestReportId: 'MED-SYNTHETIC',
  };
}
