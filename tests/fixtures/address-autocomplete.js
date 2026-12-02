export function googleAddressFixture(building, pinCode) {
  return `window.google = { maps: { importLibrary: async () => ({
    AutocompleteSessionToken: class {},
    AutocompleteSuggestion: { fetchAutocompleteSuggestions: async () => ({ suggestions: [
      { placePrediction: {
        mainText: ${JSON.stringify(building || "Pune")},
        secondaryText: "Pune, Maharashtra",
        text: ${JSON.stringify([building, "Pune"].filter(Boolean).join(", "))},
        toPlace: () => ({
          fetchFields: async () => {},
          addressComponents: ${JSON.stringify([
            ...(building ? [{ types: ["premise"], longText: building }] : []),
            { types: ["locality"], longText: "Pune" },
            { types: ["postal_code"], longText: pinCode }
          ])}
        })
      } }
    ] }) }
  }) } }; window.hhbMapsReady();`;
}
