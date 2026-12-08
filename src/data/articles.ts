export interface ArticleSummary {
  path: string;
  title: string;
  seoTitle?: string;
  description: string;
  topic: string;
  datePublished: string;
  dateModified: string;
  displayDate: string;
  readingTime: string;
  image: string;
  thumbnail?: string;
  imageAlt: string;
  imageWidth: number;
  imageHeight: number;
}

export const articles: ArticleSummary[] = [
  {
    path: "/journal/goat-milk-near-me-pune",
    title: "How to Plan Goat Milk Pickup or Delivery in Pune",
    description: "Plan when to receive your goat milk, what to confirm before collection or delivery, and how to get it into the fridge after handover.",
    topic: "Pickup and delivery guide",
    datePublished: "2026-10-23",
    dateModified: "2026-11-29",
    displayDate: "23 October 2026",
    readingTime: "2 minute read",
    image: "/assets/images/editorial/pune-delivery-landscape.webp",
    thumbnail: "/assets/images/editorial/pune-delivery-landscape-journal-card.webp",
    imageAlt: "Illustration of a milk delivery vehicle driving through a rural landscape",
    imageWidth: 1672,
    imageHeight: 941
  },
  {
    path: "/journal/why-goat-milk-availability-varies-pune",
    title: "Why Fresh Goat Milk Isn't Always Available in Pune",
    seoTitle: "Fresh Goat Milk Availability in Pune | Hello Honey Bunny",
    description: "Looking for fresh goat milk in Pune? Learn why availability changes, how to check current batches and how delivery requests work around Pune and PCMC.",
    topic: "Batch availability",
    datePublished: "2026-10-23",
    dateModified: "2026-10-23",
    displayDate: "23 October 2026",
    readingTime: "6 minute read",
    image: "/assets/images/editorial/dairy-still-life.webp",
    thumbnail: "/assets/images/editorial/dairy-still-life-journal-card.webp",
    imageAlt: "Fresh goat milk arranged in a warm small-batch dairy still life",
    imageWidth: 1448,
    imageHeight: 1086
  },
  {
    path: "/journal/goat-milk-benefits-nutrition",
    title: "Goat Milk Benefits and Nutrition: A Practical Guide",
    description: "Learn what goat milk provides, how dairy protein and minerals fit into everyday meals, and what to know about lactose, milk allergy and infant feeding.",
    topic: "Nutrition and responsible answers",
    datePublished: "2026-09-27",
    dateModified: "2026-12-08",
    displayDate: "27 September 2026",
    readingTime: "8 minute read",
    image: "/assets/images/editorial/goat-milk-nutrition-guide.webp",
    thumbnail: "/assets/images/editorial/goat-milk-nutrition-guide-journal-card.webp",
    imageAlt: "Illustration of goat milk, a drinking glass and a goat in a Deccan farm landscape",
    imageWidth: 1448,
    imageHeight: 1086
  },
  {
    path: "/journal/how-to-buy-fresh-goat-milk-pune",
    title: "How to Buy Fresh Goat Milk in Pune: What to Check Before Ordering",
    description: "A practical checklist covering source, batch availability, storage, quantity and delivery before ordering goat milk in Pune.",
    topic: "Buying guide",
    datePublished: "2026-09-27",
    dateModified: "2026-09-27",
    displayDate: "27 September 2026",
    readingTime: "6 minute read",
    image: "/assets/images/editorial/buy-goat-milk-pune.webp",
    thumbnail: "/assets/images/editorial/buy-goat-milk-pune-journal-card.webp",
    imageAlt: "Illustration of fresh milk bottles beginning a local delivery journey towards Pune",
    imageWidth: 1448,
    imageHeight: 1086
  },
  {
    path: "/journal/goat-milk-vs-cow-milk",
    title: "Goat Milk vs Cow Milk: When Goat Milk Has the Edge",
    description: "Compare the nutritional value and taste of goat milk vs cow milk, how much lactose each contains, and whether switching helps lactose intolerance.",
    topic: "Milk comparison",
    datePublished: "2026-09-27",
    dateModified: "2026-12-08",
    displayDate: "27 September 2026",
    readingTime: "5 minute read",
    image: "/assets/images/editorial/goat-milk-vs-cow-milk.webp",
    thumbnail: "/assets/images/editorial/goat-milk-vs-cow-milk-journal-card.webp",
    imageAlt: "Balanced illustration of two milk vessels with a goat and cow in neighbouring fields",
    imageWidth: 1448,
    imageHeight: 1086
  },
  {
    path: "/journal/how-to-store-fresh-goat-milk",
    title: "How to Store Fresh Goat Milk Safely",
    description: "Find out how to store fresh goat milk in the fridge, how long it can stay at room temperature and how to keep it cold on the way home.",
    topic: "Storage and handling",
    datePublished: "2026-09-27",
    dateModified: "2026-12-08",
    displayDate: "27 September 2026",
    readingTime: "5 minute read",
    image: "/assets/images/editorial/store-goat-milk-safely.webp",
    thumbnail: "/assets/images/editorial/store-goat-milk-safely-journal-card.webp",
    imageAlt: "Illustration of an upright milk bottle stored neatly on a refrigerator shelf",
    imageWidth: 1448,
    imageHeight: 1086
  }
];

export function getArticle(path: string) {
  const article = articles.find((item) => item.path === path);
  if (!article) throw new Error(`Unknown article: ${path}`);
  return article;
}
