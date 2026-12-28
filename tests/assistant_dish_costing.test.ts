import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';

/**
 * AI dish costing acceptance tests (wave-3 item 17).
 *
 * READ-ONLY. The assistant never changes a price, a recipe or
 * inventory; never posts, approves or moves money. It reads the live
 * dish/recipe data — the same sources as the Buffet page
 * (menu_items, recipe_ingredients, inventory_items with avg_cost) —
 * and answers the cost of one dish (ingredient by ingredient), the
 * most expensive / cheapest dishes, the margin per dish, which dishes
 * use an ingredient, and a what-if for an ingredient price change
 * (hypothetical only — nothing is written to the DB).
 *
 * What EXISTS (verified from the code, not assumed):
 * - `menu_items`: code, name_ar, sale_price, cost_price, item_type
 *   RECIPE / STOCK / NON_STOCK, inventory_item_id +
 *   stock_qty_per_sale (STOCK only), is_active.
 * - `recipe_ingredients`: menu_item_id, inventory_item_id, quantity
 *   — in the inventory item's base unit (GRAM / KG / UNIT / LITER).
 * - `inventory_items.avg_cost` is the LIVE unit price (moving
 *   average, updated on every receipt).
 * - Cost formula (same as /fb/manage — recipeCostForItem): live cost
 *   = SUM(quantity x avg_cost) when the dish has ingredients,
 *   otherwise the stored cost_price. STOCK shows the stored
 *   cost_price as the total, with a note when the live line differs.
 * - Gate: fb.view — the same gate as GET /api/fb/menu and /fb/manage
 *   (the Buffet page). Seed holders: SYSTEM_ADMIN, HOTEL_MANAGER,
 *   FRONT_DESK_MANAGER, RECEPTIONIST, STOREKEEPER, RESTAURANT_MANAGER,
 *   BUFFET_STAFF. ACCOUNTANT, housekeeping, laundry, tours,
 *   maintenance and HR do NOT hold it and are refused with no figures.
 * - Profit split: cost/profit/margin figures are visible only to
 *   accounting.view / HOTEL_MANAGER / RESTAURANT_MANAGER
 *   (canSeeBuffetProfit); everyone else with fb.view sees sale
 *   prices only (the rich payload still carries the figures — the
 *   panel hides them — so tests assert on the ANSWER text).
 * - The 0c6 fb_recipe_cost trigger ((وصفة/صنف/هامش/بيكسب) +
 *   (بوفيه/تكلفة)) runs BEFORE the new 0c29 block and is untouched:
 *   «تكلفة وصفة شاي حليب كام؟» and «شاي أسود فتلة في البوفيه بيكسب
 *   كام؟» stay fb_recipe_cost. Bare «سعر <dish> كام؟» stays 0c7
 *   price_suggest.
 *
 * Seed dishes (hand-verified costs — live = recipe sum, else stored):
 * - وجبة دجاج مشوي مع أرز بسمتي (RECIPE, sale 290): 0.25x160 + 0.30x75
 *   = 62.50, margin 78.45%
 * - إسبريسو دبل (RECIPE, sale 75): 0.02x520 = 10.40, margin 86.13%
 * - عصير مانجو طازج (RECIPE, sale 85): 0.30x45 = 13.50, margin 84.12%
 * - بن (NON_STOCK, sale 60, cost 50), margin 16.67%
 * - بوفيه إفطار إضافي (NON_STOCK, sale 350, cost 110), margin 68.57%
 * - شاي حليب (RECIPE, sale 25): 5x0.40 + 15x0.90 + 10x0.05 = 16.00,
 *   margin 36%
 * - شاي أسود فتلة (STOCK, sale 5): 1x2 = 2.00, margin 60%
 * - علبة إفطار (RECIPE, sale 60): 8+12+10+3+5 = 38.00, margin 36.67%
 * - وجبة لحم (من مطعم خارجي) (NON_STOCK, sale 220, cost 170),
 *   margin 22.73%
 * Most expensive = وجبة لحم 170; cheapest = شاي أسود فتلة 2.00;
 * highest margin = إسبريسو دبل 86.13%; lowest margin = بن 16.67%.
 * (Percentages in the ANSWER text carry two decimals — «86.13%» —
 * the same as rich.margin.)
 *
 * Planted scenario:
 * - بيتزا مارجريتا (RECIPE, sale 180): موزاريلا 0.20x240=48 +
 *   صلصة طماطم 0.15x60=9 + عيش فينو 1x3=3 -> cost 60, margin 66.67%.
 * - قهوة بالحليب (RECIPE, sale 30): لبن بودرة 10x0.90=9 + سكر
 *   5x0.05=0.25 + حبوب قهوة 0.02x520=10.40 -> cost 19.65, margin 34.5%.
 * - عصير علبة (STOCK, sale 20, STORED cost 10, live line 1x12=12)
 *   — the stale-STOCK note case.
 * What-if sugar 0.05 -> 0.10: شاي حليب 16.00 -> 16.50 (margin 34%),
 * قهوة بالحليب 19.65 -> 19.90 (margin 33.67%). Sugar +10%:
 * new price roundMoney(0.055) = 0.06 -> شاي حليب 16.10 (margin
 * 35.6%), قهوة بالحليب 19.70 (margin 34.33%).
 *
 * Privacy: no salary ever appears (seed salaries 9500/7800/8500/7500
 * asserted absent), no national ID number, dates day + month only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-dishcost-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json: json as Record<string, any> | null };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

/** No national ID, no salary word/figure. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
}

/** Plant the dish-costing scenario straight into the DB. */
function plantScenario() {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const catFood = Number(
    (db.prepare("SELECT id FROM item_categories WHERE code = 'FOOD' AND property_id = ?").get(pid) as { id: number }).id
  );
  const whFB = Number(
    (db.prepare("SELECT id FROM warehouses WHERE code = 'WH-FB' AND property_id = ?").get(pid) as { id: number }).id
  );
  const mcMain = Number(
    (db.prepare("SELECT id FROM menu_categories WHERE property_id = ? ORDER BY id LIMIT 1").get(pid) as { id: number }).id
  );
  const itemId = (sku: string) =>
    Number((db.prepare('SELECT id FROM inventory_items WHERE sku = ? AND property_id = ?').get(sku, pid) as { id: number }).id);

  // New ingredients: موزاريلا (KG, 240) + صلصة طماطم (KG, 60).
  const mozz = Number(
    db.prepare(
      'INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)'
    ).run(pid, 'MOZZ', '6221099', 'موزاريلا', 'Mozzarella', catFood, 'KG', 2, 240, '').lastInsertRowid
  );
  const sauce = Number(
    db.prepare(
      'INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)'
    ).run(pid, 'TOM-SAUCE', '6221098', 'صلصة طماطم', 'Tomato Sauce', catFood, 'KG', 2, 60, '').lastInsertRowid
  );
  const fino = itemId('FINO');
  const milkPowder = itemId('MILK-POWDER');
  const sugar = itemId('SUGAR');
  const coffee = itemId('BEV-COFFEE');
  const juiceBox = itemId('JUICE-BOX');

  // بيتزا مارجريتا (RECIPE, sale 180): 0.20x240 + 0.15x60 + 1x3 = 60.
  const pizza = Number(
    db.prepare(
      `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
       VALUES (?, ?, 'FB-PIZZA', 'بيتزا مارجريتا', 'Margherita Pizza', 'LUNCH', 180, 60, ?, 'RECIPE')`
    ).run(pid, mcMain, whFB).lastInsertRowid
  );
  db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.20)').run(pizza, mozz);
  db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.15)').run(pizza, sauce);
  db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(pizza, fino);

  // قهوة بالحليب (RECIPE, sale 30): 10x0.90 + 5x0.05 + 0.02x520 = 19.65.
  const coffeeMilk = Number(
    db.prepare(
      `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
       VALUES (?, ?, 'FB-COFFEE-MILK', 'قهوة بالحليب', 'Coffee with Milk', 'DRINKS', 30, 19.65, ?, 'RECIPE')`
    ).run(pid, mcMain, whFB).lastInsertRowid
  );
  db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 10)').run(coffeeMilk, milkPowder);
  db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 5)').run(coffeeMilk, sugar);
  db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.02)').run(coffeeMilk, coffee);

  // عصير علبة (STOCK, sale 20): stored cost 10, live line 1x12 = 12.
  db.prepare(
    `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type, inventory_item_id, stock_qty_per_sale)
     VALUES (?, ?, 'FB-JUICE-CAN', 'عصير علبة', 'Juice Box (stock)', 'DRINKS', 20, 10, ?, 'STOCK', ?, 1)`
  ).run(pid, mcMain, whFB, juiceBox);
}

// ---------------------------------------------------------------- routing

test('routing: dish intents route to 0c29; 0c6 / 0c7 / purchasing stay untouched', () => {
  assert.equal(detectIntent('تكلفة طبق شاي حليب كام؟').intent, 'dish_cost');
  assert.equal(detectIntent('تكلفة شاي حليب كام؟').intent, 'dish_cost');
  assert.equal(detectIntent('أغلى طبق؟').intent, 'dish_most_expensive');
  assert.equal(detectIntent('أرخص طبق؟').intent, 'dish_cheapest');
  assert.equal(detectIntent('هامش شاي حليب كام؟').intent, 'dish_margin');
  assert.equal(detectIntent('أعلى الأطباق هامشًا؟').intent, 'dish_margin');
  assert.equal(detectIntent('إيه الأطباق اللي فيها سكر؟').intent, 'dish_uses_ingredient');
  assert.equal(detectIntent('السكر بيستخدم في إيه؟').intent, 'dish_uses_ingredient');
  assert.equal(detectIntent('لو السكر بقى 0.10، شاي حليب هيكلف كام؟').intent, 'dish_whatif');
  assert.equal(detectIntent('لو سعر السكر زاد 10%').intent, 'dish_whatif');
  // 0c6 stays first: (وصفة/صنف/هامش/بيكسب) + (بوفيه/تكلفة).
  assert.equal(detectIntent('تكلفة وصفة شاي حليب كام؟').intent, 'fb_recipe_cost');
  assert.equal(detectIntent('شاي أسود فتلة في البوفيه بيكسب كام؟').intent, 'fb_recipe_cost');
  assert.equal(detectIntent('بن في البوفيه بيكسب كام؟').intent, 'fb_recipe_cost');
  // Bare dish price stays a price suggestion (0c7), not a dish cost.
  assert.equal(detectIntent('سعر شاي حليب كام؟').intent, 'price_suggest');
  // A room is not a dish; a price-change imperative is not a what-if.
  assert.ok(!detectIntent('تكلفة غرفة 101؟').intent.startsWith('dish_'));
  assert.ok(!detectIntent('غيّر سعر شاي حليب').intent.startsWith('dish_'));
  // Purchasing stays purchasing; bare «سعر السكر كام؟» still falls to
  // price_suggest (item 16 known follow-up — not this track's scope).
  assert.equal(detectIntent('أرخص مورد للسكر؟').intent, 'purch_cheapest');
  assert.equal(detectIntent('بكام اشترينا السكر؟').intent, 'purch_last_price');
  assert.equal(detectIntent('سعر السكر كام؟').intent, 'price_suggest');
});

// ---------------------------------------------------------------- answers (planted)

test('manager: one dish cost with ingredient-by-ingredient breakdown (seed شاي حليب)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'تكلفة طبق شاي حليب كام؟');
    assert.equal(res.intent, 'dish_cost');
    assert.equal(res.refused, false);
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('16.00'), `cost 16.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('شاي أسود'), res.answer);
    assert.ok(res.answer.includes('2.00'), `line 5x0.40=2.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('13.50'), `line 15x0.90=13.50 expected: ${res.answer}`);
    assert.ok(res.answer.includes('0.50'), `line 10x0.05=0.50 expected: ${res.answer}`);
    assert.ok(res.answer.includes('25.00'), `sale 25.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('9.00'), `profit 9.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('36.00%'), `margin 36.00% expected: ${res.answer}`);
    assert.equal(res.rich?.kind, 'dish_costing');
    assert.equal(res.rich?.section, 'cost');
    assert.equal(res.rich?.dish?.cost, 16);
    assert.equal(res.rich?.dish?.lines?.length, 3);
    assert.equal(res.rich?.dish?.lines?.[0]?.lineCost, 2);
    assert.equal(res.rich?.dish?.lines?.[1]?.lineCost, 13.5);
    assert.equal(res.rich?.dish?.lines?.[2]?.lineCost, 0.5);
    assert.equal(res.rich?.canSeeProfit, true);
  } finally {
    await close();
  }
});

test('manager: planted RECIPE dish بيتزا مارجريتا — hand-computed 60.00', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'تكلفة طبق بيتزا مارجريتا كام؟');
    assert.equal(res.intent, 'dish_cost');
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('60.00'), `cost 60.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('48.00'), `mozzarella 0.20x240=48.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('9.00'), `sauce 0.15x60=9.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('3.00'), `fino 1x3=3.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('180.00'), `sale 180.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('120.00'), `profit 120.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('66.67%'), `margin 66.67% expected: ${res.answer}`);
    assert.equal(res.rich?.dish?.cost, 60);
    assert.equal(res.rich?.dish?.margin, 66.67);
    assert.equal(res.rich?.dish?.lines?.length, 3);
  } finally {
    await close();
  }
});

test('manager: stale STOCK dish عصير علبة — live 12.00 vs stored 10.00 note', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'تكلفة طبق عصير علبة كام؟');
    assert.equal(res.intent, 'dish_cost');
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('10.00'), `stored cost 10.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('12.00'), `live line 12.00 expected: ${res.answer}`);
    assert.equal(res.rich?.dish?.cost, 10);
    assert.equal(res.rich?.dish?.liveLineTotal, 12);
    assert.equal(res.rich?.dish?.itemType, 'STOCK');
  } finally {
    await close();
  }
});

test('manager: NON_STOCK dish وجبة لحم — recorded outside-purchase price', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'تكلفة طبق وجبة لحم كام؟');
    assert.equal(res.intent, 'dish_cost');
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('170.00'), `cost 170.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('220.00'), `sale 220.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('50.00'), `profit 50.00 expected: ${res.answer}`);
    assert.ok(res.answer.includes('22.73%'), `margin 22.73% expected: ${res.answer}`);
    assert.equal(res.rich?.dish?.cost, 170);
    assert.equal(res.rich?.dish?.itemType, 'NON_STOCK');
  } finally {
    await close();
  }
});

test('manager: rankings — most expensive / cheapest / margin highest / margin lowest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const exp = await ask(api, token, 'أغلى طبق؟');
    assert.equal(exp.intent, 'dish_most_expensive');
    assertNoPiiOrSalary(exp.answer);
    assert.ok(exp.answer.includes('وجبة لحم'), exp.answer);
    assert.ok(exp.answer.includes('170.00'), exp.answer);
    assert.equal(exp.rich?.ranked?.[0]?.dishName, 'وجبة لحم (من مطعم خارجي)');
    assert.equal(exp.rich?.ranked?.[0]?.cost, 170);
    // Planted بيتزا (60) sits 4th: لحم 170، بوفيه إفطار 110، دجاج 62.50، بيتزا 60.
    assert.equal(exp.rich?.ranked?.[3]?.dishName, 'بيتزا مارجريتا');
    assert.equal(exp.rich?.ranked?.[3]?.cost, 60);

    const cheap = await ask(api, token, 'أرخص طبق؟');
    assert.equal(cheap.intent, 'dish_cheapest');
    assert.ok(cheap.answer.includes('شاي أسود فتلة'), cheap.answer);
    assert.ok(cheap.answer.includes('2.00'), cheap.answer);
    assert.equal(cheap.rich?.ranked?.[0]?.dishName, 'شاي أسود فتلة');
    assert.equal(cheap.rich?.ranked?.[0]?.cost, 2);

    const hi = await ask(api, token, 'أعلى الأطباق هامشًا؟');
    assert.equal(hi.intent, 'dish_margin');
    assert.ok(hi.answer.includes('إسبريسو دبل'), hi.answer);
    assert.ok(hi.answer.includes('86.13%'), `margin 86.13% expected: ${hi.answer}`);
    assert.equal(hi.rich?.ranked?.[0]?.dishName, 'إسبريسو دبل');
    assert.equal(hi.rich?.ranked?.[0]?.margin, 86.13);

    const lo = await ask(api, token, 'أقل الأطباق هامشًا؟');
    assert.equal(lo.intent, 'dish_margin');
    assert.ok(lo.answer.includes('بن'), lo.answer);
    assert.ok(lo.answer.includes('16.67%'), `margin 16.67% expected: ${lo.answer}`);
    assert.equal(lo.rich?.ranked?.[0]?.dishName, 'بن');
    assert.equal(lo.rich?.ranked?.[0]?.margin, 16.67);

    const one = await ask(api, token, 'هامش شاي حليب كام؟');
    assert.equal(one.intent, 'dish_margin');
    assert.ok(one.answer.includes('36.00%'), one.answer);
    assert.ok(one.answer.includes('16.00'), one.answer);
    assert.ok(one.answer.includes('9.00'), one.answer);
    assert.equal(one.rich?.dish?.margin, 36);
  } finally {
    await close();
  }
});

test('manager: which dishes use سكر — شاي حليب + قهوة بالحليب, with line quantities', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'إيه الأطباق اللي فيها سكر؟');
    assert.equal(res.intent, 'dish_uses_ingredient');
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('شاي حليب'), res.answer);
    assert.ok(res.answer.includes('قهوة بالحليب'), res.answer);
    assert.ok(res.answer.includes('0.50'), `شاي حليب line 0.50 expected: ${res.answer}`);
    assert.ok(res.answer.includes('0.25'), `قهوة بالحليب line 0.25 expected: ${res.answer}`);
    assert.equal(res.rich?.dishes?.length, 2);
    assert.equal(res.rich?.ingredientName, 'سكر');

    const res2 = await ask(api, token, 'السكر بيستخدم في إيه؟');
    assert.equal(res2.intent, 'dish_uses_ingredient');
    assert.equal(res2.rich?.dishes?.length, 2);
  } finally {
    await close();
  }
});

test('manager: what-if — sugar 0.05 -> 0.10 for one dish, and for all dishes using it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const one = await ask(api, token, 'لو السكر بقى 0.10، شاي حليب هيكلف كام؟');
    assert.equal(one.intent, 'dish_whatif');
    assertNoPiiOrSalary(one.answer);
    assert.ok(one.answer.includes('16.50'), `new cost 16.50 expected: ${one.answer}`);
    assert.ok(one.answer.includes('34.00%'), `new margin 34.00% expected: ${one.answer}`);
    assert.ok(one.answer.includes('افتراض'), `hypothetical-only note expected: ${one.answer}`);
    assert.equal(one.rich?.whatifRows?.length, 1);
    assert.equal(one.rich?.whatifRows?.[0]?.newCost, 16.5);
    assert.equal(one.rich?.whatifRows?.[0]?.newMargin, 34);
    assert.equal(one.rich?.ingredientNewPrice, 0.1);

    const all = await ask(api, token, 'لو السكر بقى 0.10');
    assert.equal(all.intent, 'dish_whatif');
    assert.ok(all.answer.includes('شاي حليب'), all.answer);
    assert.ok(all.answer.includes('قهوة بالحليب'), all.answer);
    assert.ok(all.answer.includes('19.90'), `قهوة بالحليب 19.90 expected: ${all.answer}`);
    assert.ok(all.answer.includes('33.67%'), `قهوة بالحليب margin 33.67% expected: ${all.answer}`);
    assert.equal(all.rich?.whatifRows?.length, 2);

    // Percent form: +10% -> new price roundMoney(0.055) = 0.06.
    const pct = await ask(api, token, 'لو سعر السكر زاد 10%، شاي حليب هيكلف كام؟');
    assert.equal(pct.intent, 'dish_whatif');
    assert.ok(pct.answer.includes('16.10'), `new cost 16.10 expected: ${pct.answer}`);
    assert.ok(pct.answer.includes('35.60%'), `new margin 35.60% expected: ${pct.answer}`);
    assert.equal(pct.rich?.ingredientNewPrice, 0.06);
    assert.equal(pct.rich?.whatifPercent, 10);

    // No number at all — the answer asks for the new price, showing the current one.
    const nonum = await ask(api, token, 'لو السكر غلي');
    assert.equal(nonum.intent, 'dish_whatif');
    assert.ok(nonum.answer.includes('0.05'), `current price 0.05 expected: ${nonum.answer}`);

    // READ-ONLY: nothing was written — sugar is still 0.05 and شاي حليب still 16.00.
    const db = getDb();
    const sugarCost = Number(
      (db.prepare("SELECT avg_cost FROM inventory_items WHERE sku = 'SUGAR'").get() as { avg_cost: number }).avg_cost
    );
    assert.equal(sugarCost, 0.05);
    const again = await ask(api, token, 'تكلفة طبق شاي حليب كام؟');
    assert.ok(again.answer.includes('16.00'), again.answer);
    assert.ok(!again.answer.includes('16.50'), again.answer);
  } finally {
    await close();
  }
});

test('manager: what-if for an ingredient no dish uses — محبس مياه', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'لو محبس مياه نحاس 1/2 بوصة بقى 200');
    assert.equal(res.intent, 'dish_whatif');
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('مش مستخدم في أي طبق'), res.answer);
    assert.ok(!res.answer.includes('16.00'), res.answer);
  } finally {
    await close();
  }
});

test('manager: honest not-found + ambiguous dish name', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const unknown = await ask(api, token, 'تكلفة طبق بيتزا خضار كام؟');
    assert.equal(unknown.intent, 'dish_cost');
    assert.ok(unknown.answer.includes('مفيش طبق'), unknown.answer);
    assert.ok(!unknown.answer.includes('16.00'), unknown.answer);
    assert.ok(!unknown.answer.includes('60.00'), unknown.answer);

    const unknownIng = await ask(api, token, 'إيه الأطباق اللي فيها زعفران؟');
    assert.equal(unknownIng.intent, 'dish_uses_ingredient');
    assert.ok(unknownIng.answer.includes('مفيش خامة'), unknownIng.answer);

    // «شاي» matches two dishes — the assistant must ask which one.
    const amb = await ask(api, token, 'تكلفة طبق شاي كام؟');
    assert.equal(amb.intent, 'dish_cost');
    assert.ok(amb.answer.includes('أكتر من طبق'), amb.answer);
    assert.ok(amb.answer.includes('شاي حليب'), amb.answer);
    assert.ok(amb.answer.includes('شاي أسود فتلة'), amb.answer);
    assert.ok(!amb.answer.includes('16.00'), amb.answer);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- gates

test('reception: sale prices only — no cost/profit/margin figures in the answer', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    const res = await ask(api, token, 'تكلفة طبق شاي حليب كام؟');
    assert.equal(res.intent, 'dish_cost');
    assert.equal(res.refused, false);
    assertNoPiiOrSalary(res.answer);
    assert.ok(res.answer.includes('25.00'), `sale 25.00 expected: ${res.answer}`);
    assert.ok(!res.answer.includes('16.00'), `cost must be hidden: ${res.answer}`);
    assert.ok(!res.answer.includes('9.00'), `profit must be hidden: ${res.answer}`);
    assert.ok(!res.answer.includes('36%'), `margin must be hidden: ${res.answer}`);
    assert.equal(res.rich?.canSeeProfit, false);

    const rank = await ask(api, token, 'أغلى طبق؟');
    assert.equal(rank.intent, 'dish_most_expensive');
    assert.ok(rank.answer.includes('وجبة لحم'), rank.answer);
    assert.ok(rank.answer.includes('220.00'), `sale price only: ${rank.answer}`);
    assert.ok(!rank.answer.includes('170.00'), `cost must be hidden: ${rank.answer}`);

    const whatif = await ask(api, token, 'لو السكر بقى 0.10، شاي حليب هيكلف كام؟');
    assert.equal(whatif.intent, 'dish_whatif');
    assert.ok(!whatif.answer.includes('16.50'), `what-if cost must be hidden: ${whatif.answer}`);
  } finally {
    await close();
  }
});

test('refused: housekeeping + accountant (no fb.view) get no figures at all', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    plantScenario();
    const api = makeApi(baseUrl);
    for (const username of ['housekeeping', 'accountant', 'laundry']) {
      const token = await loginAs(api, username);
      const res = await ask(api, token, 'تكلفة طبق شاي حليب كام؟');
      assert.equal(res.intent, 'dish_cost');
      assert.equal(res.refused, true, `${username} must be refused`);
      assert.ok(!res.answer.includes('16.00'), `${username}: no cost figures`);
      assert.ok(!res.answer.includes('25.00'), `${username}: no sale figures`);
      assert.ok(!res.rich, `${username}: no rich payload`);
      assertNoPiiOrSalary(res.answer);
    }
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- seed-only

test('seed-only: rankings work without planted dishes', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const exp = await ask(api, token, 'أغلى طبق؟');
    assert.equal(exp.intent, 'dish_most_expensive');
    assert.equal(exp.rich?.ranked?.[0]?.dishName, 'وجبة لحم (من مطعم خارجي)');
    assert.equal(exp.rich?.ranked?.[0]?.cost, 170);
    const cheap = await ask(api, token, 'أرخص طبق؟');
    assert.equal(cheap.rich?.ranked?.[0]?.dishName, 'شاي أسود فتلة');
    assert.equal(cheap.rich?.ranked?.[0]?.cost, 2);
    const coffee = await ask(api, token, 'تكلفة طبق قهوة بالحليب كام؟');
    assert.ok(coffee.answer.includes('مفيش طبق'), `planted dish must not exist seed-only: ${coffee.answer}`);
  } finally {
    await close();
  }
});
