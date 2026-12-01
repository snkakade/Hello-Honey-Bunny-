import { whatsappUrl } from "../config/site";
import { formatTrialPrice } from "../data/trial";
import { analyticsConsent, loadCheckout, track, type PaymentReply } from "./razorpay-checkout";

type Selection = { pinCode: string; productId: "MILK-500" | "MILK-1L" };
type Quote = {
  quoteId: string;
  subtotalPaise: number;
  deliveryFeePaise: number;
  totalPaise: number;
  pinCode: string;
  items: { productId: string; quantity: number }[];
  state: "pending" | "approved" | "expired" | "recorded";
  paymentStatus: string;
};

const panel = document.querySelector<HTMLDetailsElement>("#trial-online-payment");
const form = document.querySelector<HTMLFormElement>("#trial-payment-form");
const code = document.querySelector<HTMLInputElement>("#trial-access-code");
const reference = document.querySelector<HTMLInputElement>("#trial-quote-reference");
const quoteArea = document.querySelector<HTMLElement>("#trial-payment-quote");
const contact = document.querySelector<HTMLAnchorElement>("#trial-payment-contact");
const refresh = document.querySelector<HTMLButtonElement>("#trial-payment-refresh");
const pay = document.querySelector<HTMLButtonElement>("#trial-payment-pay");
const status = document.querySelector<HTMLElement>("#trial-payment-status");

if (panel && form && code && reference && quoteArea && contact && refresh && pay && status) {
  const review = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  let enabled = false;
  let selection: Selection | null = null;
  let quote: Quote | null = null;
  let lastQuoteReference = "";
  let access = "";
  let revision = 0;

  async function post<T>(path: string, body: object, credential = access): Promise<T> {
    const response = await fetch(`/api/checkout/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${credential}` },
      body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(15000)
    });
    if (response.status === 401) throw new Error("Check the access code shared by our team.");
    if (response.status === 404) throw new Error("This quote could not be found. Check your reference and access code.");
    if (response.status === 409) throw new Error("This quote needs a fresh confirmation. Contact us on WhatsApp before paying.");
    if (!response.ok) throw new Error("Online checkout is unavailable for this request. Continue on WhatsApp.");
    return response.json();
  }

  const renderQuote = (next: Quote) => {
    if (!selection || selection.pinCode !== next.pinCode || next.items.length !== 1 ||
      next.items[0].productId !== selection.productId || next.items[0].quantity !== 1) {
      throw new Error("Select the pack and PIN code that match your quote.");
    }
    quote = next;
    reference.value = lastQuoteReference = next.quoteId;
    quoteArea.hidden = false;
    quoteArea.querySelector("[data-payment-subtotal]")!.textContent = formatTrialPrice(next.subtotalPaise);
    quoteArea.querySelector("[data-payment-delivery]")!.textContent = formatTrialPrice(next.deliveryFeePaise);
    quoteArea.querySelector("[data-payment-total]")!.textContent = formatTrialPrice(next.totalPaise);
    contact.href = whatsappUrl(`Hello, please confirm availability and delivery for my fresh goat milk quote ${next.quoteId}.`);
    const pending = next.state === "pending";
    const awaitingCapture = next.state === "approved" && next.paymentStatus === "AUTHORIZED";
    contact.hidden = !pending;
    refresh.hidden = !pending && !awaitingCapture;
    pay.hidden = next.state !== "approved" || awaitingCapture;
    status.textContent = pending
      ? "Share this quote on WhatsApp so we can confirm your order."
      : next.state === "approved"
        ? awaitingCapture ? "Payment is awaiting verification." : "Your order is confirmed. Review the total before paying."
        : next.state === "recorded"
          ? next.paymentStatus === "CAPTURED" ? "Payment already verified." : "A payment or refund has already been recorded for this quote."
          : "This quote expired. Clear the reference to request a new quote.";
  };

  const loadQuote = async (event: Event) => {
    event.preventDefault();
    if (!selection || review.disabled) return;
    const session = ++revision;
    const currentSelection = selection;
    const enteredCode = code.value.trim();
    if (enteredCode) access = enteredCode;
    if (!access) return;
    code.value = "";
    code.required = false;
    quote = null;
    quoteArea.hidden = true;
    review.disabled = true;
    status.textContent = "Checking your order…";
    try {
      if (!reference.value.trim()) {
        const created = await post<{ quoteId: string }>("quote", {
          pinCode: currentSelection.pinCode,
          items: [{ productId: currentSelection.productId, quantity: 1 }]
        });
        if (session !== revision) return;
        reference.value = lastQuoteReference = created.quoteId;
      }
      const next = await post<Quote>("quote-status", { quoteId: reference.value.trim() });
      if (session === revision) renderQuote(next);
    } catch (error) {
      if (session !== revision) return;
      if (enteredCode) code.required = true;
      status.textContent = error instanceof Error ? error.message : "Continue on WhatsApp for help.";
    } finally {
      review.disabled = false;
    }
  };

  form.addEventListener("submit", loadQuote);
  refresh.addEventListener("click", loadQuote);
  pay.addEventListener("click", async () => {
    if (!quote || quote.state !== "approved" || pay.disabled) return;
    const approved = quote;
    const credential = access;
    const session = revision;
    pay.disabled = true;
    status.textContent = "Opening Razorpay…";
    try {
      const order = await post<{ orderId: string; providerOrderId: string; keyId: string; amount: number; currency: string }>(
        "create-order", { quoteId: approved.quoteId }, credential
      );
      if (session !== revision) return;
      if (order.amount !== approved.totalPaise || order.currency !== "INR") throw new Error("The total changed. Contact us before paying.");
      const Razorpay = await loadCheckout();
      if (session !== revision) return;
      let verifying = false;
      const checkout = new Razorpay({
        key: order.keyId, order_id: order.providerOrderId, amount: order.amount, currency: order.currency, name: "Hello Honey Bunny",
        modal: { ondismiss: () => {
          if (session !== revision || verifying) return;
          pay.disabled = false;
          status.textContent = "Payment window closed.";
        } },
        handler: async (payment: PaymentReply) => {
          verifying = true;
          status.textContent = "Verifying payment…";
          try {
            const result = await post<{ status: string; purchase?: object }>("verify", {
              ...payment, orderId: order.orderId, analyticsConsent: analyticsConsent()
            }, credential);
            if (result.purchase) track("purchase", result.purchase);
            if (session !== revision) return;
            refresh.hidden = result.status === "CAPTURED";
            status.textContent = result.status === "CAPTURED"
              ? "Payment verified. Your order is confirmed."
              : "Payment is awaiting confirmation. Check with us before retrying.";
            pay.hidden = true;
          } catch {
            if (session !== revision) return;
            refresh.hidden = false;
            status.textContent = "Payment has not been verified yet. Contact us with your quote reference before retrying.";
            pay.hidden = true;
          }
        }
      });
      checkout.on("payment.failed", () => {
        if (session === revision) status.textContent = "Payment failed. You can try another method in Razorpay.";
      });
      checkout.open();
    } catch (error) {
      if (session !== revision) return;
      status.textContent = error instanceof Error ? error.message : "Continue on WhatsApp for help.";
      pay.disabled = false;
    }
  });

  const syncPanel = () => {
    panel.hidden = !enabled || !selection;
  };

  document.addEventListener("hhb-trial-payment-selection", event => {
    const next = (event as CustomEvent<Selection | null>).detail;
    if (selection?.pinCode === next?.pinCode && selection?.productId === next?.productId) return;
    selection = next;
    if (reference.value === lastQuoteReference) reference.value = "";
    lastQuoteReference = "";
    revision++;
    quote = null;
    quoteArea.hidden = true;
    status.textContent = "";
    pay.disabled = false;
    syncPanel();
  });

  void fetch("/api/checkout/readiness", { cache: "no-store", signal: AbortSignal.timeout(5000) })
    .then(response => response.ok ? response.json() : null)
    .then(readiness => {
      enabled = readiness?.enabled === true;
      syncPanel();
    }).catch(() => {});
}
