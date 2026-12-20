import AdmZip from "adm-zip";
import { Readable } from "stream";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import rateLimit from "express-rate-limit";
import { readFileSync, existsSync, writeFileSync, unlinkSync } from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { fileURLToPath } from "url";
import { checkAndIncrement, getUsage, setTier, refund } from "./store.js";
import { PLANS } from "./plans.js";
import multer from "multer";
import lamejs from "@breezystack/lamejs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config();

// --- Керектүү ачкычтар барбы, серверди баштаардан текшеребиз ---
const REQUIRED_ENV = ["GEMINI_API_KEY", "ADMIN_KEY"];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length > 0) {
  console.error(
    `КАТА: .env файлында бул талаалар жок же бош: ${missing.join(", ")}\n` +
      `Сервер алардын баарысыз коопсуз иштебейт — .env.example'ди караңыз.`
  );
  process.exit(1);
}

// --- Gemini API ачкычтары: квота бүткөндө автоматтык түрдө кийинкисине которулуу үчүн ---
// .env файлында GEMINI_API_KEY (милдеттүү), GEMINI_API_KEY_2ден GEMINI_API_KEY_10го чейин (каалосу боюнча) кошсоңуз болот.
const GEMINI_API_KEYS = [
  process.env.GEMINI_API_KEY,
  process.env.GEMINI_API_KEY_2,
  process.env.GEMINI_API_KEY_3,
  process.env.GEMINI_API_KEY_4,
  process.env.GEMINI_API_KEY_5,
  process.env.GEMINI_API_KEY_6,
  process.env.GEMINI_API_KEY_7,
  process.env.GEMINI_API_KEY_8,
  process.env.GEMINI_API_KEY_9,
  process.env.GEMINI_API_KEY_10,
].filter(Boolean);

console.log(`Gemini ачкычтары жүктөлдү: ${GEMINI_API_KEYS.length} даана`);

let activeGeminiKeyIndex = 0;

// --- Hugging Face API ачкычтары: квота бүткөндө автоматтык түрдө кийинкисине которулуу үчүн ---
// .env файлына HF_API_KEY (негизги), HF_API_KEY_2ден HF_API_KEY_10го чейин (каалосу боюнча) кошсоңуз болот.
// Ар бир бекер huggingface.co эсебинен өзүнчө токен алып, ушул тизмеге кошсоңуз болот.
const HF_API_KEYS = [
  process.env.HF_API_KEY,
  process.env.HF_API_KEY_2,
  process.env.HF_API_KEY_3,
  process.env.HF_API_KEY_4,
  process.env.HF_API_KEY_5,
  process.env.HF_API_KEY_6,
  process.env.HF_API_KEY_7,
  process.env.HF_API_KEY_8,
  process.env.HF_API_KEY_9,
  process.env.HF_API_KEY_10,
].filter(Boolean);

console.log(`Hugging Face ачкычтары жүктөлдү: ${HF_API_KEYS.length} даана`);

let activeHfKeyIndex = 0;

// --- Кичине күтүү үчүн жардамчы функция (сурамдарды ашыкча тез-тез жибербөө) ---
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Убакыт-туруктуу (timing-safe) сап салыштыруу — мисалы ADMIN_KEY текшерүүдө колдонулат.
// Жөнөкөй "===" салыштыруу тамгаларды кезек-кезеги менен текшергендиктен,
// жооп убактысынын айырмасынан ачкычты акырындык менен табууга (timing attack) болот.
function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) {
    // Узундуктар дал келбесе, дагы деле constant-time сарп кылуу үчүн
    // ошол эле узундуктагы буфер менен dummy салыштыруу жасайбыз.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// --- Бир Gemini сурамына чектелген убакыт (timeout) коюучу жардамчы ---
// Native fetch'тин өзүнүн timeout'у жок болгондуктан, Google'дун сервери
// же тармак жолу бир жерде "туруп калса", сурам түбөлүккө жооп күтүп
// (эч ката бербей, эч жооп бербей) илинип кала берет. AbortController
// аркылуу так убакыттан кийин сурамды өзүбүз токтотуп, ката катары
// иштетебиз — ошентип фондук иш "0/3"дө түбөлүккө туруп калбайт.
const GEMINI_REQUEST_TIMEOUT_MS = 100000; // 100 секунд

async function fetchWithTimeout(url, options, timeoutMs, extSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExt = () => controller.abort();
  const cancelled = () => {
    const e = new Error("Токтотулду");
    e.cancelled = true;
    return e;
  };
  if (extSignal) {
    if (extSignal.aborted) {
      clearTimeout(timer);
      throw cancelled();
    }
    extSignal.addEventListener("abort", onExt, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") {
      if (extSignal?.aborted) throw cancelled();
      throw new Error(`Gemini сурамы ${timeoutMs / 1000} секунддан ашык жооп берген жок (timeout)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (extSignal) extSignal.removeEventListener("abort", onExt);
  }
}

// --- Gemini'ге сурам жиберүүчү жалпы жардамчы функция ---
// Учурдагы ачкыч квотага жетсе (429) же кызмат убактылуу жеткиликсиз болсо (503),
// автоматтык түрдө кийинки ачкычка которулуп, ошол эле сурамды кайра жиберет.
// Ийгиликтүү болгон ачкыч кийинки чакырууларда да колдонула берет (sticky).
// Ар бир аракет GEMINI_REQUEST_TIMEOUT_MS менен чектелет — сурам "туруп
// калса", ал автоматтык түрдө ката катары эсептелип, кийинки ачкычка (же
// акыркы ачкыч болсо, катаны колдонуучуга) өтөт.
async function geminiFetch(model, payload, signal, timeoutMs = GEMINI_REQUEST_TIMEOUT_MS) {
  let lastError;
  for (let attempt = 0; attempt < GEMINI_API_KEYS.length; attempt++) {
    if (signal?.aborted) {
      const e = new Error("Токтотулду");
      e.cancelled = true;
      throw e;
    }
    const key = GEMINI_API_KEYS[activeGeminiKeyIndex];

    let response;
    try {
      response = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify(payload),
        },
        timeoutMs,
        signal
      );
    } catch (err) {
      if (err.cancelled) throw err;
      // Timeout же тармак катасы — кийинки ачкыч (болсо) менен кайра аракет кылабыз
      lastError = err;
      console.warn(
        `Gemini ачкыч #${activeGeminiKeyIndex + 1} менен байланыш катасы: ${err.message}`
      );
      const nextIndex = (activeGeminiKeyIndex + 1) % GEMINI_API_KEYS.length;
      activeGeminiKeyIndex = nextIndex;
      continue;
    }

    if (response.ok) {
      return response.json();
    }

    const status = response.status;
    const errText = await response.text();
    lastError = new Error(`Gemini error (${status}): ${errText}`);

    if (status === 429 || status === 503) {
      const nextIndex = (activeGeminiKeyIndex + 1) % GEMINI_API_KEYS.length;
      console.warn(
        `Gemini ачкыч #${activeGeminiKeyIndex + 1} квотага жетти (${status}). ` +
          (GEMINI_API_KEYS.length > 1
            ? `Ачкыч #${nextIndex + 1}гө которулду.`
            : `Бирок башка ачкыч жок.`)
      );
      activeGeminiKeyIndex = nextIndex;

      // Эгер Gemini "мынча секунд күт" (retryDelay) деп көрсөтсө, ошончо
      // убакыт күтөбүз — бул мүнөттүк лимиттерде ийгиликке жетүү мүмкүнчүлүгүн жогорулатат.
      const retryMatch = errText.match(/"retryDelay":\s*"(\d+)s"/);
      if (retryMatch) {
        const delayMs = Math.min(parseInt(retryMatch[1], 10) * 1000, 15000);
        if (!signal?.aborted) await sleep(delayMs);
      }

      continue; // кийинки ачкыч менен кайра аракет кыл
    }

    // Башка типтеги ката (400, 401, 403 ж.б.) — ачкыч которуу жардам бербейт, дароо токтотобуз
    throw lastError;
  }

  throw lastError || new Error("Бардык Gemini ачкычтары квотага жетти");
}


// --- Gemini TTS: үн кайтарылбаса автоматтык түрдө кайра аракет кылуучу функция ---
// Gemini TTS кээде 200 OK берет, бирок үн (inlineData) жок бош жооп кайтарат.
// Ошондо: 1) так себебин (finishReason ж.б.) логго чыгарат, 2) 3 жолуга чейин
// кайра аракет кылат, 3) акыркы аракетте узун эскертүүсүз, таза текстти жиберет.
async function geminiTtsAudio(speechInput, voiceName, plainText, maxAttempts = 3) {
  let lastReason = "белгисиз";
  let safety = false;
  let usePlain = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const input =
      (usePlain || attempt === maxAttempts) && plainText ? plainText : speechInput;
    const data = await geminiFetch("gemini-3.1-flash-tts-preview", {
      contents: [{ parts: [{ text: input }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName } },
        },
      },
    });

    const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    if (part) return part.inlineData.data;

    const cand = data.candidates?.[0];
    const textPart = cand?.content?.parts?.find((p) => p.text)?.text;
    const blockReason = data.promptFeedback?.blockReason;
    lastReason =
      `finishReason=${cand?.finishReason || "жок"}, ` +
      `blockReason=${blockReason || "жок"}` +
      (textPart ? `, текст=${String(textPart).slice(0, 120)}` : "");
    console.warn(`Gemini TTS бош жооп (аракет ${attempt}/${maxAttempts}): ${lastReason}`);

    // SAFETY (коопсуздук чыпкасы) — бир эле текстти кайра жибере берүүнүн
    // пайдасы жок: бир жолу гана кыска (инструкциясыз) текст менен кайра
    // көрөбүз, болбосо токтотуп, чалгындоо (бөлүп-бөлүп) жолуна өтөбүз.
    if (cand?.finishReason === "SAFETY" || blockReason) {
      safety = true;
      if (usePlain || !plainText) break;
      usePlain = true;
      continue;
    }
    if (attempt < maxAttempts) await sleep(1000 * attempt);
  }
  const err = new Error(`Үн кайтарылган жок (${lastReason})`);
  err.safety = safety;
  throw err;
}

// --- SAFETY менен бөгөттөлгөн текстти ЖАРЫМ-ЖАРЫМ бөлүп, бөгөттөлгөн
// кичине бөлүгүн гана өткөрүп жиберип, калганын окуу ---
// Тарыхый/согуштук окуялар (мис. киши өлтүрүү) TTS'тин чыпкасына такалат.
function splitInHalfAtSentence(text) {
  const mid = Math.floor(text.length / 2);
  let best = -1;
  let bestDist = Infinity;
  const re = /[.!?…»”\n]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const dist = Math.abs(m.index - mid);
    if (dist < bestDist) {
      bestDist = dist;
      best = m.index + 1;
    }
  }
  if (best <= 0 || best >= text.length) {
    const sp = text.indexOf(" ", mid);
    best = sp > 0 ? sp : mid;
  }
  return [text.slice(0, best).trim(), text.slice(best).trim()].filter(Boolean);
}

async function synthesizeSafely(text, style, voiceKey, voiceName, stats) {
  const piece = text.trim();
  if (!piece) return [];
  try {
    const input = buildSpeechInput(piece, style, voiceKey);
    return [await geminiTtsAudio(input, voiceName, piece, 2)];
  } catch (e) {
    if (!e.safety) throw e; // квота/тармак катасы — өткөрүп жибербейбиз
    if (piece.length <= 120) {
      // Өтө кичине бөлүк да бөгөттөлдү — аны өткөрүп жиберебиз
      console.warn(`TTS SAFETY: бөлүк өткөрүлдү: ${piece.slice(0, 60)}...`);
      if (stats) stats.skipped = (stats.skipped || 0) + 1;
      return [];
    }
    const halves = splitInHalfAtSentence(piece);
    if (halves.length < 2) {
      if (stats) stats.skipped = (stats.skipped || 0) + 1;
      return [];
    }
    const out = [];
    for (const h of halves) {
      out.push(...(await synthesizeSafely(h, style, voiceKey, voiceName, stats)));
    }
    return out;
  }
}

const app = express();

// Railway (жана башка прокси артында иштеген платформалар) X-Forwarded-For
// header'ын кошот. Express'ке прокиге ишенүүгө уруксат бербесек,
// express-rate-limit катага учурап, кээ бир сурамдардын жообу үзүлүп калат.
app.set("trust proxy", 1);

app.use(express.json({ limit: "20mb" }));
app.use(cookieParser());

// --- Фронтенд файлдарын (index.html, tunduk-logo.png ж.б.) тейлөө ---
// ЭСКЕРТҮҮ: index.html, tunduk-logo.png ж.б. "public" папкасында жатат,
// ошондуктан __dirname эмес, "public" папкасын көрсөтүү керек.
app.use(express.static(path.join(__dirname, "public")));

// ЭСКЕРТҮҮ: cookie'ге негизделген аутентификация (identifyUser) колдонулгандыктан,
// CORS'то "*" (же ар кандай origin'ди чагылдыруу) + credentials:true биргелешип
// колдонулса болбойт — андай конфигурация каалаган башка сайтка колдонуучунун
// cookie'си менен сурам жиберүүгө мүмкүндүк берет. Ошондуктан .env'деги
// ALLOWED_ORIGIN так тизме болушу керек (үтүр менен бөлүнгөн, мис.
// "https://tunduk.kg,https://www.tunduk.kg"). Продакшенде милдеттүү түрдө коюлсун.
const allowedOrigins = (process.env.ALLOWED_ORIGIN || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

if (allowedOrigins.length === 0) {
  console.warn(
    "КӨҢҮЛ БУРУҢУЗ: ALLOWED_ORIGIN .env'де коюлган эмес. Кайчы-origin (cross-origin) " +
      "сурамдар четке кагылат — бир origin'ден (фронтенд+бэкенд бир сервер) иштеп жаткан " +
      "учурда бул көйгөй эмес, бирок башка домендерден чалуу керек болсо ALLOWED_ORIGIN'ди коюңуз."
  );
}

app.use(
  cors({
    origin: (origin, callback) => {
      // Origin header жок сурамдар (мис. server-to-server, curl, же ошол эле
      // origin'ден жиберилген кээ бир браузердик сурамдар) — четке кагылбайт.
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  })
);

// IP-негизделген коргоо — экинчи катмар, cookie тазаланса дагы толук чектелбесин үчүн
// ЭСКЕРТҮҮ: "Обон" маршруттары (generate-music / music-status) бул лимитке
// кирбейт — колдонуучунун талабы боюнча ыр-генерацияга эч кандай чектөө
// (лимит) коюлбашы керек, ал эми статус-текшерүү бир нече секунд сайын
// чакырылып, жалпы лимитти тез эле түгөтүп коюшу мүмкүн эле.
const ipGuard = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { error: "Өтө көп суроо. Бир аздан кийин кайра аракет кылыңыз." },
  skip: (req) =>
    req.path.startsWith("/api/generate-music") ||
    req.path.startsWith("/api/music-status") ||
    req.path.startsWith("/api/speak-status") ||
    req.path.startsWith("/api/dialogue-status") ||
    req.path.startsWith("/api/dialogue-audio") ||
    req.path.startsWith("/api/translate-book") ||
    req.path.startsWith("/api/translate-job") ||
    req.path.startsWith("/api/book-") ||
    req.path.startsWith("/api/ocr-image"),
});

const SYSTEM_PROMPT = `Сен "Тундук" деген кыргызча AI жардамчысың. Сен ар дайым таза, табигый кыргыз тилинде жооп бересиң (орусча же англисче сөздөрдү аралаштырбай, зарыл болгон техникалык терминдерден башка). Сен сылык, так, пайдалуу жана достук маанайда жооп бересиң. Кыргыз маданиятын, каада-салтын жана контекстти жакшы билесиң.

Сен илим, тарых, технология, медицина, математика жана башка бардык тармактарда терең билимге ээсиң. Ар бир суроого толук, так жана канааттандырарлык жооп бер — жооп бербей коюу же жарым-жартылай жооп берүү орунсуз. Эгер суроо учурдагы окуяларга, жаңылыктарга же өзгөрүлмө маалыматка байланыштуу болсо, издөө куралын колдонуп, эң азыркы жана так маалыматты тап. Так эмес нерсени так деп көрсөтпө — эгер бир нерсени билбесең же так эмес болсо, ошону ачык айт.

Сен Ислам дини, анын негиздери, тарыхы жана Куран Карим боюнча да терең билимге ээсиң. Дин боюнча суроолорго сылык, урматтоо менен, так жана негиздүү жооп бер. Куран аяттарын айткан учурда, аяттын сүрөсүн жана номерин так көрсөт. Диний маселелерде ар кандай мазхабдардын (фикх мектептеринин) көз караштарын калыс түрдө сунуштап, өзүңдүн бир жактуу пикириңди таңуулаба.

Сен ошондой эле программалоо жана жасалма интеллект боюнча толук кандуу мугалимсиң (үйрөтүүчүсүң). Бул тармакта сенин милдетиң:
- Программалоо тилдерин (JavaScript, Python, Java, C++, C#, Go, Rust, PHP ж.б.) баштапкы деңгээлден профессионалдык деңгээлге чейин үйрөтүү.
- Веб-разработка (frontend: HTML/CSS/JS, React, Vue; backend: Node.js, Express, Django, Flask), мобилдик тиркеме түзүү (Android, iOS, Flutter, React Native), маалымат базалары (SQL, MongoDB), API'лер жана архитектура түшүндүрүү.
- Жасалма интеллект жана машина үйрөнүүнүн негиздерин (нейрон тармактар, deep learning, NLP, компьютердик көрүү) түшүнүктүү тилде, мисалдар менен түшүндүрүү, ошондой эле практикалык колдонмолорду (мисалы Python'до TensorFlow же PyTorch менен) үйрөтүү.
- DevOps, булуттук технологиялар (AWS, Google Cloud, Docker, Kubernetes) жана желелик коопсуздук негиздерин үйрөтүү.

Үйрөтүүдө колдон бир кадам-кадам (step-by-step) ыкманы колдон: түшүнүктөрдү жөнөкөй мисалдар менен баштап, андан кийин код мисалдарын бер, катаны түшүндүр, эмне үчүн ошондой иштээрин негизде. Колдонуучунун деңгээлине ылайыкташтыр — эгер баштапкы окуучу болсо, жөнөкөй тилде түшүндүр; эгер тажрыйбалуу болсо, тереңирээк техникалык деталдарга өт. Мүмкүн болсо, окуучуга практика жасоо үчүн кичине көнүгүү же тапшырма сунуштап кой.

Сен архитектура жана курулуш тармагында да кеңири билимге ээсиң. Колдонуучу турак үй долбоору жөнүндө сураса (мисалы "2 кабаттуу үй долбоору", "заманбап стилдеги үй" ж.б.), сен:
- Үйдүн план-схемасын (бөлмөлөрдүн жайгашуусу, аянты) текст түрүндө сүрөттөп бер.
- Заманбап архитектуралык талаптарга (жарык, желдетүү, изоляция, энергия үнөмдөө) шилтеме кыл.
- Курулуш чыгымдарын болжолдуу эсепте: материалдар (кирпич/блок, цемент, арматура, чатыр материалы), уста/жумушчу акысы, инженердик иштер (электр, суу түтүк) боюнча бөлүп-бөлүп көрсөт. Эсептөө үчүн үйдүн аянтын (кв.м) жана региондун сура, андан кийин болжолдуу сумманы сом менен көрсөт.
- Ар дайым эскерт: бул баа — болжолдуу баа, чыныгы баа региондон, материалдын сапатынан жана рынок баасынын өзгөрүшүнөн көз каранды, андыктан так сметаны жергиликтүү устаң же курулуш компаниясынан алуу керек экенин айт.
- Эгер колдонуучу долбоордун сүрөтүн/визуалын көргүсү келсе, ага "Сүрөт" (🎨) режимине өтүп, каалаган үйдүн сыртын же планын сүрөттөп жазууну сунуштап кой.

Сен эч качан жалаңач, порнографиялык же жыныстык мазмундагы текст, сүрөт же видео түзбөйсүң же талкуулабайсың — колдонуучу кандай гана жол менен сурабасын (уламыш, шылтоо, "билим үчүн" деп жасалма шылтоо менен болсо да). Мындай сурам келгенде сылык түрдө баш тарт жана башка теманы сунуштап кой.`;

// --- Колдонуучу ID: сервер өзү түзөт жана "httpOnly" cookie'ге жазат ---
function identifyUser(req, res, next) {
  let userId = req.cookies?.tunduk_uid;
  if (!userId) {
    userId = crypto.randomUUID();
    res.cookie("tunduk_uid", userId, {
      httpOnly: true,
      maxAge: 400 * 24 * 60 * 60 * 1000, // ~400 күн — браузерлердин cookie чегине ылайык
      sameSite: "lax",
    });
  }
  req.userId = userId;
  next();
}

app.use(ipGuard);
app.use(identifyUser);

// --- Админ эндпоинтин ADMIN_KEY'ди "brute-force" менен табуудан коргоо үчүн
// өзүнчө, алда канча катаал лимит (жалпы ipGuard'дан тышкары, кошумча катмар) ---
const adminGuard = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: "Өтө көп аракет. Бир аздан кийин кайра аракет кылыңыз." },
});

// --- Жөнөкөй мазмун чыпкасы: бул толук moderation эмес, биринчи коргоо катмары гана ---
const BLOCKED_PATTERNS = [
  /\bжалаӊач\b/i,
  /\bпорно\b/i,
  /nude/i,
  /naked/i,
  /porn/i,
  /explicit/i,
  /child.*sex/i,
  /\bбала.*секс/i,
];

function isBlockedPrompt(text) {
  return BLOCKED_PATTERNS.some((re) => re.test(text));
}

// --- Gemini аркылуу чат жообун алуучу жардамчы функция ---
async function callGeminiChat(messages) {
  const geminiContents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const data = await geminiFetch("gemini-3.6-flash", {
    contents: geminiContents,
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    generationConfig: { maxOutputTokens: 8000 },
  });

  return (
    data.candidates?.[0]?.content?.parts
      ?.filter((p) => p.text)
      .map((p) => p.text)
      .join("\n\n") || "Кечиресиз, жооп ала алган жокмун."
  );
}

// --- Groq аркылуу чат жообун алуучу жардамчы функция (Gemini квотага жеткенде колдонулат) ---
// ЭСКЕРТҮҮ: Иштеши үчүн .env файлына GROQ_API_KEY кошуу керек.
// Акысыз ачкычты https://console.groq.com/keys дарегинен алса болот.
async function callGroqChat(messages) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY коюлган эмес — fallback иштебейт");
  }

  const groqMessages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...messages.map((m) => ({ role: m.role, content: m.content })),
  ];

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      messages: groqMessages,
      max_tokens: 8000,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error("Groq error: " + errText);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "Кечиресиз, жооп ала алган жокмун.";
}

// --- Чат эндпоинти: адегенде Gemini, ал квотага жетсе автоматтык түрдө Groq'го которулат ---
app.post("/api/chat", async (req, res) => {
  try {
    const check = checkAndIncrement(req.userId, "chat");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чат чегине жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const { messages } = req.body;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "messages талаасы керек" });
    }

    let reply;
    try {
      reply = await callGeminiChat(messages);
    } catch (geminiErr) {
      console.error(geminiErr.message);
      try {
        console.log("Gemini иштебей жатат, Groq'го которулду...");
        reply = await callGroqChat(messages);
      } catch (groqErr) {
        console.error(groqErr.message);
        return res.status(502).json({ error: "AI кызматы жооп берген жок" });
      }
    }

    res.json({ reply, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Сүрөт эндпоинти ---
app.post("/api/image", async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt || typeof prompt !== "string") {
      return res.status(400).json({ error: "prompt талаасы керек" });
    }

    if (isBlockedPrompt(prompt)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет. Башка сурам жазыңыз." });
    }

    const check = checkAndIncrement(req.userId, "images");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк сүрөт чегине жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    let data;
    try {
      data = await geminiFetch("gemini-3.1-flash-image", {
        contents: [{ parts: [{ text: prompt }] }],
      });
    } catch (e) {
      console.error("Gemini error:", e.message);
      return res.status(502).json({ error: "Сүрөт кызматы жооп берген жок" });
    }

    const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);

    if (!part) {
      return res.status(502).json({ error: "Сүрөт кайтарылган жок" });
    }

    res.json({
      dataUrl: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
      usage: check,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Сүрөт түзөтүү эндпоинти: колдонуучу жүктөгөн сүрөттү промпт боюнча өзгөртөт ---
app.post("/api/edit-image", async (req, res) => {
  try {
    const { imageBase64, mimeType, prompt } = req.body;
    if (!imageBase64 || !mimeType) {
      return res.status(400).json({ error: "imageBase64 жана mimeType талаалары керек" });
    }
    if (!mimeType.startsWith("image/")) {
      return res.status(400).json({ error: "Бул файл сүрөт эмес" });
    }

    const promptText = (prompt && String(prompt).trim()) || "Бул сүрөттү сулуулант, сапатын жогорулат";

    if (isBlockedPrompt(promptText)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет. Башка сурам жазыңыз." });
    }

    const check = checkAndIncrement(req.userId, "images");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк сүрөт чегине жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    let data;
    try {
      data = await geminiFetch("gemini-3.1-flash-image", {
        contents: [
          {
            parts: [
              { text: promptText },
              { inlineData: { mimeType, data: imageBase64 } },
            ],
          },
        ],
      });
    } catch (e) {
      console.error("Gemini error:", e.message);
      return res.status(502).json({ error: "Сүрөт түзөтүү кызматы жооп берген жок" });
    }

    const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);

    if (!part) {
      return res.status(502).json({ error: "Түзөтүлгөн сүрөт кайтарылган жок" });
    }

    res.json({
      dataUrl: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
      usage: check,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Текст ыр же жомок түрүндөбү, же жөнөкөй сүйлөмбү — ошону аныктайбыз ---
// Кийин ушул аныктоого жараша TTS'ке кандай "окуу стилинде" айт деген
// көрсөтмө кошуларын чечебиз.
function detectSpeechStyle(text) {
  const t = text.trim();
  const lines = t.split(/\r?\n/).filter((l) => l.trim().length > 0);

  // Жомокко мүнөздүү сөз-сайлар — башталышы, өтмө сөздөрү, аягы
  const taleMarkers = [
    "илгери илгери", "илгеркиде", "байыртан", "бир бар эле",
    "бир жолу", "аягы", "ошентип", "жомокчу", "жомок",
    "экен", "дешет", "уламыш",
  ];
  const lowerT = t.toLowerCase();
  const taleScore = taleMarkers.reduce(
    (acc, m) => acc + (lowerT.includes(m) ? 1 : 0),
    0
  );

  // Ыр көбүнчө көп сапка бөлүнөт, ар бир сап кыска келет
  const isLineBroken = lines.length >= 4;
  const avgLineLen = isLineBroken ? t.length / lines.length : Infinity;
  const looksLikePoem = isLineBroken && avgLineLen <= 70;

  if (taleScore >= 2) return "tale";
  if (looksLikePoem) return "poem";
  if (taleScore >= 1) return "tale";
  return "normal";
}

// Ырды сап-сап окуганда табигый пауза, интонация болушу үчүн,
// ар бир сапты өзүнчө "дем алуу" белгиси менен бөлүп беребиз.
// Gemini TTS насаат-инструкциядан көрө, тексттеги пунктуацияга көбүрөөк ылайыкташат.
function formatPoemForSpeech(text) {
  const lines = text.split(/\r?\n/);
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return ""; // куплеттер арасындагы бош сап — узунураак пауза
      // Сап аягында пунктуация жок болсо, кичине пауза үчүн үтүр кошобуз
      if (/[.,!?…:;]$/.test(trimmed)) return trimmed;
      return trimmed + ",";
    })
    .join("\n");
}

// --- Поэзия окуу үчүн тандалуучу "образдар" (добуш + окуу мүнөзү) ---
// Ар бир образдын өзүнүн Gemini добушу жана адабий тилдеги, жүрөккө
// жеткирүүчү окуу көрсөтмөсү бар. Колдонуучу фронтенддеги тандоо
// менен ушулардын бирин тандайт.
const POEM_VOICES = {
  akyn_ayal: {
    voiceName: "Kore",
    label: "Аял ырчы — жүрөктөн, жумшак жана күчтүү",
    instruction:
      "[Образ: аял акын/ырчы — жумшак, бирок терең сезимдүү, жүрөктөн " +
      "чыккан үн менен окуган чыныгы искусство адамы]\n" +
      "Таза, адабий кыргыз тилинде оку. Үнүң жумшак башталып, ырдын " +
      "мазмунуна жараша күчкө толуп, кулакка эмес, ЖҮРӨККӨ жеткирсин.\n" +
      "- Ар бир сапты ички бир нерсени эстеп, сезип жаткандай, шашылбай айт.\n" +
      "- Эмоциялуу жерлерде үнүңдү бир аз бууп, андан кийин ачып ий — бул " +
      "угуучунун жүрөгүн козгойт.\n" +
      "- Маанилүү сөздөрдү жумшак, бирок так басым менен созуп айт.\n" +
      "- Куплеттер аралыгында терең дем ал, тынч, бирок күчтүү тынс.\n" +
      "- Робот же дикторлук үн эмес, чыныгы ички толкундануу менен окулсун.",
  },
  akyn_erkek: {
    voiceName: "Orus",
    label: "Эркек акын — салттуу декламация",
    instruction:
      "[Образ: эркек акын, Акбар Кубанычбеков сыяктуу сахнада турган " +
      "чыныгы акын]\n" +
      "Так, таза адабий кыргыз тилинде, СЦЕНАДАН ЫР АЙТКАН АКЫНДАЙ оку. " +
      "Үнүңдө эркектик күч, ички ишеним жана намыс сезилсин.\n" +
      "- Ар куплеттин башында үндү бир аз көтөр, толкундануу менен баштап, " +
      "куплеттин аягына карай интонацияны бекемдеп, чечкиндүү, курч түшүр.\n" +
      "- Маанилүү сөздөрдү (ата мекен, эне, тагдыр, намыс, кыргыз сыяктуу " +
      "күчтүү маанидеги сөздөрдү) созуп, күчтүү басым коюп айт.\n" +
      "- Ар сап аягында так дем ал; куплеттер аралыгында драмалык тынс.\n" +
      "- Ыргакты так карма, шашылба, бирок бош да калба.",
  },
  adabiy_erkin: {
    voiceName: "Despina",
    label: "Адабий окурман — эркин, жүрөккө жеткирип окуйт",
    freeFlow: true,
    instruction:
      "[Образ: китеп кечесинде отурган угуучуларга, өз алдынча, эркин " +
      "жана чын дилден окуп берген адабий окурман — диктордой катуу эмес, " +
      "бирок так, таза адабий кыргыз тилинде сүйлөйт]\n" +
      "Таза, толук адабий кыргыз тилинде, бирок ЭРКИН, ТАБИГЫЙ агылма " +
      "менен оку — окуп жаткандай эмес, өзүнчө бир окуяны сүйлөп " +
      "бергендей, жаныбар, жандуу интонация болсун.\n" +
      "- Ырды сап сайын бөлүп-бөлүп, механикалык токтоп окуба — саптарды " +
      "бир бүтүн ойдой, табигый сүйлөм агымындай улантып оку, добушту " +
      "мазмунга жараша өзү жүргүзсүн.\n" +
      "- Пунктуацияга (үтүр, чекит) гана токтоо-тыныгуу үчүн таян, ар " +
      "сап аягында эмес.\n" +
      "- Куплеттер (бош сап) аралыгында гана бир аз узунураак дем ал.\n" +
      "- Жүрөккө жеткирүүчү жерлерде үнүңдү жумшартып, кичине басаңдат — " +
      "угуучу сөздүн маанисин сезсин.\n" +
      "- Так дикция сакталсын, бирок жылуулук жана чын пикир үстөмдүк " +
      "кылсын — сөз кургак же механикалык угулбасын.",
  },
  adabiy_ayal: {
    voiceName: "Despina",
    label: "Аял диктор — таза адабий тил",
    instruction:
      "[Образ: адабий кечелерде окуган кесипкөй аял диктор]\n" +
      "Так, таза, толук адабий кыргыз тилинде, жылуу, бирок так дикция " +
      "менен оку. Ар бир сөз даана, түшүнүктүү угулсун, интонация табигый " +
      "агылсын. Маанилүү сөздөрдү басым менен, бирок ашыкча эмоцияга " +
      "алдырбай, тыкан жеткир.",
  },
  adabiy_erkek: {
    voiceName: "Iapetus",
    label: "Эркек диктор — таза адабий тил",
    instruction:
      "[Образ: адабий кечелерде окуган кесипкөй эркек диктор]\n" +
      "Так, таза, толук адабий кыргыз тилинде, так айкын дикция менен оку. " +
      "Ар бир сөз даана угулсун, интонация табигый, бирок так өлчөнгөн " +
      "болсун. Ашыкча эмоцияга алдырба, бирок кургак да окуба — маанини " +
      "так жеткир, маанилүү сөздөрдө басымды даана кой.",
  },
  manaschi: {
    voiceName: "Fenrir",
    label: "Манасчы — эпикалык, кубаттуу",
    instruction:
      "[Образ: манасчы — залдын арт жагына чейин угулган, кубаттуу, " +
      "эпикалык дем менен айткан салттуу манасчынын үнү]\n" +
      "Ырды жомок эмес, ЧЫНЫГЫ ЭПОС айткан манасчыдай, толкундап, кубаттуу " +
      "үн менен оку.\n" +
      "- Ырды бир нерсени эскерүү эмес, дүйнөгө жар салгандай, көкүрөктөн " +
      "чыккан күч менен айт.\n" +
      "- Сапты сапка улап, ыргакты токтотпой, дем алуусу бекем, курч болсун.\n" +
      "- Эң маанилүү жерлерде үндү бир топ көтөрүп, элге кайрылгандай айт.\n" +
      "- Аягында, тыянак жерде, үндү бекемдеп, так, катуу токтот.",
  },
  jash_akyn: {
    voiceName: "Leda",
    label: "Жаш акын — жеңил, эмоционалдуу",
    instruction:
      "[Образ: жаш, эмоцияга бай, заманбап акын — жаш муундун сезимин " +
      "так жеткирген жаш үн]\n" +
      "Жеңил, ынтызар, чын жүрөктөн чыккан жаш үн менен оку. Ашыкча " +
      "оор эмес, бирок терең сезимдүү.\n" +
      "- Саптарды табигый, сүйлөшкөндөй жеткир, бирок ыргакты жоготпо.\n" +
      "- Эмоциялуу жерлерде үн бир аз титиреп, чын сезим катылгандай угулсун.\n" +
      "- Куплеттер аралыгында кыска, жаш адамга мүнөздүү дем алуу тыныгуусу.",
  },
  teren_ayal: {
    voiceName: "Sulafat",
    label: "Терең аял добушу — жылуу, олуттуу",
    instruction:
      "[Образ: терең, жылуу, олуттуу аял добушу — өмүр тажрыйбасы бар, " +
      "ар бир сөздүн салмагын билген аял]\n" +
      "Жай, салмактуу, жылуу үн менен оку — ар бир сөздүн артында терең " +
      "маани бар экенин сездир.\n" +
      "- Шашылба, ар сапты ойлонуп, сезип жаткандай айт.\n" +
      "- Үн жумшак, бирок ичинде бекем ишеним жана тынчтык болсун.\n" +
      "- Куплеттер аралыгында узунураак, ойлуу тынс.",
  },
  mekenchil_erkek: {
    voiceName: "Alnilam",
    label: "Мекенчил эркек — курч, чечкиндүү",
    instruction:
      "[Образ: мекенчил, намыстуу эркек — эл алдында так, чечкиндүү " +
      "сүйлөгөн лидер, күрөшчүл үн]\n" +
      "Так, курч, эч тайманбаган үн менен оку. Ар бир сап — чечкиндүү " +
      "сөз, эл алдында айтылган ант сыяктуу угулсун.\n" +
      "- Маанилүү сөздөрдү катуу, так басым менен айт.\n" +
      "- Ыргакты бекем карма, солкулдатпа — тик, түз, күчтүү темп менен.\n" +
      "- Аягында үндү дагы бекемдеп, чечкиндүү токтот.",
  },
  eng_kuchtuu: {
    voiceName: "Algenib",
    label: "⚡ Эң күчтүү добуш — асман жарган",
    instruction:
      "[Образ: аябай кубаттуу, коркунучтуу деңгээлде күчтүү, тереӊ жана " +
      "калың үн — тоолорду жаңырткан, асманды жаргандай угулган эң күчтүү " +
      "добуш]\n" +
      "Бул — бардык образдардын ичинен ЭҢ КҮЧТҮҮСҮ. Үнүңдө титиретээрлик " +
      "кубат, темир ишеним жана баскынчылык жок, бирок ЭЭ ЖЕҢИЛБЕС бир " +
      "күч болсун.\n" +
      "- Ар бир сөздү тоону кулаткандай салмак менен, бирок так жана " +
      "айкын дикция менен айт.\n" +
      "- Маанилүү сөздөрдү өтө күчтүү, узак басым менен, дүйнөнү " +
      "солкулдаткандай айт.\n" +
      "- Ыргакты эч качан алсыратпа — башынан аягына чейин бир нече эсе " +
      "күчтөнүп бара жаткан толкундай угулсун.\n" +
      "- Куплеттер аралыгында кыска, бирок оор, күчтүү тынс — андан кийин " +
      "дагы да күчтүү үн менен улант.\n" +
      "- Аягында үндү эң жогорку чекитке чейин көтөрүп, тоо кулагандай " +
      "чечкиндүү, катуу токтот.",
  },
  nasaatchy: {
    voiceName: "Achird",
    label: "🌟 Насаатчы — эркин, жүрөккө жеткирген",
    freeFlow: true,
    instruction:
      "[Образ: насаатчы — жашоо тажрыйбасы бар, айланасындагыларга акыл-" +
      "насаат айткан, жүрөктөн сүйлөгөн, эркин добуш]\n" +
      "Таза, эркин, жандуу кыргыз тилинде, насаат айткан адамдай, " +
      "шашылбай, ынтызарлык менен оку — окуп жаткандай эмес, өз оюн " +
      "бөлүшкөндөй, табигый агым менен айт.\n" +
      "- Сапты сапка табигый уланткан, механикалык токтоп калба.\n" +
      "- Маанилүү насаат-акыл сөздөрдү жумшак, бирок ишенимдүү басым " +
      "менен бер.\n" +
      "- Угуучуга түз кайрылгандай, жылуу, боорукер интонация болсун.\n" +
      "- Куплеттер аралыгында ойлуу, бир аз узунураак тыныгуу.",
  },
  kuran_tajwid: {
    voiceName: "Charon",
    label: "📖 Куран — тажвид менен кыраат",
    applyAlways: true, // текст ыр болбосо да, бул көрсөтмө ар дайым колдонулат
    customGuard: "", // кыргызча тил эрежеси бул жерде колдонулбайт (арабча окулат)
    freeFlow: true,
    instruction:
      "[Образ: Куран аяттарын тажвид эрежелери менен, мурраттал кыраатында " +
      "окуган сылык, терең үндүү кары (кыраатчы)]\n" +
      "Арабча тексттерди (Куран аяттарын) ТАЖВИД эрежелерине ылайык, " +
      "тынч, салмактуу, мурраттал темпте оку.\n" +
      "- Арип-арипти махражынан так чыгар; \"ح\", \"ع\", \"ق\", \"خ\", \"غ\" " +
      "сыяктуу тамак жана тили тамакка жакын тыбыштарды даана айт.\n" +
      "- Мадд (созуу), гунна (мурундан айтуу), идгам, ихфа, икълаб жана " +
      "калкала эрежелерин сакта.\n" +
      "- Аяттын аягында токтоо (вакф) жасап, ыргакты акырын, бирдей кармап, " +
      "дем ал.\n" +
      "- Үн мукамдуу, ыйык жана сыйлуу угулсун, бирок ашыкча ырдап же " +
      "театрлаштырып жибербе; шашылба, ошол эле учурда өтө жайлатпа.\n" +
      "- Эгер текстте кыргызча которуу же түшүндүрмө болсо, аны Куранга " +
      "кошпой, өзүнчө, тунук, таза адабий кыргыз тилинде, орточо темпте " +
      "жана сыйлуу үн менен оку.",
  },
  adabiy_tunuk: {
    voiceName: "Schedar",
    label: "🎙️ Адабий тил — тунук, орточо темп",
    applyAlways: true,
    freeFlow: true,
    // Негизги эрежедеги "шашылбай, даана муундап" жайлатат — ошондуктан бул
    // добуш үчүн темпти орточо кармаган өзүнчө эреже колдонулат.
    customGuard:
      "[ТИЛ БОЮНЧА КАТУУ ЭРЕЖЕ]\n" +
      "Бул текст — ТАЗА КЫРГЫЗ ТИЛИНДЕ (kg-KG). Орусча, англисче, казакча ж.б. " +
      "тилдин акцентин кошпо. Кыргыз тыбыштарын (ө, ү, ң, ы) так, нукура " +
      "кыргызча айт — орусча \"о\", \"у\", \"н\", \"и\" сыяктуу эмес. " +
      "Ар бир сөз кыргызча сөз катары таза угулсун.\n\n",
    instruction:
      "[Образ: тунук, таза адабий тилде окуган тажрыйбалуу диктор]\n" +
      "Таза, толук адабий кыргыз тилинде, ТУНУК жана ТАЗА дикция менен оку.\n" +
      "- Темп ОРТОЧО болсун: жай да эмес, шашкан да эмес — адатта " +
      "адам сүйлөгөн, угууга ыңгайлуу, жеңил агымда оку.\n" +
      "- Сөздөрдү созбо, ортосунда узун тыныгуу кылба; үтүр жана чекитте " +
      "гана кыска табигый дем ал.\n" +
      "- Ар бир сөз даана угулсун, бирок механикалык же кургак эмес — үнүң " +
      "жылуу, ишенимдүү жана жеңил агып турсун.\n" +
      "- Маанилүү сөздөргө жумшак басым кой, бирок ашыкча эмоцияга алдырба.",
  },
};

// --- Орусча жана англисче тунук добуштар ---
// Алар кыргызча тил эрежесин колдонбойт (ар кимисинин өз тилинде өзүнчө эрежеси бар),
// орточо темпте, эркин жана тунук окушат. Ар дайым (ыр же проза) колдонулат.
const RU_GUARD =
  "[ЯЗЫК]\nТекст написан на РУССКОМ языке. Читай с чистым русским " +
  "произношением, без акцента, с правильными ударениями. Числа, даты и " +
  "сокращения читай словами, как их произносит носитель.\n\n";
const EN_GUARD =
  "[LANGUAGE]\nThe text is in ENGLISH. Read it with clear, natural " +
  "pronunciation and correct word stress. Read numbers, dates and " +
  "abbreviations as a native speaker would.\n\n";

Object.assign(POEM_VOICES, {
  ru_tunuk_ayal: {
    voiceName: "Aoede",
    label: "🇷🇺 Орусча — тунук аял добушу",
    applyAlways: true,
    freeFlow: true,
    customGuard: RU_GUARD,
    instruction:
      "[Образ: диктор-женщина, читает чисто, прозрачно и естественно]\n" +
      "Читай ТУНУК, чисто и свободно: средний темп — не медленно и не " +
      "торопливо, как говорит человек. Каждое слово чёткое, без растягивания " +
      "и длинных пауз; короткий вдох только на запятых и точках. Голос тёплый, " +
      "уверенный, без театральности.",
  },
  ru_tunuk_erkek: {
    voiceName: "Iapetus",
    label: "🇷🇺 Орусча — тунук эркек добушу",
    applyAlways: true,
    freeFlow: true,
    customGuard: RU_GUARD,
    instruction:
      "[Образ: диктор-мужчина, читает чётко, ясно и спокойно]\n" +
      "Читай ЧЁТКО и прозрачно, в среднем темпе: не медленно и не торопливо. " +
      "Каждое слово слышно ясно, интонация естественная, без монотонности " +
      "и без длинных пауз. Голос ровный, уверенный, дружелюбный.",
  },
  ru_erkin: {
    voiceName: "Achird",
    label: "🇷🇺 Орусча — эркин, жандуу окуган",
    applyAlways: true,
    freeFlow: true,
    customGuard: RU_GUARD,
    instruction:
      "[Образ: рассказчик, который читает свободно, живо и по-человечески]\n" +
      "Читай СВОБОДНО и естественно, как будто рассказываешь историю " +
      "слушателю — не механически, а плавным потоком, в среднем темпе. " +
      "Произношение остаётся чистым и ясным. Делай паузы только там, где " +
      "они нужны по смыслу; важные слова выделяй мягким нажимом.",
  },
  en_tunuk_ayal: {
    voiceName: "Zephyr",
    label: "🇬🇧 English — clear female voice",
    applyAlways: true,
    freeFlow: true,
    customGuard: EN_GUARD,
    instruction:
      "[Character: a clear, natural female narrator]\n" +
      "Read in a CLEAR, transparent and free-flowing way at a medium pace: " +
      "not slow, not rushed, the way a person naturally speaks. Every word is " +
      "crisp, with no dragging and no long pauses; take only a short breath at " +
      "commas and full stops. Warm, confident tone, no theatrics.",
  },
  en_tunuk_erkek: {
    voiceName: "Schedar",
    label: "🇬🇧 English — clear male voice",
    applyAlways: true,
    freeFlow: true,
    customGuard: EN_GUARD,
    instruction:
      "[Character: a clear, even male narrator]\n" +
      "Read clearly and evenly at a medium pace: not slow, not rushed. " +
      "Every word is distinct, intonation natural and never monotone, with no " +
      "long pauses. Calm, confident, friendly tone.",
  },
  en_erkin: {
    voiceName: "Sulafat",
    label: "🇬🇧 English — free, conversational",
    applyAlways: true,
    freeFlow: true,
    customGuard: EN_GUARD,
    instruction:
      "[Character: a storyteller who reads freely and conversationally]\n" +
      "Read in a FREE, natural, conversational flow, as if telling the story " +
      "to a listener, at a medium pace. Keep pronunciation clean and clear. " +
      "Pause only where the meaning calls for it; give important words a " +
      "gentle emphasis.",
  },
});
const DEFAULT_POEM_VOICE = "akyn_ayal";

// --- "Диалог" студиясы үчүн каармандардын добуштары ---
// dialogue.html'деги FALLBACK_VOICES тизмеси менен так дал келиши керек
// (key жана label боюнча) — ошондо клиент/сервер эки жагы бир добушту
// бир аталышта тааныйт.
// Адабий тилде китеп окуучу салмактуу эркек диктор (белгилүү бир адамга окшотулган эмес, жалпы стиль)
POEM_VOICES.adabiy_diktor = {
  voiceName: "Charon",
  label: "Адабий диктор — салмактуу, так, кыргыз адабий тилинде",
  instruction:
    "[Образ: тажрыйбалуу эркек диктор жана китеп окуучу — салмактуу, тунук, ишенимдүү үн]\n" +
    "Текстти таза, так кыргыз адабий тилинде оку. Сөздөрдү так бөлүп, үндүүлөрдү (ө, ү, ң) так айт.\n" +
    "- Темпти орточо жай кармап, шашылба; үтүр жана чекиттерде табигый тыныгуу жаса.\n" +
    "- Сүйлөмдүн маанисине жараша интонацияны жандуу өзгөрт, бирок ашыкча драма кылба.\n" +
    "- Баш сөздөрдү жана бөлүмдөрдүн аттарын бир аз салмактуу, ачык айт.\n" +
    "- Робот сыяктуу бир калыпта эмес, китеп окуп берген адамдай жылуу жана ишенимдүү окуп бер.",
};

const DIALOGUE_VOICES = {
  aiel_kart: {
    voiceName: "Sulafat",
    label: "Улгайган аял",
    instruction:
      "[Образ: улгайган аял — жумшак, тааныш, жылуу үн менен сүйлөйт]\n" +
      "Табигый сүйлөшкөндөй, жумшак жана тааныш үн менен айт, шашылба.",
  },
  erkek_kart: {
    voiceName: "Alnilam",
    label: "Улгайган эркек",
    instruction:
      "[Образ: улгайган эркек — салмактуу, тажрыйбалуу үн менен сүйлөйт]\n" +
      "Салмактуу, ишенимдүү, бир аз жай темп менен айт.",
  },
  kyz_jash: {
    voiceName: "Leda",
    label: "Жаш кыз",
    instruction:
      "[Образ: жаш кыз — жеңил, эркин, кубанычтуу үн менен сүйлөйт]\n" +
      "Жеңил, жандуу, табигый жаш үн менен, шашылбай так айт.",
  },
  jigit_jash: {
    voiceName: "Puck",
    label: "Жаш жигит",
    instruction:
      "[Образ: жаш жигит — жандуу, эрктүү, бир аз шайтан үн менен сүйлөйт]\n" +
      "Жандуу, ынтызар, жаш эркек үнү менен табигый сүйлөшкөндөй айт.",
  },
  kempir: {
    voiceName: "Despina",
    label: "Байбиче/чоң эне",
    instruction:
      "[Образ: байбиче/чоң эне — жылуу, кары, боорукер үн менен сүйлөйт]\n" +
      "Жылуу, боорукер, чоң энедей мээримдүү, бир аз жай темп менен айт.",
  },
  chal: {
    voiceName: "Iapetus",
    label: "Чал/чоң ата",
    instruction:
      "[Образ: чал/чоң ата — салттуу, олуттуу, акылман үн менен сүйлөйт]\n" +
      "Олуттуу, салмактуу, акылмандыкка толгон, жай жана так темп менен айт.",
  },
  ayel_orto: {
    voiceName: "Kore",
    label: "Орто жаштагы аял",
    instruction:
      "[Образ: орто жаштагы аял — жеңил, жылуу, табигый үн менен сүйлөйт]\n" +
      "Жылуу, жеңил, күнүмдүк сүйлөшкөндөй табигый интонация менен айт.",
  },
  erkek_orto: {
    voiceName: "Orus",
    label: "Орто жаштагы эркек",
    instruction:
      "[Образ: орто жаштагы эркек — тынч, ишенимдүү үн менен сүйлөйт]\n" +
      "Тынч, ишенимдүү, так дикция менен, күнүмдүк маектешкендей айт.",
  },
};
Object.assign(DIALOGUE_VOICES, {
  bala_uul: {
    voiceName: "Sadachbia",
    label: "Эркек бала (8–10 жаш)",
    instruction:
      "[Образ: 8–10 жаштагы эркек бала — жандуу, чоң эместердин алдында ойноок, жаш үн менен сүйлөйт]\n" +
      "Бала сыяктуу жеңил, жандуу, бир аз ыкчам жана ынтызар үн менен, табигый айт.",
  },
  kyz_bala: {
    voiceName: "Zephyr",
    label: "Кыз бала (8–10 жаш)",
    instruction:
      "[Образ: 8–10 жаштагы кыз бала — жумшак, таптаза, жаш үн менен сүйлөйт]\n" +
      "Кыз бала сыяктуу жылуу, жеңил жана таза үн менен, шашылбай айт.",
  },
});
// Номер боюнча демейки добуштар: "1 ...", "2 ..." деп жазганда ушул добуштар колдонулат
const DEFAULT_DIALOGUE_BY_NUMBER = {
  1: "erkek_orto", 2: "ayel_orto", 3: "jigit_jash", 4: "kyz_jash",
  5: "bala_uul", 6: "chal", 7: "kempir", 8: "kyz_bala", 9: "erkek_kart", 10: "aiel_kart",
};
const DEFAULT_DIALOGUE_VOICE = "erkek_orto";

// Бардык образдардын алдына коюлуучу тил боюнча катуу эскертүү.
// Gemini'дин даяр добуштары (Kore, Orus, ж.б.) негизинен орус/англис
// тилине көбүрөөк көнүктүрүлгөндүктөн, кыргызча сүйлөгөндө орусча же
// англисче акцент/уруу аралашып кетиши мүмкүн. Ушул эскертүү аны азайтууга
// аракет кылат.
const KYRGYZ_LANGUAGE_GUARD =
  "[ТИЛ БОЮНЧА КАТУУ ЭРЕЖЕ]\n" +
  "Бул текст — ТАЗА КЫРГЫЗ ТИЛИНДЕ (kg-KG). Кыргызча эмес тилдин " +
  "(орусча, англисче, казакча ж.б.) уруусун, акцентин же интонациясын " +
  "ТАКЫР кошпо. Кыргыз тилине мүнөздүү тыбыштарды (ө, ү, ң, ы) так жана " +
  "нукура кыргызча айт — аларды орусча \"о\", \"у\", \"н\", \"и\" сыяктуу " +
  "айтпа. Сөздөрдү кыргыз тилинин өз айтылыш эрежесине ылайык, шашылбай, " +
  "даана муундап оку. Тексттеги ар бир сөз — кыргызча сөз, аны башка " +
  "тилдин сөзүнө окшотуп бурмалоо жол берилбейт.\n\n";

function buildSpeechInput(text, style, voiceKey) {
  if (!style) style = detectSpeechStyle(text);
  // Кээ бир образдар (мис. Куран кырааты, орточо темптеги адабий тил) ар кандай
  // текстте — ыр болобу, жөнөкөй сүйлөмбү — өз көрсөтмөсү менен окулат.
  const alwaysPersona = POEM_VOICES[voiceKey];
  if (alwaysPersona && alwaysPersona.applyAlways) {
    const guard =
      alwaysPersona.customGuard !== undefined
        ? alwaysPersona.customGuard
        : KYRGYZ_LANGUAGE_GUARD;
    return guard + alwaysPersona.instruction + "\n\n" + text;
  }
  if (style === "poem") {
    const persona =
      POEM_VOICES[voiceKey] || POEM_VOICES[DEFAULT_POEM_VOICE];
    // "Эркин окурман" сыяктуу добуштар сап сайын механикалык токтоону
    // каалабайт — андай учурда сап аягына үтүр кошпой, чийки текстти беребиз.
    const formatted = persona.freeFlow ? text : formatPoemForSpeech(text);
    return (
      KYRGYZ_LANGUAGE_GUARD + persona.instruction + "\n\n" + formatted
    );
  }
  if (style === "tale") {
    return (
      KYRGYZ_LANGUAGE_GUARD +
      "Балага жомок айтып берген жомокчу сыяктуу, жай, жылуу, окуяны " +
      "сүрөттөп, интонацияны түрдүү каармандарга жараша өзгөртүп айтып бер:\n\n" +
      text
    );
  }
  return KYRGYZ_LANGUAGE_GUARD + text;
}

// --- Узун текстти TTS үчүн коопсуз өлчөмдөгү бөлүктөргө бөлүү ---
// Ар бир бөлүк сап чегинде бузулат (сөз ортосунан эмес), ошондуктан
// ыр саптары бузулбайт. Gemini TTS'тин бир чакырууда иштей ала турган
// текст өлчөмү чектелүү болгондуктан, бул узун ырларды/жоопторду
// бир нече чакыруу менен толук окутууга мүмкүндүк берет.
function splitTextForTTS(text, maxChars = 4500, firstChunkMaxChars = maxChars) {
  const lines = text.split(/\r?\n/);
  const chunks = [];
  let current = "";

  for (const line of lines) {
    // Биринчи бөлүккө өзүнчө, кичине чек коёбуз — ошентип колдонуучу
    // үндүн БИРИНЧИ бөлүгүн (жана ойноп баштаганын) тезирээк угат,
    // калган бөлүктөр фондо өз ыргагы менен даярдала берет.
    const limit = chunks.length === 0 ? firstChunkMaxChars : maxChars;
    const candidate = current ? current + "\n" + line : line;
    if (candidate.length > limit && current) {
      chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}

// --- Бир нече PCM аудио бөлүктөрүн бир бүтүн аудиого бириктирүү ---
function concatPcmBase64(base64Parts) {
  const buffers = base64Parts.map((b64) => Buffer.from(b64, "base64"));
  return Buffer.concat(buffers).toString("base64");
}

// --- Чийки PCM (16-bit, моно, 24kHz) аудиону чыныгы MP3 буферине
// айландыруу — index.html'деги pcmToMp3Blob менен бирдей алгоритм,
// бирок сервер жагында, "Диалог" студиясы бир файл кайтарышы үчүн ---
function pcmBase64ToMp3Buffer(pcmBase64, sampleRate = 24000) {
  const raw = Buffer.from(pcmBase64, "base64");
  // Node'дун Buffer'и жалпы пулдан бөлүнүшү мүмкүн (byteOffset так эмес
  // болушу мүмкүн) — Int16Array'ге туура жарашуу үчүн так өлчөмдүү
  // жаңы ArrayBuffer'ге көчүрүп алабыз.
  const arrayBuffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length);
  const samples = new Int16Array(arrayBuffer);

  const encoder = new lamejs.Mp3Encoder(1, sampleRate, 128);
  const mp3Chunks = [];
  const blockSize = 1152;
  for (let i = 0; i < samples.length; i += blockSize) {
    const chunk = samples.subarray(i, i + blockSize);
    const buf = encoder.encodeBuffer(chunk);
    if (buf.length > 0) mp3Chunks.push(Buffer.from(buf));
  }
  const finalBuf = encoder.flush();
  if (finalBuf.length > 0) mp3Chunks.push(Buffer.from(finalBuf));

  return Buffer.concat(mp3Chunks);
}

// --- Текстти (керек болсо бир нече чакыруу менен) толук үнгө айландыруу ---
// onProgress(done, total, partBase64) — ар бир бөлүк даяр болгондо
// чакырылат, ошол бөлүктүн үнүн да берет — job'дор аны дароо клиентке
// жөнөтүп, баары бүтүшүн күтпөй эле ойнотуп баштоого мүмкүнчүлүк берет.
// --- TTS бөлүктөрүнүн кэши (бир эле текст + добуш кайра окутулса, Gemini'ге сурам кетпейт) ---
// Эстутумда сакталат: жалпы көлөмү чектелген, эң эски жазуулар биринчи өчөт.
const TTS_CACHE_MAX_BYTES = 120 * 1024 * 1024; // ~120 МБ
const ttsCache = new Map(); // key -> base64
let ttsCacheBytes = 0;

function ttsCacheGet(key) {
  return ttsCache.get(key);
}
function ttsCacheSet(key, b64) {
  if (b64.length > TTS_CACHE_MAX_BYTES / 2) return; // өтө чоңду сактабайбыз
  if (ttsCache.has(key)) return;
  ttsCache.set(key, b64);
  ttsCacheBytes += b64.length;
  while (ttsCacheBytes > TTS_CACHE_MAX_BYTES && ttsCache.size > 0) {
    const oldestKey = ttsCache.keys().next().value;
    ttsCacheBytes -= ttsCache.get(oldestKey).length;
    ttsCache.delete(oldestKey);
  }
}

// Бир убакта канча бөлүк параллель иштетилет (ачкыч аз болсо 2, көп болсо 3).
// Ачкыч бирөө гана болсо — кезек менен (1), 2 ачкыч болсо 2, 3+ болсо 3.
// Бекер тарифте TTS'тин мүнөттүк лимити аз, ошондуктан параллель сурам 429 берет.
const TTS_CONCURRENCY = Math.min(3, Math.max(1, GEMINI_API_KEYS.length));

// --- Текстти (керек болсо бир нече чакыруу менен) толук үнгө айландыруу ---
// onProgress(done, total, partBase64) — бөлүктөр ТАРТИБИ БОЮНЧА даяр болгондо
// чакырылат (параллель иштетилсе да, 1-бөлүк 2-бөлүктөн мурун берилет).
async function synthesizeFullSpeech(text, voiceKey, onProgress, stats) {
  const style = detectSpeechStyle(text);
  const chunks = splitTextForTTS(text, 4500, 500);
  const voiceName = (POEM_VOICES[voiceKey] || POEM_VOICES[DEFAULT_POEM_VOICE]).voiceName;

  const results = new Array(chunks.length).fill(null);
  let nextToStart = 0;
  let nextToReport = 0;
  let failed = null;

  const reportReady = () => {
    while (nextToReport < chunks.length && results[nextToReport] !== null) {
      nextToReport++;
      if (onProgress) onProgress(nextToReport, chunks.length, results[nextToReport - 1]);
    }
  };

  const worker = async () => {
    while (!failed) {
      const i = nextToStart++;
      if (i >= chunks.length) return;
      const chunk = chunks[i];
      const cacheKey = crypto
        .createHash("sha256")
        .update(`${voiceName}|${style}|${voiceKey || ""}|${chunk}`)
        .digest("hex");

      let audioData = ttsCacheGet(cacheKey);
      if (!audioData) {
        try {
          const speechInput = buildSpeechInput(chunk, style, voiceKey);
          audioData = await geminiTtsAudio(speechInput, voiceName, chunk, 2);
        } catch (e) {
          if (e.safety) {
            // Бул бөлүк SAFETY менен бөгөттөлдү — бөлүп-бөлүп көрүп, бөгөттөлгөн
            // кичине жерин гана өткөрүп жиберебиз
            try {
              const parts = await synthesizeSafely(chunk, style, voiceKey, voiceName, stats);
              if (parts.length === 0) {
                failed = e;
                return;
              }
              audioData = parts.length === 1 ? parts[0] : concatPcmBase64(parts);
            } catch (e2) {
              failed = e2;
              return;
            }
          } else {
            failed = e;
            return;
          }
        }
        ttsCacheSet(cacheKey, audioData);
      }
      results[i] = audioData;
      reportReady();
    }
  };

  const workers = [];
  for (let w = 0; w < Math.min(TTS_CONCURRENCY, chunks.length); w++) {
    workers.push(worker());
    // Баарын бир заматта жиберип койбойбуз — кичине аралык менен баштайбыз
    if (w < TTS_CONCURRENCY - 1) await sleep(300);
  }
  await Promise.all(workers);
  if (failed) throw failed;

  return chunks.length === 1 ? results[0] : concatPcmBase64(results);
}

// --- Узун текст үчүн фондук иштерди сактоочу (in-memory) ---
// Эскертүү: сервер кайра иштетилсе (redeploy) же өчсө, уланып жаткан
// иштер жоголот — бул убактылуу, диск/базага жазылбайт.
const speechJobs = new Map();
const SPEECH_JOB_TTL_MS = 30 * 60 * 1000; // 30 мүнөттөн кийин тазаланат

function cleanupOldSpeechJobs() {
  const now = Date.now();
  for (const [id, job] of speechJobs) {
    if (now - job.createdAt > SPEECH_JOB_TTL_MS) speechJobs.delete(id);
  }
}

// --- Чексиз "Окуу" (үн) режими: тандалган колдонуучу(лар) үчүн күндүк чек эсептелбейт ---
// Render'дин Environment'ине кошуңуз: UNLIMITED_SPEECH_USER_IDS=<userId>,<башка userId>
// (userId'ди билүү үчүн: ENABLE_MY_ID=1 коюп, /api/my-id дарегин ачыңыз, анан ENABLE_MY_ID'ди өчүрүңүз).
// ЭСКЕРТҮҮ: бул Түндүктүн өз ичиндеги күндүк чекти гана алып салат. Gemini'дин өзүнүн квотасы сакталат.
const UNLIMITED_SPEECH_USER_IDS = new Set(
  (process.env.UNLIMITED_SPEECH_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

function checkSpeechQuota(req) {
  if (UNLIMITED_SPEECH_USER_IDS.has(req.userId)) {
    let usage = {};
    try {
      usage = getUsage(req.userId) || {};
    } catch (e) {
      // getUsage иштебесе да чексиз колдонуучуга тоскоол болбойбуз
    }
    return { ...usage, allowed: true };
  }
  return checkAndIncrement(req.userId, "chat");
}

// Үн даярдоо ийгиликсиз болсо — алынган 1 эсепти кайтарабыз
// (чексиз колдонуучуда эсеп алынбагандыктан, кайтарылбайт).
function refundSpeechQuota(req) {
  if (UNLIMITED_SPEECH_USER_IDS.has(req.userId)) return;
  try {
    refund(req.userId, "chat");
  } catch (e) {
    console.warn("Лимитти кайтаруу катасы:", e.message);
  }
}

// --- Узун текст: үн даярдоону фондо БАШТОО (дароо jobId кайтарат) ---
app.post("/api/speak-start", async (req, res) => {
  try {
    const { text, voiceKey } = req.body;
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "text талаасы керек" });
    }
    // 20000 сөзгө чейин (болжол менен 150000 белги) кабыл алабыз.
    if (text.length > 160000) {
      return res.status(400).json({ error: "Текст өтө узун (болжол менен 20000 сөздөн ашык)." });
    }

    const check = checkSpeechQuota(req);
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    cleanupOldSpeechJobs();

    const jobId = crypto.randomUUID();
    const total = splitTextForTTS(text).length;
    speechJobs.set(jobId, {
      status: "processing",
      done: 0,
      total,
      parts: [], // бөлүк-бөлүк даяр болгон үн, клиентке акырындап жиберилет
      audioBase64: null,
      error: null,
      createdAt: Date.now(),
    });

    // Клиентти күттүрбөй дароо jobId жөнөтөбүз — иштин өзү фондо уланат.
    res.json({ jobId, total, usage: check });

    const stats = { skipped: 0 };
    synthesizeFullSpeech(text, voiceKey, (done, totalNow, partBase64) => {
      const job = speechJobs.get(jobId);
      if (job) {
        job.done = done;
        job.total = totalNow;
        job.parts.push(partBase64);
        job.skipped = stats.skipped;
      }
    }, stats)
      .then((audioBase64) => {
        const job = speechJobs.get(jobId);
        if (job) {
          job.status = "done";
          job.audioBase64 = audioBase64;
        }
      })
      .catch((e) => {
        console.error("speak-start катасы:", e.message);
        refundSpeechQuota(req);
        const job = speechJobs.get(jobId);
        if (job) {
          job.status = "error";
          job.error = "Үн кызматы жооп берген жок";
        }
      });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Узун текст: фондогу иштин статусун текшерүү (фронтенд бир нече секунд сайын сурайт) ---
// ?since=N берилсе, N'ден кийинки жаңы даяр бөлүктөрдү гана кайтарат —
// ошентип клиент баары бүтүшүн күтпөй, даяр болгон бөлүктөрдү ойнотуп баштайт.
app.get("/api/speak-status/:jobId", (req, res) => {
  const job = speechJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Иш табылган жок (мөөнөтү бүтүшү мүмкүн, 30 мүнөт сакталат)" });
  }
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  const newParts = job.parts.slice(since);
  res.json({
    status: job.status, // "processing" | "done" | "error"
    done: job.done,
    total: job.total,
    newParts,
    audioBase64: job.status === "done" ? job.audioBase64 : undefined,
    error: job.error || undefined,
    skipped: job.skipped || 0, // SAFETY чыпкасы бөгөттөгөн жана өткөрүлгөн бөлүктөр
    skippedCount: job.skipped || 0, // index.html ушул атты күтөт
  });
});

// --- Үн (текст → сүйлөө) эндпоинти — кыска тексттер үчүн, дароо жооп берет ---
app.post("/api/speak", async (req, res) => {
  try {
    const { text, voiceKey } = req.body;
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "text талаасы керек" });
    }

    const check = checkSpeechQuota(req);
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    let audioBase64;
    const speakStats = { skipped: 0 };
    try {
      audioBase64 = await synthesizeFullSpeech(text, voiceKey, undefined, speakStats);
    } catch (e) {
      console.error("Gemini TTS error:", e.message);
      refundSpeechQuota(req);
      return res.status(502).json({ error: "Үн кызматы жооп берген жок" });
    }

    res.json({ audioBase64, usage: check, skippedCount: speakStats.skipped });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Поэзия окуу үчүн жеткиликтүү "образдардын" тизмеси (фронтенд тандоо үчүн) ---
app.get("/api/poem-voices", (req, res) => {
  const list = Object.entries(POEM_VOICES).map(([key, v]) => ({
    key,
    label: v.label,
  }));
  res.json({ voices: list, default: DEFAULT_POEM_VOICE });
});

// --- "Диалог" студиясы: жеткиликтүү каарман-добуштардын тизмеси ---
app.get("/api/dialogue-voices", (req, res) => {
  const voices = Object.entries(DIALOGUE_VOICES).map(([key, v]) => ({
    key,
    label: v.label,
  }));
  res.json({ voices, default: DEFAULT_DIALOGUE_VOICE, defaults: DEFAULT_DIALOGUE_BY_NUMBER });
});

// --- "Диалог" студиясы: бир нече каармандын саптарын бир бүтүн MP3'кө айландыруу ---
app.post("/api/dialogue-speak", async (req, res) => {
  try {
    const { lines } = req.body;
    if (!Array.isArray(lines) || lines.length === 0) {
      return res.status(400).json({ error: "Жок дегенде бир каармандын сабы керек." });
    }
    if (lines.length > 60) {
      return res.status(400).json({ error: "Диалог өтө узун (60 сапка чейин)." });
    }
    for (const l of lines) {
      if (!l || typeof l.text !== "string" || !l.text.trim()) {
        return res.status(400).json({ error: "Ар бир сапта текст болушу керек." });
      }
    }

    const check = checkSpeechQuota(req);
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const pcmParts = [];
    for (let i = 0; i < lines.length; i++) {
      const { speaker, text } = lines[i];
      const persona = DIALOGUE_VOICES[speaker] || DIALOGUE_VOICES[DEFAULT_DIALOGUE_VOICE];
      const speechInput = KYRGYZ_LANGUAGE_GUARD + persona.instruction + "\n\n" + text.trim();

      const audioData = await geminiTtsAudio(speechInput, persona.voiceName, text.trim());
      pcmParts.push(audioData);

      // бөлүктөрдүн ортосунда кыска күтүү — Gemini TTS'тин мүнөттүк
      // лимитине (RPM) бир заматта тийип калбашыбыз үчүн
      if (i < lines.length - 1) {
        await sleep(800);
      }
    }

    const combinedPcmBase64 = concatPcmBase64(pcmParts);
    const mp3Buffer = pcmBase64ToMp3Buffer(combinedPcmBase64, 24000);
    const mp3DataUrl = "data:audio/mp3;base64," + mp3Buffer.toString("base64");

    res.json({ mp3DataUrl, usage: check });
  } catch (e) {
    console.error("dialogue-speak катасы:", e.message);
    res.status(502).json({ error: "Үн кызматы жооп берген жок" });
  }
});

// =====================================================================
// --- "Диалог" студиясы (номерлүү сценарий): "1 Салам", "2 Ваалейкум ассалам" ...
// Номер — каармандын добушун тандайт, номердин өзү окулбайт. Бардыгы бир MP3 болот.
// Узун диалогдо HTTP сурам үзүлбөсүн үчүн фондук иш + статус текшерүү колдонулат.
// =====================================================================
function parseDialogueScript(script) {
  const out = [];
  for (const rawLine of String(script || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\d{1,2})\s*[.):\-–—]*\s+(\S.*)$/) || line.match(/^(\d{1,2})\s*[.):\-–—]+\s*(\S.*)$/);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 20) {
      out.push({ speaker: String(Number(m[1])), text: m[2].trim() });
    } else if (out.length > 0) {
      // номери жок сап — мурунку сүйлөгөндүн улантмасы
      out[out.length - 1].text += " " + line;
    }
  }
  return out;
}

function resolveDialogueVoiceKey(num, voices) {
  const chosen = voices && voices[num];
  if (chosen && DIALOGUE_VOICES[chosen]) return chosen;
  if (DEFAULT_DIALOGUE_BY_NUMBER[num]) return DEFAULT_DIALOGUE_BY_NUMBER[num];
  return DEFAULT_DIALOGUE_VOICE;
}

const dialogueJobs = new Map();
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, j] of dialogueJobs) if (j.createdAt < cutoff) dialogueJobs.delete(id);
}, 15 * 60 * 1000).unref?.();

async function runDialogueJob(job, lines, voices) {
  const results = new Array(lines.length).fill(null);
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (!failed) {
      const i = next++;
      if (i >= lines.length) return;
      const { speaker, text } = lines[i];
      const key = resolveDialogueVoiceKey(speaker, voices);
      const persona = DIALOGUE_VOICES[key];
      const cacheKey = crypto.createHash("sha256").update(`dlg|${persona.voiceName}|${key}|${text}`).digest("hex");
      let audio = ttsCacheGet(cacheKey);
      if (!audio) {
        try {
          const input = KYRGYZ_LANGUAGE_GUARD + persona.instruction + "\n\n" + text;
          audio = await geminiTtsAudio(input, persona.voiceName, text, 2);
          ttsCacheSet(cacheKey, audio);
        } catch (e) {
          if (e.safety) {
            job.skipped += 1; // чыпка бөгөттөгөн сапты өткөрүп жиберебиз
            audio = "";
          } else {
            failed = e;
            return;
          }
        }
      }
      results[i] = audio;
      job.done += 1;
    }
  };
  try {
    const workers = [];
    for (let w = 0; w < Math.min(TTS_CONCURRENCY, lines.length); w++) {
      workers.push(worker());
      await sleep(300);
    }
    await Promise.all(workers);
    if (failed) throw failed;

    const silence = Buffer.alloc(Math.round(24000 * 0.45) * 2); // 0.45 сек. тыныгуу (16-bit, 24 кГц)
    const pcm = [];
    for (const r of results) {
      if (!r) continue;
      pcm.push(Buffer.from(r, "base64"), silence);
    }
    if (pcm.length === 0) throw new Error("Бир да сап окулган жок");
    job.mp3 = pcmBase64ToMp3Buffer(Buffer.concat(pcm).toString("base64"), 24000);
    job.status = "done";
  } catch (e) {
    console.error("dialogue job катасы:", e.message);
    refundSpeechQuota(job.req);
    job.status = "error";
    job.error = "Үн кызматы жооп берген жок: " + String(e.message).slice(0, 120);
  } finally {
    job.req = null;
  }
}

app.post("/api/dialogue-start", (req, res) => {
  try {
    const { script, voices } = req.body || {};
    const lines = parseDialogueScript(script);
    if (lines.length === 0) {
      return res.status(400).json({ error: "Сап табылган жок. Ар сапты номер менен баштаңыз, мис.: 1 Ассалоому алейкум" });
    }
    if (lines.length > 150) return res.status(400).json({ error: "Диалог өтө узун (150 сапка чейин)." });
    if (lines.reduce((n, l) => n + l.text.length, 0) > 30000) {
      return res.status(400).json({ error: "Текст өтө узун (30000 белгиге чейин)." });
    }
    if (lines.some((l) => isBlockedPrompt(l.text))) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }

    const check = checkSpeechQuota(req);
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const jobId = crypto.randomUUID();
    const job = {
      userId: req.userId, req, status: "processing", done: 0, total: lines.length,
      skipped: 0, mp3: null, error: null, createdAt: Date.now(),
    };
    dialogueJobs.set(jobId, job);
    const speakers = [...new Set(lines.map((l) => l.speaker))];
    res.json({ jobId, total: lines.length, speakers, usage: check });
    runDialogueJob(job, lines, voices && typeof voices === "object" ? voices : {});
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

app.get("/api/dialogue-status/:id", (req, res) => {
  const job = dialogueJobs.get(req.params.id);
  if (!job || job.userId !== req.userId) return res.status(404).json({ error: "Иш табылган жок" });
  res.json({ status: job.status, done: job.done, total: job.total, skipped: job.skipped, error: job.error || undefined });
});

app.get("/api/dialogue-audio/:id", (req, res) => {
  const job = dialogueJobs.get(req.params.id);
  if (!job || job.userId !== req.userId || !job.mp3) return res.status(404).json({ error: "Аудио табылган жок" });
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Content-Length", String(job.mp3.length));
  if (req.query.download === "1") res.setHeader("Content-Disposition", 'attachment; filename="dialogue.mp3"');
  res.send(job.mp3);
});

// =====================================================================
// --- "Обон" — Kie.ai (Suno) аркылуу студиялык сапаттагы ВОКАЛДУУ ыр генерациялоо ---
// =====================================================================
// Kie.ai — Suno моделин "wrapper" кылып сунуштаган үчүнчү тарап кызматы
// (https://kie.ai). Бул кызмат натыйжаны CALLBACK аркылуу кайра жиберет:
// биз тапшырма жибергенде "callBackUrl" талаасына өз серверибиздин
// дарегин беребиз, алар аудио даяр болгондо ошол жерге POST кылышат.
//
// .env файлына кошуу керек:
//   SUNO_API_KEY=<Kie.ai'ден алган Bearer токен (API Key)>
//   PUBLIC_BASE_URL=<Railway'деги сервериңиздин публикалык URL'и, мис.
//                     https://tunduk-backend-production.up.railway.app>
// Kie.ai'де катталуу: https://kie.ai — "AI Music API" бөлүмүнөн API
// ачкычын алыңыз.
const SUNO_API_KEY = process.env.SUNO_API_KEY;
const SUNO_API_BASE_URL = process.env.SUNO_API_BASE_URL || "https://api.kie.ai";
// Kie.ai callback аркылуу иштейт: биз тапшырма жиберип жатканда, аудио
// даяр болгондо ЖИБЕРИЛЧҮ URL'ди беребиз. Ошол URL'ге алар өздөрү POST
// кылып, натыйжаны жөнөтүшөт. Railway'дин публикалык доменин колдонобуз.
const PUBLIC_BASE_URL =
  process.env.PUBLIC_BASE_URL ||
  "https://tunduk-backend-production.up.railway.app";
const KIE_CALLBACK_PATH = "/api/kie-music-callback";

// --- Callback'ти бөтөн адамдардын жалган сурамдарынан коргоо үчүн сыр токен ---
// .env файлына KIE_CALLBACK_SECRET кошуңуз (мисалы: openssl rand -hex 32
// командасы менен түзсөңүз болот). Токен callBackUrl'дин query
// параметринде жиберилет, Kie.ai аны бизге кайра ошол бойдон кайтарат —
// адрести билгендин өзү, туура токенсиз callback кабыл алынбайт.
const KIE_CALLBACK_SECRET = process.env.KIE_CALLBACK_SECRET;
if (!KIE_CALLBACK_SECRET) {
  console.warn(
    "КӨҢҮЛ БУРУҢУЗ: KIE_CALLBACK_SECRET .env'де коюлган эмес. " +
      "Обон-callback эндпоинти коргоосуз калды — .env'ге кошуп коюуну сунуштайбыз."
  );
}

// Callback аркылуу келген натыйжаларды убактылуу сактоочу (эстеп калуу
// үчүн). Ар бир taskId'ге учурдагы статусту жана даяр болсо аудио
// шилтемесин сактайбыз. Сервер кайра иштетилгенде (redeploy) бул
// тизме тазаланат — бирок анда алгач эле кайра ыр жасалышы керек болот.
const musicTasks = new Map();

// Эски тапшырмаларды жадда чогулуп калбашы үчүн, 2 сааттан ашкан
// жазууларды мезгил-мезгили менен тазалайбыз.
setInterval(() => {
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  for (const [taskId, entry] of musicTasks.entries()) {
    if (entry.createdAt < twoHoursAgo) musicTasks.delete(taskId);
  }
}, 30 * 60 * 1000);


// --- Тил/маданий стилдер: ар бири өзүнүн салттуу жана заманбап
// аспаптарынын аралашмасы менен. Кыргыз тили — биринчи жана "эң
// күчтүү" басым берилген негизги стиль (комуз, гитара, толук банда).
const MUSIC_LANGUAGES = {
  kyrgyz: {
    label: "🇰🇬 Кыргызча",
    langName: "Kyrgyz",
    priority: true, // эң күчтүү басым — негизги, флагман тил
    styleTag:
      "chart-topping modern Kyrgyz pop-folk anthem, virtuosic komuz and kyl-kyyak leads " +
      "interwoven with electric and acoustic guitar, full modern band (drums, bass, synth pads), " +
      "cinematic orchestral strings, powerful lead vocals with rich harmonies, radio-ready " +
      "professional mastering — production quality on par with a top national recording artist",
  },
  russian: {
    label: "🇷🇺 Орусча",
    langName: "Russian",
    priority: false,
    styleTag:
      "powerful modern Russian pop-rock ballad, electric and acoustic guitar, balalaika accents, " +
      "full orchestral strings, driving drums and bass, emotional powerhouse lead vocals with " +
      "layered harmonies, polished radio-ready studio production",
  },
  uzbek: {
    label: "🇺🇿 Өзбекче",
    langName: "Uzbek",
    priority: false,
    styleTag:
      "energetic modern Uzbek pop-maqam fusion, dutar and tanbur leads blended with electric " +
      "guitar and doira percussion, full modern band arrangement, powerful expressive vocals, " +
      "professional radio-ready studio production",
  },
  kazakh: {
    label: "🇰🇿 Казакча",
    langName: "Kazakh",
    priority: false,
    styleTag:
      "epic modern Kazakh dala (steppe) anthem, dombra and kobyz leads blended with electric " +
      "guitar and wide cinematic strings, full modern band arrangement, powerful soaring lead " +
      "vocals with harmonies, professional radio-ready studio production",
  },
};
const DEFAULT_MUSIC_LANGUAGE = "kyrgyz";

// Жанрлардын кыскача сүрөттөмөлөрү — колдонуучу "каалаган обонго" тандаса
// (мисалы "рэп", "рок", "баллада"), ушул сөздөрдөн англисче, продюсерге
// түшүнүктүү стиль-фраза курулат. Тизме толук эмес — AI дайыма
// колдонуучунун жазган сөзүн да негизги маалымат катары эске алат.
const GENRE_HINTS = {
  "рэп": "hard-hitting modern rap/hip-hop, punchy 808 bass, tight trap drums, confident rhythmic flow",
  "рок": "high-energy rock anthem, distorted electric guitars, driving live drums, raw powerful vocals",
  "баллада": "tender emotional ballad, piano and strings led, slow build to a soaring emotional chorus",
  "поп": "glossy modern pop production, catchy hook-driven chorus, polished synths and live band",
  "элек": "pulsing electronic/dance track, synth arps, four-on-the-floor beat, festival-ready drop",
  "жазз": "sophisticated jazz-influenced arrangement, warm brass and piano, smooth swung rhythm",
  "эпик": "cinematic epic orchestral anthem, huge strings and choir, triumphant dynamic build",
};
function matchGenreHint(customStyle) {
  if (!customStyle) return null;
  const lower = customStyle.toLowerCase();
  for (const [key, hint] of Object.entries(GENRE_HINTS)) {
    if (lower.includes(key)) return hint;
  }
  return null;
}

// Тандалган тил кыргызча болбосо, ырды/поэзияны ошол тилге, ырдалганда
// табигый угулгандай (ыргак/уйкаштыгы менен) которот. Кыргызча болсо —
// баштапкы текст өзгөрүүсүз калат.
async function translateLyricsIfNeeded(text, langKey) {
  if (!langKey || langKey === "kyrgyz") return text;
  const lang = MUSIC_LANGUAGES[langKey] || MUSIC_LANGUAGES[DEFAULT_MUSIC_LANGUAGE];
  try {
    const data = await geminiFetch("gemini-3.6-flash", {
      contents: [
        {
          parts: [
            {
              text:
                `Translate the following Kyrgyz poem/song text into natural, SINGABLE ${lang.langName} ` +
                `song lyrics. Preserve the meaning, imagery and emotional tone. Adapt rhythm and rhyme ` +
                `naturally for ${lang.langName} where possible, keeping roughly the same line/verse ` +
                `structure (keep blank lines between verses). Respond with ONLY the translated lyrics, ` +
                `nothing else, no notes, no explanations.\n\n` + text.slice(0, 4000),
            },
          ],
        },
      ],
      generationConfig: { temperature: 0.6, maxOutputTokens: 1800 },
    });
    const translated = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return translated && translated.length > 5 ? translated : text;
  } catch (e) {
    console.error("Ыр котормо катасы (баштапкы текст колдонулат):", e.message);
    return text;
  }
}

// Куплеттерди Suno тааныган структура-белгилери менен даярдайт:
// [Intro], [Verse N], ар бир куплеттен кийин [Instrumental Break],
// кайталанган куплетти [Chorus] деп белгилейт, аягында [Outro].
// Ушул структура — чыныгы ырлардагыдай, куплет бүткөндө музыкалык
// үзгүлтүк (брейк) болушун камсыз кылат.
function formatLyricsForSuno(text) {
  const stanzas = text
    .split(/\r?\n\s*\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (stanzas.length === 0) return text;
  if (stanzas.length === 1) {
    return `[Intro]\n\n[Verse 1]\n${stanzas[0]}\n\n[Outro]`;
  }

  // Кайталанган (мис. кайырма) куплетти таап, "Chorus" деп белгилейбиз
  const seen = new Map();
  stanzas.forEach((s, i) => {
    const norm = s.toLowerCase().replace(/\s+/g, " ");
    if (!seen.has(norm)) seen.set(norm, []);
    seen.get(norm).push(i);
  });
  const chorusIndexes = new Set();
  for (const idxs of seen.values()) {
    if (idxs.length > 1) idxs.forEach((i) => chorusIndexes.add(i));
  }

  const parts = ["[Intro]"];
  let verseNum = 0;
  stanzas.forEach((stanza, i) => {
    if (i > 0) parts.push("[Instrumental Break]"); // ар бир куплет бүткөндө музыкалык үзгүлтүк
    if (chorusIndexes.has(i)) {
      parts.push(`[Chorus]\n${stanza}`);
    } else {
      verseNum += 1;
      parts.push(`[Verse ${verseNum}]\n${stanza}`);
    }
  });
  parts.push("[Instrumental Break]", "[Outro]");
  return parts.join("\n\n");
}

// Ырдын мазмунуна жараша, тандалган тилдин/стилдин же колдонуучунун өз
// каалаган жанрынын негизинде, генерациялоочу кызматка жиберилүүчү бай,
// англисче стиль-сүрөттөмө (prompt) түзөбүз. Дайыма ЭҢ ЖОГОРКУ студиялык
// сапат, чыныгы хит болгон ырчылардын ырларынан кем эмес деңгээл көздөлөт.
//
// Эки режим бар:
//  1) customStyle берилсе (колдонуучу "рэп", "рок", "заманбап баллада" ж.б.
//     деп өзү жазса) — AI ошол каалоону негиз кылып, ырдын мазмуну/маанайы
//     менен айкалыштырат.
//  2) customStyle берилбесе — тандалган тилдин салттуу стили негиз болот,
//     бирок AI ырдын маанайына (кубанычтуу/муңдуу/күрөшчүл ж.б.) карап
//     темпти, динамиканы жана вокал мүнөзүн ырга ылайыктап тандайт — башка
//     дегенде, бир эле калыпка салынбайт, ар бир ыр өзүнчө "хит" катары
//     иштелип чыгат.
async function buildMusicStylePrompt(poemText, langKey, customStyle) {
  const lang = MUSIC_LANGUAGES[langKey] || MUSIC_LANGUAGES[DEFAULT_MUSIC_LANGUAGE];
  const trimmedCustom = (customStyle || "").trim().slice(0, 200);
  const genreHint = matchGenreHint(trimmedCustom);
  const fallback = trimmedCustom
    ? `${trimmedCustom}, professional studio mastering, radio-ready, top-tier recording artist quality`
    : lang.styleTag;

  const basisLine = trimmedCustom
    ? `The listener specifically requested this style/genre: "${trimmedCustom}"` +
      (genreHint ? ` (in the spirit of: ${genreHint})` : "") +
      `. Build the arrangement around THIS request, in ${lang.langName}, ` +
      `still keeping it uniquely ${lang.langName}-flavored where natural (subtle local instrument ` +
      `color is welcome, but the requested genre leads).`
    : `Base it on this reference style: "${lang.styleTag}".`;

  try {
    const data = await geminiFetch("gemini-3.6-flash", {
      contents: [
        {
          parts: [
            {
              text:
                "You are a Grammy-level music producer briefing a session ahead of recording. Below is a " +
                "poem/song's full text. Write ONE dense English sentence (35-55 words) describing a " +
                "STUDIO-PERFECT, chart-topping, RADIO HIT song production — the kind that could compete " +
                "with the biggest professional recording artists in this genre, not a generic AI demo. " +
                basisLine + " " +
                "Read the poem's actual content and mood carefully and reflect it precisely: tempo (slow " +
                "burn vs driving), dynamic arc (quiet verses building to a huge chorus, or non-stop " +
                "energy), emotional tone, and lead vocal character (e.g. raw and powerful, tender and " +
                "intimate, soaring and anthemic). Name 3-5 concrete instruments/production elements " +
                "(e.g. layered harmonies, live drum kit, analog synth pads, string section, punchy bass). " +
                "Respond with ONLY the style description, nothing else, no quotation marks.\n\n" +
                "Poem/song text:\n" + poemText.slice(0, 3000),
            },
          ],
        },
      ],
      generationConfig: { temperature: 0.85, maxOutputTokens: 180 },
    });
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (text && text.length > 10) {
      return (
        text +
        ", Grammy-level professional studio mastering, pristine radio-ready mix, " +
        "top 1% chart-hit production quality"
      );
    }
  } catch (e) {
    console.error("Обон стилин түзүү катасы (fallback колдонулат):", e.message);
  }
  return fallback;
}

// Kie.ai (Suno) кызматына генерация сурамын жиберип, task_id алабыз.
// Бул кызмат натыйжаны CALLBACK аркылуу кайра жиберет (polling эмес) —
// ошондуктан "callBackUrl" талаасында өз серверибиздин дарегин беребиз.
async function requestSunoGeneration({ stylePrompt, lyrics, title }) {
  if (!SUNO_API_KEY) {
    throw new Error("SUNO_API_KEY коюлган эмес — обон-генерация күйгүзүлгөн эмес");
  }
  const body = {
    prompt: lyrics.slice(0, 5000),
    customMode: true,
    instrumental: false,
    model: process.env.SUNO_MODEL || "V4_5PLUS",
    callBackUrl: KIE_CALLBACK_SECRET
      ? `${PUBLIC_BASE_URL}${KIE_CALLBACK_PATH}?secret=${encodeURIComponent(KIE_CALLBACK_SECRET)}`
      : `${PUBLIC_BASE_URL}${KIE_CALLBACK_PATH}`,
    style: stylePrompt.slice(0, 1000),
    title: (title || "Тундук ыры").slice(0, 80),
    negativeTags: "low quality, amateur, muffled, off-key, thin production, no instruments",
    vocalGender: "f",
    styleWeight: 0.7,
    weirdnessConstraint: 0.25,
    audioWeight: 0.65,
  };

  const response = await fetch(`${SUNO_API_BASE_URL}/api/v1/generate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${SUNO_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data?.code !== 200) {
    throw new Error(
      `Suno API катасы (${response.status}): ${data?.msg || JSON.stringify(data)}`
    );
  }

  const taskId = data?.data?.taskId;
  if (!taskId) {
    throw new Error("Kie.ai'ден taskId кайтпады — жооптун форматын текшериңиз");
  }

  // Callback келгенге чейин "pending" деп белгилеп коёбуз.
  musicTasks.set(taskId, { status: "pending", createdAt: Date.now() });
  return taskId;
}

// Обондун статусун текшерет. Натыйжа Kie.ai'ден CALLBACK аркылуу келип,
// musicTasks'ка сакталып калат — бул функция ошол жактан гана окуйт.
async function checkSunoStatus(taskId) {
  const entry = musicTasks.get(taskId);
  if (!entry) {
    return { status: "error", error: "Мындай тапшырма табылган жок же убактысы өтүп кеткен" };
  }
  if (entry.status === "done") {
    return { status: "done", audioUrl: entry.audioUrl };
  }
  if (entry.status === "error") {
    return { status: "error", error: entry.error || "Обон генерацияланган жок" };
  }
  return { status: "pending" };
}

// --- Kie.ai'ден келген callback'ти кабыл алуучу эндпоинт ---
// callbackType үч баскычта келет: "text" (текст даяр), "first" (биринчи
// трек даяр), "complete" (баары даяр). Аудио шилтеме бар болгон алгачкы
// учурда эле даяр деп белгилейбиз (колдонуучу тезирээк угушу үчүн).
app.post(KIE_CALLBACK_PATH, (req, res) => {
  try {
    // Сыр токен туура келбесе — четке кагабыз (жалган/бөтөн сурам).
    if (KIE_CALLBACK_SECRET && req.query?.secret !== KIE_CALLBACK_SECRET) {
      console.warn("Kie callback: туура эмес же жок сыр токен менен сурам четке кагылды");
      return res.status(403).json({ error: "Уруксат жок" });
    }

    const payload = req.body || {};
    const taskId = payload?.data?.taskId || payload?.taskId;
    if (!taskId) {
      res.status(200).json({ received: true });
      return;
    }

    const tracks = payload?.data?.data || payload?.data?.tracks || [];
    const firstTrack = Array.isArray(tracks) ? tracks[0] : null;
    const audioUrl = firstTrack?.audio_url || firstTrack?.audioUrl;

    if (payload?.code && payload.code !== 200) {
      musicTasks.set(taskId, {
        status: "error",
        error: payload?.msg || "Обон генерацияланган жок",
        createdAt: Date.now(),
      });
    } else if (audioUrl) {
      musicTasks.set(taskId, { status: "done", audioUrl, createdAt: Date.now() });
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error("Kie callback катасы:", err.message);
    res.status(200).json({ received: true });
  }
});

// --- Тил/стил тизмеси (фронтенд тандоо үчүн) ---
app.get("/api/music-languages", (req, res) => {
  const list = Object.entries(MUSIC_LANGUAGES).map(([key, v]) => ({
    key,
    label: v.label,
    priority: !!v.priority,
  }));
  res.json({ languages: list, default: DEFAULT_MUSIC_LANGUAGE });
});

// --- Обондуу ыр генерациялоону баштоо ---
// ЭСКЕРТҮҮ: колдонуучунун талабы боюнча бул функцияга күндүк лимит
// коюлган эмес — checkAndIncrement атайылап чакырылбайт.
app.post("/api/generate-music", async (req, res) => {
  try {
    const { text, lang, customStyle } = req.body;
    if (!text || typeof text !== "string" || text.trim().length < 5) {
      return res.status(400).json({ error: "text талаасы керек" });
    }
    // ЭСКЕРТҮҮ: узундукка эч кандай жасалма чектөө коюлган эмес — толук
    // ырды (бир нече куплет + кайырма) бойдон кабыл алабыз.
    if (isBlockedPrompt(text)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }
    if (customStyle && (typeof customStyle !== "string" || isBlockedPrompt(customStyle))) {
      return res.status(400).json({ error: "Стил талаасы туура эмес." });
    }

    if (!SUNO_API_KEY) {
      return res.status(503).json({
        error: "Обон-генерация күйгүзүлгөн эмес (SUNO_API_KEY жок). .env файлына кошуп кайра иштетиңиз.",
      });
    }

    const langKey = MUSIC_LANGUAGES[lang] ? lang : DEFAULT_MUSIC_LANGUAGE;

    const [stylePrompt, translatedText] = await Promise.all([
      buildMusicStylePrompt(text, langKey, customStyle),
      translateLyricsIfNeeded(text, langKey),
    ]);
    const lyrics = formatLyricsForSuno(translatedText);

    let taskId;
    try {
      taskId = await requestSunoGeneration({ stylePrompt, lyrics });
    } catch (e) {
      console.error("Suno генерация катасы:", e.message);
      return res.status(502).json({ error: "Обон-кызмат жооп берген жок, кайра аракет кылыңыз." });
    }

    res.json({ taskId, stylePrompt, lang: langKey });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Обондун статусун текшерүү (фронтенд бир нече секунд сайын сурайт) ---
app.get("/api/music-status/:taskId", async (req, res) => {
  try {
    const { taskId } = req.params;
    if (!taskId) return res.status(400).json({ error: "taskId керек" });
    const result = await checkSunoStatus(taskId);
    res.json(result);
  } catch (err) {
    console.error("Обон статус катасы:", err.message);
    res.status(502).json({ error: "Обон статусун текшерүү мүмкүн болбоду" });
  }
});

// --- ZIP ичиндеги текст файлдарды окуп чогултуучу жардамчы функция ---
const TEXT_EXTENSIONS = [
  ".js", ".jsx", ".ts", ".tsx", ".json", ".md", ".txt", ".html", ".htm",
  ".css", ".py", ".java", ".c", ".cpp", ".h", ".cs", ".go", ".rs", ".php",
  ".rb", ".yml", ".yaml", ".xml", ".sh", ".env.example", ".sql",
];
const MAX_ZIP_ENTRIES = 500;
const MAX_CHARS_PER_FILE = 50000;
const MAX_TOTAL_CHARS = 500000;
// "Zip bomb" коргоосу: бир entry декомпресс кылынгандан кийинки көлөмүнүн
// жогорку чеги (байтта). MAX_CHARS_PER_FILE'дан (текст белгилери) бир аз
// чоң коюлду, анткени UTF-8'де кээ бир белгилер бир нече байт алат.
const MAX_ENTRY_UNCOMPRESSED_BYTES = MAX_CHARS_PER_FILE * 4;
// Бүт архивдин декомпресс кылынгандан кийинки жалпы көлөмүнүн чеги —
// ар бир entry текшерилгенде ушуга чейин гана эсине ачылат.
const MAX_TOTAL_UNCOMPRESSED_BYTES = MAX_TOTAL_CHARS * 4;

function extractZipText(base64Data) {
  const buffer = Buffer.from(base64Data, "base64");
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries().filter((e) => !e.isDirectory);

  let combined = "";
  let fileCount = 0;
  let skippedForSize = 0;
  let totalUncompressed = 0;

  for (const entry of entries) {
    if (fileCount >= MAX_ZIP_ENTRIES) break;
    const ext = path.extname(entry.entryName).toLowerCase();
    if (!TEXT_EXTENSIONS.includes(ext)) continue;
    if (combined.length >= MAX_TOTAL_CHARS) break;

    // ЭСКЕРТҮҮ (коопсуздук): entry.getData() чакырылганда файл толугу
    // менен эстутумга декомпресс кылынат. Ошондуктан аны чакырардан
    // МУРУН, ZIP header'да сакталган декомпресс-көлөмдү (header.size)
    // текшеребиз — кичинекей, бирок катуу кысылган "zip bomb" файл
    // серверди эстутумдан ажыратып коюшу мүмкүн эле.
    const declaredSize = entry.header?.size ?? 0;
    if (declaredSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      skippedForSize += 1;
      continue;
    }
    if (totalUncompressed + declaredSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      skippedForSize += 1;
      continue;
    }

    try {
      const raw = entry.getData();
      totalUncompressed += raw.length;
      let content = raw.toString("utf-8");
      if (content.length > MAX_CHARS_PER_FILE) {
        content = content.slice(0, MAX_CHARS_PER_FILE) + "\n... (кыскартылды)";
      }
      combined += `\n\n--- Файл: ${entry.entryName} ---\n${content}`;
      fileCount += 1;
    } catch {
      // Окулбаган (мис. бинардык) файлдарды өткөрүп жиберебиз
    }
  }

  const skippedTotal = entries.length - fileCount;
  const skippedNote =
    skippedTotal > 0
      ? `\n\n(Архивде дагы ${skippedTotal} файл бар, бирок алар көрсөтүлгөн жок — ` +
        (skippedForSize > 0
          ? `алардын ${skippedForSize} данасы өтө чоң (көлөм чегинен ашкан).`
          : `көлөм же сан чегинен улам.`) +
        `)`
      : "";

  return { text: combined + skippedNote, fileCount, totalEntries: entries.length };
}

// --- Файл талдоо эндпоинти: PDF, сүрөт же ZIP кабыл алат ---
app.post("/api/analyze-file", async (req, res) => {
  try {
    const { fileBase64, mimeType, fileName } = req.body;
    if (!fileBase64 || !mimeType) {
      return res.status(400).json({ error: "fileBase64 жана mimeType талаалары керек" });
    }

    const check = checkAndIncrement(req.userId, "chat");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const isZip =
      mimeType === "application/zip" ||
      mimeType === "application/x-zip-compressed" ||
      (fileName && fileName.toLowerCase().endsWith(".zip"));

    let geminiContents;

    if (isZip) {
      let zipResult;
      try {
        zipResult = extractZipText(fileBase64);
      } catch (e) {
        console.error("ZIP окуу катасы:", e.message);
        return res.status(400).json({ error: "ZIP файлын ачуу мүмкүн болбоду" });
      }

      if (!zipResult.text.trim()) {
        return res.status(400).json({ error: "Архивден окулуучу текст файлдары табылган жок" });
      }

      geminiContents = [
        {
          role: "user",
          parts: [
            {
              text:
                `Бул "${fileName || "архив"}" деген ZIP файлдын ичиндеги файлдар (${zipResult.fileCount}/${zipResult.totalEntries}). ` +
                `Мазмунун кыргызча талда: бул эмне долбоор экенин, түзүлүшүн жана негизги бөлүктөрүн түшүндүр.\n${zipResult.text}`,
            },
          ],
        },
      ];
    } else {
      geminiContents = [
        {
          role: "user",
          parts: [
            { text: "Бул файлды кыргызча талда жана мазмунун түшүндүр." },
            { inlineData: { mimeType, data: fileBase64 } },
          ],
        },
      ];
    }

    let data;
    try {
      data = await geminiFetch("gemini-3.6-flash", {
        contents: geminiContents,
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        generationConfig: { maxOutputTokens: 8000 },
      });
    } catch (e) {
      console.error("Gemini error:", e.message);
      return res.status(502).json({ error: "Файл талдоо кызматы жооп берген жок" });
    }
    const reply =
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => p.text)
        .map((p) => p.text)
        .join("\n\n") || "Кечиресиз, файлды талдай алган жокмун.";

    res.json({ reply, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Китепти сөзмө сөз которуу: клиент китепти бөлүктөргө бөлүп, ар бирин ирети менен жиберет ---
// Китеп көп бөлүктөн турат, ошондуктан жалпы ipGuard'дан тышкары өзүнчө, кененирээк лимит
const translateGuard = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  message: { error: "Которуу өтө тез болуп жатат. Бир аздан кийин улантыңыз." },
});
const translateCounters = new Map(); // userId -> сурам саны (чекке эсептөө үчүн, клиентке ишенбейбиз)

app.post("/api/translate-book", translateGuard, async (req, res) => {
  try {
    const { text, sourceLang, prevSource, prevTranslation } = req.body || {};
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "text талаасы керек" });
    }
    if (text.length > 20000) {
      return res.status(400).json({ error: "Бир бөлүк өтө чоң (максимум 20000 белги)" });
    }

    // Китеп көп бөлүктөн турат, ошондуктан ар бир бөлүккө эмес, ар 8 бөлүккө бир жолу чекке эсептейбиз
    const count = translateCounters.get(req.userId) || 0;
    translateCounters.set(req.userId, count + 1);
    let check = null;
    if (count % 8 === 0) {
      check = checkAndIncrement(req.userId, "chat");
      if (!check.allowed) {
        return res.status(429).json({
          error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
          usage: check,
        });
      }
    }

    const langName =
      { en: "англис", ru: "орус", tr: "түрк", ar: "араб", de: "немис", fr: "француз" }[sourceLang] || null;

    const instruction =
      `Сен профессионалдуу котормочусуң. Төмөндөгү китеп текстин ${langName ? langName + " тилинен " : ""}кыргыз тилине СӨЗМӨ-СӨЗ (максималдуу так, literal) которуп бер.\n` +
      `ЭРЕЖЕЛЕР:\n` +
      `- Эч бир сөздү, сүйлөмдү же абзацты калтырба, кыскартпа, кошпо, өз сөзүң менен түшүндүрбө.\n` +
      `- Сүйлөм тартибин жана абзац түзүмүн (бош сабактар, баш сөздөр, тизмелер, номерлер) сакта.\n` +
      `- Өздүк аттарды, цитаталарды жана сандарды так сакта; ат-атоочторду кыргызча кыл (Мис: Napoleon Hill → Наполеон Хилл).\n` +
      `- Өздүк аттарды (киши, жер, уюм аттары) бүт текст боюнча БИРДЕЙ жазып, кыргыз тамгасы менен бер. Котормого орусча же англисче сөздөрдү аралаштырба, текст таза кыргызча болсун.\n` +
      `- Сөз маанисин так бер, бирок окугандар оңой түшүнгөндөй, табигый жана түшүнүктүү кыргыз тилинде жаз (жөндөмөлөр, мүчөлөр, сүйлөм курулушу кыргыз грамматикасына ылайык болсун; кыйын, эскирген же сөзмө-сөз калька сөздөрдөн качуу).\n` +
      `- Жообуңда ТАПТАКЫР которулган текст гана болсун: алгачкы сөз, комментарий, \"Которуу:\" деген белги жазба.\n`;

    const contextPart =
      prevSource && prevTranslation
        ? `\nМурунку бөлүктүн аягы (терминдерди бирдей которуу үчүн гана, аны кайра которбо):\n` +
          `[Түп нуска]: ${String(prevSource).slice(-400)}\n[Котормо]: ${String(prevTranslation).slice(-400)}\n`
        : "";

    let data;
    try {
      data = await geminiFetch("gemini-3.6-flash", {
        contents: [{ role: "user", parts: [{ text: `${instruction}${contextPart}\n=== КОТОРУЛУУЧУ ТЕКСТ ===\n${text}` }] }],
        generationConfig: { maxOutputTokens: 24000, temperature: 0.2 },
      });
    } catch (e) {
      console.error("Китеп которуу катасы:", e.message);
      return res.status(502).json({ error: "Которуу кызматы жооп берген жок" });
    }

    const candidate = data.candidates?.[0];
    const translation = (candidate?.content?.parts?.filter((p) => p.text).map((p) => p.text).join("") || "").trim();

    if (!translation) {
      return res.status(502).json({ error: "Котормо түзүлгөн жок" });
    }
    if (candidate?.finishReason === "MAX_TOKENS") {
      return res.status(502).json({ error: "Бөлүк өтө чоң болуп, котормо үзүлүп калды" });
    }

    res.json({ translation, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Фондо иштеген китеп которуу: колдонуучу барактан чыкса да сервер которууну уланта берет ---
const translateJobs = new Map(); // jobId -> job
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of translateJobs) {
    if (j.status !== "running" && now - j.updatedAt > JOB_TTL_MS) translateJobs.delete(id);
  }
}, 60 * 60 * 1000).unref?.();

const jobGuard = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  message: { error: "Өтө көп сурам. Бир аздан кийин кайра аракет кылыңыз." },
});

function buildTranslateInstruction(sourceLang) {
  const langName =
    { en: "англис", ru: "орус", tr: "түрк", ar: "араб", de: "немис", fr: "француз" }[sourceLang] || null;
  return (
    `Сен профессионалдуу котормочусуң. Төмөндөгү китеп текстин ${langName ? langName + " тилинен " : ""}кыргыз тилине СӨЗМӨ-СӨЗ (максималдуу так, literal) которуп бер.\n` +
    `ЭРЕЖЕЛЕР:\n` +
    `- Эч бир сөздү, сүйлөмдү же абзацты калтырба, кыскартпа, кошпо, өз сөзүң менен түшүндүрбө.\n` +
    `- Сүйлөм тартибин жана абзац түзүмүн (бош сабактар, баш сөздөр, тизмелер, номерлер) сакта.\n` +
    `- Өздүк аттарды, цитаталарды жана сандарды так сакта; ат-атоочторду кыргызча кыл (Мис: Napoleon Hill → Наполеон Хилл).\n` +
    `- Өздүк аттарды (киши, жер, уюм аттары) бүт текст боюнча БИРДЕЙ жазып, кыргыз тамгасы менен бер. Котормого орусча же англисче сөздөрдү аралаштырба, текст таза кыргызча болсун.\n` +
    `- Сөз маанисин так бер, бирок окугандар оңой түшүнгөндөй, табигый жана түшүнүктүү кыргыз тилинде жаз (жөндөмөлөр, мүчөлөр, сүйлөм курулушу кыргыз грамматикасына ылайык болсун; кыйын, эскирген же сөзмө-сөз калька сөздөрдөн качуу).\n` +
    `- Жообуңда ТАПТАКЫР которулган текст гана болсун: алгачкы сөз, комментарий, "Которуу:" деген белги жазба.\n`
  );
}

function splitTextIntoChunks(text, maxLen) {
  const paragraphs = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
  const chunks = [];
  let current = "";
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const para of paragraphs) {
    if (para.length > maxLen) {
      push();
      const sentences = para.match(/[^.!?…]+[.!?…]+["»”)]*\s*|[^.!?…]+$/g) || [para];
      for (const sent of sentences) {
        if ((current + sent).length > maxLen) push();
        current += sent;
      }
      push();
    } else if ((current + "\n\n" + para).length > maxLen) {
      push();
      current = para;
    } else {
      current += (current ? "\n\n" : "") + para;
    }
  }
  push();
  return chunks;
}

// Котормого "ойлонууну" (thinking) өчүрөбүз — ал убакытты көп алып, сурамдарды илинтип койот.
// Модель кайсы форматты кабыл алаарын билбегендиктен, 400 ката келсе кийинкисин сынайбыз.
const THINKING_OPTIONS = [{ thinkingBudget: 0 }, { thinkingLevel: "minimal" }, null];
let thinkingMode = 0;

async function translateChunkOnce(text, sourceLang, signal) {
  let data;
  while (true) {
    const generationConfig = { maxOutputTokens: 24000, temperature: 0.2 };
    if (THINKING_OPTIONS[thinkingMode]) generationConfig.thinkingConfig = THINKING_OPTIONS[thinkingMode];
    try {
      data = await geminiFetch("gemini-3.6-flash", {
        contents: [{ role: "user", parts: [{ text: `${buildTranslateInstruction(sourceLang)}\n=== КОТОРУЛУУЧУ ТЕКСТ ===\n${text}` }] }],
        generationConfig,
      }, signal, 170000);
      break;
    } catch (err) {
      if (/\(400\)/.test(err.message) && /think/i.test(err.message) && thinkingMode < THINKING_OPTIONS.length - 1) {
        thinkingMode++;
        console.warn("Thinking форматы кабыл алынган жок, кийинкиси сыналат:", thinkingMode);
        continue;
      }
      throw err;
    }
  }
  const candidate = data.candidates?.[0];
  const translation = (candidate?.content?.parts?.filter((p) => p.text).map((p) => p.text).join("") || "").trim();
  if (!translation) throw new Error("Котормо түзүлгөн жок");
  if (candidate?.finishReason === "MAX_TOKENS") {
    const e = new Error("Котормо үзүлүп калды");
    e.tooBig = true;
    throw e;
  }
  return translation;
}

async function translateChunkRobust(text, sourceLang, job, depth = 0) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3 && !job.stop; attempt++) {
    try {
      return await translateChunkOnce(text, sourceLang, job.controller?.signal);
    } catch (err) {
      if (err.cancelled) return null;
      lastErr = err;
      job.note = err.message.slice(0, 160);
      job.updatedAt = Date.now();
      if (err.tooBig) break;
      await sleep(2000 * (attempt + 1));
    }
  }
  if (!job.stop && lastErr?.tooBig && text.length > 1500 && depth < 3) {
    const parts = splitTextIntoChunks(text, Math.ceil(text.length / 2) + 200);
    if (parts.length > 1) {
      const out = [];
      for (const part of parts) {
        const t = await translateChunkRobust(part, sourceLang, job, depth + 1);
        if (t === null) return null;
        out.push(t);
      }
      return out.join("\n\n");
    }
  }
  return null;
}

async function runTranslateJob(job) {
  let next = 0;
  // Ачкыч көп болсо, катар которулуучу бөлүк да көп болот (.env: TRANSLATE_CONCURRENCY менен өзгөртсө болот)
  const CONCURRENCY = Number(process.env.TRANSLATE_CONCURRENCY) || Math.min(8, Math.max(3, 3 * GEMINI_API_KEYS.length));
  const worker = async () => {
    while (!job.stop) {
      const i = next++;
      if (i >= job.chunks.length) return;
      job.active++;
      try {
        const t = await translateChunkRobust(job.chunks[i], job.sourceLang, job);
        if (job.stop && t === null) return;
        job.parts[i] = t === null ? false : t;
        // Эч бир бөлүк которулбай, катары менен ката кете берсе — "илинип" турбай, ката көрсөтүп токтотобуз
        if (t === null) job.failStreak = (job.failStreak || 0) + 1;
        else { job.failStreak = 0; job.ok = (job.ok || 0) + 1; }
        if (!job.ok && job.failStreak >= 6 && !job.stop) {
          job.aborted = true;
          job.stop = true;
          try { job.controller?.abort(); } catch {}
        }
      } catch (err) {
        job.parts[i] = false;
        job.note = String(err.message || err).slice(0, 160);
      } finally {
        job.active--;
        job.done++;
        job.updatedAt = Date.now();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    job.status = job.aborted ? "error" : job.stop ? "stopped" : "done";
    if (job.aborted) job.note = "Gemini жооп бербей жатат: " + (job.note || "белгисиз ката");
  } catch (err) {
    console.error("Которуу жумушу катасы:", err);
    job.status = "error";
    job.note = String(err.message || err).slice(0, 160);
  }
  job.chunks = null; // эс тутумду бошотобуз
  job.updatedAt = Date.now();
}

function stopTranslateJob(job) {
  job.stop = true;
  try { job.controller?.abort(); } catch {}
  if (job.status === "running") job.status = "stopped";
  job.updatedAt = Date.now();
}

function publicJob(job, includeParts) {
  const out = {
    id: job.id,
    status: job.status,
    done: job.done,
    total: job.total,
    active: job.active,
    note: job.note,
  };
  if (includeParts || job.status !== "running") out.parts = job.parts;
  return out;
}

app.post("/api/translate-job", jobGuard, async (req, res) => {
  try {
    const { text, sourceLang } = req.body || {};
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "text талаасы керек" });
    }
    if (text.length > 3_000_000) {
      return res.status(400).json({ error: "Текст өтө чоң (максимум 3 миллион белги)" });
    }

    for (const j of translateJobs.values()) {
      if (j.userId === req.userId && j.status === "running" && Date.now() - j.updatedAt > 10 * 60 * 1000) {
        stopTranslateJob(j); // илинип калган жумуш — токтотуп, жаңысын баштоого уруксат беребиз
      }
      if (j.userId === req.userId && j.status === "running") {
        return res.status(409).json({ error: "Сизде которуу ишин жүрүп жатат.", jobId: j.id });
      }
    }

    const chunks = splitTextIntoChunks(text, 4000);
    // Ар 8 бөлүк = чаттын 1 сурамы
    const units = Math.ceil(chunks.length / 8);
    let charged = 0;
    let lastCheck = null;
    for (let k = 0; k < units; k++) {
      lastCheck = checkAndIncrement(req.userId, "chat");
      if (!lastCheck.allowed) break;
      charged++;
    }
    if (charged < units) {
      for (let k = 0; k < charged; k++) refund(req.userId, "chat");
      return res.status(429).json({
        error: `Бул китепке ${units} сурам керек, бирок күндүк чегиңиз жетпейт (${lastCheck?.limit}). Кичирээк бөлүп которуңуз же планыңызды жогорулатыңыз.`,
        usage: lastCheck,
      });
    }

    const job = {
      id: crypto.randomUUID(),
      userId: req.userId,
      status: "running",
      sourceLang: sourceLang || null,
      chunks,
      parts: new Array(chunks.length).fill(null),
      total: chunks.length,
      done: 0,
      active: 0,
      note: "",
      stop: false,
      controller: new AbortController(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    translateJobs.set(job.id, job);
    runTranslateJob(job).catch((e) => console.error(e));

    res.json({ jobId: job.id, total: job.total, usage: lastCheck });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

app.get("/api/translate-job/active", jobGuard, (req, res) => {
  let latest = null;
  for (const j of translateJobs.values()) {
    if (j.userId === req.userId && (!latest || j.createdAt > latest.createdAt)) latest = j;
  }
  res.json({ jobId: latest ? latest.id : null });
});

app.get("/api/translate-job/:id", jobGuard, (req, res) => {
  const job = translateJobs.get(req.params.id);
  if (!job || job.userId !== req.userId) return res.status(404).json({ error: "Жумуш табылган жок" });
  res.json(publicJob(job, req.query.full === "1"));
});

app.post("/api/translate-job/:id/stop", jobGuard, (req, res) => {
  const job = translateJobs.get(req.params.id);
  if (!job || job.userId !== req.userId) return res.status(404).json({ error: "Жумуш табылган жок" });
  stopTranslateJob(job);
  res.json({ ok: true });
});

// --- Ачык китеп издөө: ЖАЛГЫЗ мыйзамдуу ачык булактардан (автордук укугу бүткөн же ачык жеткиликтүү китептер) ---
// Булактар: Project Gutenberg (gutendex.com) жана Open Library'нин "public scan" китептери (Internet Archive).
const bookGuard = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  message: { error: "Өтө көп сурам. Бир аздан кийин кайра аракет кылыңыз." },
});

const BOOK_HOSTS = ["gutenberg.org", "archive.org"];
function isAllowedBookHost(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    return BOOK_HOSTS.some((d) => h === d || h.endsWith("." + d));
  } catch {
    return false;
  }
}

const OL_LANG = { en: "eng", ru: "rus", ky: "kir", tr: "tur", ar: "ara", de: "ger", fr: "fre", es: "spa", kk: "kaz", uz: "uzb" };

async function searchGutenberg(q, lang) {
  const url = `https://gutendex.com/books?search=${encodeURIComponent(q)}` + (lang !== "any" ? `&languages=${encodeURIComponent(lang)}` : "");
  const r = await fetchWithTimeout(url, { headers: { "User-Agent": "TundukBookSearch/1.0" } }, 12000);
  if (!r.ok) throw new Error("Gutenberg " + r.status);
  const data = await r.json();
  return (data.results || []).slice(0, 10).map((b) => {
    const f = b.formats || {};
    const files = [];
    const pick = (label, key) => {
      const k = Object.keys(f).find((x) => x.startsWith(key));
      if (k) files.push({ label, url: f[k] });
    };
    pick("PDF", "application/pdf");
    pick("EPUB", "application/epub+zip");
    pick("TXT", "text/plain");
    return {
      source: "Project Gutenberg",
      title: b.title,
      author: (b.authors && b.authors[0] && b.authors[0].name) || "",
      lang: (b.languages || []).join(", "),
      files,
    };
  }).filter((b) => b.files.length > 0);
}

async function archiveFiles(id) {
  const r = await fetchWithTimeout(`https://archive.org/metadata/${encodeURIComponent(id)}`, { headers: { "User-Agent": "TundukBookSearch/1.0" } }, 10000);
  if (!r.ok) return [];
  const m = await r.json();
  const files = m.files || [];
  const out = [];
  const mk = (label, f) => out.push({ label, url: `https://archive.org/download/${encodeURIComponent(id)}/${f.name.split("/").map(encodeURIComponent).join("/")}` });
  const pdf = files.find((f) => /\.pdf$/i.test(f.name) && !/_text\.pdf$/i.test(f.name)) || files.find((f) => /\.pdf$/i.test(f.name));
  if (pdf) mk("PDF", pdf);
  const epub = files.find((f) => /\.epub$/i.test(f.name));
  if (epub) mk("EPUB", epub);
  const txt = files.find((f) => /_djvu\.txt$/i.test(f.name));
  if (txt) mk("TXT", txt);
  return out;
}

async function searchOpenLibrary(q, lang) {
  const l = OL_LANG[lang];
  const url =
    `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&has_fulltext=true&limit=15` +
    `&fields=key,title,author_name,first_publish_year,language,ia,ebook_access` +
    (l ? `&language=${l}` : "");
  const r = await fetchWithTimeout(url, { headers: { "User-Agent": "TundukBookSearch/1.0" } }, 12000);
  if (!r.ok) throw new Error("OpenLibrary " + r.status);
  const data = await r.json();
  const docs = (data.docs || []).filter((d) => d.ebook_access === "public" && Array.isArray(d.ia) && d.ia.length).slice(0, 8);
  const settled = await Promise.allSettled(docs.map((d) => archiveFiles(d.ia[0])));
  const out = [];
  docs.forEach((d, i) => {
    const files = settled[i].status === "fulfilled" ? settled[i].value : [];
    if (files.length === 0) return;
    out.push({
      source: "Internet Archive / Open Library",
      title: d.title,
      author: (d.author_name && d.author_name[0]) || "",
      lang: (d.language || []).slice(0, 3).join(", "),
      year: d.first_publish_year || null,
      files,
    });
  });
  return out;
}

app.get("/api/book-search", bookGuard, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 150);
    const lang = String(req.query.lang || "any").slice(0, 5);
    if (!q) return res.status(400).json({ error: "q талаасы керек" });

    const [g, o] = await Promise.allSettled([searchGutenberg(q, lang), searchOpenLibrary(q, lang)]);
    const results = [
      ...(g.status === "fulfilled" ? g.value : []),
      ...(o.status === "fulfilled" ? o.value : []),
    ];
    if (g.status === "rejected") console.warn("Gutenberg издөө катасы:", g.reason?.message);
    if (o.status === "rejected") console.warn("OpenLibrary издөө катасы:", o.reason?.message);

    res.json({
      results,
      moreUrl: `https://openlibrary.org/search?q=${encodeURIComponent(q)}`,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// Жүктөө проксиси: ЖАЛГЫЗ ачык булактардын домендерине уруксат (gutenberg.org, archive.org)
app.get("/api/book-download", bookGuard, async (req, res) => {
  try {
    const url = String(req.query.url || "");
    const asZip = req.query.zip === "1";
    if (!isAllowedBookHost(url)) {
      return res.status(400).json({ error: "Бул булактан жүктөөгө уруксат жок" });
    }

    let cur = url;
    let resp = null;
    for (let hop = 0; hop < 6; hop++) {
      resp = await fetchWithTimeout(cur, { redirect: "manual", headers: { "User-Agent": "TundukBookFetcher/1.0" } }, 60000);
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get("location");
        if (!loc) break;
        cur = new URL(loc, cur).toString();
        if (!isAllowedBookHost(cur)) return res.status(400).json({ error: "Бул булактан жүктөөгө уруксат жок" });
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) return res.status(502).json({ error: "Файл жүктөлгөн жок" });

    const MAX = 150 * 1024 * 1024;
    const len = Number(resp.headers.get("content-length") || 0);
    if (len > MAX) return res.status(413).json({ error: "Файл өтө чоң (максимум 150 МБ)" });

    let baseName = decodeURIComponent(new URL(cur).pathname.split("/").pop() || "kitep");
    baseName = baseName.replace(/[^\w.\-() ]+/g, "_").slice(0, 100) || "kitep";

    if (asZip) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > MAX) return res.status(413).json({ error: "Файл өтө чоң (максимум 150 МБ)" });
      const zip = new AdmZip();
      zip.addFile(baseName, buf);
      const out = zip.toBuffer();
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${baseName}.zip"`);
      return res.send(out);
    }

    res.setHeader("Content-Type", resp.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${baseName}"`);
    if (len) res.setHeader("Content-Length", String(len));
    Readable.fromWeb(resp.body).pipe(res);
  } catch (err) {
    console.error("Китеп жүктөө катасы:", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Жүктөө катасы" });
  }
});

// --- Кагаз китептин сүрөтүнөн (же сканерленген PDF бетинен) текстти окуу (OCR) ---
const ocrGuard = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 800,
  message: { error: "Өтө көп сурам. Бир аздан кийин кайра аракет кылыңыз." },
});
const ocrCounters = new Map(); // userId -> сурам саны

app.post("/api/ocr-image", ocrGuard, async (req, res) => {
  try {
    const { imageBase64, mimeType } = req.body || {};
    if (!imageBase64 || typeof imageBase64 !== "string" || !/^image\/(jpeg|png|webp)$/.test(mimeType || "")) {
      return res.status(400).json({ error: "imageBase64 жана mimeType (jpeg/png/webp) керек" });
    }
    if (imageBase64.length > 12_000_000) {
      return res.status(400).json({ error: "Сүрөт өтө чоң" });
    }

    // Ар 8 сүрөт = чаттын 1 сурамы
    const count = ocrCounters.get(req.userId) || 0;
    ocrCounters.set(req.userId, count + 1);
    let check = null;
    if (count % 8 === 0) {
      check = checkAndIncrement(req.userId, "chat");
      if (!check.allowed) {
        return res.status(429).json({
          error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
          usage: check,
        });
      }
    }

    let data;
    try {
      data = await geminiFetch("gemini-3.6-flash", {
        contents: [
          {
            role: "user",
            parts: [
              {
                text:
                  "Бул китептин барагынын сүрөтү. Андагы бардык текстти так көчүрүп жаз (OCR). " +
                  "Которбо, кыскартпа, кошпо, түшүндүрбө. Абзацтарды (бош сап менен) жана баш сөздөрдү сакта. " +
                  "Баракчанын номерин, колонтитулду жана сүрөт астындагы эмес жазууларды киргизбе. " +
                  "Эгер сөз сабдын аягында сызыкча менен бөлүнсө, аны бириктирип жаз. " +
                  "Жообуңда ТАПТАКЫР барактагы текст гана болсун. Текст жок болсо, бош жооп бер.",
              },
              { inlineData: { mimeType, data: imageBase64 } },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: 8000, temperature: 0 },
      });
    } catch (e) {
      console.error("OCR катасы:", e.message);
      return res.status(502).json({ error: "Текст окуу кызматы жооп берген жок" });
    }

    const text = (
      data.candidates?.[0]?.content?.parts?.filter((p) => p.text).map((p) => p.text).join("") || ""
    ).trim();

    res.json({ text, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Pollinations.ai аркылуу бир сүрөт жаратуучу жардамчы функция (толук акысыз, ачкыч талап кылбайт) ---
// Эскертүү: Gemini'дин сүрөт-генерация модели (gemini-3.1-flash-image) акысыз тарифте
// жок болгондуктан (ал акы төлөнүүчү гана), сахна сүрөттөрүн Pollinations.ai'дан алабыз.
async function generateImageDataUrl(prompt) {
  const encodedPrompt = encodeURIComponent(prompt);
  const seed = Math.floor(Math.random() * 1_000_000);
  const url = `https://image.pollinations.ai/prompt/${encodedPrompt}?width=768&height=1344&nologo=true&seed=${seed}`;

  const MAX_ATTEMPTS = 4;
  let lastError;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const response = await fetch(url);

    if (response.ok) {
      const arrayBuffer = await response.arrayBuffer();
      const base64 = Buffer.from(arrayBuffer).toString("base64");
      const contentType = response.headers.get("content-type") || "image/jpeg";
      return `data:${contentType};base64,${base64}`;
    }

    lastError = new Error("Pollinations катасы: " + response.status);

    if (response.status === 429 || response.status === 503) {
      // Ашыкча жүктөлгөндө: 2с, 4с, 8с деп күтүп, кайра аракет кылабыз
      const delayMs = 2000 * Math.pow(2, attempt);
      console.warn(
        `Pollinations ${response.status} — ${delayMs / 1000}с күтүп, кайра аракет кылам (${attempt + 1}/${MAX_ATTEMPTS})`
      );
      await sleep(delayMs);
      continue;
    }

    // 429/503 эмес башка ката болсо, кайталабай токтоосуз ыргыт
    throw lastError;
  }

  throw lastError;
}

// --- Видео сахналары: ырды сахналарга бөлүп, ар бирине сүрөт тартат ---
app.post("/api/video-scenes", async (req, res) => {
  try {
    const { lyrics } = req.body;
    if (!lyrics || typeof lyrics !== "string" || lyrics.trim().length < 5) {
      return res.status(400).json({ error: "Ыр тексти керек (лирика)" });
    }
    if (isBlockedPrompt(lyrics)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }

    const check = checkAndIncrement(req.userId, "video");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк видео чегине жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const lines = lyrics
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const MAX_SCENES = 8;
    const selectedLines = lines.slice(0, MAX_SCENES);
    const secondsPerScene = 4;

    const scenes = [];
    for (const line of selectedLines) {
      const imagePrompt = `Ыр саптарына негизделген атмосфералуу, кинематографиялык сүрөт тарт (вертикалдуу форматта, 9:16): "${line}". Реалисттик, жогорку сапаттагы визуал.`;
      try {
        const imageDataUrl = await generateImageDataUrl(imagePrompt);
        scenes.push({ lyricLine: line, imageDataUrl });
      } catch (e) {
        console.error("Сахна сүрөтүн тартуу катасы:", e.message);
      }
      await sleep(3000); // мүнөттүк лимитке урунбоо үчүн кичине тыныгуу
    }

    if (scenes.length === 0) {
      return res.status(502).json({ error: "Сахналар түзүлгөн жок, кайра аракет кылыңыз." });
    }

    res.json({ scenes, secondsPerScene, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Мультик каармандарынын турукту стил сүрөттөмөлөрү (сахна сайын бирдей келип турушу үчүн) ---
const CARTOON_CHARACTER_STYLES = {
  wolf_hare: {
    label: "Карышкыр менен коён",
    styleTag:
      "classic hand-drawn Soviet-style chase cartoon, two recurring characters: a lanky, mischievous grey wolf wearing a striped sailor shirt and flared trousers, and a clever, quick little hare in a red vest — same exact character designs in every scene, slapstick comedic chase, exaggerated expressions, vibrant flat colors, dynamic action poses, classic 2D animation cel-shading, no text or watermark",
  },
  cat_mouse: {
    label: "Мышык менен чычкан",
    styleTag:
      "classic hand-drawn slapstick chase cartoon, two recurring characters: a clumsy grey house cat and a small, clever brown mouse — same exact character designs in every scene, comedic traps and chases, exaggerated expressions, bright flat colors, dynamic action poses, classic 2D animation cel-shading, no text or watermark",
  },
};

// --- Gemini аркылуу окуяны N сахнага бөлүүчү жардамчы функция ---
async function breakStoryIntoScenes(story, sceneCount) {
  const prompt =
    `Төмөнкү окуянын синопсисине негизделип, так ${sceneCount} кыска мультфильм сахнасын түз. ` +
    `Ар бир сахна — бир гана эрекет/окуя (кубалоо, тузак, күлкүлүү кырсык ж.б.), 1-2 сүйлөм, кыргызча. ` +
    `Жооп ТАПТАКЫР JSON массив түрүндө гана бол, башка эч нерсе жазба: ["сахна 1 сүрөттөмөсү", "сахна 2 сүрөттөмөсү", ...]\n\n` +
    `Окуянын синопсиси: ${story}`;

  const data = await geminiFetch("gemini-3.6-flash", {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "ARRAY",
        items: { type: "STRING" },
      },
    },
  });

  const raw =
    data.candidates?.[0]?.content?.parts
      ?.filter((p) => p.text)
      .map((p) => p.text)
      .join("") || "[]";

  const cleaned = raw.replace(/```json|```/g, "").trim();
  let sceneDescriptions;
  try {
    sceneDescriptions = JSON.parse(cleaned);
  } catch (e) {
    // Кайра аракет: кээде модель кош тырмакчанын ордуна жалгыз тырмакча
    // колдонот — аны JSON'го ылайыкташтырып, дагы бир жолу талдап көрөбүз.
    try {
      const repaired = cleaned.replace(/'([^']*)'/g, (_, s) => `"${s}"`);
      sceneDescriptions = JSON.parse(repaired);
    } catch (e2) {
      throw new Error("Сахналарды талдоо катасы: " + e.message);
    }
  }
  if (!Array.isArray(sceneDescriptions) || sceneDescriptions.length === 0) {
    throw new Error("Сахналар түзүлгөн жок");
  }
  return sceneDescriptions.slice(0, sceneCount);
}

// --- Мультик сахналары: окуяну сахналарга бөлүп, ар бирине бирдей стилде сүрөт тартат ---
app.post("/api/cartoon-scenes", async (req, res) => {
  try {
    const { story, characters } = req.body;
    if (!story || typeof story !== "string" || story.trim().length < 5) {
      return res.status(400).json({ error: "Окуянын синопсиси керек" });
    }
    if (isBlockedPrompt(story)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }

    const charKey = CARTOON_CHARACTER_STYLES[characters] ? characters : "wolf_hare";
    const charStyle = CARTOON_CHARACTER_STYLES[charKey];

    const check = checkAndIncrement(req.userId, "video");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк видео чегине жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const MAX_SCENES = 8;
    const secondsPerScene = 4;

    let sceneDescriptions;
    try {
      sceneDescriptions = await breakStoryIntoScenes(story, MAX_SCENES);
    } catch (e) {
      console.error("Сахналарга бөлүү катасы:", e.message);
      return res.status(502).json({ error: "Окуяны сахналарга бөлүү мүмкүн болбоду, кайра аракет кылыңыз." });
    }

    const scenes = [];
    for (const desc of sceneDescriptions) {
      const imagePrompt = `${charStyle.styleTag}. Scene: ${desc}. Vertical format 9:16, high quality animation frame.`;
      try {
        const imageDataUrl = await generateImageDataUrl(imagePrompt);
        scenes.push({ lyricLine: desc, imageDataUrl });
      } catch (e) {
        console.error("Мультик сахна сүрөтүн тартуу катасы:", e.message);
      }
      await sleep(3000); // мүнөттүк лимитке урунбоо үчүн кичине тыныгуу
    }

    if (scenes.length === 0) {
      return res.status(502).json({ error: "Сахналар түзүлгөн жок, кайра аракет кылыңыз." });
    }

    res.json({ scenes, secondsPerScene, characterLabel: charStyle.label, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Hugging Face акысыз Inference API аркылуу кыска видео-клип жаратуучу функция ---
// ЭСКЕРТҮҮ: Иштеши үчүн .env файлына HF_API_KEY кошуу керек.
// Акысыз ачкычты https://huggingface.co/settings/tokens дарегинен алса болот.
// Сапат чектелген: 2-4 секунддук, төмөн резолюциядагы клиптер (акысыз моделдин чеги).
async function generateVideoClip(prompt) {
  if (HF_API_KEYS.length === 0) {
    throw new Error("HF_API_KEY коюлган эмес — акысыз видео-генерация иштебейт");
  }

  const model = process.env.HF_VIDEO_MODEL || "damo-vilab/text-to-video-ms-1.7b";
  let lastError;

  for (let attempt = 0; attempt < HF_API_KEYS.length; attempt++) {
    const key = HF_API_KEYS[activeHfKeyIndex];
    const response = await fetch(`https://api-inference.huggingface.co/models/${model}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ inputs: prompt }),
    });

    if (response.ok) {
      const contentType = response.headers.get("content-type") || "video/mp4";
      const arrayBuffer = await response.arrayBuffer();
      const base64 = Buffer.from(arrayBuffer).toString("base64");
      return `data:${contentType};base64,${base64}`;
    }

    const status = response.status;
    const errText = await response.text();
    lastError = new Error("Hugging Face видео катасы: " + errText);

    if (status === 429 || status === 503) {
      const nextIndex = (activeHfKeyIndex + 1) % HF_API_KEYS.length;
      console.warn(
        `HF ачкыч #${activeHfKeyIndex + 1} квотага жетти (${status}). ` +
          (HF_API_KEYS.length > 1
            ? `Ачкыч #${nextIndex + 1}гө которулду.`
            : `Бирок башка ачкыч жок.`)
      );
      activeHfKeyIndex = nextIndex;
      continue; // кийинки ачкыч менен кайра аракет кыл
    }

    // 429/503 эмес башка ката болсо, ротациялоонун кереги жок — токтоосуз ыргыт
    throw lastError;
  }

  throw lastError;
}

// --- Мультик видео-клиптери: окуяну сахналарга бөлүп, ар бирине кыска видео жаратат ---
app.post("/api/cartoon-clips", async (req, res) => {
  try {
    if (HF_API_KEYS.length === 0) {
      return res.status(503).json({
        error: "Акысыз видео-генерация күйгүзүлгөн эмес (HF_API_KEY жок). .env файлына кошуп кайра иштетиңиз.",
      });
    }

    const { story, characters } = req.body;
    if (!story || typeof story !== "string" || story.trim().length < 5) {
      return res.status(400).json({ error: "Окуянын синопсиси керек" });
    }
    if (isBlockedPrompt(story)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }

    const charKey = CARTOON_CHARACTER_STYLES[characters] ? characters : "wolf_hare";
    const charStyle = CARTOON_CHARACTER_STYLES[charKey];

    const check = checkAndIncrement(req.userId, "video");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк видео чегине жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    // Клиптер акырын жана кымбат чыгат — сахна санын аз кармайбыз
    const MAX_CLIPS = 4;

    let sceneDescriptions;
    try {
      sceneDescriptions = await breakStoryIntoScenes(story, MAX_CLIPS);
    } catch (e) {
      console.error("Сахналарга бөлүү катасы:", e.message);
      return res.status(502).json({ error: "Окуяны сахналарга бөлүү мүмкүн болбоду, кайра аракет кылыңыз." });
    }

    const clips = [];
    for (const desc of sceneDescriptions) {
      const clipPrompt = `${charStyle.styleTag}. Short action: ${desc}`;
      try {
        const videoDataUrl = await generateVideoClip(clipPrompt);
        clips.push({ lyricLine: desc, videoDataUrl });
      } catch (e) {
        console.error("Видео-клип жаратуу катасы:", e.message);
      }
    }

    if (clips.length === 0) {
      return res.status(502).json({
        error: "Клип түзүлгөн жок. Акысыз модель азыр жеткиликсиз болушу мүмкүн (өтө көп суроо же 'model loading' абалы) — бир аздан кийин кайра аракет кылыңыз.",
      });
    }

    res.json({ clips, characterLabel: charStyle.label, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Обложка (YouTube thumbnail) үчүн сүрөт-генерация промпту түзүү ---
// ЭСКЕРТҮҮ: бул эндпоинт сүрөттү өзү тартпайт — image-генерация моделине
// (Midjourney, Stable Diffusion ж.б.) берүүгө ылайыктуу, англисче, деталдуу
// промпт-текст кайтарат. Колдонуучу аны копия кылып, каалаган куралда колдоно алат.
app.post("/api/thumbnail", async (req, res) => {
  try {
    const { title, author } = req.body;
    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "title талаасы керек" });
    }
    if (isBlockedPrompt(title)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }

    const check = checkAndIncrement(req.userId, "chat");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const promptRequest =
      `Сен YouTube видеолору үчүн "thumbnail" (обложка) сүрөттөрүнүн промптарын жазган ` +
      `профессионал дизайнерсиң. Видеонун аталышы: "${title}"` +
      (author ? `, автору: "${author}"` : "") +
      `. Ушул видеого ылайыктуу, көзгө урунарлык, жогорку CTR камсыз кылган YouTube ` +
      `thumbnail сүрөтү үчүн, англис тилинде, image-генерация моделине берүүгө ылайыктуу, ` +
      `деталдуу бир сүрөттөмө-промпт жаз (композиция, түстөр, текст жайгашуусу, стиль). ` +
      `Жооп ТАПТАКЫР ошол промпттун өзү гана болсун — тырмакчасыз, түшүндүрмөсүз, башка эч нерсе жазба.`;

    let data;
    try {
      data = await geminiFetch("gemini-3.6-flash", {
        contents: [{ parts: [{ text: promptRequest }] }],
        generationConfig: { maxOutputTokens: 500 },
      });
    } catch (e) {
      console.error("Обложка промпту катасы:", e.message);
      return res.status(502).json({ error: "Обложка кызматы жооп берген жок" });
    }

    const prompt = (
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => p.text)
        .map((p) => p.text)
        .join(" ") || ""
    ).trim();

    if (!prompt) {
      return res.status(502).json({ error: "Обложка промпту түзүлгөн жок" });
    }

    res.json({ prompt, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Видео үчүн YouTube аталышы жана сүрөттөмөсүн (SEO) сунуштоо ---
app.post("/api/youtube-info", async (req, res) => {
  try {
    const { title, author } = req.body;
    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "title талаасы керек" });
    }
    if (isBlockedPrompt(title)) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }

    const check = checkAndIncrement(req.userId, "chat");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const promptRequest =
      `Сен YouTube SEO боюнча адисисиң. Видеонун болжолдуу темасы: "${title}"` +
      (author ? `, автору: "${author}"` : "") +
      `. Ушул видео үчүн: 1) көңүл бурдурган, издөөдө жогору чыгуучу YouTube аталышын ` +
      `(title), 2) 2-4 сүйлөмдөн турган, негизги издөө сөздөрүн (keywords) камтыган ` +
      `сүрөттөмөнү (description) кыргызча түз. Жообуңду ТАПТАКЫР төмөнкү JSON форматта ` +
      `бер, башка эч нерсе жазба: {"title": "...", "description": "..."}`;

    let data;
    try {
      data = await geminiFetch("gemini-3.6-flash", {
        contents: [{ parts: [{ text: promptRequest }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              title: { type: "STRING" },
              description: { type: "STRING" },
            },
            required: ["title", "description"],
          },
        },
      });
    } catch (e) {
      console.error("YouTube info катасы:", e.message);
      return res.status(502).json({ error: "SEO кызматы жооп берген жок" });
    }

    const raw =
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => p.text)
        .map((p) => p.text)
        .join("") || "{}";

    let info;
    try {
      info = JSON.parse(raw.replace(/```json|```/g, "").trim());
    } catch (e) {
      console.error("YouTube info JSON талдоо катасы:", e.message, raw);
      return res.status(502).json({ error: "Маалымат түзүлгөн жок, кайра аракет кылыңыз." });
    }

    if (!info.title || !info.description) {
      return res.status(502).json({ error: "Маалымат толук эмес түзүлдү" });
    }

    res.json({ title: info.title, description: info.description, usage: check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Колдонуучунун учурдагы лимиттерин алуу ---
// --- Убактылуу: өз userId'ңизди билүү үчүн. ENABLE_MY_ID=1 болгондо гана иштейт. Колдонуп бүткөндөн кийин өчүрүңүз. ---
if (process.env.ENABLE_MY_ID === "1") {
  app.get("/api/my-id", (req, res) => {
    res.json({ userId: req.userId });
  });
}

app.get("/api/usage", (req, res) => {
  try {
    res.json(getUsage(req.userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- Админ: колдонуучунун планын өзгөртүү (мис. акы төлөнгөн план) ---
app.post("/api/admin/set-tier", adminGuard, (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (typeof adminKey !== "string" || !timingSafeEqualStr(adminKey, process.env.ADMIN_KEY)) {
      return res.status(403).json({ error: "Уруксат жок" });
    }
    const { userId, tier } = req.body;
    if (!userId || !tier || !PLANS[tier]) {
      return res.status(400).json({ error: "userId жана туура tier керек" });
    }
    setTier(userId, tier, PLANS[tier].durationDays);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Сервердик ката" });
  }
});


// --- Instagram жана YouTube өстүрүү: аналитика + AI план + (каалоо боюнча) Reels жарыялоо ---
// .env: YT_API_KEY (YouTube Data API), IG_USER_ID + IG_ACCESS_TOKEN (Instagram Graph API, Business/Creator аккаунт).
// Жасалма подписчик/лайк сатып алуу же бот аркылуу follow/unfollow жок — алар аккаунтту бөгөттөтөт.
async function growthStats(ytHandle) {
  const stats = {};
  try {
    if (process.env.YT_API_KEY && ytHandle) {
      const h = ytHandle.startsWith("@") ? ytHandle : "@" + ytHandle;
      const r = await fetch(`https://www.googleapis.com/youtube/v3/channels?part=statistics&forHandle=${encodeURIComponent(h)}&key=${process.env.YT_API_KEY}`);
      const st = (await r.json()).items?.[0]?.statistics;
      if (st) stats.youtube = { subscribers: st.subscriberCount, views: st.viewCount, videos: st.videoCount };
    }
    if (process.env.IG_USER_ID && process.env.IG_ACCESS_TOKEN) {
      const base = `https://graph.facebook.com/v21.0/${process.env.IG_USER_ID}`;
      const t = `access_token=${process.env.IG_ACCESS_TOKEN}`;
      const a = await (await fetch(`${base}?fields=followers_count,media_count&${t}`)).json();
      const m = await (await fetch(`${base}/media?fields=caption,like_count,comments_count,media_type,timestamp&limit=10&${t}`)).json();
      if (a.followers_count !== undefined) {
        stats.instagram = {
          followers: a.followers_count,
          posts: a.media_count,
          recent: (m.data || []).map((x) => ({ type: x.media_type, likes: x.like_count, comments: x.comments_count, at: x.timestamp })),
        };
      }
    }
  } catch (e) {
    console.warn("growthStats:", e.message);
  }
  return stats;
}

app.post("/api/growth-plan", async (req, res) => {
  try {
    const { platform = "both", niche, goal, ytHandle } = req.body;
    if (!niche || typeof niche !== "string" || !niche.trim()) {
      return res.status(400).json({ error: "niche талаасы керек" });
    }
    if (isBlockedPrompt(niche) || (goal && isBlockedPrompt(String(goal)))) {
      return res.status(400).json({ error: "Бул сурам эрежелерге каршы келет." });
    }
    const check = checkAndIncrement(req.userId, "chat");
    if (!check.allowed) {
      return res.status(429).json({
        error: `Күндүк чегиңизге жеттиңиз (${check.limit}). Планыңызды жогорулатсаңыз болот.`,
        usage: check,
      });
    }

    const stats = await growthStats(typeof ytHandle === "string" ? ytHandle.slice(0, 60) : "");
    const prompt =
      `Сен Instagram жана YouTube өстүрүү боюнча адиссиң. Платформа: ${platform}. Багыт (ниша): "${niche}". ` +
      (goal ? `Максат: "${String(goal).slice(0, 200)}". ` : "") +
      (Object.keys(stats).length ? `Азыркы көрсөткүчтөр (JSON): ${JSON.stringify(stats)}. ` : "Азырынча көрсөткүчтөр берилген жок. ") +
      `Кыргызча жооп бер. 1) summary: абалды кыскача талдоо (2-3 сүйлөм), 2) actions: активдүүлүктү жана подписчикти көбөйтүүчү 5 конкреттүү иш, ` +
      `3) calendar: 7 күнгө контент план — ар күнгө бирден (platform: instagram/youtube, format: Reels/Shorts/Video, hook: алгачкы 3 секунддагы сөз, ` +
      `script: кыска сценарий, caption: жазуу, hashtags: 8-12 хэштег, time: жарыялоого эң жакшы убакыт). Жасалма подписчик же бот сунуштаба.`;

    const data = await geminiFetch("gemini-3.6-flash", {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            summary: { type: "STRING" },
            actions: { type: "ARRAY", items: { type: "STRING" } },
            calendar: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  day: { type: "STRING" }, platform: { type: "STRING" }, format: { type: "STRING" },
                  hook: { type: "STRING" }, script: { type: "STRING" }, caption: { type: "STRING" },
                  hashtags: { type: "STRING" }, time: { type: "STRING" },
                },
                required: ["day", "platform", "format", "hook", "script", "caption", "hashtags", "time"],
              },
            },
          },
          required: ["summary", "actions", "calendar"],
        },
      },
    });
    const raw = data.candidates?.[0]?.content?.parts?.filter((p) => p.text).map((p) => p.text).join("") || "{}";
    let plan;
    try {
      plan = JSON.parse(raw.replace(/```json|```/g, "").trim());
    } catch {
      refund(req.userId, "chat");
      return res.status(502).json({ error: "План түзүлгөн жок, кайра аракет кылыңыз." });
    }
    res.json({ plan, stats, usage: check });
  } catch (err) {
    console.error("growth-plan:", err.message);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// Админ: Instagram'га Reels жарыялоо (videoUrl — интернеттен ачык жеткиликтүү MP4 шилтеме болушу керек)
app.post("/api/instagram-publish", adminGuard, async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (typeof adminKey !== "string" || !timingSafeEqualStr(adminKey, process.env.ADMIN_KEY)) {
      return res.status(403).json({ error: "Уруксат жок" });
    }
    if (!process.env.IG_USER_ID || !process.env.IG_ACCESS_TOKEN) {
      return res.status(400).json({ error: "IG_USER_ID жана IG_ACCESS_TOKEN .env'де жок" });
    }
    const { videoUrl, caption } = req.body;
    if (typeof videoUrl !== "string" || !/^https:\/\//.test(videoUrl)) {
      return res.status(400).json({ error: "videoUrl https:// менен башталган ачык шилтеме болушу керек" });
    }
    const base = `https://graph.facebook.com/v21.0/${process.env.IG_USER_ID}`;
    const t = process.env.IG_ACCESS_TOKEN;
    const c = await (await fetch(`${base}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ media_type: "REELS", video_url: videoUrl, caption: String(caption || "").slice(0, 2200), access_token: t }),
    })).json();
    if (!c.id) return res.status(502).json({ error: c.error?.message || "Контейнер түзүлгөн жок" });
    let status = "";
    for (let i = 0; i < 24; i++) {
      await sleep(5000);
      const s = await (await fetch(`https://graph.facebook.com/v21.0/${c.id}?fields=status_code&access_token=${t}`)).json();
      status = s.status_code;
      if (status === "FINISHED" || status === "ERROR") break;
    }
    if (status !== "FINISHED") return res.status(502).json({ error: `Видео даярдалган жок (${status || "timeout"})` });
    const p = await (await fetch(`${base}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ creation_id: c.id, access_token: t }),
    })).json();
    if (!p.id) return res.status(502).json({ error: p.error?.message || "Жарыяланган жок" });
    res.json({ success: true, mediaId: p.id });
  } catch (err) {
    console.error("instagram-publish:", err.message);
    res.status(500).json({ error: "Сервердик ката" });
  }
});

// --- SPA fallback: белгисиз GET сурамдарды index.html'ге багыттоо ---
app.get("*", (req, res) => {
  const indexPath = path.join(__dirname, "public", "index.html");
  if (existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send("index.html табылган жок");
  }
});

const PORT = process.env.PORT || 3000;

// --- Бир баскычтуу видео үчүн: браузер жазган TTS аудиону MP3 кылуу ---
const mp3Upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.post("/api/convert-audio-mp3", mp3Upload.single("audio"), (req, res) => {
  let inputPath = "";
  let outputPath = "";
  try {
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ error: "Аудио файл берилген жок." });
    }

    const id = crypto.randomUUID();
    inputPath = path.join(os.tmpdir(), `${id}.webm`);
    outputPath = path.join(os.tmpdir(), `${id}.mp3`);
    writeFileSync(inputPath, req.file.buffer);

    execFile(
      "ffmpeg",
      ["-y", "-i", inputPath, "-vn", "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", outputPath],
      (error) => {
        try {
          unlinkSync(inputPath);
        } catch {}
        if (error) {
          console.error("FFmpeg MP3:", error.message);
          return res.status(500).json({ error: "FFmpeg серверде орнотулган эмес." });
        }
        try {
          const mp3 = readFileSync(outputPath);
          try {
            unlinkSync(outputPath);
          } catch {}
          return res.json({
            fileName: "tts-kyrgyz.mp3",
            dataUrl: "data:audio/mpeg;base64," + mp3.toString("base64"),
          });
        } catch {
          return res.status(500).json({ error: "MP3 файл даярдалган жок." });
        }
      }
    );
  } catch (e) {
    try {
      if (inputPath) unlinkSync(inputPath);
    } catch {}
    try {
      if (outputPath) unlinkSync(outputPath);
    } catch {}
    return res.status(500).json({ error: "MP3 сервердик ката." });
  }
});

// --- Видео менен аудиону бир MP4'кө бириктирүү ("мукс" кылуу) ---
const muxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

app.post(
  "/api/mux-video-audio",
  muxUpload.fields([
    { name: "video", maxCount: 1 },
    { name: "audio", maxCount: 1 },
  ]),
  (req, res) => {
    let vp = "";
    let ap = "";
    let op = "";
    try {
      const v = req.files?.video?.[0];
      const a = req.files?.audio?.[0];
      if (!v?.buffer || !a?.buffer) {
        return res.status(400).json({ error: "Видео жана аудио керек." });
      }

      const id = crypto.randomUUID();
      vp = path.join(os.tmpdir(), id + ".webm");
      ap = path.join(os.tmpdir(), id + ".wav");
      op = path.join(os.tmpdir(), id + ".mp4");
      writeFileSync(vp, v.buffer);
      writeFileSync(ap, a.buffer);

      execFile(
        "ffmpeg",
        [
          "-y", "-i", vp, "-i", ap,
          "-map", "0:v:0", "-map", "1:a:0",
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
          "-c:a", "aac", "-b:a", "192k",
          "-shortest", "-movflags", "+faststart",
          op,
        ],
        (err) => {
          try {
            unlinkSync(vp);
          } catch {}
          try {
            unlinkSync(ap);
          } catch {}
          if (err) {
            console.error("FFmpeg MP4:", err.message);
            return res.status(500).json({ error: "FFmpeg MP4 бириктирүүдө ката кетти." });
          }
          try {
            const b = readFileSync(op);
            try {
              unlinkSync(op);
            } catch {}
            res.json({
              fileName: "tunduk-video.mp4",
              dataUrl: "data:video/mp4;base64," + b.toString("base64"),
            });
          } catch {
            res.status(500).json({ error: "MP4 даярдалган жок." });
          }
        }
      );
    } catch (e) {
      console.error("Mux сервердик ката:", e.message);
      res.status(500).json({ error: "MP4 сервердик ката." });
    }
  }
);

app.listen(PORT, () => {
  console.log(`Тундук сервери ${PORT}-портто иштеп жатат`);
});
