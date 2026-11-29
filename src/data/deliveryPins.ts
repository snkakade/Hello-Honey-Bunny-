import { deliveryRoutes } from "./deliveryRoutes";

// Public PINs associated with listed localities. A PIN can cover addresses outside a corridor.
// Postal references: https://www.indiapost.gov.in/VAS/DOP_PDFFiles/FunctionalPOs.pdf
// https://www.rrbcdg.gov.in/uploads/2019/02-PMED/e-payment-offices.pdf
// https://www.indiapost.gov.in/Financial/DOP_PDFFiles/PostOfficesOnline.pdf
// https://transport.maharashtra.gov.in/site/upload/pdf/Know%20Your%20RTO.pdf
// https://www.indiapost.gov.in/post-office-details-name?officename=Ravet+S.O
// https://saras.cbse.gov.in/SARAS/AffiliatedList/AfflicationDetails/1131070
// https://saras.cbse.gov.in/SARAS/AffiliatedList/AfflicationDetails/1130415
// https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognisedFpi=yes&intmId=13&regNo=INH000026035
const deliveryPins = {
  R1: ["411021", "411033", "411045", "411057"],
  R2: ["411007", "411017", "411018", "411019", "411027", "411033", "411035", "411044", "411057", "411085"],
  R3: ["411004", "411005", "411016", "411021", "411038", "411052"],
  R4: ["411001", "411005", "411006", "411014"],
  R5: ["411037", "411041", "411043", "411046", "411048", "411051", "411058", "411060"],
  R6: ["411013", "411028", "412201", "412202", "412307"]
} satisfies Record<(typeof deliveryRoutes)[number]["code"], string[]>;

export function possibleDeliveryCorridors(pin: string) {
  return deliveryRoutes.filter(({ code }) => deliveryPins[code].includes(pin)).map(({ name }) => name);
}
