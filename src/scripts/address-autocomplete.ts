type AddressComponent = { types: string[]; longText: string };
type Place = {
  addressComponents?: AddressComponent[];
  fetchFields: (options: { fields: string[] }) => Promise<unknown>;
};
type Selection = Event & { placePrediction: { toPlace: () => Place } };
type Widget = HTMLElement & { includedRegionCodes: string[]; placeholder: string; value: string; disabled: boolean };
type PlacesLibrary = { PlaceAutocompleteElement: new () => Widget };
type MapsWindow = Window & {
  google?: { maps: { importLibrary: (name: "places") => Promise<PlacesLibrary> } };
  hhbMapsReady?: () => void;
  gm_authFailure?: () => void;
};

const host = window as MapsWindow;
let library: Promise<PlacesLibrary | null> | undefined;

async function loadPlaces() {
  const response = await fetch("/api/address-search", { signal: AbortSignal.timeout(5000) });
  if (!response.ok) return null;
  const { key } = await response.json() as { key?: string };
  if (!key) return null;

  await new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    const timer = window.setTimeout(fail, 8000);
    function fail() {
      window.clearTimeout(timer);
      script.remove();
      reject(new Error("Google address search unavailable"));
    }
    host.hhbMapsReady = () => { window.clearTimeout(timer); resolve(); };
    host.gm_authFailure = () => {
      fail();
      document.querySelectorAll<HTMLElement>("[data-address-search]").forEach(row => { row.hidden = true; });
    };
    const params = new URLSearchParams({ key, loading: "async", v: "weekly", callback: "hhbMapsReady", language: "en", region: "IN" });
    script.src = `https://maps.googleapis.com/maps/api/js?${params}`;
    script.async = true;
    script.onerror = fail;
    document.head.append(script);
  });
  return host.google?.maps.importLibrary("places") ?? null;
}

function addressDetails(components: AddressComponent[]) {
  const get = (type: string) => components.find(component => component.types.includes(type))?.longText;
  const street = [get("street_number"), get("route")].filter(Boolean).join(" ");
  const building = get("premise") ?? get("sublocality_level_2") ?? get("sublocality_level_1");
  const city = get("locality") ?? get("postal_town") ?? get("administrative_area_level_2");
  const pin = get("postal_code");
  const lines = [...new Set([get("subpremise"), building, street, get("sublocality_level_1"), city, get("administrative_area_level_1"), pin].filter(Boolean))];
  return { address: lines.join(", "), landmark: building ?? get("route") ?? "", pin };
}

export async function enableAddressSearch(form: HTMLFormElement, activePin: () => string | undefined, updatePin: (pin: string) => Promise<string>, canEdit: () => boolean) {
  const row = form.querySelector<HTMLElement>("[data-address-search]");
  const address = form.querySelector<HTMLTextAreaElement>('textarea[autocomplete="street-address"]');
  if (!row || !address || row.dataset.started) return;
  row.dataset.started = "true";
  try {
    library ??= loadPlaces().catch(() => null);
    const places = await library;
    if (!places) return;
    const mount = row.querySelector<HTMLElement>("[data-address-widget]")!;
    const status = row.querySelector<HTMLElement>("[data-address-search-status]")!;
    const landmark = form.querySelector<HTMLInputElement>("#trial-subscription-location");
    const widget = new places.PlaceAutocompleteElement();
    widget.includedRegionCodes = ["in"];
    widget.placeholder = "Search by building, street or landmark";
    widget.setAttribute("aria-label", "Search for an address");
    mount.append(widget);
    row.hidden = false;

    let revision = 0;
    widget.addEventListener("gmp-error", () => { row.hidden = true; });
    widget.addEventListener("gmp-select", async event => {
      if (!canEdit()) return;
      const pin = activePin();
      const current = ++revision;
      status.textContent = "Looking up address…";
      delete status.dataset.pinUpdate;
      form.dataset.addressPending = "true";
      try {
        const place = (event as Selection).placePrediction.toPlace();
        await place.fetchFields({ fields: ["addressComponents"] });
        if (revision !== current || activePin() !== pin || form.hidden || address.disabled || !canEdit()) return;
        const result = addressDetails(place.addressComponents ?? []);
        if (!result.address || result.address.length > address.maxLength) {
          status.textContent = "Please enter the delivery address below.";
          return;
        }
        address.value = result.address;
        if (landmark && !landmark.value && result.landmark.length >= 3 && result.landmark.length <= landmark.maxLength) landmark.value = result.landmark;
        if (result.pin && /^[1-9]\d{5}$/.test(result.pin) && result.pin !== pin) {
          status.dataset.pinUpdate = "true";
          status.textContent = `Updating your PIN to ${result.pin} from Google Maps. Delivery options and fees may change.`;
          widget.disabled = true;
          try { status.textContent = await updatePin(result.pin); }
          finally { widget.disabled = false; }
        } else {
          status.textContent = "Address added. Include your flat or house number.";
        }
      } catch {
        if (current === revision) status.textContent = "Couldn’t load that address. You can still type it below.";
      } finally {
        if (current === revision) delete form.dataset.addressPending;
      }
    });
    form.addEventListener("reset", () => { revision++; delete form.dataset.addressPending; status.textContent = ""; delete status.dataset.pinUpdate; widget.value = ""; });
  } catch {
    row.hidden = true;
  }
}
