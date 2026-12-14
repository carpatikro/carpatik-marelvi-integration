export type MarelviAvailability = "In stoc" | "Stoc limitat" | "La comanda" | "Comanda speciala" | "In curs de aprovizionare";
export type MarelviStockSource = "bucuresti" | "deva" | "radauti";

export function configuredStockSource(value: string | undefined): MarelviStockSource | undefined {
  if(!value) return undefined;
  if(["bucuresti","deva","radauti"].includes(value)) return value as MarelviStockSource;
  throw new MarelviFeedError("MARELVI_STOCK_SOURCE_INVALID","Sursă de stoc invalidă");
}

export class MarelviFeedError extends Error {
  report?: {items:number;issues:Record<string,number>;fields:string[]};
  constructor(public code: string, message: string, public field?: string, public availability?: string) {super(message);}
}

export type MarelviProduct = {
  sku: string;
  title: string;
  brand: string;
  ean: string | null;
  availability: MarelviAvailability;
  netPrice: number;
  greenFeeNet: number;
  price: number | null;
  compareAtPrice: number | null;
  stock: 0 | 5 | 10;
  hash: string;
};

const STOCK_BY_AVAILABILITY: Record<MarelviAvailability, 0 | 5 | 10> = {
  "In stoc": 10,
  "Stoc limitat": 5,
  "La comanda": 0,
  "Comanda speciala": 0,
  "In curs de aprovizionare": 0,
};

function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parseAmount(value: unknown, field: string, sku: string): number {
  const normalized = String(value ?? "").trim().replace(/\s/g, "").replace(",", ".");
  const amount = Number(normalized);
  if (!normalized || !Number.isFinite(amount) || amount < 0) {
    throw new MarelviFeedError("MARELVI_FEED_INVALID_AMOUNT",`Valoare invalidă pentru ${field}, SKU ${sku}`,field);
  }
  return amount;
}

export function stockFromAvailability(value: unknown): 0 | 5 | 10 {
  const normalized = String(value ?? "").trim().toLocaleLowerCase("ro-RO");
  const match = (Object.keys(STOCK_BY_AVAILABILITY) as MarelviAvailability[]).find(
    (key) => key.toLocaleLowerCase("ro-RO") === normalized,
  );
  if (!match) throw new MarelviFeedError("MARELVI_FEED_UNKNOWN_AVAILABILITY",`Status de disponibilitate Marelvi necunoscut: ${String(value)}`,"disponibilitate_stoc",String(value).slice(0,64));
  return STOCK_BY_AVAILABILITY[match];
}

function stableHash(fields: Record<string, string | number | null>): string {
  // Small deterministic fingerprint; it is a change detector, not a security hash.
  const text = Object.keys(fields).sort().map((key) => `${key}:${fields[key] ?? ""}`).join("|");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function mapMarelviProduct(raw: Record<string, unknown>, stockSource?: MarelviStockSource): MarelviProduct {
  const sku = String(raw.cod ?? "").trim();
  if (!sku) throw new MarelviFeedError("MARELVI_FEED_MISSING_SKU","Produs Marelvi fără cod/SKU");

  if(!stockSource && !String(raw.disponibilitate_stoc ?? "").trim() && Object.keys(raw).some(key=>key.startsWith("disponibilitate_stoc_"))) throw new MarelviFeedError("MARELVI_STOCK_SOURCE_REQUIRED","Depozitul sursă trebuie ales explicit");
  const availability = String(raw[stockSource ? `disponibilitate_stoc_${stockSource}` : "disponibilitate_stoc"] ?? "").trim() as MarelviAvailability;
  const stock = stockFromAvailability(availability);
  const netPrice = parseAmount(raw.pret_net, "pret_net", sku);
  const greenFeeNet = parseAmount(raw.taxa_verde_net, "taxa_verde_net", sku);
  if (netPrice < 0) throw new Error(`Preț net negativ pentru SKU ${sku}`);

  // Marelvi's pret_net is the VAT- and green-fee-inclusive B2B price shown in its site.
  // Apply Carpatik's 20% markup once; don't add VAT or the green fee again.
  const price = netPrice > 0 ? money(netPrice * 1.2) : null;
  const compareAtPrice = price === null ? null : money(price * 1.1);
  const title = String(raw.denumire ?? "").trim();
  const brand = String(raw.brand ?? "").trim();
  const ean = String(raw.ean ?? "").trim() || null;

  return {
    sku,
    title,
    brand,
    ean,
    availability,
    netPrice,
    greenFeeNet,
    price,
    compareAtPrice,
    stock,
    hash: stableHash({ sku, netPrice, greenFeeNet, availability, price, compareAtPrice, stock }),
  };
}

export function parseMarelviFeed(json: unknown): MarelviProduct[] {
  if (!json || typeof json !== "object") throw new MarelviFeedError("MARELVI_FEED_INVALID_STRUCTURE","Feed-ul Marelvi nu este un obiect JSON");
  const rss = (json as { rss?: { channel?: { item?: unknown } } }).rss;
  const rawItems = rss?.channel?.item;
  if (!Array.isArray(rawItems)) throw new MarelviFeedError("MARELVI_FEED_INVALID_STRUCTURE","Feed-ul JSON nu conține rss.channel.item[]");

  const products: MarelviProduct[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MarelviFeedError("MARELVI_FEED_INVALID_STRUCTURE","Feed-ul conține un produs cu structură invalidă");
    }
    const product = mapMarelviProduct(item as Record<string, unknown>);
    if (seen.has(product.sku)) throw new MarelviFeedError("MARELVI_FEED_DUPLICATE_SKU",`SKU duplicat în feed: ${product.sku}`);
    seen.add(product.sku);
    products.push(product);
  }
  return products;
}

export type FeedValidation = {products:MarelviProduct[]; rejectedCount:number; issues:Record<string,number>};
// Invalid entries never receive inferred stock or price. Duplicate identities are
// excluded in full so feed order cannot decide which commercial values win.
export function parseMarelviFeedWithQuarantine(json: unknown, stockSource?: MarelviStockSource): FeedValidation {
  const raw = (json as {rss?:{channel?:{item?:unknown}}} | null)?.rss?.channel?.item;
  if(!Array.isArray(raw)) throw new MarelviFeedError("MARELVI_FEED_INVALID_STRUCTURE","Feed-ul JSON nu conține rss.channel.item[]");
  const counts = new Map<string,number>();
  for(const item of raw) {
    const sku = item && typeof item === "object" && !Array.isArray(item) ? String(item.cod ?? "").trim() : "";
    if(sku) counts.set(sku,(counts.get(sku)||0)+1);
  }
  const report:FeedValidation = {products:[],rejectedCount:0,issues:{}};
  for(const item of raw) {
    try {
      if(!item || typeof item !== "object" || Array.isArray(item)) throw new MarelviFeedError("MARELVI_FEED_INVALID_STRUCTURE","Produs invalid");
      const sku=String(item.cod ?? "").trim();
      if((counts.get(sku)||0)>1) throw new MarelviFeedError("MARELVI_FEED_DUPLICATE_SKU","Identitate duplicată");
      report.products.push(mapMarelviProduct(item,stockSource));
    } catch(error) {
      if(!(error instanceof MarelviFeedError)) throw error;
      if(error.code === "MARELVI_STOCK_SOURCE_REQUIRED") throw error;
      report.rejectedCount++;
      report.issues[error.code]=(report.issues[error.code]||0)+1;
    }
  }
  if(!report.products.length) {
    const error=new MarelviFeedError("MARELVI_FEED_NO_VALID_PRODUCTS","Feed fără produse valide");
    error.report={items:raw.length,issues:report.issues,fields:raw[0] && typeof raw[0] === "object" ? Object.keys(raw[0]).slice(0,40) : []};
    throw error;
  }
  return report;
}
