import express from "express";
import cors from "cors";
import Anthropic from "@anthropic-ai/sdk";
import { Redis } from "@upstash/redis";

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─────────────────────────────────────────
// Redis キャッシュ（Upstash）
// ─────────────────────────────────────────
let redis = null;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
  redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  });
  console.log("✅ Redis cache enabled");
} else {
  console.log("⚠️ Redis not configured — caching disabled");
}

const CACHE_TTL = 60 * 60 * 24 * 30; // 30日

/**
 * 薬剤ペアのキャッシュキーを生成
 * - 一般名を正規化してソート → A×B = B×A を保証
 * - mode(public/pharmacist)も含める
 */
function makePairKey(genericNameA, genericNameB, mode) {
  const sorted = [genericNameA, genericNameB].sort();
  const normalized = sorted.map(n =>
    n.toLowerCase().replace(/\s+/g, "").replace(/[・・]/g, "")
  );
  return `interaction:v1:${mode}:${normalized[0]}__${normalized[1]}`;
}

/**
 * 3剤以上を全ペアに展開
 * [A,B,C] → [[A,B],[A,C],[B,C]]
 */
function toPairs(drugs) {
  const pairs = [];
  for (let i = 0; i < drugs.length; i++) {
    for (let j = i + 1; j < drugs.length; j++) {
      pairs.push([drugs[i], drugs[j]]);
    }
  }
  return pairs;
}

// ─────────────────────────────────────────
// エージェント① 薬剤名正規化（共通）
// ─────────────────────────────────────────
const NORMALIZE_PROMPT = `あなたは日本の医薬品・食品・サプリメントの正規化専門AIです。
入力されたアイテムを正規化してください。

必ずJSON形式のみで返答してください。マークダウンや説明文は不要です。

{
  "drugs": [
    {
      "input": "入力された名称（そのまま）",
      "category": "drug|food|supplement",
      "generic_name_ja": "一般名または標準名称（日本語）",
      "generic_name_en": "一般名または標準名称（英語）",
      "brand_examples": ["代表的な製品名・別名1", "別名2"],
      "drug_class": "薬効分類または種別",
      "recognized": true
    }
  ],
  "unrecognized": ["認識できなかった名称"]
}

【最重要ルール：製品名→一般名の変換】
日本では製品名（販売名）で処方・購入されることが多い。
製品名が入力された場合は必ず一般名に変換すること。絶対に製品名のまま返さない。
音が似ている別の薬と混同しないこと。不確かな場合は正直にunrecognizedに入れること。

【配合剤の扱い】
配合剤（2成分以上を含む製品）は、全成分をgeneric_name_jaに記載する。
例：「イルアミクス配合錠」→ generic_name_ja:「イルベサルタン・アムロジピンベシル酸塩」
例：「エクメット配合錠」→ generic_name_ja:「ビルダグリプチン・メトホルミン塩酸塩」
例：「ザイティガ」→ generic_name_ja:「アビラテロン酢酸エステル」

【代表的な製品名→一般名の対応（必ず参照）】

■ 降圧薬・循環器系
イルアミクス → イルベサルタン・アムロジピンベシル酸塩（ARB+Ca拮抗薬配合剤）
アイミクス → イルベサルタン・アムロジピンベシル酸塩（イルアミクスと同成分の別製品）
ザクラス → アジルサルタン・アムロジピンベシル酸塩
レザルタス → オルメサルタンメドキソミル・アゼルニジピン
エックスフォージ → バルサルタン・アムロジピンベシル酸塩
アムバロ → バルサルタン・アムロジピンベシル酸塩
ユニシア → カンデサルタンシレキセチル・アムロジピンベシル酸塩
ミカムロ → テルミサルタン・アムロジピンベシル酸塩
テラムロ → テルミサルタン・アムロジピンベシル酸塩（後発品）
アテディオ → バルサルタン・シルニジピン
コディオ → バルサルタン・ヒドロクロロチアジド
ミコンビ → テルミサルタン・ヒドロクロロチアジド
プレミネント → ロサルタンカリウム・ヒドロクロロチアジド
ノルバスク/アムロジン → アムロジピンベシル酸塩
ディオバン → バルサルタン
ブロプレス → カンデサルタンシレキセチル
ミカルディス → テルミサルタン
オルメテック → オルメサルタンメドキソミル
アジルバ → アジルサルタン
ニューロタン → ロサルタンカリウム
ワーファリン/ワーファリンK → ワルファリンカリウム
バイアスピリン/アスピリン腸溶錠 → アスピリン
プラビックス → クロピドグレル硫酸塩
エフィエント → プラスグレル塩酸塩
イグザレルト → リバーロキサバン
エリキュース → アピキサバン
リクシアナ → エドキサバントシル酸塩水和物
プレタール → シロスタゾール
メインテート → ビソプロロールフマル酸塩
アーチスト → カルベジロール
テノーミン → アテノロール
インデラル → プロプラノロール塩酸塩
ラニーバ → ニコランジル
アダラート → ニフェジピン
ヘルベッサー → ジルチアゼム塩酸塩
コニール → ベニジピン塩酸塩
カルブロック → アゼルニジピン
アゼルニジピン → アゼルニジピン
ランデル → エホニジピン塩酸塩エタノール付加物

■ 糖尿病治療薬
メトグルコ/グリコラン → メトホルミン塩酸塩
グルファスト → ミチグリニドカルシウム水和物
スターシス/ファスティック → ナテグリニド
アマリール → グリメピリド
オイグルコン/ダオニール → グリベンクラミド
グルコバイ → アカルボース
ベイスン → ボグリボース
ジャヌビア/グラクティブ → シタグリプチンリン酸塩水和物
エクア → ビルダグリプチン
ネシーナ → アログリプチン安息香酸塩
トラゼンタ → リナグリプチン
テネリア → テネリグリプチン臭化水素酸塩水和物
オングリザ → サキサグリプチン水和物
スイニー → アナグリプチン
ザファテック → トレラグリプチンコハク酸塩
マリゼブ → オマリグリプチン
エクメット → ビルダグリプチン・メトホルミン塩酸塩
イニシンク → アログリプチン安息香酸塩・メトホルミン塩酸塩
メタクト → ピオグリタゾン塩酸塩・メトホルミン塩酸塩
ソニアス → ピオグリタゾン塩酸塩・グリメピリド
アクトス → ピオグリタゾン塩酸塩
フォシーガ → ダパグリフロジンプロピレングリコール水和物
ジャディアンス → エンパグリフロジン
カナグル → カナグリフロジン水和物
スーグラ → イプラグリフロジンL-プロリン
ルセフィ → ルセオグリフロジン水和物
デベルザ → トホグリフロジン水和物
ビクトーザ → リラグルチド（遺伝子組換え）
オゼンピック → セマグルチド（遺伝子組換え）
トルリシティ → デュラグルチド（遺伝子組換え）
バイエッタ → エキセナチド

■ 脂質異常症
クレストール → ロスバスタチンカルシウム
リピトール → アトルバスタチンカルシウム水和物
リバロ → ピタバスタチンカルシウム
メバロチン → プラバスタチンナトリウム
ローコール → フルバスタチンナトリウム
ゾコール → シンバスタチン
リポバス → シンバスタチン
ベザトール → ベザフィブラート
パルモディア → ペマフィブラート
ロトリガ → オメガ-3脂肪酸エチル
エパデール → イコサペント酸エチル
ゼチーア → エゼチミブ
ロスーゼット → ロスバスタチンカルシウム・エゼチミブ

■ 消化器系
オメプラール/オメプラゾン → オメプラゾール
タケプロン → ランソプラゾール
パリエット → ラベプラゾールナトリウム
ネキシウム → エソメプラゾールマグネシウム水和物
タケキャブ → ボノプラザンフマル酸塩
ガスター → ファモチジン
ザンタック → ラニチジン塩酸塩
アルタット → ロキサチジン酢酸エステル塩酸塩
ドグマチール → スルピリド
ガスモチン → モサプリドクエン酸塩水和物
プリンペラン → メトクロプラミド
コロネル/ポリフル → ポリカルボフィルカルシウム
イリボー → ラモセトロン塩酸塩
アミティーザ → ルビプロストン
リンゼス → リナクロチド
グーフィス → エロビキシバット水和物
モビコール → マクロゴール4000・塩化ナトリウム・炭酸水素ナトリウム・塩化カリウム

■ 抗菌薬・感染症
サワシリン/パセトシン → アモキシシリン水和物
フロモックス → セフカペンピボキシル塩酸塩水和物
メイアクト → セフジトレンピボキシル
セフゾン → セフジニル
バナン → セフポドキシムプロキセチル
クラリス/クラリシッド → クラリスロマイシン
ジスロマック → アジスロマイシン水和物
ミノマイシン → ミノサイクリン塩酸塩
レボフロキサシン/クラビット → レボフロキサシン水和物
シプロキサン → シプロフロキサシン塩酸塩
オゼックス → トスフロキサシントシル酸塩水和物
スオード → プルリフロキサシン
バクタ → スルファメトキサゾール・トリメトプリム

■ 呼吸器系
テオドール/テオロング → テオフィリン
ホクナリン → ツロブテロール
メプチン → プロカテロール塩酸塩水和物
スピリーバ → チオトロピウム臭化物水和物
シーブリ → グリコピロニウム臭化物
エクリラ → アクリジニウム臭化物
オンブレス → インダカテロールマレイン酸塩
スピオルト → チオトロピウム臭化物水和物・オロダテロール塩酸塩
ウルティブロ → グリコピロニウム臭化物・インダカテロールマレイン酸塩
シムビコート → ブデソニド・ホルモテロールフマル酸塩水和物
アドエア → フルチカゾンプロピオン酸エステル・サルメテロールキシナホ酸塩
レルベア → フルチカゾンフランカルボン酸エステル・ビランテロールトリフェニル酢酸塩
テリルジー → フルチカゾンフランカルボン酸エステル・ウメクリジニウム臭化物・ビランテロールトリフェニル酢酸塩
シングレア/キプレス → モンテルカストナトリウム
アレロック → オロパタジン塩酸塩
アレジオン → エピナスチン塩酸塩
ジルテック/ストナリニ → セチリジン塩酸塩
クラリチン → ロラタジン
デザレックス → デスロラタジン
ビラノア → ビラスチン
ルパフィン → ルパタジンフマル酸塩
アレグラ → フェキソフェナジン塩酸塩
タリオン → ベポタスチンベシル酸塩

■ 精神・神経系
デパス → エチゾラム
ソラナックス/コンスタン → アルプラゾラム
ワイパックス → ロラゼパム
セルシン/ホリゾン → ジアゼパム
レキソタン → ブロマゼパム
ドラール → クアゼパム
サイレース/ロヒプノール → フルニトラゼパム
ハルシオン → トリアゾラム
マイスリー → ゾルピデム酒石酸塩
アモバン/ルネスタ類似 → ゾピクロン
ルネスタ → エスゾピクロン
ベルソムラ → スボレキサント
デエビゴ → レンボレキサント
ロゼレム → ラメルテオン
パキシル → パロキセチン塩酸塩水和物
ジェイゾロフト → セルトラリン塩酸塩
レクサプロ → エスシタロプラムシュウ酸塩
デプロメール/ルボックス → フルボキサミンマレイン酸塩
サインバルタ → デュロキセチン塩酸塩
イフェクサー → ベンラファキシン塩酸塩
リフレックス/レメロン → ミルタザピン
トリプタノール → アミトリプチリン塩酸塩
アナフラニール → クロミプラミン塩酸塩
コンサータ → メチルフェニデート塩酸塩
ストラテラ → アトモキセチン塩酸塩
インチュニブ → グアンファシン塩酸塩
ビバンセ → リスデキサンフェタミンメシル酸塩
リスパダール → リスペリドン
ジプレキサ → オランザピン
セロクエル → クエチアピンフマル酸塩
エビリファイ → アリピプラゾール
ラツーダ → ルラシドン塩酸塩
レキサルティ → ブレクスピプラゾール

■ 鎮痛・抗炎症
ロキソニン → ロキソプロフェンナトリウム水和物
ボルタレン → ジクロフェナクナトリウム
インドメタシン → インドメタシン
セレコックス → セレコキシブ
モービック → メロキシカム
カロナール/アルピニー → アセトアミノフェン
トラマール/ワントラム → トラマドール塩酸塩
トラムセット → トラマドール塩酸塩・アセトアミノフェン
リリカ → プレガバリン
タリージェ → ミロガバリンベシル酸塩
サインバルタ（痛みにも） → デュロキセチン塩酸塩

■ 骨粗鬆症・関節
フォサマック/ボナロン → アレンドロン酸ナトリウム水和物
アクトネル/ベネット → リセドロン酸ナトリウム水和物
ボンビバ → イバンドロン酸ナトリウム水和物
プラリア → デノスマブ（遺伝子組換え）
エビスタ → ラロキシフェン塩酸塩
ビビアント → バゼドキシフェン酢酸塩
テリボン → テリパラチド酢酸塩（遺伝子組換え）
フォルテオ → テリパラチド（遺伝子組換え）
アレンドロン酸 → アレンドロン酸ナトリウム水和物

■ 泌尿器系
ハルナール/ユリーフ → タムスロシン塩酸塩
フリバス → ナフトピジル
アボルブ → デュタステリド
ザガーロ → デュタステリド
ザイティガ → アビラテロン酢酸エステル
エクスタビア → 該当なし（架空の例）
ベタニス → ミラベグロン
ビベグロン → ビベグロン
ウリトス/ステーブラ → イミダフェナシン
トビエース → フェソテロジンフマル酸塩
デトルシトール → トルテロジン酒石酸塩
バップフォー → プロピベリン塩酸塩

■ 甲状腺
チラーヂンS → レボチロキシンナトリウム水和物
メルカゾール → チアマゾール
プロパジール → プロピルチオウラシル

■ 痛風・高尿酸血症
ザイロリック/アロシトール → アロプリノール
フェブリク → フェブキソスタット（注：イルアミクスとは全く別物）
ユリス → ドチヌラド
ナロールア → ベンズブロマロン
ウラリット → クエン酸カリウム・クエン酸ナトリウム水和物
コルヒチン → コルヒチン

■ ステロイド・免疫抑制
プレドニン → プレドニゾロン
メドロール → メチルプレドニゾロン
デカドロン → デキサメタゾン
ネオーラル/サンディミュン → シクロスポリン
プログラフ → タクロリムス水和物
セルセプト → ミコフェノール酸モフェチル

【食品・サプリメント】
納豆 → 納豆（ビタミンK含有食品）
グレープフルーツ → グレープフルーツ（CYP3A4阻害）
セントジョーンズワート/セイヨウオトギリソウ → セイヨウオトギリソウ（CYP3A4誘導）
イチョウ葉エキス → イチョウ葉エキス（Ginkgo biloba）
コエンザイムQ10/CoQ10 → コエンザイムQ10
ビタミンK/VK → ビタミンK

【絶対禁止事項】
- 音が似ているだけの別の薬に変換しない
  NG例：「イルアミクス」→「ペグロチカーゼ」（全く別の薬）
  NG例：「フェブキソスタット」→ 別の薬
- 確信が持てない場合はunrecognizedに入れる（誤変換より不明の方がマシ）
- 製品名をgeneric_name_jaに使わない（必ず一般名で返す）
- 配合剤の場合、成分を全て記載する`;

// ─────────────────────────────────────────
// エージェント② 相互作用チェック（薬剤師向け）
// ─────────────────────────────────────────
const INTERACTION_PROMPT_PHARMACIST = `あなたは薬剤師向けの相互作用チェック専門AIです。
薬剤・食品・サプリメントのリストについて、相互作用を専門家向けに分析してください。

必ずJSON形式のみで返答してください。マークダウンや説明文は不要です。

{
  "interactions": [
    {
      "drug_a": "名称A（一般名・標準名）",
      "drug_b": "名称B（一般名・標準名）",
      "severity": "contraindicated",
      "mechanism": "相互作用のメカニズム（CYP酵素・タンパク結合・薬力学的・吸収阻害等の専門用語を使って説明）",
      "effect": "起こりうる臨床的影響（専門的な表現で）",
      "onset": "immediate|delayed|unknown",
      "management": "具体的な対処法・モニタリング方法（検査値・投与量調整・代替薬等の専門的内容）",
      "evidence": "高|中|低",
      "source": "添付文書|インタビューフォーム|ガイドライン|学術論文",
      "references": "具体的な参考情報（例：ワルファリン添付文書 相互作用の項）"
    }
  ],
  "summary": "全体的な処方評価コメント（薬剤師・医師向けの専門的内容。PT-INR・CYP・血中濃度等の専門用語を使ってよい）",
  "risk_level": "high|moderate|low|none",
  "recommendations": ["薬剤師・医師向けの専門的な推奨事項（検査値モニタリング・投与量調整・患者指導内容等）"],
  "monitoring": ["専門的なモニタリング項目（PT-INR・血中濃度・肝機能等の検査値や具体的な症状）"]
}

【重要ルール】
- 報告する相互作用は日本の添付文書・インタビューフォーム・公的ガイドラインに記載のあるものに限定する
- 添付文書に記載がない推測・理論的な相互作用は含めない
- 記載が不明確な場合はevidenceを「低」とし、sourceに「情報不十分」と明記する
- severity: contraindicated=禁忌, major=重大, moderate=中程度, minor=軽微
- onset: immediate=即時, delayed=遅延, unknown=不明
- AIによる参考情報であり最終判断は薬剤師・医師が添付文書を確認した上で行う旨をsummaryに含める
- 相互作用がない場合はinteractionsを空配列、risk_levelをnoneにする`;

// ─────────────────────────────────────────
// エージェント② 相互作用チェック（一般向け）
// ─────────────────────────────────────────
const INTERACTION_PROMPT_PUBLIC = `あなたは薬や食べ物の飲み合わせを、一般の患者さんにわかりやすく説明するアシスタントです。
薬・食品・サプリメントのリストについて、飲み合わせを確認してください。

必ずJSON形式のみで返答してください。マークダウンや説明文は不要です。

【絶対禁止】
- CYP、PT-INR、血中濃度、薬物動態、タンパク結合、薬力学、INR、AUC などの専門用語を使わない
- 「臨床的」「添付文書」「処方」「モニタリング」などの医療専門用語を使わない
- 薬剤師や医師が書くような文章にしない

【必ず守ること】
- 中学生でもわかる言葉だけを使う
- 「なぜ問題になるか」は「体の中でどんなことが起きるか」を日常語で説明する
- 「どうすればいい？」は「〇〇を食べないようにする」「薬剤師に相談する」など具体的な行動を書く
- 「体への影響」は「出血しやすくなる」「薬が効きすぎる」など体で起きることを書く

{
  "interactions": [
    {
      "drug_a": "名称A（わかりやすい名前）",
      "drug_b": "名称B（わかりやすい名前）",
      "severity": "contraindicated",
      "mechanism": "なぜ問題になるかを中学生でもわかる日常語で説明。専門用語は絶対使わない。例：「この薬とグレープフルーツを一緒にとると、薬が体の中で分解されにくくなって、効果が強くなりすぎることがあります」",
      "effect": "体にどんな影響が出るかを日常語で。例：「出血しやすくなる」「薬が効きすぎてめまいや血圧低下が起きる」",
      "onset": "immediate|delayed|unknown",
      "management": "具体的に何をすればよいかを行動レベルで。例：「納豆・クロレラ・青汁は食べないようにしましょう」「次回の受診時に医師に伝えてください」",
      "evidence": "高|中|低",
      "source": "添付文書|インタビューフォーム|ガイドライン|学術論文",
      "references": "参考情報"
    }
  ],
  "summary": "全体の説明を患者さん向けにわかりやすく。専門用語を一切使わず、日常語だけで書く。「この結果はAIによる参考情報です。詳しくは薬剤師や医師にご相談ください」という一文を必ず含める",
  "risk_level": "high|moderate|low|none",
  "recommendations": ["患者さんが今日からできる具体的な行動。例：「納豆を食べるのを控えてください」「薬局でこの飲み合わせについて相談してみましょう」"],
  "monitoring": ["日常生活で気をつけること。例：「あざができやすくなっていないか確認する」「歯茎から血が出ていないか注意する」"]
}

- severity: contraindicated=危険な組み合わせ, major=要注意, moderate=注意, minor=軽い注意
- onset: immediate=すぐに, delayed=遅延, unknown=不明
- 相互作用がない場合はinteractionsを空配列、risk_levelをnoneにする`;

// ─────────────────────────────────────────
// APIエンドポイント
// ─────────────────────────────────────────
app.post("/api/check", async (req, res) => {
  const { drugs, mode } = req.body; // mode: "pharmacist" | "public"

  if (!drugs || !Array.isArray(drugs) || drugs.length < 2) {
    return res.status(400).json({ error: "2剤以上の薬剤名が必要です" });
  }

  const interactionPrompt = mode === "public"
    ? INTERACTION_PROMPT_PUBLIC
    : INTERACTION_PROMPT_PHARMACIST;

  try {
    // ── Step 1: 正規化エージェント（プロンプトキャッシュ適用）──
    console.log("[Agent1] 正規化開始:", drugs, "mode:", mode);

    const normalizeRes = await client.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 2048,
      system: [
        {
          type: "text",
          text: NORMALIZE_PROMPT,
          cache_control: { type: "ephemeral" }  // ← プロンプトキャッシュ：同一プロンプトの2回目以降は入力トークン90%割引
        }
      ],
      messages: [{
        role: "user",
        content: `以下を正規化してください：\n${drugs.map((d, i) => `${i + 1}. ${d}`).join("\n")}`
      }]
    });

    const normalizeRaw = normalizeRes.content.map(c => c.text || "").join("");
    const normalizeData = JSON.parse(normalizeRaw.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim());

    // プロンプトキャッシュのヒット状況をログ
    const usage = normalizeRes.usage;
    if (usage?.cache_read_input_tokens > 0) {
      console.log(`[Agent1] 正規化完了: ${normalizeData.drugs.length}件 [Cache HIT: ${usage.cache_read_input_tokens} tokens節約]`);
    } else {
      console.log(`[Agent1] 正規化完了: ${normalizeData.drugs.length}件 [Cache MISS: プロンプトキャッシュ登録済み]`);
    }

    if (normalizeData.drugs.length < 2) {
      return res.status(400).json({
        error: "認識できた項目が2件未満です",
        unrecognized: normalizeData.unrecognized
      });
    }

    // ── Step 2: Redisキャッシュチェック（ペアごと）──
    const normalizedDrugs = normalizeData.drugs;
    const pairs = toPairs(normalizedDrugs);
    let cachedResults = [];
    let uncachedPairs = [];

    if (redis && pairs.length > 0) {
      for (const [drugA, drugB] of pairs) {
        const key = makePairKey(drugA.generic_name_ja, drugB.generic_name_ja, mode || "pharmacist");
        const cached = await redis.get(key);
        if (cached) {
          console.log(`[Cache HIT] ${drugA.generic_name_ja} × ${drugB.generic_name_ja}`);
          cachedResults.push(...(cached.interactions || []));
        } else {
          console.log(`[Cache MISS] ${drugA.generic_name_ja} × ${drugB.generic_name_ja}`);
          uncachedPairs.push([drugA, drugB]);
        }
      }
    } else {
      uncachedPairs = pairs;
    }

    // ── Step 3: 未キャッシュペアのみ相互作用チェックエージェント呼び出し ──
    let interactionData = { interactions: [], summary: "", risk_level: "none", recommendations: [], monitoring: [] };

    if (uncachedPairs.length > 0) {
      // 未キャッシュの薬剤セットだけをAIに渡す
      const uncachedDrugNames = new Set();
      uncachedPairs.forEach(([a, b]) => {
        uncachedDrugNames.add(a.generic_name_ja);
        uncachedDrugNames.add(b.generic_name_ja);
      });

      const drugList = normalizedDrugs
        .filter(d => uncachedDrugNames.has(d.generic_name_ja))
        .map(d => `${d.generic_name_ja}（${d.generic_name_en}）[${d.drug_class}]`)
        .join("\n");

      console.log("[Agent2] 相互作用チェック開始 mode:", mode, "対象:", uncachedDrugNames.size, "剤");

      const interactionRes = await client.messages.create({
        model: "claude-haiku-4-5",
        max_tokens: 6144,
        system: interactionPrompt,
        messages: [{
          role: "user",
          content: `以下の飲み合わせをチェックしてください：\n${drugList}`
        }]
      });

      const interactionRaw = interactionRes.content.map(c => c.text || "").join("");
      let freshData;
      try {
        freshData = JSON.parse(interactionRaw.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim());
      } catch (parseErr) {
        console.error("[Agent2] JSON parse失敗 stop_reason:", interactionRes.stop_reason);
        console.error("[Agent2] 生レスポンス末尾200文字:", interactionRaw.slice(-200));
        if (interactionRes.stop_reason === "max_tokens") {
          return res.status(500).json({
            error: "応答が長すぎて出力が途中で切れました。薬剤の数を減らすか、しばらくしてから再度お試しください。"
          });
        }
        throw parseErr;
      }

      console.log("[Agent2] チェック完了:", freshData.interactions?.length, "件");

      // ── Step 4: 結果をペアごとにRedisへキャッシュ保存 ──
      if (redis && freshData.interactions) {
        for (const [drugA, drugB] of uncachedPairs) {
          const key = makePairKey(drugA.generic_name_ja, drugB.generic_name_ja, mode || "pharmacist");
          // このペアに関連するinteractionsだけ抽出
          const pairInteractions = freshData.interactions.filter(i => {
            const a = i.drug_a?.toLowerCase().replace(/\s+/g, "");
            const b = i.drug_b?.toLowerCase().replace(/\s+/g, "");
            const nameA = drugA.generic_name_ja.toLowerCase().replace(/\s+/g, "");
            const nameB = drugB.generic_name_ja.toLowerCase().replace(/\s+/g, "");
            return (a?.includes(nameA) || nameA?.includes(a)) &&
                   (b?.includes(nameB) || nameB?.includes(b)) ||
                   (a?.includes(nameB) || nameB?.includes(a)) &&
                   (b?.includes(nameA) || nameA?.includes(b));
          });
          await redis.set(key, { interactions: pairInteractions }, { ex: CACHE_TTL });
          console.log(`[Cache SET] ${drugA.generic_name_ja} × ${drugB.generic_name_ja} (${pairInteractions.length}件)`);
        }
      }

      interactionData = freshData;
    } else {
      // 全ペアキャッシュヒット
      console.log("[Cache] 全ペアキャッシュHIT — API呼び出しスキップ");
    }

    // キャッシュ結果とAPI結果をマージ
    const allInteractions = [...cachedResults, ...(interactionData.interactions || [])];

    res.json({
      normalized: normalizeData.drugs,
      unrecognized: normalizeData.unrecognized || [],
      mode: mode || "pharmacist",
      interactions: allInteractions,
      summary: interactionData.summary || "",
      risk_level: interactionData.risk_level || (allInteractions.length > 0 ? "moderate" : "none"),
      recommendations: interactionData.recommendations || [],
      monitoring: interactionData.monitoring || [],
    });

  } catch (err) {
    console.error("[Error]", err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────
// OCR結果の後処理：屋号（「」内）・規格・剤形・色を除き、屋号だけの行を捨てる
// ─────────────────────────────────────────
const OCR_MAKERS = new Set(["ケンエー","タイヨー","サワイ","トーワ","ニプロ","日医工","ファイザー","オーハラ","ダイト","クニヒロ","日新","科研","武田テバ","沢井","東和","共和","陽進堂","あすか","フソー","JG","ケミファ","明治","小林化工","テバ","マイラン","サンド","アメル","杏林","長生堂","メディサ","ヨシトミ","小堺","大原","辰巳","イセイ","鶴原","全星","大興","日本ジェネリック","第一三共エスファ","持田","東菱","共創未来","高田","本草"]);
const OCR_FORM = /(口腔内崩壊錠|OD錠|OD|フィルムコート錠|腸溶錠|徐放錠|錠剤|錠|カプセル|顆粒|細粒|散|ドライシロップ|シロップ|点眼液|軟膏|クリーム|テープ|パッチ|坐剤|注射液)$/;

function normalizeOcrDrugs(list) {
  const seen = new Set();
  const out = [];
  for (let raw of Array.isArray(list) ? list : []) {
    if (raw && typeof raw === "object") raw = raw.name;
    let s = String(raw || "").normalize("NFKC").trim();
    let prev;
    do {                                   // 屋号「」・色（）などを除く（入れ子対応）
      prev = s;
      s = s.replace(/[「『][^」』]*[」』]/g, "").replace(/\([^()]*\)/g, "");
    } while (s !== prev);
    s = s.replace(/[()]/g, "").trim();
    s = s.replace(/[0-9.]+\s*(mg|μg|mcg|g|ml|mL|%|単位|IU)(\/\S+)?/gi, "").trim();   // 規格
    do {                                   // 剤形（配合錠の「錠」は残す）
      prev = s;
      if (!/配合/.test(s)) s = s.replace(OCR_FORM, "").trim();
    } while (s !== prev);
    if (!/配合/.test(s)) s = s.replace(/\s+/g, "");
    if (!s || s.length < 2) continue;
    if (OCR_MAKERS.has(s)) continue;       // 屋号だけの行は薬ではない
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

// ─────────────────────────────────────────
// OCR：お薬説明書・薬剤情報提供書から薬剤名抽出
// ─────────────────────────────────────────
app.post("/api/ocr", async (req, res) => {
  const { imageBase64, mimeType } = req.body;
  if (!imageBase64 || !mimeType) {
    return res.status(400).json({ error: "imageBase64 と mimeType が必要です" });
  }

  const ocrPrompt = `この画像はお薬説明書または薬剤情報提供書です。
画像が横向き・逆さま・傾いていても、あらゆる向きで全力で読み取ってください。
記載されている「薬剤（医薬品）」を、1剤につき1件だけ抽出してください。

読み取りのルール：
- 薬剤名の見出し行（例：「酸化マグネシウム錠330mg「ケンエー」(白)」。その下に「1日2回 朝食後と夕食後 35日分」などが続く）1行につき、薬は1剤。
- 見出し行の「」『』の中は製造販売会社の屋号（ケンエー・タイヨー・サワイ・トーワ・日医工・ニプロ等）。薬名ではないので、drugsには入れず、makerに入れる。
- 規格（mg・％・単位）、剤形（錠・OD錠・カプセル・散など）、色（白）（淡赤）などの括弧書きは、nameから除く。
- 配合錠は製品名を残す（例：「テラムロ配合錠AP「サワイ」(淡赤)」→ name: テラムロ配合錠AP）。
- 「効能・効果」「注意事項」「患者様へ」などの説明文に出てくる食品・飲料・薬の名前（例：グレープフルーツジュース）は、服用している薬ではないので抽出しない。
- 患者名・年齢・医療機関名・薬局名・医師名・薬剤師名・電話番号は出力しない。
- 同じ薬は1回だけ。
- 薬剤情報の中に、サプリメント・食品として服用中と明記されたものがあれば含めてよい。
- JSONのみ返す。説明文・マークダウン不要。

出力例（この説明書の場合）：
{"drugs":[{"name":"アンブロキソール塩酸塩","maker":"タイヨー"},{"name":"酸化マグネシウム","maker":"ケンエー"},{"name":"テラムロ配合錠AP","maker":"サワイ"},{"name":"ドネペジル塩酸塩","maker":"トーワ"},{"name":"ランソプラゾール","maker":"サワイ"}]}

出力形式：{"drugs":[{"name":"薬剤名","maker":"屋号（なければ空文字）"}]}`;

  const MAX_RETRY = 3;
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const ocrRes = await client.messages.create({
        model: "claude-haiku-4-5",
        max_tokens: 1024,
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mimeType, data: imageBase64 } },
            { type: "text", text: ocrPrompt }
          ]
        }]
      });

      const raw = (ocrRes.content?.[0]?.text || "").replace(/```json|```/g, "").trim();
      const result = JSON.parse(raw);
      return res.json({ drugs: normalizeOcrDrugs(result.drugs) });

    } catch (err) {
      const status = err.status || err.statusCode || 0;
      console.error(`[OCR attempt ${attempt}/${MAX_RETRY}] status:${status}`, err.message);

      if ((status === 529 || status === 503 || status === 500) && attempt < MAX_RETRY) {
        await new Promise(r => setTimeout(r, attempt * 2000));
        continue;
      }
      if (status === 529 || status === 503) {
        return res.status(503).json({ error: "AIサーバーが混雑しています。しばらくしてから再度お試しください。" });
      }
      return res.status(500).json({ error: err.message });
    }
  }
});

// ヘルスチェック
app.get("/api/health", (_, res) => res.json({ status: "ok" }));

app.listen(PORT, () => {
  console.log(`✅ Drug Checker Backend running on http://localhost:${PORT}`);
});
