import { formatTrialPrice } from "../data/trial";

type Order = { id: string; total_paise: number; payment_status: string; fulfilment_status: string };
type Subscription = { id: string; plan_id: string; agreed_paise: number; mandate_status: string };

const form = document.querySelector<HTMLFormElement>("#order-account-form");
const code = document.querySelector<HTMLInputElement>("#order-account-code");
const status = document.querySelector<HTMLElement>("#order-account-status");
const details = document.querySelector<HTMLElement>("#order-account-details");
const orders = document.querySelector<HTMLElement>("#order-account-orders");
const subscriptions = document.querySelector<HTMLElement>("#order-account-subscriptions");
const readable = (value: string) => value.toLowerCase().replaceAll("_", " ");

if (form && code && status && details && orders && subscriptions) {
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const headers = { Authorization: `Bearer ${code.value.trim()}`, "Content-Type": "application/json" };
    code.value = "";
    details.hidden = true;
    orders.replaceChildren();
    subscriptions.replaceChildren();
    status.textContent = "Loading your account…";
    submit.disabled = true;
    const call = async <T>(path: string, body?: object): Promise<T> => {
      const response = await fetch(`/api/customer/${path}`, {
        headers, cache: "no-store", method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined
      });
      if (!response.ok) throw new Error("Account unavailable");
      return response.json();
    };
    try {
      const [orderData, subscriptionData] = await Promise.all([
        call<{ orders: Order[] }>("orders"), call<{ subscriptions: Subscription[] }>("subscriptions")
      ]);
      const item = (text: string) => Object.assign(document.createElement("li"), { textContent: text });
      orders.replaceChildren(...(orderData.orders.length ? orderData.orders.map(order => item(
        `${order.id} · ${formatTrialPrice(order.total_paise)} · Payment ${readable(order.payment_status)} · Order ${readable(order.fulfilment_status)}`
      )) : [item("You have no orders yet.")]));
      subscriptions.replaceChildren(...(subscriptionData.subscriptions.length ? subscriptionData.subscriptions.map(sub => {
        const row = item(`${sub.plan_id} · ${formatTrialPrice(sub.agreed_paise)} every four weeks · ${readable(sub.mandate_status)}`);
        const controls = document.createElement("div");
        controls.className = "button-row";
        for (const kind of ["pause", "cancel"]) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "button button-secondary";
          button.textContent = kind === "pause" ? "Request a pause" : "Request cancellation";
          button.addEventListener("click", async () => {
            button.disabled = true;
            try {
              await call(`subscriptions/${kind}-request`, { subscriptionId: sub.id });
              status.textContent = "Request sent. Our team will review it.";
            } catch {
              button.disabled = false;
              status.textContent = "We couldn’t submit the request. Please contact us on WhatsApp.";
            }
          });
          controls.append(button);
        }
        row.append(controls);
        return row;
      }) : [item("You have no subscriptions yet.")]));
      details.hidden = false;
      status.textContent = "";
    } catch {
      status.textContent = "We couldn’t open your account. Check your access code or contact us on WhatsApp.";
    } finally {
      submit.disabled = false;
    }
  });
}
