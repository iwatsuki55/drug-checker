// server.js を変更せず、偽のAIサーバーと偽のRedisにつないで外側から検証する。
// 本物のAPIキーは不要。薬の組み合わせはテスト用の例で、薬学的な正否を検証するものではない。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../server.js", import.meta.url));
let ai, redis, app, base;
let store = new Map();
let reply = {}; // { normalize, interaction, ocr }：偽AIが返す内容
let calls = { normalize: 0, interaction: 0, ocr: 0 };

const readJson = async (req) => {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : null;
};
const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(s));
});
const url = (s) => `http://127.0.0.1:${s.address().port}`;
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

function runRedis([cmd, key, value]) {
  if (cmd.toLowerCase() === "get") return store.get(key) ?? null;
  if (cmd.toLowerCase() === "set") { store.set(key, value); return "OK"; }
  throw new Error(`未対応のRedisコマンド: ${cmd}`);
}

before(async () => {
  ai = await listen(async (req, res) => {
    const body = await readJson(req);
    const kind = Array.isArray(body.system) ? "normalize" : body.system ? "interaction" : "ocr";
    calls[kind]++;
    const r = reply[kind];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      id: "msg_test", type: "message", role: "assistant", model: body.model,
      content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r) }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });

  redis = await listen(async (req, res) => {
    const body = await readJson(req);
    const b64 = req.headers["upstash-encoding"] === "base64";
    const wrap = (cmd) => {
      const r = runRedis(cmd);
      return { result: b64 && typeof r === "string" && r !== "OK" ? Buffer.from(r).toString("base64") : r };
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(body[0]) ? body.map(wrap) : wrap(body)));
  });

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH, PORT: String(port),
      ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: url(ai),
      UPSTASH_REDIS_REST_URL: url(redis), UPSTASH_REDIS_REST_TOKEN: "test-token",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server.js が起動しませんでした");
});

after(() => {
  app?.kill();
  for (const s of [ai, redis]) { s?.closeAllConnections(); s?.close(); }
});

beforeEach(() => {
  store = new Map();
  reply = {};
  calls = { normalize: 0, interaction: 0, ocr: 0 };
});

const post = async (path, body) => {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};
const drug = (input, ja, en) => ({
  input, category: "drug", generic_name_ja: ja, generic_name_en: en, drug_class: "テスト", recognized: true,
});
const pair = (a, b) => {
  reply.normalize = {
    drugs: [drug("薬A", "ワルファリンカリウム", "warfarin"), drug("薬B", "ミコナゾール", "miconazole")],
    unrecognized: [],
  };
  reply.interaction = {
    interactions: [{ drug_a: a, drug_b: b, severity: "contraindicated", effect: "テスト" }],
    summary: "テスト用の要約", risk_level: "high", recommendations: ["相談する"], monitoring: [],
  };
};

test("入力が2件未満なら400を返し、AIを呼ばない", async () => {
  const { status } = await post("/api/check", { drugs: ["薬A"], mode: "public" });
  assert.equal(status, 400);
  assert.equal(calls.normalize, 0);
});

test("初回チェックで、禁忌と高リスクがそのまま返る", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  const { status, data } = await post("/api/check", { drugs: ["薬A", "薬B"], mode: "pharmacist" });
  assert.equal(status, 200);
  assert.equal(data.risk_level, "high");
  assert.equal(data.interactions[0].severity, "contraindicated");
});

test("認識できなかった項目を利用者に返す", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  reply.normalize.unrecognized = ["不明な薬"];
  const { data } = await post("/api/check", { drugs: ["薬A", "薬B", "不明な薬"], mode: "pharmacist" });
  assert.deepEqual(data.unrecognized, ["不明な薬"]);
});

test("AIの応答が壊れていたらエラーにし、「相互作用なし」にしない", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  reply.interaction = "{ 壊れたJSON";
  const { status, data } = await post("/api/check", { drugs: ["薬A", "薬B"], mode: "pharmacist" });
  assert.equal(status, 500);
  assert.equal(data.risk_level, undefined);
  assert.equal(store.size, 0);
});

test("OCRで屋号・規格・剤形・重複を除く", async () => {
  reply.ocr = { drugs: [
    { name: "酸化マグネシウム錠330mg「ケンエー」(白)", maker: "ケンエー" },
    { name: "酸化マグネシウム", maker: "" },
    { name: "ケンエー", maker: "" },
    { name: "テラムロ配合錠AP「サワイ」(淡赤)", maker: "サワイ" },
  ] };
  const { data } = await post("/api/ocr", { imageBase64: "AAAA", mimeType: "image/png" });
  assert.deepEqual(data.drugs, ["酸化マグネシウム", "テラムロ配合錠AP"]);
});

test("OCRで画像がなければ400を返す", async () => {
  assert.equal((await post("/api/ocr", {})).status, 400);
});

// ── キャッシュ ──
test("キャッシュ利用時も、総合リスクと要約が初回と同じ", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  const body = { drugs: ["薬A", "薬B"], mode: "pharmacist" };
  const first = (await post("/api/check", body)).data;
  const second = (await post("/api/check", body)).data;
  assert.equal(calls.interaction, 1, "2回目はキャッシュを使う");
  assert.equal(second.interactions.length, 1);
  assert.equal(second.risk_level, first.risk_level);
  assert.equal(second.summary, first.summary);
});

test("AIが一般名と違う名前で返しても、2回目に相互作用が消えない", async () => {
  pair("ワーファリン", "フロリードゲル");
  const body = { drugs: ["薬A", "薬B"], mode: "public" };
  const first = (await post("/api/check", body)).data;
  const second = (await post("/api/check", body)).data;
  assert.equal(first.interactions.length, 1);
  assert.equal(second.interactions.length, 1);
});

test("入力順が違っても同じキャッシュを使い、モードが違えば使わない", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  await post("/api/check", { drugs: ["薬A", "薬B"], mode: "public" });
  reply.normalize.drugs.reverse();
  const swapped = (await post("/api/check", { drugs: ["薬B", "薬A"], mode: "public" })).data;
  assert.equal(calls.interaction, 1);
  assert.equal(swapped.risk_level, "high");
  await post("/api/check", { drugs: ["薬B", "薬A"], mode: "pharmacist" });
  assert.equal(calls.interaction, 2);
});

test("薬を追加したら、2剤のときの結果を使い回さず調べ直す", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  await post("/api/check", { drugs: ["薬A", "薬B"], mode: "public" });
  reply.normalize.drugs.push(drug("薬C", "アセトアミノフェン", "acetaminophen"));
  const { data } = await post("/api/check", { drugs: ["薬A", "薬B", "薬C"], mode: "public" });
  assert.equal(calls.interaction, 2);
  assert.equal(data.interactions.length, 1);
});

test("旧形式（v1）のキャッシュは使わない", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  store.set("interaction:v1:public:ミコナゾール__ワルファリンカリウム", JSON.stringify({ interactions: [] }));
  const { data } = await post("/api/check", { drugs: ["薬A", "薬B"], mode: "public" });
  assert.equal(data.interactions.length, 1);
});

// ── 総合リスク ──
for (const [severities, expected] of [
  [["contraindicated"], "high"],
  [["major"], "high"],
  [["moderate"], "moderate"],
  [["minor"], "low"],
  [["minor", "contraindicated", "moderate"], "high"],
  [["想定外の値"], "moderate"],
  [["constructor"], "moderate"], // オブジェクトに元からある名前
  [["__proto__"], "moderate"],
  [[], "none"],
]) {
  test(`総合リスク：[${severities.join(", ")}] は ${expected}`, async () => {
    pair("ワルファリンカリウム", "ミコナゾール");
    reply.interaction.interactions = severities.map((severity) => ({ drug_a: "A", drug_b: "B", severity }));
    reply.interaction.risk_level = "none";
    const { data } = await post("/api/check", { drugs: ["薬A", "薬B"], mode: "public" });
    assert.equal(data.risk_level, expected);
  });
}

test("相互作用0件なのにAIが高リスクと答えたら、「問題なし」にせず保存もしない", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  reply.interaction.interactions = [];
  const { data } = await post("/api/check", { drugs: ["薬A", "薬B"], mode: "public" });
  assert.equal(data.risk_level, "high");
  assert.equal(store.size, 0);
});

test("AIの応答にinteractionsがなければエラーにし、保存しない", async () => {
  pair("ワルファリンカリウム", "ミコナゾール");
  delete reply.interaction.interactions;
  const { status } = await post("/api/check", { drugs: ["薬A", "薬B"], mode: "public" });
  assert.equal(status, 500);
  assert.equal(store.size, 0);
});
