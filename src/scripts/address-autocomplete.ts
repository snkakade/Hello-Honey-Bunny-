type AddressComponent = { types: string[]; longText: string };
type Place = {
  addressComponents?: AddressComponent[];
  fetchFields: (options: { fields: string[] }) => Promise<unknown>;
};
type Prediction = {
  text: { toString(): string };
  mainText?: { toString(): string };
  secondaryText?: { toString(): string };
  toPlace(): Place;
};
type SessionToken = object;
type PlacesLibrary = {
  AutocompleteSessionToken: new () => SessionToken;
  AutocompleteSuggestion: { fetchAutocompleteSuggestions(request: {
    input: string; sessionToken: SessionToken; includedRegionCodes: string[];
    locationRestriction: { south: number; west: number; north: number; east: number };
  }): Promise<{ suggestions: { placePrediction?: Prediction }[] }> };
};
type MapsWindow = Window & {
  google?: { maps: { importLibrary: (name: "places") => Promise<PlacesLibrary> } };
  hhbMapsReady?: () => void;
  gm_authFailure?: () => void;
};

const host = window as MapsWindow;
let library: Promise<PlacesLibrary | null> | undefined;
let suggestionsResumeAt = 0;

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
    host.gm_authFailure = fail;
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
  const input = row.querySelector<HTMLInputElement>("[data-address-input]")!;
  const status = row.querySelector<HTMLElement>("[data-address-search-status]")!;
  row.hidden = false;
  if (document.activeElement !== input) {
    await new Promise<void>(resolve => input.addEventListener("focus", () => resolve(), { once: true }));
  }
  status.textContent = "Loading address suggestions…";
  library ??= loadPlaces().catch(() => null);
  const places = await library;
  status.textContent = "";
  if (!places?.AutocompleteSuggestion || !places.AutocompleteSessionToken) {
    status.textContent = "Address search is unavailable. You can enter your address below.";
    const useTyped = row.querySelector<HTMLButtonElement>("[data-address-manual]")!;
    useTyped.hidden = !input.value.trim();
    input.addEventListener("input", () => { useTyped.hidden = !input.value.trim(); });
    useTyped.addEventListener("click", () => {
      if (address.disabled || !canEdit()) return;
      address.value = input.value.trim();
      input.value = "";
      useTyped.hidden = true;
      address.focus();
    });
    return;
  }
  const results = row.querySelector<HTMLElement>("[data-address-results]")!;
  const list = row.querySelector<HTMLUListElement>("[data-address-list]")!;
  const manual = row.querySelector<HTMLButtonElement>("[data-address-manual]")!;
  const landmark = form.querySelector<HTMLInputElement>("#trial-subscription-location");
  let session: SessionToken | undefined;
  let timer: number | undefined;
  let queryRevision = 0;
  let selectionRevision = 0;
  let options: Prediction[] = [];
  let activeIndex = -1;

  const closeResults = () => {
    queryRevision++;
    window.clearTimeout(timer);
    options = [];
    activeIndex = -1;
    results.hidden = true;
    list.replaceChildren();
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  };

  const showManualEntry = (message: string) => {
    status.textContent = message;
    manual.hidden = false;
  };
  const search = async (value: string, revision: number) => {
    if (Date.now() < suggestionsResumeAt) {
      showManualEntry("Address suggestions are temporarily unavailable.");
      return;
    }
    try {
      session ??= new places.AutocompleteSessionToken();
      const response = await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
        input: value, sessionToken: session, includedRegionCodes: ["in"],
        locationRestriction: { south: 18.27, west: 73.50, north: 18.85, east: 74.25 }
      });
      if (revision !== queryRevision || document.activeElement !== input || !canEdit()) return;
      options = response.suggestions.flatMap(item => item.placePrediction ? [item.placePrediction] : []).slice(0, 5);
      if (!options.length) {
        showManualEntry("No address match in Pune or PCMC. Try adding your locality.");
        return;
      }
      list.replaceChildren(...options.map((prediction, index) => {
        const item = document.createElement("li");
        item.id = `${list.id}-${index}`;
        item.dataset.index = String(index);
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", "false");
        item.textContent = prediction.mainText?.toString() || prediction.text.toString();
        if (prediction.secondaryText) {
          const detail = document.createElement("small");
          detail.textContent = prediction.secondaryText.toString();
          item.append(detail);
        }
        return item;
      }));
      results.hidden = !options.length;
      input.setAttribute("aria-expanded", String(options.length > 0));
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 8 || code === 429 || code === "RESOURCE_EXHAUSTED") {
        suggestionsResumeAt = Date.now() + 60000;
        session = undefined;
      }
      if (revision === queryRevision) showManualEntry("Address suggestions are temporarily unavailable.");
    }
  };

  const choose = async (prediction: Prediction) => {
    if (!canEdit() || input.disabled) return;
    const pin = activePin();
    const current = ++selectionRevision;
    closeResults();
    session = undefined;
    input.value = prediction.text.toString();
    input.disabled = true;
    status.textContent = "Looking up address…";
    delete status.dataset.pinUpdate;
    form.dataset.addressPending = "true";
    try {
      const place = prediction.toPlace();
      await place.fetchFields({ fields: ["addressComponents"] });
      if (current !== selectionRevision || activePin() !== pin || form.hidden || address.disabled || !canEdit()) return;
      const result = addressDetails(place.addressComponents ?? []);
      if (!result.address || result.address.length > address.maxLength) {
        status.textContent = "Please enter the delivery address below.";
        return;
      }
      address.value = result.address;
      if (landmark && !landmark.value && result.landmark.length >= 3 && result.landmark.length <= landmark.maxLength) landmark.value = result.landmark;
      if (result.pin && /^[1-9]\d{5}$/.test(result.pin) && result.pin !== pin) {
        status.dataset.pinUpdate = "true";
        status.textContent = "Updating PIN…";
        const message = await updatePin(result.pin);
        if (current === selectionRevision) status.textContent = message;
      } else {
        status.textContent = "Address added. Add your house or flat below.";
      }
    } catch {
      if (current === selectionRevision) status.textContent = "Couldn’t load that address. You can still type it below.";
    } finally {
      if (current === selectionRevision) {
        delete form.dataset.addressPending;
        input.disabled = false;
      }
    }
  };

  manual.addEventListener("click", () => {
    const value = input.value.trim();
    if (!value || address.disabled || !canEdit()) return;
    closeResults();
    session = undefined;
    address.value = value;
    input.value = "";
    address.focus();
    status.textContent = "";
    manual.hidden = true;
  });

  input.addEventListener("input", () => {
    closeResults();
    manual.hidden = true;
    status.textContent = "";
    delete status.dataset.pinUpdate;
    const value = input.value.trim();
    if (value.length < 3 || !canEdit()) return;
    const revision = queryRevision;
    timer = window.setTimeout(() => { void search(value, revision); }, 400);
  });
  if (input.value && document.activeElement === input) input.dispatchEvent(new Event("input"));
  input.addEventListener("blur", () => { closeResults(); session = undefined; });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (options[activeIndex]) void choose(options[activeIndex]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeResults();
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length) {
      event.preventDefault();
      const next = activeIndex < 0 && event.key === "ArrowUp" ? options.length - 1
        : (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      list.children[activeIndex]?.setAttribute("aria-selected", "false");
      activeIndex = next;
      const active = list.children[activeIndex];
      active.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", active.id);
      if (active instanceof HTMLElement) {
        const rowY = active.offsetTop - list.offsetTop;
        if (rowY < list.scrollTop) list.scrollTop = rowY;
        else if (rowY + active.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = rowY + active.offsetHeight - list.clientHeight;
      }
    }
  });
  list.addEventListener("mousedown", event => event.preventDefault());
  list.addEventListener("click", event => {
    const option = (event.target as Element).closest<HTMLElement>("[data-index]");
    const prediction = option && options[Number(option.dataset.index)];
    if (prediction) void choose(prediction);
  });
  form.addEventListener("reset", () => {
    selectionRevision++;
    closeResults();
    session = undefined;
    delete form.dataset.addressPending;
    status.textContent = "";
    delete status.dataset.pinUpdate;
    input.value = "";
    input.disabled = false;
    manual.hidden = true;
  });
}
