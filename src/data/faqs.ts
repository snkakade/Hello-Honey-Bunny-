export interface FaqItem { category: string; question: string; answer: string; lang?: string; link?: { href: string; label: string } }

export const goatMilkLactoseFaq = {
  category: "Dairy allergies and intolerances",
  question: "Is goat milk better for lactose intolerance?",
  answer: "No. Regular goat milk still contains lactose. It can contain slightly less than cow milk, but switching has no proven benefit for managing lactose intolerance. If lactose causes symptoms, choose milk with the lactose removed or reduced. Ask a clinician or dietitian if symptoms persist.",
  link: { href: "/journal/goat-milk-vs-cow-milk#lactose", label: "See how much lactose the studies found" }
} satisfies FaqItem;

export const faqs: FaqItem[] = [
  { category: "Products and availability", question: "What products can currently be requested?", answer: "Fresh goat milk and goat milk paneer can currently be requested, subject to the available farm batch." },
  { category: "Products and availability", question: "How is availability confirmed?", answer: "Send a request on WhatsApp. We reply personally with the current batch availability and final pricing before any arrangement is confirmed." },
  { category: "Ordering and pricing", question: "Are pack sizes fixed?", answer: "No. The pack sizes shown on this website are indicative. Current options are confirmed with each batch." },
  { category: "Ordering and pricing", question: "How do I find the final price?", answer: "Final pricing is confirmed personally on WhatsApp because the website does not show live inventory or prices." },
  { category: "Storage", question: "How should the products be stored?", answer: "Keep them refrigerated, use clean utensils and follow the storage and use-by guidance supplied with your confirmed batch." },
  { category: "Dairy allergies and intolerances", question: "What should I know about allergies or intolerance?", answer: "Lactose intolerance is difficulty digesting milk sugar. A milk allergy is an immune reaction to milk proteins. If you have a suspected or diagnosed cow’s milk protein allergy, avoid switching to goat milk on your own. Ask your clinician because the proteins can cross-react.", link: { href: "/journal/goat-milk-benefits-nutrition", label: "Read the milk allergy and nutrition guide" } },
  goatMilkLactoseFaq,
  { category: "Dairy allergies and intolerances", question: "Can I give fresh goat milk to my baby?", answer: "For babies under 12 months, use breast milk or age-appropriate commercial infant formula as the main milk drink. If you need to supplement or replace breast milk, ask your paediatrician about formula. Plain goat milk and commercial goat milk infant formula are different products.", link: { href: "https://www.nhs.uk/baby/breastfeeding-and-bottle-feeding/bottle-feeding/types-of-formula/", label: "Read the NHS guide to infant formula" } },
  { category: "Pickup and delivery", question: "Do you offer pickup or delivery?", answer: "Delivery requests are currently considered across Pune, Pimpri-Chinchwad, Katraj, Hadapsar, Loni Kalbhor, Kunjirwadi and Uruli Kanchan. The final option and route availability are confirmed personally for each batch.", link: { href: "/delivery-areas", label: "See delivery-area details" } },
  { category: "Farm visits", question: "Can I visit the farm?", answer: "Farm visits require prior confirmation. Please contact us before making plans, as the farm does not publish public opening hours or private directions." },
  { category: "Business partnerships", question: "Can food businesses start a supply conversation?", answer: "Yes. Chefs, cafés, restaurants, retailers and other food businesses may discuss current or future requirements. An enquiry does not guarantee immediate supply.", link: { href: "/for-chefs-and-retailers", label: "Read about food business enquiries" } }
];

export const homeFaqs = faqs.filter((item) => [
  "What products can currently be requested?",
  "How is availability confirmed?",
  "Are pack sizes fixed?",
  "Do you offer pickup or delivery?",
  "Can I visit the farm?"
].includes(item.question));
