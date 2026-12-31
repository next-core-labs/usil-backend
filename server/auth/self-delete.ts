import type { VendorEarnings } from '../payouts/earnings.ts';

export const DELETE_OPEN_ORDERS = 'عندك طلبات مدفوعة لم تكتمل. نفّذها أو اعتذر عنها أولاً، ثم احذف حسابك.';
export const DELETE_PAYOUT_IN_REVIEW = 'عندك طلب سحب أرباح قيد المراجعة. انتظر التحويل، ثم احذف حسابك.';
export const DELETE_BALANCE_LEFT = 'عندك رصيد لم تسحبه. اسحبه من لوحة المورّد أو تواصل مع الدعم، ثم احذف حسابك.';

/** What a vendor must settle before deleting their own account, or null when nothing is open. */
export function selfDeleteProblem(earnings: Pick<VendorEarnings, 'pending' | 'available' | 'inReview'>): string | null {
  if (earnings.pending > 0) return DELETE_OPEN_ORDERS;
  if (earnings.inReview > 0) return DELETE_PAYOUT_IN_REVIEW;
  if (earnings.available > 0) return DELETE_BALANCE_LEFT;
  return null;
}
