import assert from "node:assert/strict";
import test from "node:test";
import { mapMarelviProduct, parseMarelviFeed, parseMarelviFeedWithQuarantine, stockFromAvailability } from "../lib/marelvi";

const base = {
  cod: "SKU-1",
  denumire: "Produs test",
  brand: "Beko",
  ean: "1234567890123",
  disponibilitate_stoc: "In stoc",
  pret_net: "214.55",
  taxa_verde_net: "15.00",
};

test("aplică adaosul Carpatik o singură dată peste prețul B2B Marelvi cu TVA și taxa verde incluse", () => {
  const product = mapMarelviProduct(base);
  assert.equal(product.price, 257.46);
  assert.equal(product.compareAtPrice, 283.21);
  assert.equal(product.stock, 10);
});

test("mapează toate valorile de disponibilitate Marelvi", () => {
  assert.equal(stockFromAvailability("In stoc"), 10);
  assert.equal(stockFromAvailability("Stoc limitat"), 5);
  assert.equal(stockFromAvailability("La comanda"), 0);
  assert.equal(stockFromAvailability("Comanda speciala"), 0);
  assert.equal(stockFromAvailability("In curs de aprovizionare"), 0);
});

test("respinge statusurile necunoscute și produsele fără preț valid", () => {
  assert.throws(() => stockFromAvailability(" indisponibil "), /Status de disponibilitate/);
  const zeroPrice = mapMarelviProduct({ ...base, pret_net: "0", taxa_verde_net: "0" });
  assert.equal(zeroPrice.price, null);
  assert.equal(zeroPrice.stock, 10);
});

test("citește structura RSS JSON și respinge SKU-uri duplicate", () => {
  const products = parseMarelviFeed({ rss: { channel: { item: [base] } } });
  assert.equal(products.length, 1);
  assert.equal(products[0].sku, "SKU-1");
  assert.throws(() => parseMarelviFeed({ rss: { channel: { item: [base, base] } } }), /SKU duplicat/);
});

test("disponibilitatea goală este izolată fără a opri produsele valide sau a inventa stoc",()=>{
  const result=parseMarelviFeedWithQuarantine({rss:{channel:{item:[base,{...base,cod:"INVALID",disponibilitate_stoc:""}]}}});
  assert.deepEqual(result.products,[mapMarelviProduct(base)]);
  assert.equal(result.rejectedCount,1);
  assert.deepEqual(result.issues,{MARELVI_FEED_UNKNOWN_AVAILABILITY:1});
  assert.ok(!JSON.stringify(result.issues).includes("INVALID"));
});

test("recunoaște aprovizionarea București fără a folosi stocul altui depozit",()=>{
  const row={...base,disponibilitate_stoc_bucuresti:"In curs de aprovizionare",disponibilitate_stoc_deva:"In stoc"};
  const result=parseMarelviFeedWithQuarantine({rss:{channel:{item:[row]}}},"bucuresti");
  assert.equal(result.rejectedCount,0);
  assert.equal(result.products[0].stock,0);
  assert.equal(result.products[0].availability,"In curs de aprovizionare");
});
test("identitățile duplicate sunt excluse integral, indiferent de ordinea feedului",()=>{
  const invalid={...base,pret_net:"999"};
  for(const rows of [[base,invalid],[invalid,base]]) {
    const result=parseMarelviFeedWithQuarantine({rss:{channel:{item:[...rows,{...base,cod:"VALID"}]}}});
    assert.deepEqual(result.products.map(p=>p.sku),["VALID"]);
    assert.equal(result.rejectedCount,2);
  }
});
test("feedurile goale, fără produse valide sau cu structură invalidă opresc sincronizarea",()=>{
  for(const input of [null,{}, {rss:{channel:{item:[]}}},{rss:{channel:{item:[{...base,disponibilitate_stoc:""}]}}}]) {
    assert.throws(()=>parseMarelviFeedWithQuarantine(input));
  }
});
test("feedul pe depozite cere alegere explicită și folosește exclusiv depozitul ales",()=>{
  const row={...base,disponibilitate_stoc:undefined,disponibilitate_stoc_bucuresti:"Stoc limitat",disponibilitate_stoc_deva:"In stoc",disponibilitate_stoc_radauti:"La comanda"};
  assert.throws(()=>parseMarelviFeedWithQuarantine({rss:{channel:{item:[row]}}}),/ales explicit/);
  assert.equal(mapMarelviProduct(row,"bucuresti").stock,5);
  assert.equal(mapMarelviProduct(row,"deva").stock,10);
  assert.equal(mapMarelviProduct(row,"radauti").stock,0);
  assert.equal(mapMarelviProduct(row,"bucuresti").price,mapMarelviProduct(base).price);
});
