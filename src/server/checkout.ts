export type OrderForCheckout = {
  // These values come from a persisted order approved by the dairy.
  receiptId: string;
  status: "requested" | "confirmed";
  totalPaise: number;
};

export type CheckoutApproval =
  | { approved: false }
  | { approved: true; mode: "test" | "live" };

export function prepareRazorpayOrder(order: OrderForCheckout, approval: CheckoutApproval) {
  if (!approval.approved || order.status !== "confirmed") return null;
  if (!Number.isSafeInteger(order.totalPaise) || order.totalPaise <= 0) {
    throw new Error("Order must have a confirmed positive INR total in paise");
  }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(order.receiptId)) {
    throw new Error("Order must have an opaque receipt ID of up to 40 characters");
  }

  return {
    mode: approval.mode,
    payload: {
      amount: order.totalPaise,
      currency: "INR" as const,
      receipt: order.receiptId
    }
  };
}
