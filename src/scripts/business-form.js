const root = document.querySelector("[data-business-form]");
if (root) {
  const form = root.querySelector("#business-form"); const status = root.querySelector("#business-status"); const fallback = root.querySelector("[data-business-fallback]"); const output = root.querySelector("[data-business-text]");
  const required = ["business-contact", "business-email", "business-phone", "business-type", "business-location", "business-product", "business-message", "business-method"];
  form.addEventListener("submit", (event) => {
    event.preventDefault(); const data = new FormData(form); let valid = true;
    required.forEach((id) => { const input = document.getElementById(id); const error = document.getElementById(`${id}-error`); const message = String(data.get(input.name) || "").trim() ? "" : "This field is required."; input.setAttribute("aria-invalid", message ? "true" : "false"); error.textContent = message; if (message) valid = false; });
    if (!valid) { window.hhbTrack?.("form_validation_error", { form_name: "business_enquiry", error_type: "required_fields" }); status.textContent = "Please correct the highlighted fields."; status.className = "form-status error"; root.querySelector("[aria-invalid='true']")?.focus(); return; }
    const message = ["Hello, I would like to start a food business conversation.", "", `Contact name: ${data.get("contact")}`, `Email: ${data.get("email")}`, `Phone: ${data.get("phone")}`, `Company or business: ${String(data.get("business") || "").trim() || "Not specified"}`, `Website: ${String(data.get("website") || "").trim() || "Not specified"}`, `Enquiry type: ${data.get("type")}`, `Location: ${data.get("location")}`, `Product interest: ${data.get("product")}`, `Approximate requirement: ${String(data.get("requirement") || "").trim() || "Not specified"}`, `Message: ${data.get("message")}`, `Optional marketing permission: ${data.get("marketing") === "yes" ? "Yes" : "No"}`, "", "I understand that this enquiry does not guarantee immediate supply."].join("\n");
    output.textContent = message; fallback.hidden = false;
    const intent = { placement: "business_enquiry", element_type: "form", contact_method: data.get("method") === "email" ? "email" : "whatsapp" };
    window.hhbTrack?.("form_submit", intent);
    window.hhbTrack?.("business_enquiry_handoff", intent);
    const url = data.get("method") === "email" ? `mailto:${root.dataset.email}?subject=${encodeURIComponent("Food business enquiry")}&body=${encodeURIComponent(message)}` : `https://wa.me/${root.dataset.whatsapp}?text=${encodeURIComponent(message)}`;
    const opened = window.open(url, "_blank", "noopener,noreferrer"); status.textContent = opened ? "Your chosen service has been opened. Please review and send the enquiry there." : "The handoff could not be opened automatically. Copy the formatted enquiry below."; status.className = opened ? "form-status" : "form-status error";
  });
  root.querySelector("[data-copy-business]").addEventListener("click", async () => { const copyStatus = root.querySelector("[data-business-copy-status]"); try { await navigator.clipboard.writeText(output.textContent); copyStatus.textContent = "Enquiry copied."; window.hhbTrack?.("copy_request", { form_name: "business_enquiry" }); } catch { copyStatus.textContent = "Copy was unavailable. Select the enquiry text and copy it manually."; } });
}
