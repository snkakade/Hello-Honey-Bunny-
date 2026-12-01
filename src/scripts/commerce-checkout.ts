import { formatTrialPrice } from "../data/trial";

type Quote = {
  quoteId: string; items: { productId: string; quantity: number; lineTotalPaise: number }[];
  deliveryFeePaise: number; totalPaise: number;
};
type PaymentReply = { razorpay_payment_id: string; razorpay_signature: string };
type CheckoutProvider = new (options: {
  key: string; order_id: string; amount: number; currency: string; name: string;
  handler: (payment: PaymentReply) => Promise<void>; modal: { ondismiss: () => void };
}) => { open(): void; on(event: string, handler: () => void): void };

async function loadCheckout() {
  const host = window as Window & { Razorpay?: CheckoutProvider };
  if (!host.Razorpay) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Payment unavailable"));
      document.head.append(script);
    });
  }
  if (!host.Razorpay) throw new Error("Payment unavailable");
  return host.Razorpay;
}

function analyticsConsent() {
  try { return JSON.parse(localStorage.getItem("hhb_consent_v2") ?? "null")?.analytics === true; }
  catch { return false; }
}
const track = (event: string, data: object) => {
  if (analyticsConsent()) Reflect.get(window, "hhbTrack")?.(event, data);
};

const form = document.querySelector<HTMLFormElement>("[data-commerce-form]");
const code = document.querySelector<HTMLInputElement>("#checkout-code");
const pin = document.querySelector<HTMLInputElement>("#checkout-pin");
const small = document.querySelector<HTMLInputElement>("#checkout-500");
const large = document.querySelector<HTMLInputElement>("#checkout-1000");
const payControl = document.querySelector<HTMLElement>("[data-pay-control]");
const payButton = document.querySelector<HTMLButtonElement>("[data-open-payment]");
const status = document.querySelector<HTMLElement>("[data-commerce-status]");
const summary = document.querySelector<HTMLElement>("[data-quote-summary]");
const lines = document.querySelector<HTMLElement>("[data-quote-lines]");
const total = document.querySelector<HTMLElement>("[data-quote-total]");

if (form && code && pin && small && large && payControl && payButton && status && summary && lines && total) {
  let quoteId = "";
  let accessCode = "";
  let quoteRevision = 0;
  const post = async <T>(path: string, data: object): Promise<T> => {
    const response = await fetch(`/api/checkout/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessCode}` },
      body: JSON.stringify(data), cache: "no-store"
    });
    if (response.status === 409) throw new Error("We still need to confirm this quote, or its price has changed. Check with us on WhatsApp.");
    if (response.status === 401) throw new Error("Check the access code from our team.");
    if (!response.ok) throw new Error("Checkout is unavailable for this request. Please contact us on WhatsApp.");
    return response.json();
  };
  form.addEventListener("input", () => {
    quoteRevision++;
    quoteId = "";
    summary.hidden = true;
    payControl.hidden = true;
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const revision = ++quoteRevision;
    accessCode = code.value.trim();
    code.value = "";
    quoteId = "";
    summary.hidden = true;
    payControl.hidden = true;
    status.textContent = "Checking your quote…";
    const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
    submit.disabled = true;
    try {
      const items = [
        { productId: "MILK-500", quantity: small.valueAsNumber },
        { productId: "MILK-1L", quantity: large.valueAsNumber }
      ].filter(item => item.quantity > 0);
      const quote = await post<Quote>("quote", { pinCode: pin.value, items });
      if (revision !== quoteRevision) return;
      quoteId = quote.quoteId;
      track("begin_checkout", { currency: "INR", value: quote.totalPaise / 100, items: quote.items.map(item => ({
        item_id: item.productId, quantity: item.quantity, price: item.lineTotalPaise / (100 * item.quantity)
      })) });
      lines.replaceChildren(...quote.items.map(item => {
        const line = document.createElement("li");
        line.textContent = `${item.productId === "MILK-500" ? "500 ml" : "1 litre"} × ${item.quantity} · ${formatTrialPrice(item.lineTotalPaise)}`;
        return line;
      }));
      total.textContent = `Delivery ${formatTrialPrice(quote.deliveryFeePaise)} · Total ${formatTrialPrice(quote.totalPaise)}`;
      summary.hidden = false;
      payControl.hidden = false;
      status.textContent = `Quote reference: ${quoteId}. Share this with us to confirm your order before paying.`;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Please contact us on WhatsApp.";
    } finally {
      submit.disabled = false;
    }
  });
  payButton.addEventListener("click", async () => {
    if (!quoteId || payButton.disabled) return;
    payButton.disabled = true;
    status.textContent = "Checking payment availability…";
    try {
      const order = await post<{ orderId: string; providerOrderId: string; keyId: string; amount: number; currency: string }>("create-order", { quoteId });
      const Razorpay = await loadCheckout();
      const checkout = new Razorpay({
        key: order.keyId, order_id: order.providerOrderId, amount: order.amount, currency: order.currency, name: "Hello Honey Bunny",
        handler: async payment => {
          try {
            const result = await post<{ status: string; purchase?: object }>("verify", {
              ...payment, orderId: order.orderId, analyticsConsent: analyticsConsent()
            });
            if (result.purchase) track("purchase", result.purchase);
            status.textContent = result.status === "CAPTURED" ? "Payment verified. Your order is confirmed." : "Payment is awaiting confirmation. Check with us before retrying.";
          } catch {
            status.textContent = "We could not confirm the payment yet. Contact us with your order reference before retrying.";
          }
        },
        modal: { ondismiss: () => { payButton.disabled = false; status.textContent = "Payment window closed."; } }
      });
      checkout.on("payment.failed", () => { status.textContent = "Payment failed. Check your payment method or contact us on WhatsApp."; });
      checkout.open();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Please contact us on WhatsApp.";
      payButton.disabled = false;
    }
  });
}
