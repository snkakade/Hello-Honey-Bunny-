import { enquiryReference } from "./enquiry-reference";
import { formatTrialPrice } from "../data/trial";
import { bindDeliveryEstimate } from "./delivery-estimate";

const root = document.querySelector("[data-request-builder]");

if (root) {
  const form = root.querySelector("#batch-form");
  const areaInput = root.querySelector("#request-area");
  const arrangement = root.querySelector("#request-arrangement");
  const milkSubtotal = root.querySelector("#request-milk-subtotal");
  let deliveryPaise = null;
  const estimateDelivery = bindDeliveryEstimate(root.querySelector("#request-delivery-fee"), fee => {
    deliveryPaise = fee;
    syncSubtotal();
  });
  const updateFee = () => estimateDelivery(arrangement.value && arrangement.selectedIndex !== 1 ? areaInput.value.trim() : "");
  areaInput.addEventListener("input", updateFee);
  arrangement.addEventListener("change", updateFee);
  window.addEventListener("pageshow", updateFee);
  const status = root.querySelector("#request-status");
  const fallback = root.querySelector("[data-fallback]");
  const requestText = root.querySelector("[data-request-text]");
  const maxQuantity = Number(root.dataset.maxQuantity) || 24;
  const quantities = new Map();
  const dateInput = root.querySelector("#request-date");
  const todayInPune = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
  const localDate = () => {
    const parts = Object.fromEntries(todayInPune.formatToParts(new Date()).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  dateInput.min = localDate();
  const requestedProduct = new URLSearchParams(window.location.search).get("product");
  const startingPack = [...root.querySelectorAll("[data-product-id]")]
    .find(card => card.dataset.productId === requestedProduct)?.querySelector("[data-size]");

  root.querySelectorAll("[data-size]").forEach((control) => {
    const initial = control === startingPack ? 1 : 0;
    quantities.set(`${control.closest("[data-product-id]").dataset.productId}|${control.dataset.size}`, initial);
    control.querySelector("output").textContent = String(initial);
    control.querySelector("[data-action='decrease']").disabled = initial === 0;
  });

  const keyFor = (control) => `${control.closest("[data-product-id]").dataset.productId}|${control.closest("[data-size]").dataset.size}`;
  const chosen = () => [...root.querySelectorAll("[data-size]")].map((control) => {
    const product = control.closest("[data-product-id]");
    return { name: product.dataset.productName, size: control.dataset.size, price: Number(control.dataset.price) || 0, quantity: quantities.get(keyFor(control)) || 0 };
  }).filter((item) => item.quantity > 0);

  function syncSubtotal() {
    const items = chosen();
    const milkPaise = items.reduce((sum, item) => sum + item.quantity * item.price * 100, 0);
    milkSubtotal.hidden = milkPaise === 0;
    if (deliveryPaise === null) {
      milkSubtotal.textContent = `Milk subtotal: ${formatTrialPrice(milkPaise)} before delivery`;
      return;
    }
    const label = items.some(item => item.price === 0) ? "Milk and delivery subtotal" : "Subtotal with delivery";
    milkSubtotal.textContent = `${label}: ${formatTrialPrice(milkPaise + deliveryPaise)}`;
  }

  root.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", () => {
    const control = button.closest("[data-size]");
    const product = control.closest("[data-product-id]");
    const key = keyFor(control);
    const change = button.dataset.action === "increase" ? 1 : -1;
    const value = Math.max(0, Math.min(maxQuantity, (quantities.get(key) || 0) + change));
    quantities.set(key, value);
    control.querySelector("output").textContent = String(value);
    control.querySelector("[data-action='decrease']").disabled = value === 0;
    control.querySelector("[data-action='increase']").disabled = value === maxQuantity;
    syncSubtotal();
    window.hhbTrack?.("request_item_change", { form_name: "batch_request", product_id: product.dataset.productId, pack_size: control.dataset.size, change_type: button.dataset.action, quantity: value });
  }));

  syncSubtotal();

  function setError(input, message) {
    const error = document.getElementById(`${input.id}-error`);
    input.setAttribute("aria-invalid", message ? "true" : "false");
    if (error) error.textContent = message;
  }

  function validate(data) {
    let valid = true;
    ["request-name", "request-area", "request-arrangement"].forEach((id) => {
      const input = document.getElementById(id);
      const message = String(data.get(input.name) || "").trim() ? "" : "This field is required.";
      setError(input, message); if (message) valid = false;
    });
    const pastDate = data.get("date") && String(data.get("date")) < localDate();
    setError(dateInput, pastDate ? "Choose today or a future date." : "");
    return valid && !pastDate;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const products = chosen();
    if (!products.length) {
      window.hhbTrack?.("form_validation_error", { form_name: "batch_request", error_type: "no_product" });
      status.textContent = "Choose at least one product and pack size.";
      status.className = "form-status error";
      root.querySelector("[data-action='increase']")?.focus();
      return;
    }
    if (!validate(data)) {
      window.hhbTrack?.("form_validation_error", { form_name: "batch_request", error_type: "required_or_date" });
      status.textContent = "Please correct the highlighted fields.";
      status.className = "form-status error";
      root.querySelector("[aria-invalid='true']")?.focus();
      return;
    }
    const lines = products.map((product, index) => `${index + 1}. ${product.name} (${product.size}) x ${product.quantity}${product.price ? ` · ${formatTrialPrice(product.price * product.quantity * 100)} before delivery` : ""}`);
    const message = ["Hello, I would like to check availability for the following:", `Reference: ${enquiryReference()}`, "", ...lines, "", `Name: ${String(data.get("name")).trim()}`, `Area or postcode: ${String(data.get("area")).trim()}`, `Preferred arrangement: ${data.get("arrangement")}`, `Preferred date: ${data.get("date") || "Flexible"}`, `Notes: ${String(data.get("notes") || "").trim() || "None"}`, "", "Please confirm current batch availability, final pricing and the available pickup or delivery option."].join("\n");
    const whatsapp = `https://wa.me/${root.dataset.whatsapp}?text=${encodeURIComponent(message)}`;
    root.querySelector("[data-open-request]").href = whatsapp;
    requestText.textContent = message;
    fallback.hidden = false;
    const intent = {
      placement: "batch_request", element_type: "form", contact_method: "whatsapp",
      product_count: products.length, quantity: products.reduce((total, product) => total + product.quantity, 0),
      preferred_arrangement: ["unknown", "pickup", "delivery", "either"][arrangement.selectedIndex] ?? "unknown",
      quote_result: arrangement.selectedIndex === 1 ? "not_applicable" : deliveryPaise !== null ? "estimated" : "manual_confirmation"
    };
    window.hhbTrack?.("form_submit", intent);
    window.hhbTrack?.("order_enquiry_handoff", intent);
    window.open(whatsapp, "_blank", "noopener,noreferrer");
    status.textContent = "Review and send your request in WhatsApp. If it didn’t open, use the link below.";
    status.className = "form-status";
  });

  root.querySelector("[data-copy-request]").addEventListener("click", async () => {
    const copyStatus = root.querySelector("[data-copy-status]");
    try { await navigator.clipboard.writeText(requestText.textContent); copyStatus.textContent = "Request copied."; window.hhbTrack?.("copy_request", { form_name: "batch_request" }); }
    catch { copyStatus.textContent = "Copy was unavailable. Select the request text and copy it manually."; }
  });
}
