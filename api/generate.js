// ============================================================
// 중간 창구 (Vercel 서버리스 함수)
//
// 1. 사용자 토큰 검증 (Supabase)
// 2. 오늘 사용량 조회 → 한도 초과 시 거절
// 3. Gemini 호출
// 4. 성공 시 usage_log 에 한 줄 추가
// 5. 결과 + 갱신된 quota 반환
// ============================================================

import { makeAdmin, getAuthedUser, countTodayUsage, FREE_DAILY, dailyLimitFor, isUnlimited, isTester, holdFreeUsage, releaseFreeUsage } from "./_lib/auth.js";
import { precheckHasFace, samePerson } from "./_lib/precheck.js";
import { getCreditInfo, consumeCredit, consumeCredits, refundCredits, getProSampleUsed, markProSampleUsed } from "./_lib/credits.js";
import { saveToGallery } from "./_lib/gallery.js";
import { buildDressroom, expectedHem, checkHem } from "./_lib/dressroom.js";
import { buildEditorialStrip } from "./_lib/fourcutEditorial.js";
import { buildGlowStrip } from "./_lib/fourcutGlow.js";
import { buildBlueStrip, BLUE_RATIO } from "./_lib/fourcutBlue.js";
import { SPRITE_CONCEPT_IDS, describeForSprite, refineSpriteFace } from "./_lib/sprite.js";
import { checkIdentity, inspectImage, checkScene } from "./_lib/qa.js";
import { runRetouch } from "./_lib/retouch.js";
import { resolveStudio } from "./_lib/studio.js";
import { claimGuest } from "./_lib/guestFirst.js";
import { findDress, dressImageURL, buildPresetDressInstruction } from "./_lib/wedding.js";
// 컨셉 원본(프롬프트 포함). **서버가 프롬프트의 출처**여야 한다 — 아래 resolvePrompt 참고.
import ALL_CONCEPTS from "./_data/concepts.json" with { type: "json" };

// ── 프롬프트는 서버가 정한다 (2026-09-18) ───────────────────────────────────
// 예전엔 앱이 컨셉 목록에서 `text`(= 프롬프트 전문)를 받아 생성 요청에 실어 보냈다.
// 그래서 **프롬프트 464개가 그대로 공개**돼 있었다 — `/concepts.json` 과
// `public/concepts.fallback.json`(634KB)을 주소만 치면 누구나 받고, robots.txt 가
// 전면 허용이라 AI 학습 크롤러도 그대로 가져갔다. 오너가 직접 쓴 이 앱의 핵심 자산이다.
//
// 이제 **conceptId 로 서버가 직접 찾는다.** 앱이 보낸 prompt 는 쓰지 않는다
// (컨셉을 못 찾을 때만 폴백 — 캐시가 오래된 구버전 앱을 깨뜨리지 않기 위해서다).
// 이렇게 해 두면 목록에서 `text` 를 빼도 생성이 그대로 돌아간다.
// 카테고리별 생성 모델(오너 2026-10-14 "섞어서 해보자, 우선 매직부스는 2.1로") —
// 자체 비교(18쌍): Nano Banana 2.1 은 Pro 대비 장당 1/3 가격·약 5초 빠름·손발 불량 적음, 대신 빛·명암 표현은 Pro 가 낫다.
// 빛이 중요한 화보·웨딩·스튜디오는 Pro 유지, 그림체로 바꾸는 매직 부스부터 2.1. 2.1 이 혼잡·실패면 Pro 로 내려간다.
// 2026-12-09 오너 "매직부스는 나노바나나3로" — 2.1 → 3(Nano Banana 3). 실패(4xx 포함)면 Pro 로 내려간다.
const NB21_MODEL = "gemini-nano-banana-3";
const NB21_CATEGORIES = new Set(["🪄 매직 부스"]);
const NB21_IDS = new Set(
  (Array.isArray(ALL_CONCEPTS) ? ALL_CONCEPTS : [])
    .filter((c) => c && c.id != null && (c.categories || [c.category]).some((k) => NB21_CATEGORIES.has(k)))
    // 같은 카테고리에 있어도 사진 기능(드레스룸·복원·말로 고치기)은 빼고 그림체만
    .filter((c) => c.mode !== "dressroom" && c.mode !== "retouch" && String(c.id) !== "408" && !/복원|restor/i.test(c.title || ""))
    .map((c) => String(c.id))
);
const PROMPT_BY_ID = new Map(
  (Array.isArray(ALL_CONCEPTS) ? ALL_CONCEPTS : [])
    .filter((c) => c && c.id != null && typeof c.text === "string" && c.text)
    .map((c) => [String(c.id), c.text])
);
/** conceptId 로 서버 프롬프트를 찾는다. 없으면 앱이 보낸 것(구버전 호환). */
function resolvePrompt(conceptId, clientPrompt) {
  const mine = conceptId != null ? PROMPT_BY_ID.get(String(conceptId)) : null;
  let out = (mine || clientPrompt || "").replace(/\{\{LUCKY6\}\}/g, lucky6).replace(/\{\{NOW_KST\}\}/g, nowKst);
  if (/\{\{TAROT_/.test(out)) {
    // 한 요청 안에서는 같은 카드 하나 — 그림의 카드와 아래 해설이 어긋나면 안 된다.
    const t = TAROT[Math.floor(Math.random() * TAROT.length)];
    out = out.replace(/\{\{TAROT_EN\}\}/g, t[0]).replace(/\{\{TAROT_KO\}\}/g, t[1])
      .replace(/\{\{TAROT_KW\}\}/g, t[2]).replace(/\{\{TAROT_L1\}\}/g, t[3]).replace(/\{\{TAROT_L2\}\}/g, t[4]);
  }
  return out;
}

// 오늘의 타로(매직 부스) — {{TAROT_*}} 에 생성마다 78장(메이저 22 + 마이너 56) 중 한 장을 넣는다.
// 모델에게 "아무 카드나" 맡기면 매번 같은 몇 장만 나오고, 한글 해설도 지어내다 글자가 깨진다 →
// 카드도 해설도 서버가 정해서 "그대로 인쇄"만 시킨다(행운 영수증 {{LUCKY6}} 와 같은 방식, 오너 11/20).
// [영문 카드명(그림용), 한글 카드명, 키워드, 해설 1, 해설 2]
const TAROT = [
  ["0 · The Fool", "0 · 바보", "새 출발 · 자유 · 모험", "가볍게 첫발을 떼기 좋은 날이에요.", "계산보다 설렘을 믿어 보세요."],
  ["I · The Magician", "I · 마법사", "시작 · 재능 · 실행", "필요한 건 이미 손에 다 있어요.", "생각만 하던 일을 오늘 시작해요."],
  ["II · The High Priestess", "II · 여사제", "직감 · 지혜 · 고요", "답은 이미 마음속에 있어요.", "조용히 귀 기울이면 들려요."],
  ["III · The Empress", "III · 여황제", "풍요 · 사랑 · 아름다움", "넉넉하고 따뜻한 기운이 와요.", "나를 아끼는 하루를 보내세요."],
  ["IV · The Emperor", "IV · 황제", "안정 · 책임 · 리더십", "중심을 단단히 잡는 날이에요.", "내 결정이 길을 만들어요."],
  ["V · The Hierophant", "V · 교황", "배움 · 조언 · 믿음", "좋은 조언이 찾아오는 날이에요.", "기본에 충실하면 잘 풀려요."],
  ["VI · The Lovers", "VI · 연인", "사랑 · 선택 · 조화", "마음이 통하는 사람이 곁에 있어요.", "마음이 가는 쪽을 고르세요."],
  ["VII · The Chariot", "VII · 전차", "전진 · 의지 · 승리", "밀어붙이면 이기는 날이에요.", "목표만 보고 달려가세요."],
  ["VIII · Strength", "VIII · 힘", "용기 · 인내 · 다정함", "부드러운 마음이 가장 강해요.", "조급해하지 않아도 괜찮아요."],
  ["IX · The Hermit", "IX · 은둔자", "성찰 · 휴식 · 깨달음", "혼자만의 시간이 답을 줘요.", "잠깐 멈춰서 숨을 골라요."],
  ["X · Wheel of Fortune", "X · 운명의 수레바퀴", "행운 · 변화 · 타이밍", "흐름이 내 편으로 돌아요.", "찾아온 기회를 꼭 잡으세요."],
  ["XI · Justice", "XI · 정의", "균형 · 공정 · 판단", "뿌린 만큼 거두는 날이에요.", "솔직하게 말하면 잘 풀려요."],
  ["XII · The Hanged Man", "XII · 매달린 사람", "기다림 · 새 시각 · 내려놓기", "거꾸로 보면 새 길이 보여요.", "서두르지 않아도 돼요."],
  ["XIII · Death", "XIII · 죽음", "끝과 시작 · 변화 · 정리", "묵은 것을 보내고 새로 시작해요.", "끝은 곧 새로운 시작이에요."],
  ["XIV · Temperance", "XIV · 절제", "균형 · 치유 · 조화", "적당함이 행운을 불러요.", "몸과 마음을 천천히 돌봐요."],
  ["XV · The Devil", "XV · 악마", "유혹 · 욕망 · 해방", "끌리는 마음을 솔직히 봐요.", "나를 묶던 걸 풀 수 있어요."],
  ["XVI · The Tower", "XVI · 탑", "깨달음 · 전환 · 해방", "예상 밖 일이 길을 열어 줘요.", "흔들려도 금방 다시 서요."],
  ["XVII · The Star", "XVII · 별", "희망 · 영감 · 치유", "바라던 일에 빛이 들어요.", "소원을 하나 빌어 보세요."],
  ["XVIII · The Moon", "XVIII · 달", "직감 · 꿈 · 상상", "꿈과 직감이 힌트를 줘요.", "애매할 땐 천천히 가세요."],
  ["XIX · The Sun", "XIX · 태양", "기쁨 · 성공 · 활력", "모든 게 환하게 풀리는 날이에요.", "웃는 얼굴이 행운을 불러요."],
  ["XX · Judgement", "XX · 심판", "부활 · 결실 · 새 소식", "기다리던 소식이 들려와요.", "다시 도전하기 좋은 날이에요."],
  ["XXI · The World", "XXI · 세계", "완성 · 성취 · 축하", "노력이 결실을 맺는 날이에요.", "오늘은 마음껏 즐기세요."],
  // 마이너 아르카나 56장(비스콘티-스포르차 덱은 펜타클이 동전 Coins)
  ["Ace of Wands", "완드 에이스", "열정 · 시작 · 영감", "마음에 불꽃이 켜져요.", "떠오른 아이디어를 곧장 실행해요."],
  ["Two of Wands", "완드 2", "계획 · 결정 · 전망", "더 넓은 세상이 눈에 들어와요.", "오늘은 큰 그림을 그려요."],
  ["Three of Wands", "완드 3", "확장 · 기대 · 진전", "기다리던 일이 움직이기 시작해요.", "멀리 보고 한 걸음 더 가요."],
  ["Four of Wands", "완드 4", "축하 · 안정 · 기쁨", "축하할 일이 생기는 날이에요.", "고마운 사람과 기쁨을 나눠요."],
  ["Five of Wands", "완드 5", "경쟁 · 도전 · 활기", "가벼운 경쟁 속에 실력이 늘어요.", "내 의견을 당당히 말해 봐요."],
  ["Six of Wands", "완드 6", "승리 · 인정 · 자신감", "칭찬받을 일이 생겨요.", "오늘은 어깨를 쭉 펴세요."],
  ["Seven of Wands", "완드 7", "용기 · 방어 · 소신", "내 자리를 지킬 힘이 있어요.", "흔들리지 말고 소신대로 가요."],
  ["Eight of Wands", "완드 8", "속도 · 소식 · 움직임", "일이 빠르게 풀려 나가요.", "반가운 연락이 올 수 있어요."],
  ["Nine of Wands", "완드 9", "끈기 · 경계 · 회복", "조금만 더 버티면 돼요.", "지친 나를 살짝 쉬게 해 줘요."],
  ["Ten of Wands", "완드 10", "책임 · 노력 · 마무리", "짐을 나누면 훨씬 가벼워요.", "이제 끝이 눈앞에 보여요."],
  ["Page of Wands", "완드 시종", "호기심 · 소식 · 열정", "새로운 일 앞에서 설레요.", "궁금한 건 바로 물어보세요."],
  ["Knight of Wands", "완드 기사", "모험 · 추진력 · 열정", "망설이지 말고 출발해요.", "오늘은 에너지가 넘쳐요."],
  ["Queen of Wands", "완드 여왕", "매력 · 자신감 · 활력", "당신의 매력이 빛나는 날이에요.", "좋아하는 일에 힘을 쏟아요."],
  ["King of Wands", "완드 왕", "리더십 · 비전 · 결단", "앞장서면 모두가 따라와요.", "큰 결정을 내리기 좋아요."],
  ["Ace of Cups", "컵 에이스", "사랑 · 감동 · 새 감정", "마음이 따뜻하게 차올라요.", "좋아한다고 표현해 봐요."],
  ["Two of Cups", "컵 2", "인연 · 교감 · 약속", "마음이 통하는 만남이 있어요.", "먼저 다정하게 손 내밀어요."],
  ["Three of Cups", "컵 3", "우정 · 축하 · 즐거움", "친구들과 웃을 일이 생겨요.", "작은 모임에서 행운이 와요."],
  ["Four of Cups", "컵 4", "성찰 · 휴식 · 새 제안", "놓치고 있던 기회를 살펴봐요.", "잠깐 쉬어 가도 괜찮아요."],
  ["Five of Cups", "컵 5", "위로 · 회복 · 남은 것", "아직 남은 좋은 것이 많아요.", "지난 일은 살며시 놓아줘요."],
  ["Six of Cups", "컵 6", "추억 · 순수 · 다정함", "반가운 추억이 떠올라요.", "오랜 친구에게 연락해 봐요."],
  ["Seven of Cups", "컵 7", "상상 · 선택 · 꿈", "꿈꾸던 일이 하나씩 보여요.", "진짜 원하는 걸 골라 보세요."],
  ["Eight of Cups", "컵 8", "떠남 · 성장 · 새 길", "더 나은 곳을 향해 떠나요.", "아쉬움보다 설렘을 챙겨요."],
  ["Nine of Cups", "컵 9", "소원 · 만족 · 행복", "바라던 일이 이뤄지는 날이에요.", "오늘은 마음껏 누리세요."],
  ["Ten of Cups", "컵 10", "행복 · 가족 · 평화", "소중한 사람들과 웃게 돼요.", "하루가 꽉 차게 행복해요."],
  ["Page of Cups", "컵 시종", "설렘 · 감성 · 좋은 소식", "귀여운 소식이 찾아와요.", "감성이 한껏 풍부해져요."],
  ["Knight of Cups", "컵 기사", "로맨스 · 제안 · 낭만", "낭만적인 제안이 올 수 있어요.", "마음 가는 대로 움직여요."],
  ["Queen of Cups", "컵 여왕", "공감 · 배려 · 직감", "따뜻한 말 한마디가 힘이 돼요.", "나 자신도 다정히 돌봐요."],
  ["King of Cups", "컵 왕", "너그러움 · 안정 · 지혜", "여유롭게 임하면 일이 잘돼요.", "감정을 차분히 다스려요."],
  ["Ace of Swords", "소드 에이스", "명쾌함 · 진실 · 결단", "머릿속이 맑아지는 날이에요.", "생각을 분명하게 말해요."],
  ["Two of Swords", "소드 2", "고민 · 균형 · 선택", "잠시 눈을 감고 생각해 봐요.", "답은 생각보다 가까이 있어요."],
  ["Three of Swords", "소드 3", "치유 · 정리 · 털어놓기", "털어놓으면 마음이 가벼워져요.", "아픈 만큼 단단해져요."],
  ["Four of Swords", "소드 4", "휴식 · 재충전 · 회복", "푹 쉬는 것도 할 일이에요.", "오늘은 충전에 집중해요."],
  ["Five of Swords", "소드 5", "갈등 · 교훈 · 내려놓기", "이기는 것보다 웃는 게 중요해요.", "굳이 다투지 않아도 돼요."],
  ["Six of Swords", "소드 6", "이동 · 변화 · 평온", "잔잔한 물살이 길을 열어요.", "더 편한 곳으로 나아가요."],
  ["Seven of Swords", "소드 7", "전략 · 재치 · 유연함", "기발한 아이디어가 통해요.", "돌아가는 길이 더 빠를 수 있어요."],
  ["Eight of Swords", "소드 8", "해방 · 용기 · 새 시각", "나는 이미 자유로워요.", "눈을 뜨면 길이 보여요."],
  ["Nine of Swords", "소드 9", "불안 해소 · 위로 · 안정", "걱정은 알고 보면 작아요.", "오늘 밤은 편히 잠들어요."],
  ["Ten of Swords", "소드 10", "끝 · 새 시작 · 회복", "힘든 시간은 이제 끝나요.", "내일은 한결 밝아요."],
  ["Page of Swords", "소드 시종", "호기심 · 관찰 · 배움", "눈과 귀를 활짝 열어 둬요.", "새로 배운 게 쏙쏙 들어와요."],
  ["Knight of Swords", "소드 기사", "추진력 · 속도 · 결단", "생각했으면 지체 없이 움직여요.", "빠른 판단이 빛을 발해요."],
  ["Queen of Swords", "소드 여왕", "통찰 · 솔직함 · 독립", "솔직한 한마디가 통해요.", "내 기준을 믿어 보세요."],
  ["King of Swords", "소드 왕", "판단력 · 논리 · 권위", "냉정하게 판단하면 답이 보여요.", "원칙을 지키면 탈이 없어요."],
  ["Ace of Coins", "펜타클 에이스", "기회 · 풍요 · 시작", "좋은 기회가 손에 들어와요.", "작은 씨앗을 심어 보세요."],
  ["Two of Coins", "펜타클 2", "균형 · 유연함 · 즐거움", "여러 일을 척척 해내요.", "리듬을 타듯 가볍게 가요."],
  ["Three of Coins", "펜타클 3", "협력 · 실력 · 인정", "함께하면 더 멋지게 완성돼요.", "실력을 인정받는 날이에요."],
  ["Four of Coins", "펜타클 4", "안정 · 절약 · 지킴", "가진 것을 소중히 지켜요.", "알뜰하면 복이 들어와요."],
  ["Five of Coins", "펜타클 5", "도움 · 회복 · 연대", "도움의 손길이 가까이 있어요.", "혼자 끙끙대지 말아요."],
  ["Six of Coins", "펜타클 6", "나눔 · 선물 · 너그러움", "베풀면 좋은 일로 돌아와요.", "선물 하나로 기쁨을 전해요."],
  ["Seven of Coins", "펜타클 7", "인내 · 성장 · 기다림", "노력의 열매가 익어 가요.", "조금만 더 기다려 봐요."],
  ["Eight of Coins", "펜타클 8", "성실 · 집중 · 숙련", "꾸준함이 실력으로 쌓여요.", "한 가지에 집중해 봐요."],
  ["Nine of Coins", "펜타클 9", "여유 · 자립 · 풍요", "스스로 일군 결실을 누려요.", "나에게 작은 사치를 선물해요."],
  ["Ten of Coins", "펜타클 10", "번영 · 가족 · 안정", "든든한 기반이 생기는 날이에요.", "가족과 따뜻한 시간을 보내요."],
  ["Page of Coins", "펜타클 시종", "배움 · 계획 · 새 기회", "배움이 돈이 되는 날이에요.", "차근차근 계획을 세워요."],
  ["Knight of Coins", "펜타클 기사", "성실 · 꾸준함 · 책임", "느려도 확실하게 가요.", "맡은 일을 끝까지 해내요."],
  ["Queen of Coins", "펜타클 여왕", "풍요 · 돌봄 · 실속", "일상이 한결 넉넉해져요.", "나를 잘 챙겨 주세요."],
  ["King of Coins", "펜타클 왕", "성공 · 재물 · 안정", "재물운이 따르는 날이에요.", "돈 문제는 신중히 결정해요."],
];

// 프롬프트의 {{NOW_KST}} → 지금 한국 시각 "2026.10.15 14:32" (모델은 오늘 날짜를 몰라 아무 날짜나 찍는다).
function nowKst() {
  const d = new Date(Date.now() + 9 * 3600e3), p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}.${p(d.getUTCMonth() + 1)}.${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// 프롬프트의 {{LUCKY6}} → 생성마다 다른 "행운의 숫자" 6개(1~45, 중복 없음, 오름차순). 영수증 컨셉용 — 모델에게 맡기면 매번 비슷한 숫자를 낸다.
function lucky6() {
  const s = new Set();
  while (s.size < 6) s.add(1 + Math.floor(Math.random() * 45));
  return [...s].sort((a, b) => a - b).map((n) => String(n).padStart(2, "0")).join("  ");
}

// Vertex 의 나노바나나 프로는 2K 요청이 ~42s 걸리고, 묶음 생성(3/6/12장)은 그보다
// 훨씬 오래 걸린다. 팀 플랜이 Pro 라 300s 까지 쓸 수 있다(picbox·claire 와 동일).
// 60s 로 묶어두는 바람에 그동안 Vertex 를 쥐어짜고 있었다.
export const config = { maxDuration: 300 };

// 묶음 생성 요금표 — 많이 만들수록 장당 단가가 싸진다 (picbox·claire 와 동일).
// 1장=1, 3장=3, 6장=5(1장 이득), 12장=9(3장 이득)
export const BATCH_COST = { 1: 1, 3: 3, 6: 5, 12: 9 };

// Gemini 원본 이미지는 클 수 있음(>4.5MB → Vercel 응답 한도 초과로 본문 잘림 = 클라 "오류 200").
// 응답 전에 최대 1024×1365, JPEG q82 로 줄여서 항상 작고 빠르게.
// sharp 동적 로드 + try/catch → 로드/처리 실패해도 원본 그대로 반환(생성 자체는 안 깨짐).
async function shrinkOutput(base64, mime) {
  try {
    const sharp = (await import("sharp")).default;
    const buf = Buffer.from(base64, "base64");
    const out = await sharp(buf)
      .rotate()
      .resize(1024, 1365, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();
    return { base64: out.toString("base64"), mime: "image/jpeg" };
  } catch (e) {
    console.error("[shrinkOutput failed, using original]", e?.message || e);
    return { base64, mime };
  }
}

// 그림판 질감 — 컨셉 postFx:"mspaint". 모델 그림은 선이 매끄러워서, 긴 변 420px 로 최근접 축소 → 32색 팔레트(디더 없음)
// → 4배 최근접 확대해 그림판 비트맵의 계단진 픽셀·평평한 색을 만든다. 실패하면 원본 그대로.
async function paintPixelate(base64, mime) {
  try {
    const sharp = (await import("sharp")).default;
    const img = sharp(Buffer.from(base64, "base64")).rotate();
    const meta = await img.metadata();
    const portrait = (meta.height || 1) >= (meta.width || 1);
    const small = await img.resize(portrait ? null : 420, portrait ? 420 : null, { kernel: "nearest" })
      .png({ palette: true, colors: 32, dither: 0 }).toBuffer();
    const sm = await sharp(small).metadata();
    const out = await sharp(small).resize(sm.width * 4, sm.height * 4, { kernel: "nearest" }).png().toBuffer();
    return { base64: out.toString("base64"), mime: "image/png" };
  } catch (e) {
    console.error("[paintPixelate failed, using original]", e?.message || e);
    return { base64, mime };
  }
}

// 빛번짐 — 컨셉 postFx:"dreamy"(2026-11-15 오너 "빛번짐은 한 번씩 자동으로 당연히 들어가는 거"). 앱 필터 '빛번짐'과 같은
// 코드(src/filters.js dreamyRGBA)를 세기 0.2 로 한 번 입힌다. 템플릿은 빛번짐 없는 원본(public/templates)이라 두 번 겹치지 않는다.
// 실패하면 원본 그대로.
async function applyDreamy(base64, mime, strength = 0.2) {
  try {
    const sharp = (await import("sharp")).default;
    const { applyLookWithStrength, presetByKey, findFacesSkin } = await import("../src/filters.js");
    const { data, info } = await sharp(Buffer.from(base64, "base64")).rotate().removeAlpha().ensureAlpha().raw()
      .toBuffer({ resolveWithObject: true });
    const px = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
    let faces = [];
    try { faces = findFacesSkin(px, info.width, info.height); } catch { faces = []; }
    applyLookWithStrength(px, info.width, info.height, presetByKey("bloom"), { faces, seed: 1 }, strength);
    const out = await sharp(Buffer.from(px.buffer, px.byteOffset, px.length), { raw: { width: info.width, height: info.height, channels: 4 } })
      .png().toBuffer();
    return { base64: out.toString("base64"), mime: "image/png" };
  } catch (e) {
    console.error("[applyDreamy failed, using original]", e?.message || e);
    return { base64, mime };
  }
}

// ── 워터마크 ────────────────────────────────────────────────────────────────
// 결제(크레딧)로 만든 이미지에만 워터마크가 없다. 무료 하루 1장도, 무제한 계정도
// 크레딧을 쓰지 않으므로 붙는다.
//
// ⚠️ 반드시 **원본(raw)** 에 찍는다. 화면용 축소본에만 찍으면 "내 사진"에서 원본을
//    내려받아 그냥 우회된다(갤러리는 서명 URL 직접 다운로드다).
// ⚠️ 실패해도 원본을 그대로 돌려준다 — 워터마크 실패가 생성 자체를 깨뜨리면 안 된다.
let WORDMARK_SVG = null;
async function applyWatermark(base64, mime) {
  try {
    const sharp = (await import("sharp")).default;
    if (WORDMARK_SVG === null) {
      const { readFileSync } = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      const path = fileURLToPath(new URL("./_lib/wordmark.svg", import.meta.url));
      WORDMARK_SVG = readFileSync(path, "utf8");
    }
    const img = sharp(Buffer.from(base64, "base64")).rotate();
    const meta = await img.metadata();
    const W = meta.width, H = meta.height;
    if (!W || !H) return { base64, mime };

    // 가로폭의 18% — 작은 썸네일에서도 읽히고 큰 원본에서 과하지 않은 크기
    const markW = Math.max(90, Math.round(W * 0.18));
    const markH = Math.round(markW * (400 / 1200)); // 원본 뷰박스 비율
    const pad = Math.round(W * 0.035);

    const left = W - markW - pad;
    const top = H - markH - pad;

    // 배경 밝기에 맞춰 워드마크 색을 뒤집는다.
    // 흰 워드마크 고정이면 흰 옷·하이키 배경 위에서 거의 안 보인다(실측: 흰 티셔츠 위에서
    // 읽히긴 하나 흐림). 그 자리 평균 밝기를 재서 밝으면 잉크색, 어두우면 흰색을 쓴다.
    let bright = false;
    try {
      const stat = await sharp(Buffer.from(base64, "base64"))
        .rotate()
        .extract({ left, top, width: markW, height: markH })
        .greyscale()
        .stats();
      bright = (stat.channels?.[0]?.mean ?? 0) > 140;
    } catch (_) { /* 못 재면 흰색(기본) */ }

    const svg = bright ? WORDMARK_SVG.replace(/#ffffff/g, "#231f20") : WORDMARK_SVG;
    const mark = await sharp(Buffer.from(svg))
      .resize(markW, markH, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    // 반대색 번짐을 뒤에 깔아 경계를 살린다 (밝은 배경엔 밝은 번짐, 어두운 배경엔 어두운 번짐)
    const halo = await sharp(mark)
      .blur(7)
      .negate({ alpha: false })
      .png()
      .toBuffer();

    const out = await img
      .composite([
        { input: halo, left, top, blend: "over", opacity: 0.35 },
        { input: mark, left, top, blend: "over", opacity: 0.9 },
      ])
      .toBuffer();
    return { base64: out.toString("base64"), mime: mime || "image/png" };
  } catch (e) {
    console.error("[watermark failed, using original]", e?.message || e);
    return { base64, mime };
  }
}

// 결과 마무리 = (무료면) 워터마크 + 화면용 축소를 **한 번만 디코드**해서 처리(오너 2026-11-05 Vercel CPU 한도 초과로 서버 정지).
// 예전엔 applyWatermark(디코드 2번 + PNG 인코드) → shrinkOutput(워터마크 PNG 를 또 디코드) 순이라 2K PNG 한 장에 디코드 3번.
// 픽셀 결과는 예전과 완전히 같다(1792×2400 실측: 원본·축소본 모두 픽셀 차 0, CPU 360→250ms). 워드마크 그림은 크기·색별로 캐시.
// 실패하면 예전 함수로 그대로 처리한다 — 마무리 실패가 생성을 깨뜨리면 안 된다.
const MARK_CACHE = new Map();
async function finishOutput(base64, mime, watermark, fullRes = false) {
  try {
    const sharp = (await import("sharp")).default;
    if (watermark && WORDMARK_SVG === null) {
      const { readFileSync } = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      WORDMARK_SVG = readFileSync(fileURLToPath(new URL("./_lib/wordmark.svg", import.meta.url)), "utf8");
    }
    const { data, info } = await sharp(Buffer.from(base64, "base64")).rotate().raw().toBuffer({ resolveWithObject: true });
    const W = info.width, H = info.height;
    if (!W || !H) throw new Error("no size");
    let pixels = data;
    let pinfo = { raw: { width: W, height: H, channels: info.channels } };
    let raw = { base64, mime };
    if (watermark) {
      // ↓ applyWatermark 와 같은 자리·크기·색 규칙
      const markW = Math.max(90, Math.round(W * 0.18));
      const markH = Math.round(markW * (400 / 1200));
      const pad = Math.round(W * 0.035);
      const left = W - markW - pad, top = H - markH - pad;
      let bright = false;
      try {
        const stat = await sharp(data, pinfo).extract({ left, top, width: markW, height: markH }).greyscale().stats();
        bright = (stat.channels?.[0]?.mean ?? 0) > 140;
      } catch (_) { /* 못 재면 흰색(기본) */ }
      const key = `${markW}x${markH}:${bright}`;
      let m = MARK_CACHE.get(key);
      if (!m) {
        const svg = bright ? WORDMARK_SVG.replace(/#ffffff/g, "#231f20") : WORDMARK_SVG;
        const mark = await sharp(Buffer.from(svg))
          .resize(markW, markH, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
        const halo = await sharp(mark).blur(7).negate({ alpha: false }).png().toBuffer();
        m = { mark, halo };
        if (MARK_CACHE.size > 50) MARK_CACHE.clear();
        MARK_CACHE.set(key, m);
      }
      let pipe = sharp(data, pinfo).composite([
        { input: m.halo, left, top, blend: "over", opacity: 0.35 },
        { input: m.mark, left, top, blend: "over", opacity: 0.9 },
      ]);
      // 합성하면 알파 채널이 붙는다(전부 불투명) — 원본에 알파가 없었으면 떼서 인코딩을 가볍게.
      if (info.channels === 3) pipe = pipe.removeAlpha();
      const c = await pipe.raw().toBuffer({ resolveWithObject: true });
      pixels = c.data;
      pinfo = { raw: { width: c.info.width, height: c.info.height, channels: c.info.channels } };
      const isJpeg = /jpe?g/i.test(mime || "");
      const enc = isJpeg ? await sharp(pixels, pinfo).jpeg().toBuffer() : await sharp(pixels, pinfo).png().toBuffer();
      raw = { base64: enc.toString("base64"), mime: isJpeg ? "image/jpeg" : "image/png" };
    }
    // 2026-11-15 오너 "1792×2400 을 만들어야지": 앱 결과 화면·앨범 저장이 이 응답본을 쓰는데 1024 로 줄여 1019×1365 였다.
    //   fullRes 면 원본 해상도 그대로 JPEG q90(2K 한 장 ≈ 0.4~0.7MB, base64 ≈ 0.6~0.95MB — 4.5MB 응답 한도 안).
    const s = fullRes
      ? await sharp(pixels, pinfo).jpeg({ quality: 90, mozjpeg: true }).toBuffer()
      : await sharp(pixels, pinfo)
          .resize(1024, 1365, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
    return { raw, small: { base64: s.toString("base64"), mime: "image/jpeg" } };
  } catch (e) {
    console.error("[finishOutput failed, falling back]", e?.message || e);
    let raw = { base64, mime };
    if (watermark) raw = await applyWatermark(base64, mime);
    // ⚠️ fullRes 라도 원본 PNG 를 그대로 보내면 2K 한 장이 base64 ~12MB 라 4.5MB 응답 한도를 넘는다 → JPEG 로.
    if (fullRes) {
      try {
        const sharp = (await import("sharp")).default;
        const j = await sharp(Buffer.from(raw.base64, "base64")).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
        return { raw, small: { base64: j.toString("base64"), mime: "image/jpeg" } };
      } catch (_) { /* 아래 축소본으로 */ }
    }
    return { raw, small: await shrinkOutput(raw.base64, raw.mime) };
  }
}

// 페이스 프로필 앵커 전용 축소.
// 일반 결과물(1024/q82)보다 크고 곱게 남긴다 — 앵커는 사용자가 화질을 직접 확인하고,
// 이후 모든 생성에 얼굴 참조로 다시 올라가는 원본이기 때문이다.
// 4:4:4(색 서브샘플링 없음) = 피부/입술 경계 색번짐 방지, mozjpeg = 같은 화질에 더 작은 용량.
// 1536 은 매 생성 요청에 다시 실려도 본문 용량이 안전한 상한선이다.
async function shrinkAnchor(base64, mime) {
  try {
    const sharp = (await import("sharp")).default;
    const out = await sharp(Buffer.from(base64, "base64"))
      .rotate()
      .resize(1536, 2048, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" })
      .toBuffer();
    return { base64: out.toString("base64"), mime: "image/jpeg", bytes: out.length };
  } catch (e) {
    console.error("[shrinkAnchor failed, using original]", e?.message || e);
    return { base64, mime, bytes: 0 };
  }
}

// 입력 사진의 가로세로 비율(w/h). 헤더 파싱 실패 시 null.
function srcAspect(base64, mime) {
  try {
    const d = imageSize(Buffer.from(base64, "base64"), mime);
    if (d && d.w > 0 && d.h > 0) return d.w / d.h;
  } catch (_) {}
  return null;
}

// 결과를 지정한 비율로 가운데 크롭 (사진 복원 전용). 실패하면 원본 그대로 반환.
async function cropToRatio(base64, ratio) {
  if (!ratio || !isFinite(ratio)) return base64;
  try {
    const sharp = (await import("sharp")).default;
    const buf = Buffer.from(base64, "base64");
    const img = sharp(buf).rotate();
    const meta = await img.metadata();
    const w = meta.width, h = meta.height;
    if (!w || !h) return base64;
    // 이미 같은 비율이면 건드리지 않는다 (재인코딩 손실 방지)
    if (Math.abs(w / h - ratio) < 0.01) return base64;
    let cw, ch;
    if (w / h > ratio) { ch = h; cw = Math.round(h * ratio); }
    else { cw = w; ch = Math.round(w / ratio); }
    const out = await img
      .extract({
        left: Math.max(0, Math.round((w - cw) / 2)),
        top: Math.max(0, Math.round((h - ch) / 2)),
        width: Math.min(cw, w),
        height: Math.min(ch, h),
      })
      .toBuffer();
    return out.toString("base64");
  } catch (e) {
    console.error("[cropToRatio failed, using original]", e?.message || e);
    return base64;
  }
}

// 입력 이미지의 픽셀 크기를 헤더에서 파싱 (JPEG/PNG/WebP). 실패 시 null.
function imageSize(buf, mime) {
  try {
    if (/png/i.test(mime) || (buf[0] === 0x89 && buf[1] === 0x50)) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (/jpe?g/i.test(mime) || (buf[0] === 0xff && buf[1] === 0xd8)) {
      let o = 2;
      while (o + 9 < buf.length) {
        if (buf[o] !== 0xff) { o++; continue; }
        const m = buf[o + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { h: buf.readUInt16BE(o + 5), w: buf.readUInt16BE(o + 7) };
        }
        o += 2 + buf.readUInt16BE(o + 2);
      }
    }
    if (/webp/i.test(mime) || (buf[8] === 0x57 && buf[9] === 0x45)) {
      const fmt = buf.toString("ascii", 12, 16);
      if (fmt === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (fmt === "VP8L") {
        const b = buf.readUInt32LE(21);
        return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
      }
      if (fmt === "VP8X") {
        return {
          w: (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1,
          h: (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1,
        };
      }
    }
  } catch (_) {}
  return null;
}

// gemini-3.1-flash-image 가 지원하는 비율 중 입력에 가장 가까운 것 선택.
function nearestAspect(w, h) {
  const presets = [
    ["1:1", 1], ["2:3", 2 / 3], ["3:2", 3 / 2], ["3:4", 3 / 4], ["4:3", 4 / 3],
    ["4:5", 4 / 5], ["5:4", 5 / 4], ["9:16", 9 / 16], ["16:9", 16 / 9], ["21:9", 21 / 9],
  ];
  const r = w / h;
  let best = "1:1", bd = Infinity;
  for (const [name, val] of presets) {
    const d = Math.abs(Math.log(r / val));
    if (d < bd) { bd = d; best = name; }
  }
  return best;
}

// 2026-07-28: picbox 커밋 c80f986 이식 — 사진 같은 결과를 위한 공통 문구 ("AI 티" 억제).
//   원인: 매끈한 피부/완벽한 대칭/과한 샤프닝이 전형적인 생성형 룩을 만든다.
//   → 피부 질감(모공·잔주름·점·주근깨)과 자연스러운 비대칭을 "보존"하라고 명시하고,
//     실제 카메라 특성(85mm, 얕은 심도, 미세 그레인)을 요구한다. 전 모드 공통 적용.
// 피부 정리 — **컨셉 문장 뒤에 한 번 더** 붙인다(2026-09-30 오너 "이건 왜 피부 트러블을 만들어냈음?").
//   PHOTOREALISM 의 리터칭 지시는 맨 앞에 있어서, 컨셉 쪽의 "Candid iPhone photo, no filter …
//   hyper-realistic skin texture"(511 바버샵 의자 등 스냅류) 같은 뒤쪽 문장에 밀려 여드름·잡티가 생겼다.
//   마지막에 두면 이긴다. 모공·질감은 남기라고 해서 스냅 느낌은 유지된다.
const SKIN_FINAL =
  "\n\nSKIN (final rule — overrides any 'no filter', 'unedited' or 'hyper-realistic skin texture' wording above): " +
  "clean, clear retouched skin — no acne, pimples, spots, blemishes, breakouts, blotchy redness or dark circles, " +
  "even tone; keep natural pore texture visible so it still looks like a real photo, never plastic or airbrushed.";

const PHOTOREALISM =
  "CRITICAL — the output must look like a REAL PHOTOGRAPH taken by a professional photographer, " +
  "not an AI image, not a 3D render, not an illustration, not a digital painting. " +
  // ⚠️ 예전엔 여기서 "잡티·주근깨·점을 있는 그대로 보존, 리터칭하지 말 것" 이라고 지시했다.
  //    AI 티(밀랍 피부)를 막으려던 건데, 그 결과 여드름·홍조·잡티가 그대로 살아나
  //    "사진관에서 찍은 인생사진" 이라는 제품의 목적과 정면으로 어긋났다.
  //    → 실제 화보 리터처가 하는 일을 그대로 시킨다: 결점은 지우되 피부 결(모공)은 남긴다.
  "SKIN — ULTRA-REALISTIC SOFT SKIN. Retouch it the way a professional beauty/editorial retoucher would: " +
  "cleanly remove acne, pimples, spots, blemishes, blotchy redness, irritation, dark under-eye circles " +
  "and uneven patches, and even out the overall skin tone into soft, clear, healthy skin with a natural glow. " +
  "BUT keep it photographic: pore texture stays visible though softened, fine skin detail and the natural " +
  "highlights and shadows of the face remain, and the person's real skin tone and undertone are unchanged. " +
  "Aim for 'she has really good skin in this photo', NOT porcelain-doll or mannequin skin — " +
  "never blurred, smudged, plastic, waxy, or airbrushed flat. " +
  "Do NOT change the person's face shape, features, proportions or identity while doing this. " +
  "Keep natural facial asymmetry (eyes, brows and mouth are never perfectly symmetrical on a real face). " +
  "Keep real hair detail: individual strands, natural flyaways, a real hairline that is not painted-on. " +
  // 대두 금지(오너 2026-10-18 "실제로 생성할 때도 대두 만들면 안됨") — 얼굴 참조가 클로즈업이라 모델이 얼굴을
  // 닮게 하려다 머리를 키운다. 전신·반신일수록 심했다(일상 스냅 50종 중 21종이 대두로 나와 다시 뽑음).
  "BODY PROPORTIONS — realistic adult proportions: a naturally small head relative to the body (about one-eighth of " +
  "total height on a full-length shot), normal-width shoulders and a slim neck. The face is only as large as it would " +
  "naturally appear at this camera distance — never enlarge the head to show the face better; no big-head, bobblehead " +
  "or chibi look. " +
  // 아래 금지 목록은 "AI 티" 에 대한 것이지 피부 결점에 대한 게 아니다.
  // 예전엔 여기 "too-perfect flawless appearance 금지" 가 있어서 위 리터칭 지시와 싸웠다.
  "STRICTLY AVOID the typical AI/CGI look: waxy or plastic skin, blurred or melted-looking faces, " +
  "doll-like or reshaped features, exaggerated symmetry, glassy or over-bright eyes, over-sharpened edges, " +
  "halo outlines, unnatural glow or bloom, and oversaturated colors. " +
  "Camera: full-frame DSLR with an 85mm lens at around f/2.8 — natural, believable depth of field, " +
  "true-to-life color, natural micro-contrast and a faint, fine sensor grain like a real photograph. ";

// 대두 금지 최종 규칙 — 모든 생성 지시문 맨 끝에 붙인다(아래 instruction 조립부 주석).
const BODY_FINAL =
  "\n\nBODY PROPORTIONS (final rule — overrides any framing, pose or style wording above): realistic adult " +
  "proportions exactly like a real photo of this person. The head is small relative to the body — about one-eighth of " +
  "total height on a full-length shot, and on a half-body shot the head is clearly narrower than the shoulders (shoulder " +
  "width about 2.5–3 head widths). Never enlarge the head or face to show the face better; no big-head, bobblehead or " +
  "chibi look. Neck, shoulders, arms and hands are in natural scale to the head.";
const BODY_FINAL_ART =
  "\n\nBODY PROPORTIONS (final rule): keep the person's real-life head-to-body proportions in this style — an adult " +
  "head about one-seventh to one-eighth of total height, head clearly narrower than the shoulders. Do NOT enlarge the " +
  "head, face or eyes to make it cute; no big-head, bobblehead, chibi or super-deformed look.";
// 일부러 머리를 크게 그리는 컨셉 — 1.5등신 피규어.
const BIG_HEAD_OK_IDS = new Set(["1127"]);
// 아이로 만드는 컨셉(concepts.json child:true — 2세 미리보기·어린 시절의 나): 어른 비율 규칙 대신 아이 비율.
const CHILD_IDS = new Set(
  (Array.isArray(ALL_CONCEPTS) ? ALL_CONCEPTS : []).filter((c) => c && c.child).map((c) => String(c.id))
);
const BODY_FINAL_CHILD =
  "\n\nBODY PROPORTIONS (final rule): a real young child of the stated age with natural, true-to-life child " +
  "proportions — head about one-fifth to one-sixth of total height, as in a real photo of a child that age. Not a mini " +
  "adult, but also no exaggerated doll, chibi or bobblehead look. It must look like a REAL PHOTOGRAPH, not an AI " +
  "image, render or illustration: real child skin with soft natural texture, real hair strands, no makeup.";
// 화면을 새로 짜는 매직 부스 컨셉(concepts.json freeLayout:true — 오늘의 타로처럼 인물+해설 패널).
// 사진 구도·비율을 그대로 따르라는 매직 부스 공통 규칙을 빼고, 결과는 항상 세로 3:4.
const FREE_LAYOUT_IDS = new Set(
  (Array.isArray(ALL_CONCEPTS) ? ALL_CONCEPTS : []).filter((c) => c && c.freeLayout).map((c) => String(c.id))
);

// 2세 미리보기(매직 부스, 2026-11-22 오너 "남녀 사진 넣으면 가상 2세사진, 아들 딸 선택"): concepts.json baby:"girl"|"boy".
// 앱은 커플 컨셉처럼 사진 2장(부모)을 보낸다(mode "couple" — 상대 사진 칸). 결과는 아이 1명이라 사람 수 검사는 1명,
// 동일인 검사는 끈다(부모 누구와도 같은 사람이 아니어야 정상). freeLayout:true 로 결과 비율은 3:4.
const BABY_INSTRUCTION = (sex) =>
  "The FIRST and SECOND provided photos show two people who are the parents. Imagine their biological child and " +
  `generate a realistic photograph of that child: a ${sex === "boy" ? "little boy (their son)" : "little girl (their daughter)"}, ` +
  "about 4 years old. The child must look like a believable natural mix of BOTH parents — inherit some features from " +
  "each (eye shape and colour, eyebrows, nose, lips, face shape, hair colour and texture), with a skin tone and " +
  "ethnicity that is a natural combination of the two. ETHNICITY AND COLOURING COME ONLY FROM THE PARENTS: if both " +
  "parents are East Asian, the child is clearly East Asian with dark hair and dark eyes; if both are of the same " +
  "ethnicity, the child shares it; if they differ, the child is a natural mix. Never default to a different ethnicity, " +
  "hair colour or eye colour than the parents could give. Do not simply make a younger copy of one parent. The child is a " +
  "real child with natural child proportions and soft child features — not a mini adult, no makeup. Exactly one " +
  "person in frame: the child only, never either parent or any adult. Ignore the parents' clothing, pose, expression " +
  "and backgrounds; the outfit, pose, set, framing and mood come only from the concept below.\n";

// 템플릿 컨셉(2026-11-15 오너 "템플릿을 픽스하고 사람만 갈아끼우면 되는 거 아님?", "샘플이랑 다르면 사기급"):
// concepts.json 의 template(예: "large/1415.webp") 이미지를 그대로 두고 사람만 바꾼다. 남녀·나이 무관.
// 모델: 처음엔 Pro 가 템플릿 속 사람을 그대로 돌려줘(옛 지시문, 4장 중 3장) 2.1 로 고정했으나, 지금 지시문으로 Pro 재실측
// (60대·남성·다른 여성) 얼굴 교체 확인 → 오너 "매직부스 말고는 다 프로" 에 따라 Pro.
const TEMPLATE_INSTRUCTION =
  "The FIRST image is a finished studio photograph used as a fixed template. Reproduce it exactly — the same background " +
  "and set, every decoration (each bauble, ribbon and light in the same place, size and colour), the same garment type and " +
  "colour, pose, body angle, head tilt, gaze direction, expression, framing, crop, lighting and colour grade. Replace ONLY " +
  "the person: the person in the template must be completely replaced by the person in the SECOND image — do not keep " +
  "the template person's face. Take from the second image only who the person is: their face, facial features, face " +
  "shape, skin tone, age, sex, body build and hair colour, reproduced exactly so they are clearly recognisable. Ignore " +
  "the pose, expression, clothing, accessories (tiaras, veils, hats, glasses that are not part of their face) and " +
  "background of the second image. The person can be any sex and any age: if they are a man, an older person or a " +
  "child, keep the template's pose, garment type, colours and set, and translate only the hairstyle, makeup, jewellery " +
  "and the garment's cut and fit into what naturally suits this person (for example a man gets a man's short hairstyle " +
  "and a turtleneck that fits a man's shoulders and chest, no makeup). Keep their real age — do not make them younger or " +
  "older. Natural skin texture, realistic adult proportions, no extra people, no text.";

// 템플릿 컨셉 피부·원단 결(2026-11-15 오너 "피부결이랑 원단결이 AI 같은 게 더 문제"): 2K 같은 조건 비교에서
// 이 문구가 있어야 모공·잔털·니트 코가 살았다(없으면 매끈한 도자기 피부). 맨 끝에 둔다.
const TEMPLATE_TEXTURE =
  "\n\nSKIN TEXTURE (final rule): the face must have real photographic skin at full 2K detail — visible fine pores on the " +
  "nose, cheeks and forehead, faint natural micro-texture and tiny unevenness in tone, fine vellus hairs along the cheek and " +
  "jaw catching the light, natural lip lines; only temporary blemishes (acne, spots) are removed. The skin must NOT look " +
  "smoothed, airbrushed, porcelain, waxy, glossy-plastic or painted, and the template's smooth skin must not be copied — " +
  "render this person's real skin. The knit must show individual stitches and slight fuzz.";

// 자세·표정은 컨셉 글이 정한다 — 사진은 "누구인지"만(2026-11-15 오너: 샘플은 다 다른데 실제 생성은 비슷).
const POSE_FROM_CONCEPT =
  "POSE AND EXPRESSION COME ONLY FROM THE CONCEPT TEXT, never from the photo: the provided photo(s) are used " +
  "ONLY to know who the person is. Ignore the head angle, gaze, facial expression, smile, mouth, hand position, " +
  "body angle, framing and background of the photo, and render exactly the pose, head turn, gaze direction, " +
  "expression and framing the concept describes — for example, if the concept says laughing with teeth showing, " +
  "looking back over the shoulder, eyes lowered or chin toward one shoulder, do exactly that even if the photo is " +
  "a neutral front-facing face. Wherever the concept says to keep the face exactly as in the reference photo, that " +
  "means the identity only (facial features, face shape, skin, hair colour), never the expression, head angle or pose. ";

// 사실적 의상 렌더링 공통 문구 (플라스틱/붙인 듯한 느낌 방지) — 의상이 관여하는 모드에만 적용.
const REALISTIC_GARMENT =
  "The clothing must look like REAL, photographed garments with a bespoke, made-to-measure " +
  "tailored fit precisely following the person's own frame — natural fabric texture and weave, " +
  "subtle natural creases and soft fabric shadows, collars and lapels that lie flat and sit " +
  "naturally and symmetrically. STRICTLY AVOID any artificial look: no plastic/glossy/rubbery " +
  "fabric, no painted or illustrated appearance, no stiff cardboard collar, no floating or " +
  "pasted-on garment, no costume-like styling, no AI artifacts. ";

/* ============================================================
   Vertex AI 경로
   AI Studio API(generativelanguage)와 "같은 모델, 다른 인프라" 다.
   2026-08-06: AI Studio 쪽 이미지 모델이 종일 503(high demand) 인 상태에서
   Vertex 로는 gemini-3-pro-image 가 정상 생성됐다(200, 29s). 그래서 Vertex 를
   1순위로 쓰고 AI Studio 를 폴백으로 둔다.
   ⚠️ location 은 반드시 global — us-central1 은 404 (모델 미배포).
   ============================================================ */
const VERTEX_LOCATION = "global";
let aiStudioBlockedUntil = 0;
let vertexTokenCache = { token: null, exp: 0 };

function b64url(buf) {
  return Buffer.from(buf).toString("base64")
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

// 서비스 계정 → OAuth 액세스 토큰. 1시간짜리라 람다가 살아있는 동안 재사용한다.
async function getVertexToken(sa) {
  if (vertexTokenCache.token && Date.now() < vertexTokenCache.exp) {
    return vertexTokenCache.token;
  }
  const { createSign } = await import("node:crypto");
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now, exp: now + 3600,
  }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const jwt = `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("vertex token 실패: " + JSON.stringify(j).slice(0, 150));
  // 실제 만료(3600s)보다 5분 일찍 버려서 경계에서 만료된 토큰을 쓰지 않게 한다
  vertexTokenCache = { token: j.access_token, exp: Date.now() + 55 * 60 * 1000 };
  return j.access_token;
}

// 생성 완료 알림. 서버리스는 응답을 보내고 나면 얼어붙을 수 있어서
// fire-and-forget 이 아니라 응답 전에 await 한다(FCM 왕복 ~200ms).
// 실패해도 생성 결과와는 무관하므로 삼킨다.
// lang: 앱이 보낸 표시 언어("en" 이면 영어 알림). 구버전 앱은 안 보내므로 한국어 그대로.
async function notifyDone(pushToken, count, conceptTitle, galleryId, lang, conceptId, pushDiag) {
  // 발송 결과를 반드시 남긴다. 이게 없어서 "완료 알림이 원격(FCM→APNs)으로 가는지,
  // 로컬 예비 경로로 뜨는지"를 신고를 받고도 판별할 수 없었다 (2026-08-25).
  //   · pushToken 없음  → 앱이 FCM 토큰을 못 얻었다는 뜻 (initPush 실패/행)
  //   · 실패: 401 third-party auth → Firebase 에 APNs 키가 없거나 무효
  if (!pushToken) {
    console.log(`[push] genDone: pushToken 없음 — 원격 미발송(웹이거나 앱 initPush 실패)${pushDiag ? ` diag=${String(pushDiag).slice(0, 120)}` : ""}`);
    return;
  }
  try {
    const { sendToToken } = await import("./_lib/push.js");
    const en = lang === "en";
    const titleEn = en && conceptId != null
      ? (ALL_CONCEPTS.find((c) => String(c.id) === String(conceptId))?.title_en || "") : "";
    const withData = (msg, data) => ({ ...msg, data });
    const r = await sendToToken(pushToken, withData(en ? {
      title: "Your photo is ready ✨",
      body: titleEn
        ? `'${titleEn}' ${count > 1 ? `(${count} photos) ` : ""}is ready to view`
        : "Open the app to see it",
    } : {
      title: "사진이 완성됐어요 ✨",
      body: conceptTitle
        ? `'${conceptTitle}' ${count > 1 ? count + "장 " : ""}확인해 보세요`
        : "앱을 열어 확인해 보세요",
      // galleryId 추가 — 구버전 앱은 모르는 필드라 무시한다. 새 앱은 "방금 그거"를
      // 갤러리 최신 항목 추정 대신 정확히 이 항목으로 바로 연다.
    }, galleryId ? { kind: "genDone", count, galleryId: String(galleryId) } : { kind: "genDone", count }));
    if (r?.ok) console.log("[push] genDone 발송 ok:", r.name || "");
    else console.error("[push] genDone 실패:", r?.status || "", String(r?.error || "").slice(0, 200));
  } catch (e) { console.error("[push] genDone 예외:", e?.message || e); }
}

function vertexSA() {
  const raw = process.env.VERTEX_SA_JSON;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

// 하루 무료 1장 — 게이트에서 잡아 두고(auth.js holdFreeUsage) 성공하면 그대로 둔다(keepFreeUsage).
// 그 밖의 끝(실패 응답·예외)에서는 여기서 되돌린다. 실패 응답은 **보내기 전에** 되돌린다 — 응답이 나간 뒤의
// 작업은 잘릴 수 있고, 사용자가 곧바로 다시 누르면 풀린 상태여야 한다. (아래 실패 반환은 전부 return res.status(4xx/5xx).json(...))
export default async function handler(req, res) {
  const hold = { admin: null, id: null };
  const sendJson = res.json.bind(res);
  res.json = async (body) => {
    if (res.statusCode >= 400) await releaseHold(hold);
    return sendJson(body);
  };
  try {
    return await handleGenerate(req, res, hold);
  } finally {
    await releaseHold(hold);
  }
}

async function releaseHold(hold) {
  if (!hold.id) return;
  const id = hold.id;
  hold.id = null;
  await releaseFreeUsage(hold.admin, id).catch((e) => console.error(`[free-hold] 되돌리기 실패 id=${id}:`, e?.message || e));
}

// 무료 1장 확정 — 게이트에서 넣은 행이 곧 오늘 기록이라 풀지 않게 표시만 한다.
// 잡은 게 없으면(있을 수 없는 경로지만) 예전처럼 여기서 기록한다.
async function keepFreeUsage(hold, admin, userId) {
  if (hold.id) { hold.id = null; return; }
  await admin.from("usage_log").insert({ user_id: userId })
    .then(() => {}).catch((e) => console.error("usage_log insert 실패:", e));
}

async function handleGenerate(req, res, hold) {
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","authorization,content-type");
  if (req.method === "OPTIONS") return res.status(204).end();

  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST 만 받습니다." });
  }

  // 1) 사용자 인증
  const auth = await getAuthedUser(req);
  // 게스트 첫 1장(2026-10-09): 로그인 안 했으면 기기당 1회만 — 미리보기 2장을 만들어 고르게 한다.
  //   ⚠️ 생성 전용. 얼굴 앵커·채워 맞춤·말로 고치기·세부 조정·옷 사진은 로그인해야 한다.
  let guestClaim = null;
  if (auth.error) {
    const g = req.body && req.body.guest;
    const b0 = req.body || {};
    if (!g) return res.status(auth.status).json({ error: auth.error });
    const hasOptions = (b0.studio && b0.studio.overrides && Object.keys(b0.studio.overrides).length) || b0.outfitBase64;
    if (b0.faceAnchor || b0.fit || b0.retouchText || b0.proSample || hasOptions) {
      return res.status(403).json({ error: "로그인하면 쓸 수 있어요.", needLogin: true });
    }
    guestClaim = await claimGuest(req, makeAdmin(), g);
    if (!guestClaim.ok) return res.status(guestClaim.status).json(guestClaim.body);
  }
  const isGuest = !!guestClaim;
  // 게스트가 오류로 끝나면(얼굴 없음·혼잡 등) 첫 1장 기회를 되돌린다 — 어떤 오류 경로든 빠짐없이.
  if (isGuest) {
    const json0 = res.json.bind(res);
    let released = false;
    res.json = (body) => {
      if (res.statusCode >= 400 && !released) { released = true; guestClaim.release(); }
      return json0(body);
    };
  }
  const user = isGuest ? null : auth.user;
  const admin = isGuest ? makeAdmin() : auth.admin;
  const unlimited = isGuest ? false : isUnlimited(user);
  const dailyLimit = isGuest ? 0 : dailyLimitFor(user); // 테스터 3 / 일반 2(9/30 전 가입)·1(그 뒤 가입)

  // ── 페이스 프로필 품질 게이트 2차(서버) ──────────────────────────────
  // face-profile-v1.md §1: "품질 게이트(클라 1차 + 서버 2차) … 미달 컷은 그 자리에서
  // 사유와 함께 재촬영 요구". 클라는 밝기·블러·해상도만 보고, 얼굴이 실제로 한 명
  // 잡히는지는 여기서 판정한다.
  //
  // ⚠️ 별도 엔드포인트를 만들지 않고 generate 안의 분기로 둔다. Vercel Hobby 의
  //    서버리스 함수 상한이 12개인데 지금 정확히 12개라, 파일을 하나라도 더 만들면
  //    배포가 통째로 실패한다(api/concepts.js 의 drops 합침과 같은 이유).
  //
  // 생성이 아니므로 한도·크레딧·차감 로직에 닿기 전에 반환한다. 사진은 검사에만
  // 쓰이고 저장하지 않는다.
  if (req.body && req.body.faceCheck) {
    const key = process.env.GEMINI_API_KEY;
    const { mimeType: fcMime, base64: fcData } = req.body;
    if (!key) return res.status(500).json({ error: "서버에 GEMINI_API_KEY 가 없습니다." });
    if (!fcData || !/^image\//.test(fcMime || "")) {
      return res.status(400).json({ error: "mimeType, base64 가 필요합니다." });
    }
    const r = await precheckHasFace(key, fcMime, fcData);
    return res.status(200).json({ ok: !!r.hasFace, reason: r.hasFace ? null : "no_face" });
  }

  // ── 페이스 프로필 앵커 생성 (v1.1 개정: 2026-08-24 오너 지시) ──────────────
  // 사용자가 올린 셀카 1~5장으로 "기준 정면 사진"(앵커) 한 장을 생성해 돌려준다.
  // 클라는 앵커를 사용자에게 확인받은 뒤("이 얼굴이 맞아요?") 기기에만 저장하고,
  // 이후 모든 생성의 얼굴 참조로 앵커 1장을 쓴다.
  //   근거(docs/face-profile-ab.md 실측): 참조 3장은 1장 대비 정확도 이득이 없고
  //   포즈 누출(3/4측면)만 생겼다 → 깨끗한 정면 1장으로 수렴시키는 게 맞다.
  // 셀카는 이 요청에서만 쓰고 저장하지 않는다(§2-3 비보관 원칙 동일).
  // 크레딧 차감 없음. 대신 계정당 24시간 6회 캡 — 클라 UX는 재생성 2회로 묶지만
  // 서버 캡이 없으면 공짜 Pro 생성 루프가 된다.
  if (req.body && req.body.faceAnchor) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.status(500).json({ error: "서버에 GEMINI_API_KEY 가 없습니다." });
    const shots = (Array.isArray(req.body.shots) ? req.body.shots : [])
      .filter((s) => s && typeof s.base64 === "string" && /^image\//.test(s.mimeType || ""))
      .slice(0, 5);
    if (!shots.length) {
      return res.status(400).json({ error: "shots(셀카 1~5장)가 필요합니다." });
    }

    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { count: anchorCount, error: cntErr } = await admin
      .from("usage_log")
      .select("*", { count: "exact", head: true })
      .eq("user_id", user.id).eq("kind", "face_anchor").gte("created_at", since);
    if (!cntErr && (anchorCount || 0) >= 6 && !unlimited) {
      return res.status(429).json({
        error: "얼굴 등록 생성을 오늘은 다 사용했어요. 내일 다시 시도해 주세요 🙂",
        anchorLimit: true,
      });
    }

    const n = shots.length;
    const anchorPrompt =
      (n > 1
        ? `The ${n} reference photos show the SAME person from different angles. `
        : "The reference photo shows a person. ") +
      "Create ONE neutral front-facing portrait of this person, like a casual ID reference photo: " +
      "facing the camera directly, neutral relaxed expression, shoulders-up framing, " +
      "plain light neutral wall background, soft even indoor light. " +
      // 정체성(=골격/이목구비 배치)은 절대 건드리지 않고, 피부는 화보 리터처가 하는
      // 수준으로 정리한다. 앵커는 이후 모든 생성의 얼굴 원본이 되기 때문에, 여기에
      // 여드름·잡티가 박히면 만드는 사진마다 그대로 따라간다. (본문 SKIN 규칙과 동일 기준)
      "CRITICAL — reproduce this person's real facial identity EXACTLY as seen in the " +
      (n > 1 ? "references" : "reference") + ": same bone structure, eye shape and spacing, nose, " +
      "lips, jawline, face width and proportions, hairline, and their real skin tone and undertone. " +
      "Do NOT slim the face, do NOT enlarge the eyes, do NOT change any facial proportion, " +
      "do NOT add makeup, do NOT turn it into a glamour shot. " +
      "SKIN — retouch it the way a professional retoucher would: cleanly remove acne, pimples, " +
      "temporary spots, blemishes, blotchy redness and dark under-eye circles, and even out the " +
      "skin tone into clear healthy skin. Keep pore texture and fine skin detail visible — " +
      "never blurred, plastic, waxy or airbrushed flat. " +
      "It must look like this exact person on a good skin day, in plain honest lighting.";

    const anchorBody = {
      contents: [{
        role: "user",
        parts: [
          { text: anchorPrompt },
          ...shots.map((s) => ({ inline_data: { mime_type: s.mimeType, data: s.base64 } })),
        ],
      }],
      generationConfig: { imageConfig: { imageSize: "2K" } },
    };
    const callAnchor = async (model, timeoutMs, cfg = anchorBody) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const up = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
          { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify(cfg), signal: controller.signal }
        );
        if (!up.ok) return null;
        const j = await up.json().catch(() => null);
        const part = (j?.candidates?.[0]?.content?.parts || [])
          .find((x) => x.inlineData || x.inline_data);
        return part ? (part.inlineData || part.inline_data) : null;
      } catch (_) { return null; } finally { clearTimeout(timer); }
    };

    // 앵커는 이후 모든 생성의 기준이라 품질이 중요 → Pro 우선, 실패 시 base 폴백.
    // (base 는 2K 설정을 안 받으므로 generationConfig 를 뺀 본문으로 호출)
    let anchorModel = "gemini-3-pro-image";
    let inline = await callAnchor("gemini-3-pro-image", 60000);
    if (!inline) inline = await callAnchor("gemini-3-pro-image", 40000);
    if (!inline) {
      const { generationConfig, ...baseBody } = anchorBody;
      anchorModel = "gemini-3.1-flash-image";
      inline = await callAnchor("gemini-3.1-flash-image", 30000, baseBody);
    }
    if (!inline) {
      return res.status(503).json({
        error: "지금 이미지 서버가 붐비고 있어요.\n잠시 뒤 다시 시도해 주세요 🙂",
        busy: true,
      });
    }

    admin.from("usage_log").insert({ user_id: user.id, kind: "face_anchor" })
      .then(() => {}).catch(() => {});
    // ⚠️ 앵커에는 일반 결과물용 shrinkOutput(1024/q82)을 쓰면 안 된다.
    //    앵커는 (1) 사용자가 "이 얼굴 맞아요?" 로 화질을 직접 판단하는 이미지이고
    //    (2) 이후 모든 생성의 얼굴 원본이라, 여기서 뭉개면 만드는 사진마다 뭉개진다.
    //    실제로 2K 로 만들어 놓고 1024/q82 로 깎아 돌려주고 있었다.
    const anchorOut = await shrinkAnchor(inline.data, inline.mimeType || inline.mime_type || "image/png");
    // 비보관 증명 로그 — 장수와 모델만 남긴다 (§2-3).
    console.log(`[generate] faceAnchor shots=${n} model=${anchorModel} bytes=${anchorOut.bytes} stored=never`);
    return res.status(200).json({ ok: true, mimeType: anchorOut.mime, base64: anchorOut.base64 });
  }

  // ── 정방향 맞춤: 채워 맞춤(outpaint) (v2 SPEC §3, 2026-09 신규) ─────────────
  // 계약: fit:"outpaint" + 원본 이미지 → 세로 3:4 로 채워 맞춤. 1 크레딧 고정(하루
  // 무료 한도 대상 아님) — 실패 시 차감 없음. **원본 픽셀은 절대 다시 그리지 않는다.**
  //   방법: (1) 원본을 3:4 캔버스 정중앙에 놓고 바깥은 흐린 밑그림으로 채운 "초안"을
  //   모델에 보내 바깥 테두리만 자연스럽게 확장하게 시킨다. (2) 모델이 중앙 사진 영역을
  //   손댔어도 결과에 반영되지 않도록, 모델 출력 위에 원본을 다시 같은 위치·배율로
  //   강제 합성해 덮어씌운다. 이 2단계 덕분에 "인물이 다시 그려지는" 실패가 구조적으로
  //   불가능하다(모델 실력에 기대지 않는다).
  //   가로 사진(넓음)이면 위아래를, 세로로 좁은 사진이면 좌우를 채운다.
  if (req.body && req.body.fit === "outpaint") {
    const key = process.env.GEMINI_API_KEY;
    const { mimeType: opMime, base64: opData } = req.body;
    if (!key) return res.status(500).json({ error: "서버에 GEMINI_API_KEY 가 없습니다." });
    if (!opData || !/^image\//.test(opMime || "")) {
      return res.status(400).json({ error: "mimeType, base64 가 필요합니다." });
    }

    // 크레딧 게이트 — 무제한 계정은 면제. 하루 무료 한도는 대상이 아니다(스펙 §3).
    let creditsLeft = 0;
    if (!unlimited) {
      const credit = await getCreditInfo(admin, user.id);
      creditsLeft = credit.error ? 0 : credit.creditsAvailable;
      if (creditsLeft < 1) {
        return res.status(429).json({
          error: "채워 맞춤은 크레딧이 필요해요.\n친구를 초대하면 1명당 크레딧 3개가 생겨요!",
          credits: 0,
        });
      }
    }

    const sharp = (await import("sharp")).default;
    let srcBuf, meta;
    try {
      // 알파 제거 — 이후 모든 합성(거울 반사 스트립 포함)을 3채널로 통일해 채널 수
      // 불일치로 sharp 가 조용히 이상하게 동작하는 걸 막는다.
      srcBuf = await sharp(Buffer.from(opData, "base64")).rotate()
        .flatten({ background: { r: 255, g: 255, b: 255 } }).toBuffer();
      meta = await sharp(srcBuf).metadata();
    } catch (e) {
      return res.status(400).json({ error: "이미지를 읽지 못했어요." });
    }
    const srcW = meta.width, srcH = meta.height;
    if (!srcW || !srcH) return res.status(400).json({ error: "이미지 크기를 읽지 못했어요." });

    const TARGET_RATIO = 3 / 4; // width / height
    // 이미 3:4 면 채울 게 없다 — 크레딧 없이 그대로 반환.
    if (Math.abs(srcW / srcH - TARGET_RATIO) < 0.01) {
      const out = await sharp(srcBuf).jpeg({ quality: 92 }).toBuffer();
      const shrunkNoop = await shrinkOutput(out.toString("base64"), "image/jpeg");
      return res.status(200).json({
        mimeType: shrunkNoop.mime, base64: shrunkNoop.base64,
        credits: unlimited ? null : creditsLeft, quotaUsed: 0, quotaLimit: null,
      });
    }

    let canvasW, canvasH, padLeft, padTop, fillAxis;
    if (srcW / srcH > TARGET_RATIO) {
      // 가로로 넓다(가로 사진 포함) → 위아래를 채운다
      canvasW = srcW;
      canvasH = Math.round(srcW / TARGET_RATIO);
      padLeft = 0;
      padTop = Math.round((canvasH - srcH) / 2);
      fillAxis = "top and bottom (above and below the photo)";
    } else {
      // 세로로 좁다 → 좌우를 채운다
      canvasH = srcH;
      canvasW = Math.round(srcH * TARGET_RATIO);
      padTop = 0;
      padLeft = Math.round((canvasW - srcW) / 2);
      fillAxis = "left and right (both sides of the photo)";
    }
    const padRight = canvasW - srcW - padLeft;
    const padBottom = canvasH - srcH - padTop;

    // 실측(2026-09-16, 오너 지적):
    //  v1(블러 밑그림) — 모델이 "이미 채워진 영역"으로 보고 그대로 돌려준다(=아무것도
    //    안 그림) → 딱딱한 이음선만 남았다.
    //  v2(거울 반사 밑그림) — 대부분 케이스는 좋아졌지만, 반사한 스트립 안에 인물
    //    윤곽(머리/얼굴 경계)이 통째로 들어가면 모델이 그 실루엣을 못 지우고 하늘 위에
    //    "머리 유령"이 뜨는 사고가 났다(실외 배경 샘플에서 실측).
    //  → **가장자리 1px 를 늘려 채우는 클램프(edge clamp)** 로 바꾼다. 색 얼룩만 있고
    //    사람 형태 정보가 전혀 없어서 "이미 있는 그림"으로 오인하지도, 유령 실루엣을
    //    만들지도 않는다(실측: 3종 샘플 모두 이 문제 재발 없음).
    async function clampFillVertical(h, fromTop) {
      if (h <= 0) return null;
      const row = fromTop
        ? await sharp(srcBuf).extract({ left: 0, top: 0, width: srcW, height: 1 }).toBuffer()
        : await sharp(srcBuf).extract({ left: 0, top: srcH - 1, width: srcW, height: 1 }).toBuffer();
      return sharp(row).resize(srcW, h, { fit: "fill" }).toBuffer();
    }
    async function clampFillHorizontal(w, fromLeft) {
      if (w <= 0) return null;
      const col = fromLeft
        ? await sharp(srcBuf).extract({ left: 0, top: 0, width: 1, height: srcH }).toBuffer()
        : await sharp(srcBuf).extract({ left: srcW - 1, top: 0, width: 1, height: srcH }).toBuffer();
      return sharp(col).resize(w, srcH, { fit: "fill" }).toBuffer();
    }

    const draftComposites = [{ input: srcBuf, left: padLeft, top: padTop }];
    if (padTop > 0) {
      draftComposites.push({ input: await clampFillVertical(padTop, true), left: padLeft, top: 0 });
    }
    if (padBottom > 0) {
      draftComposites.push({ input: await clampFillVertical(padBottom, false), left: padLeft, top: padTop + srcH });
    }
    if (padLeft > 0) {
      draftComposites.push({ input: await clampFillHorizontal(padLeft, true), left: 0, top: padTop });
    }
    if (padRight > 0) {
      draftComposites.push({ input: await clampFillHorizontal(padRight, false), left: padLeft + srcW, top: padTop });
    }
    const draftCanvas = await sharp({
      create: { width: canvasW, height: canvasH, channels: 3, background: { r: 128, g: 128, b: 128 } },
    }).composite(draftComposites).png().toBuffer();

    const sideList = padTop > 0
      ? `the TOP ${padTop}px (y=0..${padTop}) and BOTTOM ${padBottom}px (y=${padTop + srcH}..${canvasH})`
      : `the LEFT ${padLeft}px (x=0..${padLeft}) and RIGHT ${padRight}px (x=${padLeft + srcW}..${canvasW})`;
    const outpaintPrompt =
      `This ${canvasW}x${canvasH} canvas contains a real photo pasted at its exact original scale, ` +
      `plus stretched placeholder strips filling ${sideList} (a single edge row/column of pixels smeared ` +
      `to fill the space — just a rough color guide, not real content). ` +
      `The stretched strips are ONLY a placeholder for composition — they are NOT the final content and ` +
      `must NOT be kept as a smeared/stretched copy. ` +
      `TASK: completely REPAINT those placeholder strips with newly imagined, photorealistic content that ` +
      `plausibly continues the same scene — same background/environment, same surface, same perspective and ` +
      `same lighting direction as the sharp photo in the middle — so the whole image looks like ONE original, ` +
      `un-edited photograph taken with a wider vertical field of view. Do not simply blur, stretch, duplicate ` +
      `or smear the existing pixels — generate genuinely new detail (texture, depth, objects such as more ` +
      `wall/floor/sky/street/foliage as appropriate) consistent with the scene. ` +
      `Do NOT invent new people, faces, text, logos or watermarks in the extension. ` +
      `CRITICAL: do NOT modify, crop, retouch, re-light, warp or regenerate ANY pixel of the sharp, in-focus ` +
      `photo area in the middle — leave that exact region completely untouched, pixel for pixel.`;

    const callOutpaint = async (model, timeoutMs, useCfg) => {
      const body = {
        contents: [{
          role: "user",
          parts: [
            { text: outpaintPrompt },
            { inline_data: { mime_type: "image/png", data: draftCanvas.toString("base64") } },
          ],
        }],
        ...(useCfg
          ? { generationConfig: { imageConfig: { imageSize: "2K", aspectRatio: "3:4" } } }
          : {}),
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const up = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
          { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify(body), signal: controller.signal }
        );
        if (!up.ok) return null;
        const j = await up.json().catch(() => null);
        const part = (j?.candidates?.[0]?.content?.parts || [])
          .find((x) => x.inlineData || x.inline_data);
        return part ? (part.inlineData || part.inline_data) : null;
      } catch (_) { return null; } finally { clearTimeout(timer); }
    };

    let inline = await callOutpaint("gemini-3-pro-image", 60000, true);
    if (!inline) inline = await callOutpaint("gemini-3-pro-image", 40000, true);
    if (!inline) inline = await callOutpaint("gemini-3.1-flash-image", 30000, false);
    if (!inline) {
      return res.status(503).json({
        error: "지금 이미지 서버가 붐비고 있어요.\n잠시 뒤 다시 시도해 주세요.\n크레딧은 차감되지 않았어요 🙂",
        busy: true, credits: unlimited ? null : creditsLeft,
      });
    }

    // ⚠️ 핵심 안전장치 — 모델 출력을 그대로 믿지 않는다. 캔버스 배율에 맞춰 원본을
    // 다시 리사이즈해 정확히 같은 위치에 강제로 덮어씌운다. 모델이 중앙을 어떻게
    // 손댔든 최종 결과의 중앙 영역은 항상 우리 원본에서만 나온다.
    let finalOut, finalOutMime = "image/jpeg";
    try {
      const modelBuf = Buffer.from(inline.data, "base64");
      const modelMeta = await sharp(modelBuf).metadata();
      const outW = modelMeta.width, outH = modelMeta.height;
      if (!outW || !outH) throw new Error("모델 출력 크기를 읽지 못함");
      // ⚠️ 실측(2026-09-16): 모델이 "3:4"를 요청받고도 1792x2400(=0.7467)처럼 살짝
      //    어긋난 비율을 돌려줄 때가 있다(0.75 대비 0.4% 오차) — "정확히 3:4" 요구를
      //    못 맞춘다. 모델 출력 비율에 맞춰 크롭하는 대신, 우리가 이미 정확히 계산해
      //    둔 canvasW x canvasH(= srcW/srcH 기준으로 3:4 에 가장 가깝게 반올림한 값,
      //    오차 0.03% 이하)로 강제 리사이즈한다 — 크롭으로 그림을 잘라내지 않으면서
      //    가능한 한 정확한 3:4 를 보장한다. 부수 효과로 scale=1 이 돼서 원본을
      //    다시 리샘플할 필요도 없어진다(픽셀 보존에 더 유리).
      const baseImg = sharp(modelBuf).resize(canvasW, canvasH, { fit: "fill" });
      const cw = canvasW, ch = canvasH;
      const scale = 1;
      const pasteW = srcW;
      const pasteH = srcH;
      const pasteLeft = padLeft;
      const pasteTop = padTop;

      // ── 채우기 실패 판정 (오너 지시 2026-09-16) — 눈이 아니라 숫자로 확인 ──────
      // 모델이 우리가 준 밑그림(거울 반사)을 그대로 돌려주면(=아무것도 안 그림),
      // 패딩 영역의 가장자리 바깥쪽 밴드가 밑그림과 거의 동일한 픽셀값을 가진다.
      // → 그 밴드를 밑그림(같은 좌표로 리샘플)과 픽셀 단위로 비교해 평균 절대오차를
      //   재고, 너무 작으면(=베낀 수준) 실패로 처리해 크레딧을 물리지 않는다.
      const vertical = padTop > 0;
      let fillFailed = false;
      let fillDiffLog = "n/a";
      try {
        const bandPx = Math.max(6, Math.round(Math.min(canvasW, canvasH) * 0.02));
        const draftResized = await sharp(draftCanvas)
          .resize(cw, ch, { fit: "fill" }).removeAlpha().raw()
          .toBuffer({ resolveWithObject: true });
        const modelRaw = await baseImg.clone().removeAlpha().raw()
          .toBuffer({ resolveWithObject: true });
        const { data: dData, info: dInfo } = draftResized;
        const { data: mData, info: mInfo } = modelRaw;
        if (dInfo.width === mInfo.width && dInfo.height === mInfo.height) {
          const ch3 = mInfo.channels;
          const W = mInfo.width, H = mInfo.height;
          // 패딩 방향의 "가장 바깥쪽" 밴드만 본다 — 원본과 맞닿은 이음선 근처는
          // 페더/모델이 부분적으로 손댔을 수 있어 판정이 흔들린다.
          let sum = 0, n = 0;
          const sampleRow = (y) => {
            for (let x = 0; x < W; x += 4) {
              const i = (y * W + x) * ch3;
              for (let c = 0; c < 3; c++) { sum += Math.abs(dData[i + c] - mData[i + c]); n++; }
            }
          };
          const sampleCol = (x) => {
            for (let y = 0; y < H; y += 4) {
              const i = (y * W + x) * ch3;
              for (let c = 0; c < 3; c++) { sum += Math.abs(dData[i + c] - mData[i + c]); n++; }
            }
          };
          if (vertical) {
            for (let y = 0; y < Math.min(bandPx, Math.round(padTop * scale)); y++) sampleRow(y);
            for (let y = Math.max(0, H - bandPx); y < H; y++) {
              if (Math.round(padBottom * scale) > 0) sampleRow(y);
            }
          } else {
            for (let x = 0; x < Math.min(bandPx, Math.round(padLeft * scale)); x++) sampleCol(x);
            for (let x = Math.max(0, W - bandPx); x < W; x++) {
              if (Math.round(padRight * scale) > 0) sampleCol(x);
            }
          }
          if (n > 0) {
            const meanAbsDiff = sum / n;
            fillDiffLog = meanAbsDiff.toFixed(2);
            // 임계값 3.0/255 — 재인코딩(jpeg) 오차보다는 크고, 실제로 다시 그린
            // 콘텐츠라면 훨씬 큰 차이가 난다(실측: 성공 케이스 10~60대, 미채움 케이스 <1).
            if (meanAbsDiff < 3.0) fillFailed = true;
          }
        }
      } catch (e) {
        console.error("[outpaint] 채우기 판정 실패(계속 진행):", e?.message || e);
      }

      if (fillFailed) {
        console.error(`[outpaint] 채우기 실패 판정 — diff=${fillDiffLog} (모델이 밑그림을 그대로 반환)`);
        return res.status(503).json({
          error: "채워 맞춤이 잘 되지 않았어요.\n잠시 뒤 다시 시도해 주세요.\n크레딧은 차감되지 않았어요 🙂",
          busy: true, credits: unlimited ? null : creditsLeft,
        });
      }
      console.log(`[outpaint] 채우기 판정 통과 — diff=${fillDiffLog}`);

      // 원본↔모델 확장부 경계에 실측(2026-09-16) 딱딱한 이음선이 보여서, 원본 쪽
      // 가장자리(패딩이 있는 축만) 만 살짝 페더링해 넘어간다 — 인물이 있는 중앙은
      // 페더 폭 밖이라 전혀 영향받지 않는다.
      // ⚠️ joinChannel 은 base·mask 를 둘 다 **raw 픽셀 + 명시적 {raw:{width,height,
      //    channels}} 옵션**으로 줘야 실제로 4채널(RGBA)이 된다. PNG로 인코딩된
      //    버퍼를 그냥 넘기면(이전 두 버전 다 이 실수) sharp 가 조용히 무시하고
      //    3채널 그대로 나간다 — 페더 폭을 얼마로 줘도 이음선이 그대로 딱딱했던 원인.
      //    (2026-09-16 실측으로 확인: raw+raw 조합만 hasAlpha:true 로 나온다.)
      const feather = Math.max(16, Math.round(Math.min(pasteW, pasteH) * 0.03));
      const gradSvg = vertical
        ? `<svg xmlns="http://www.w3.org/2000/svg" width="${pasteW}" height="${pasteH}">` +
          `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">` +
          `<stop offset="0" stop-color="white" stop-opacity="0"/>` +
          `<stop offset="${(feather / pasteH).toFixed(4)}" stop-color="white" stop-opacity="1"/>` +
          `<stop offset="${(1 - feather / pasteH).toFixed(4)}" stop-color="white" stop-opacity="1"/>` +
          `<stop offset="1" stop-color="white" stop-opacity="0"/>` +
          `</linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" width="${pasteW}" height="${pasteH}">` +
          `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0">` +
          `<stop offset="0" stop-color="white" stop-opacity="0"/>` +
          `<stop offset="${(feather / pasteW).toFixed(4)}" stop-color="white" stop-opacity="1"/>` +
          `<stop offset="${(1 - feather / pasteW).toFixed(4)}" stop-color="white" stop-opacity="1"/>` +
          `<stop offset="1" stop-color="white" stop-opacity="0"/>` +
          `</linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`;
      const resizedOriginalRaw = await sharp(srcBuf)
        .resize(pasteW, pasteH, { fit: "fill" })
        .removeAlpha().raw().toBuffer(); // 3채널 raw
      const maskAlphaRaw = await sharp(Buffer.from(gradSvg)).resize(pasteW, pasteH)
        .extractChannel("alpha").raw().toBuffer(); // 1채널 raw, 정확히 pasteW x pasteH
      const pasteWithFeather = await sharp(resizedOriginalRaw, { raw: { width: pasteW, height: pasteH, channels: 3 } })
        .joinChannel(maskAlphaRaw, { raw: { width: pasteW, height: pasteH, channels: 1 } })
        .png().toBuffer();
      const composited = await baseImg
        .composite([{ input: pasteWithFeather, left: pasteLeft, top: pasteTop }])
        .jpeg({ quality: 92 })
        .toBuffer();
      // 실제 사용자 사진은 canvasW x canvasH 가 수천 px 까지 갈 수 있다 — 그대로
      // base64 로 돌려주면 Vercel 응답 4.5MB 한도를 넘겨 "오류 200"이 난다(파일
      // 상단 shrinkOutput 주석과 동일한 사고). 기존 generate 응답과 같은 축소 규칙을 쓴다.
      const shrunk = await shrinkOutput(composited.toString("base64"), "image/jpeg");
      finalOut = Buffer.from(shrunk.base64, "base64");
      finalOutMime = shrunk.mime;
    } catch (e) {
      console.error("[outpaint] 합성 실패:", e?.message || e);
      return res.status(503).json({
        error: "채워 맞춤에 실패했어요.\n잠시 뒤 다시 시도해 주세요.\n크레딧은 차감되지 않았어요 🙂",
        busy: true, credits: unlimited ? null : creditsLeft,
      });
    }

    if (!unlimited) {
      await consumeCredit(admin, user.id);
      creditsLeft = Math.max(0, creditsLeft - 1);
    }
    console.log(`[generate] outpaint ${srcW}x${srcH} → ${canvasW}x${canvasH} axis=${padTop ? "tb" : "lr"}`);
    return res.status(200).json({
      mimeType: finalOutMime,
      base64: finalOut.toString("base64"),
      credits: unlimited ? null : creditsLeft,
      quotaUsed: 0,
      quotaLimit: null,
      unlimited,
    });
  }

  // (정식 오픈: 베타 차단 제거 — 모든 로그인 사용자가 하루 무료 1장 + 크레딧 사용 가능)

  // 무료 Pro 체험(계정당 1회): 결과화면에서 "같은 사진 Pro로 무료 1회" 버튼이 보냄.
  //  → 하루한도/크레딧 게이트를 우회하고, 차감 없이 Pro 엔진으로 1장 생성 후 소진 기록.
  const wantProSample = !!(req.body && req.body.proSample);

  // 2) 오늘 사용량 + 크레딧 (무제한 사용자는 건너뜀)
  //    하루 한도 남으면 그걸 쓰고, 다 썼으면 크레딧으로 대체.
  let usage = { count: 0 };
  let useCredit = false;
  let creditsLeft = 0;
  let freeProSample = false;
  if (!unlimited && !isGuest) {
    usage = await countTodayUsage(admin, user.id);
    if (usage.error) {
      return res.status(500).json({ error: "사용 기록 조회 실패: " + usage.error });
    }

    if (wantProSample) {
      // 무료 Pro 체험 경로: 계정당 1회만
      const already = await getProSampleUsed(admin, user.id);
      if (already) {
        return res.status(403).json({
          error: "무료 Pro 체험은 이미 사용했어요. 크레딧을 충전하면 계속 Pro로 만들 수 있어요.",
          proSampleUsed: true,
        });
      }
      freeProSample = true; // 게이트 우회 (아래 한도 체크 스킵)
    } else {
      // 무료 1장은 여기서 **원자적으로 잡는다**(auth.js holdFreeUsage) — 생성이 끝나기 전에 같은 사람이
      // 또 보내도 두 번째는 무료로 못 나간다. 성공하면 keepFreeUsage, 실패로 끝나면 handler 가 되돌린다.
      // 묶음(count>1)은 크레딧 전용이라 무료를 잡지 않는다(아래 묶음 분기가 잔액을 직접 본다).
      const wantBatch = Number(req.body?.count) > 1 && !!BATCH_COST[Number(req.body?.count)];
      let gotFree = false;
      if (usage.count < dailyLimit && !wantBatch) {
        const h = await holdFreeUsage(admin, user.id, dailyLimit);
        if (h.error) {
          return res.status(500).json({ error: "사용 기록 조회 실패: " + h.error });
        }
        if (h.ok) { hold.admin = admin; hold.id = h.id; gotFree = true; }
      }
      if (!gotFree && (usage.count >= dailyLimit || !wantBatch)) {
        // 하루 한도 소진(또는 방금 다른 요청이 가져감) → 크레딧 확인
        const credit = await getCreditInfo(admin, user.id);
        creditsLeft = credit.error ? 0 : credit.creditsAvailable;
        if (creditsLeft > 0) {
          useCredit = true; // 크레딧으로 진행
        } else {
          return res.status(429).json({
            error:
              "오늘의 무료 한도를 모두 사용했어요.\n친구를 초대하면 1명당 크레딧 3개가 생겨요!",
            quotaUsed: usage.count,
            quotaLimit: dailyLimit,
            credits: 0,
          });
        }
      }
    }
  }

  // 3) 요청 본문 확인
  const {
    mimeType, base64, prompt: clientPrompt, conceptId, conceptTitle,
    // 아트 변환처럼 풍경/물건 사진을 받는 컨셉은 얼굴 검사 우회
    skipFacePrecheck,
    // 증명사진: 사용자가 고른 정장색/배경색 (서버에서 프롬프트 조립)
    idSuit, idBg, idBgName,
    // 인생네컷: 스타일 + 컷 인덱스 (서버가 컷별 포즈/악세서리 프롬프트 조립)
    fourcutStyle, cutIndex,
    // 인생네컷 스트립 한 장 생성 (신버전 앱). 없으면 구버전(컷별 생성) 경로.
    cutCount,
    // 커플: 두 번째 참조 사진(상대). 프롬프트가 "first/second reference image" 를
    // 지칭하므로 반드시 base64 → base64_2 순서로 넣는다.
    mimeType2, base64_2,
    // 드레스룸: 의상 사진 1~5장 [{mimeType,base64}] + 스타일("mirror"|"model").
    // 프롬프트는 전부 서버가 조립한다 — 폴라로이드처럼 반복 튜닝할 게 많아서,
    // 문구를 서버에 두면 앱 빌드 없이 고칠 수 있다.
    garments, dressStyle,
    // 묶음 생성 장수 (1/3/6/12). 요금표 밖의 값은 1장으로 취급.
    count,
    // 이 기기의 FCM 토큰(네이티브만). 생성이 끝나면 여기로 "완성됐어요"를 쏜다.
    // 앱이 완전히 종료돼도 도착한다 — 로컬 알림으로는 안 되던 부분.
    pushToken,
    // 앱이 토큰을 못 실었을 때 왜 못 실었는지(권한·등록 상태) — 로그에만 남긴다(2026-10-11 알림 미수신 추적).
    pushDiag,
    // 앱 표시 언어("ko"|"en") — 완료 알림 문구 언어. 없으면 한국어(구버전 앱).
    lang,
    // 페이스 프로필 v1.1 — 같은 사람의 얼굴을 여러 각도로 담은 참조 사진 3~5장.
    // [{ mimeType, base64, angle }] 형태이며 angle 은 로깅·정렬용 메타다.
    //
    // ⚠️ 서버는 이것을 절대 저장하지 않는다. 프로필의 정본은 사용자 기기이고
    //    (face-profile-v1.md §2-3, v1.1 오너 개정), 서버는 이 요청 한 번의
    //    참조로만 받아 응답 후 폐기한다 — 기존 1회 셀카 경로와 같은 데이터 경로다.
    //    DB 테이블도, 스토리지 업로드도 없다. 이 함수 밖으로 나가는 곳은
    //    Gemini/Vertex 호출뿐이며 그건 방침에 고지된 국외이전 경로다.
    faceRefs,
    // 브루클린 목적 사진(2026-10-09 이식): { purpose, presetId, overrides } + 옷 사진(선택).
    // 지시문은 서버 카탈로그로만 만든다(api/_lib/studio.js) — 앱은 id·값만 보낸다.
    studio, outfitBase64, outfitMime,
    // 조세핀 프리셋 드레스(2026-10-09 이식): { dressCode: "M01".."A80" }. 신랑도 함께면 base64_2(두 번째 사진).
    wedding,
  } = req.body || {};

  // 얼굴 참조 정규화 — 최대 5장(스펙 §1: 필수 3 + 선택 2), 형식 불량은 조용히 버린다.
  // 조용히 버리는 이유: 프로필이 깨져도 생성 자체는 1회 셀카로 성공해야 한다.
  const FACE_REF_MAX = 5;
  const faceRefList = (Array.isArray(faceRefs) ? faceRefs : [])
    .filter((r) => r && typeof r.base64 === "string" && /^image\//.test(r.mimeType || ""))
    .slice(0, FACE_REF_MAX);

  const batchCount = isGuest ? 2 : BATCH_COST[Number(count)] ? Number(count) : 1;
  const batchCost = isGuest ? 0 : BATCH_COST[batchCount];
  // ⚠️ prompt 는 **서버가 정한 값**을 쓴다. 앱이 보낸 건 컨셉을 못 찾을 때만 쓴다.
  //    (아래 로직 전체가 `prompt` 변수를 보므로 여기서 한 번만 정한다)
  const hasOutfit = !!studio && typeof outfitBase64 === "string" && !!outfitBase64 && /^image\//.test(outfitMime || "");
  const st = studio ? resolveStudio(studio, { faceRefCount: faceRefList.length, hasOutfit }) : null;
  if (st?.error) return res.status(400).json({ error: st.error });
  const isStudio = !!st;
  // 웨딩 드레스: 고른 그 드레스의 실제 컷(전면·후면)을 참조로 넣고 그대로 재현시킨다(조세핀 방식).
  const dress = wedding && typeof wedding.dressCode === "string" ? findDress(wedding.dressCode) : null;
  if (wedding && !dress) return res.status(400).json({ error: "드레스를 찾을 수 없어요." });
  const isWedding = !!dress;
  // 앱의 가짜 컨셉 id("dress:M48"·"studio:<preset>")를 갤러리 경로에 남긴다 — 연결이 끊겨 앱이 갤러리로 결과를 찾을 때
  // concept_id 가 0 이라 영영 못 찾고 "결과를 받지 못했어요" 를 띄웠다(오너 11/24 웨딩 드레스 6장: 서버는 6장 다 저장).
  const galleryKey = isWedding ? "dress-" + String(wedding.dressCode).replace(/[^A-Za-z0-9_-]/g, "")
    : isStudio && studio && studio.presetId ? "studio-" + String(studio.presetId).replace(/[^A-Za-z0-9_-]/g, "") : null;
  let weddingRefs = [];
  let weddingInstruction = "";
  if (isWedding) {
    for (const a of ["front", "back"]) {
      try {
        const r = await fetch(dressImageURL(dress.code, a), { signal: AbortSignal.timeout(8000) });
        if (r.ok) weddingRefs.push({ mimeType: r.headers.get("content-type") || "image/webp", base64: Buffer.from(await r.arrayBuffer()).toString("base64"), angle: a });
      } catch (_) {}
    }
    if (!weddingRefs.length) return res.status(502).json({ busy: true, error: "드레스 이미지를 불러오지 못했어요. 잠시 후 다시 시도해 주세요. 크레딧은 차감되지 않았어요 🙂" });
    weddingInstruction = buildPresetDressInstruction(dress, weddingRefs.map((r) => r.angle),
      { noBouquet: dress.kind === "after", skinRetouch: true }, base64_2 && mimeType2 ? "couple" : "bride_solo");
  }
  const prompt = isStudio ? st.instruction : isWedding ? weddingInstruction : resolvePrompt(conceptId, clientPrompt);
  if (!mimeType || !base64 || !prompt) {
    return res
      .status(400)
      .json({ error: "mimeType, base64, prompt 가 모두 필요합니다." });
  }

  // 커플 컨셉 가드 — 프롬프트가 "두 번째 참조 이미지"를 지칭하는데 사진이 한 장만 왔으면
  // 구버전 앱(사진 2장 UI가 없는 빌드)이다. 그대로 생성하면 없는 사람을 지어내므로
  // 차감 전에 업데이트를 안내한다. (웹은 항상 최신이라 해당 없음)
  // ⚠️ 프롬프트마다 표현이 다르다. "second reference image" 외에
  //    "two attached reference images", "the second is the man" 형태도 커플이다.
  const NEEDS_TWO =
    /second reference image|two attached reference images|the second is the man/i;
  if (!base64_2 && NEEDS_TWO.test(prompt)) {
    return res.status(426).json({
      error:
        "이 컨셉은 두 사람의 사진이 필요해요.\n앱을 최신 버전으로 업데이트하면 사용할 수 있어요 🙂",
      needsUpdate: true,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res
      .status(500)
      .json({ error: "서버에 GEMINI_API_KEY 가 설정돼 있지 않습니다." });
  }

  // ── 커스텀 보정 (매직 부스, 컨셉 mode "retouch") — 2026-09-30 ─────────────────────
  // 사진 + 사용자가 **아무 언어로 자유롭게** 쓴 요청(retouchText) → 의도 파악·안전 판정·영역(flash 1회) →
  // Pro 편집 → **고친 부분만** 원본에 합성(api/_lib/retouch.js). 과금·워터마크·갤러리·완료 알림은 다른 컨셉과 같다.
  // ⚠️ 경로 판별은 **서버 컨셉 데이터의 mode** 로만 한다 — 클라가 보낸 값으로 바꾸지 않는다.
  // ⚠️ 글 입력칸이 없는 구버전 앱은 retouchText 를 못 보낸다 → 차감 전에 업데이트 안내(커플 가드와 같은 426).
  //    컨셉 목록에서도 `requires: ["retouch"]` 로 가려 두어 원래는 여기까지 오지 않는다(api/concepts.js).
  // QA(생성 불량 검사)는 돌리지 않는다 — 결과의 대부분이 원본 픽셀이라 팔·손가락 불량이 생길 곳이 없다.
  const conceptRow = conceptId != null ? ALL_CONCEPTS.find((c) => String(c.id) === String(conceptId)) : null;
  if (conceptRow?.mode === "retouch") {
    const retouchText = String((req.body && req.body.retouchText) || "").trim().slice(0, 1000);
    if (!retouchText) {
      return res.status(426).json({
        error: "이 컨셉은 앱을 최신 버전으로 업데이트하면 사용할 수 있어요 🙂",
        needsUpdate: true,
      });
    }
    const failBody = {
      error: "지금 이미지 서버가 많이 붐비고 있어요.\n1~2분 뒤에 다시 시도해 주세요.\n크레딧은 차감되지 않았어요 🙂",
      busy: true,
      quotaUsed: unlimited ? 0 : usage.count, quotaLimit: unlimited ? null : dailyLimit, unlimited,
    };
    const sharp = (await import("sharp")).default;
    let srcBuf;
    try {
      // EXIF 회전 먼저 반영 + 긴 변 2048 — Gemini 입력·영역 박스·합성이 모두 같은 프레임이어야 한다
      srcBuf = await sharp(Buffer.from(base64, "base64")).rotate()
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 95 }).toBuffer();
    } catch (_) {
      return res.status(400).json({ error: "이미지를 읽지 못했어요." });
    }
    let rt;
    try {
      rt = await runRetouch({ apiKey, sharp, srcBuf, text: retouchText });
    } catch (e) {
      console.error("[retouch] 실패:", e?.message || e);
      return res.status(503).json(failBody);
    }
    if (rt.refused) {
      console.log(`[retouch] 거절 lang=${rt.lang}`);
      return res.status(422).json({
        error: rt.message || "이 요청은 도와드릴 수 없어요. 다른 내용으로 적어 주세요.\n크레딧은 차감되지 않았어요 🙂",
        refused: true,
        quotaUsed: unlimited ? 0 : usage.count, quotaLimit: unlimited ? null : dailyLimit, unlimited,
      });
    }
    if (rt.error) {
      console.error(`[retouch] ${rt.error === "plan" ? "의도 파악 실패" : rt.error === "anatomy" ? "인체 구조 검사 2회 실패: " + (rt.problems || []).join(" | ") : "편집 모델 실패"}`);
      return res.status(503).json(failBody);
    }

    // 성공 → 차감 (일반 경로 6번과 같은 규칙)
    if (!unlimited) {
      if (freeProSample) {
        await markProSampleUsed(admin, user.id);
      } else if (useCredit) {
        await consumeCredit(admin, user.id);
        creditsLeft = Math.max(0, creditsLeft - 1);
      } else {
        await keepFreeUsage(hold, admin, user.id);
      }
    }

    let rawData = rt.finalJpeg.toString("base64");
    let rawMime = "image/jpeg";
    if (!useCredit) { // 결제(크레딧)로 만든 것만 깨끗하다 — 일반 경로와 동일
      const wm = await applyWatermark(rawData, rawMime);
      rawData = wm.base64; rawMime = wm.mime;
    }
    // 커스텀 보정은 **원본 해상도 그대로** 돌려준다(오너 9/30 "2k 로 출력하는 거 아님?") — 일반 경로의 1024 축소(shrinkOutput)를
    // 쓰면 앱·웹에서 저장하는 사진이 원본보다 작아진다. 입력이 긴 변 2048 이하라 JPEG 92 로 1~2MB, 응답 한도(4.5MB) 안.
    const small = { base64: rawData, mime: rawMime };
    let galleryId = null, galleryExpiresAt = null;
    try {
      const saved = await saveToGallery(admin, user, {
        conceptId: conceptId || 0, conceptTitle: conceptTitle || null, key: galleryKey, base64: rawData, mimeType: rawMime,
      });
      if (saved.ok) { galleryId = saved.id; galleryExpiresAt = saved.expiresAt; }
      else console.error("[gallery save failed]", saved.error);
    } catch (e) {
      console.error("[gallery save throw]", e?.message || e);
    }
    console.log(`[retouch] ${rt.w}x${rt.h} lang=${rt.plan.lang} edits=${rt.plan.edits.length} ` +
      `붙임 ${(rt.stats.pasted * 100).toFixed(1)}% credit=${useCredit}`);
    await notifyDone(pushToken, 1, conceptTitle, galleryId, lang, conceptId, pushDiag);
    return res.status(200).json({
      mimeType: small.mime,
      base64: small.base64,
      quotaUsed: unlimited ? 0 : (useCredit || freeProSample) ? usage.count : usage.count + 1,
      quotaLimit: unlimited ? null : dailyLimit,
      usedCredit: useCredit,
      credits: unlimited ? null : creditsLeft,
      unlimited,
      engine: "pro",
      busyFallback: false,
      proSample: freeProSample,
      proSampleAvailable: false,
      galleryId,
      galleryExpiresAt,
      // AI 가 이해한 내용(사용자 언어) — 결과 화면에 "이렇게 고쳤어요"로 보여 줄 수 있다
      retouchSummary: rt.plan.summary,
    });
  }

  // 3.5) 사전 얼굴 검사 (Flash Lite, ~$0.002, 1~2초)
  //      얼굴 없으면 본 모델 호출 안 함 → 차감 X
  //      단, skipFacePrecheck (아트 변환 등) 면 검사 우회
  const hasSecond = !!(base64_2 && mimeType2);
  const isBaby = !!conceptRow?.baby;
  if (isBaby && !hasSecond) {
    return res.status(400).json({ error: "엄마·아빠 사진 두 장이 다 필요해요 🙂" });
  }
  if (!skipFacePrecheck) {
    // 커플이면 두 장 다 검사한다 — 한 장만 통과시키면 상대 얼굴이 없는 채로
    // 본 모델을 호출해 크레딧만 나간다.
    // 얼굴 스캔(faceRefs)이 이번 사진과 다른 사람이면 스캔을 버린다(동시에 돌려 지연 없음).
    // 정면 스캔 한 장과 비교. 판단 불가면 기존대로 스캔을 쓴다.
    const refFront = faceRefList.find((r) => r.angle === "front") || faceRefList[0];
    const [checks, same] = await Promise.all([
      Promise.all([
        precheckHasFace(apiKey, mimeType, base64),
        hasSecond ? precheckHasFace(apiKey, mimeType2, base64_2) : Promise.resolve({ hasFace: true }),
      ]),
      refFront ? samePerson(apiKey, { mimeType, base64 }, refFront) : Promise.resolve("n/a"),
    ]);
    if (same === "different") {
      console.log(`[generate] faceProfile 불일치 → 스캔 ${faceRefList.length}장 무시, 이번 사진만 사용`);
      faceRefList.length = 0;
    } else if (refFront) {
      console.log(`[generate] faceProfile 동일인 검사: ${same}`);
    }
    const pre = checks.find((c) => !c.hasFace) || checks[0];
    if (!pre.hasFace) {
      return res.status(422).json({
        error:
          "사진에 얼굴이 인식되지 않아 이미지를 생성할 수 없습니다.\n사진을 다시 선택해 주세요.\n크레딧은 차감되지 않았으니 안심하세요🙂",
        noFace: true,
        quotaUsed: unlimited ? 0 : usage.count, // 차감 안 됨
        quotaLimit: unlimited ? null : dailyLimit,
        unlimited,
      });
    }
    // pre.error 있는 경우는 fail-open — 본 모델 호출로 진행
  }

  // 4) Gemini 호출
  // 일반 컨셉: "사진 속 사람으로 인물 사진 만들기"
  // 아트 변환: "사진을 다른 스타일로 다시 그리기 (인물일 필요 없음)"
  // 사진 복원 컨셉: 스타일 입히기 금지, 같은 사진을 고화질로 되살리기만.
  // (conceptId 408 또는 제목에 복원/restore 포함 → 서버에서 자동 감지)
  const isRestore =
    Number(conceptId) === 408 || /복원|restor/i.test(conceptTitle || "");

  // 증명사진: 사용자가 고른 정장색/배경색으로 서버가 프롬프트 조립 (자연스러운 정장)
  const isIdPhoto =
    (Number(conceptId) === 409 || /증명사진|id ?photo/i.test(conceptTitle || "")) && !!idSuit;
  // 색은 말이 아니라 hex 로 지정한다(오너 지시) — 클라이언트 ID_SUITS 의 css 값과 동일.
  const ID_SUIT_HEX = {
    "dark navy": "#1F2A44",
    "charcoal dark grey": "#3B3E44",
    "light grey": "#B7BCC4",
    black: "#15171A",
  };
  const idSuitHex = ID_SUIT_HEX[idSuit] || ID_SUIT_HEX["dark navy"];
  const idInstruction =
    "Create a clean, professional ID / passport-style photograph using the person in the provided photo. " +
    "Keep their exact face, identity, facial features, skin tone and natural likeness — do not beautify, slim, smooth, or change who they are. " +
    "Composition: front-facing head-AND-SHOULDERS portrait, looking straight at the camera, neutral relaxed expression, mouth closed, eyes open and clearly visible, face and both ears visible, hair tidy, no hat, no sunglasses. " +
    "FRAMING (important): zoom OUT a little — do NOT crop tightly on the face/head. Frame it like a standard ID/passport photo so that the whole head with a small margin of empty space above the hair AND the entire shoulder line down to roughly the upper chest are clearly visible. Both shoulders and the top of the suit must be fully in frame; never cut off the shoulders. " +
    "Dress the person in a business-formal " + (idSuit || "dark navy") + " (exact colour " + idSuitHex + ") suit jacket and a clean white #FFFFFF collared shirt, styled appropriately for the person's apparent gender and build (a women's blazer for women, a men's suit for men). " +
    "The suit must have a BESPOKE, made-to-measure tailored fit — precisely tailored to the person's own frame: clean tailored shoulders that follow their natural shoulder line, a trim but comfortable body, smooth lapels with no bunching or gaping, the look of a high-end custom-tailored garment. " +
    REALISTIC_GARMENT +
    "Keep the person's real shoulder width, neck and posture — do NOT broaden, square off, or enlarge the shoulders, and do NOT widen the neck. The jacket should follow the body's actual contour and connect to the neck and shoulders with seamless, anatomically-correct, photorealistic transitions. " +
    "It must look exactly like normal business attire captured in a real studio photograph, with the suit's lighting and color temperature matched to the face. " +
    "Background: a clean, BRIGHT, light solid " + (idBgName || "neutral") + " (" + (idBg || "#FFFFFF") + ") studio backdrop with a very subtle, smooth gradient (slightly brighter just behind the head). Keep the background light, fresh and airy — never dark, muddy, or heavy. " +
    "LIGHTING: bright, clean, evenly diffused HIGH-KEY studio lighting exactly like a professional Korean ID-photo studio — the face, clothing and background are all brightly and evenly lit and well-exposed, giving a bright, fresh, crisp, airy look, while KEEPING natural skin texture (do not smooth or airbrush the skin). ABSOLUTELY NO dark, dim, moody, underexposed, gloomy, or dramatic/heavy shadows anywhere. " +
    "Sharp focus, high resolution, photorealistic and true-to-life — like a bright official ID photo taken at a professional photo studio.";

  // 인생네컷: 스타일별 무드/악세서리 + 컷별 포즈로 단일 컷 포트레이트 생성
  const isFourcut = !!fourcutStyle;
  const FC_STYLE = {
    cute:     { mood: "soft dreamy CUTE aesthetic, palette: pastel pink #F7D3DC and cream #FBF1E4, gentle soft lighting, sweet adorable vibe", acc: "a cute ribbon hairband" },
    luxury:   { mood: "LUXURY editorial fashion aesthetic, palette: black #101010 and gold #C9A227, glossy premium studio lighting, sophisticated chic vibe", acc: "an elegant pearl hairpin" },
    funky:    { mood: "FUNKY Y2K retro aesthetic, palette: neon magenta #FF2D95, neon cyan #00E5FF and neon lime #C6FF00, high-contrast on-camera flash look, edgy playful vibe", acc: "fun colorful hair clips" },
    playful:  { mood: "PLAYFUL vibrant party aesthetic, palette: coral #FF6B6B, sunny yellow #FFD166 and mint #4ECDC4, joyful energetic vibe", acc: "a fun colorful party headband" },
    birthday: { mood: "festive BIRTHDAY party aesthetic, warm cream #FFE8C8 base with balloon and confetti accents in #FF6B6B, #FFD166 and #4ECDC4, happy celebratory vibe", acc: "a cute party-hat headband" },
    film:     { mood: "nostalgic 90s FILM photography aesthetic, palette: faded beige #D9C3A5 highlights and #8C7B68 midtones, soft grain and gentle halation, timeless analog vibe", acc: "a simple thin hair ribbon" },
    summer:   { mood: "fresh SUMMER vacation aesthetic, palette: aqua #7FDBDA and sky blue #8FC8F0, sunlit airy highlights, breezy cheerful vibe", acc: "a woven straw sun visor" },
    mono:     { mood: "clean MONOCHROME editorial aesthetic, pure greyscale only: blacks #111111, mid grey #8A8A8A, whites #F2F2F2 — no colour cast at all, minimal timeless vibe", acc: "a sleek minimal hair clip" },

    // ── 테마 프리셋: 프레임 색이 아니라 "찍히는 사진"(의상·배경·무드)이 달라진다 ──
    school:    { mood: "youthful SCHOOL-UNIFORM photo-booth aesthetic, palette: navy #1B2A4A and white #F5F6F8, bright classroom daylight, fresh nostalgic student vibe",
                 acc: "a neat school uniform with a navy blazer and ribbon tie", extra: "wearing a crisp school uniform, tidy collar and ribbon" },
    couple:    { mood: "warm ROMANTIC couple photo-booth aesthetic, palette: blush #F3C9C4 and cream #FBF1E4, cozy intimate lighting, sweet affectionate vibe",
                 acc: "a delicate heart hairpin", extra: "styled for a romantic date look, soft knit or neat blouse" },
    wedding:   { mood: "elegant WEDDING photo-booth aesthetic, palette: ivory #F6F1E7 and champagne #E4CFA8, luminous soft studio light, graceful bridal vibe",
                 acc: "a fine pearl-and-crystal hairpiece", extra: "wearing an elegant ivory bridal dress with a clean neckline" },
    party:     { mood: "glamorous NIGHT PARTY photo-booth aesthetic, deep jewel palette: emerald #0F5A4A, sapphire #17376B and amethyst #5B2C6F, with sparkling bokeh lights, on-camera flash look, lively festive vibe",
                 acc: "sparkling drop earrings", extra: "wearing a chic sequin or satin party dress" },
    beach:     { mood: "sunny BEACH VACATION photo-booth aesthetic, palette: turquoise #2EC4B6 and sand #E9D8B4, bright sunlit highlights, breezy carefree vibe",
                 acc: "a woven straw hat", extra: "wearing a light summer dress or resort top, sun-kissed glow" },
    vintage:   { mood: "retro VINTAGE 70s photo-booth aesthetic, palette: amber #C8791E and mustard #D6A419, soft film grain, nostalgic analog vibe",
                 acc: "a patterned silk headscarf", extra: "wearing retro-styled clothing with vintage patterns" },
    christmas: { mood: "cozy CHRISTMAS photo-booth aesthetic, palette: deep red #9B1B1B and evergreen #1E5133, with warm string-light bokeh, festive holiday vibe",
                 acc: "a soft red santa-hat headband", extra: "wearing a cozy knit sweater in holiday colors" },
    newtro:    { mood: "bold NEWTRO 90s Korean photo-booth aesthetic, saturated primaries: red #E63946, blue #1D4ED8 and yellow #FACC15, with grainy flash, playful retro-modern vibe",
                 acc: "colorful retro hair clips", extra: "wearing bold 90s-style streetwear with color-blocking" },
    // 화보(오너 프롬프트 2026-09-09): 스트립은 api/_lib/fourcutEditorial.js 의 전용 프롬프트를 통째로 쓴다.
    // mood/acc/extra 는 구버전 앱(컷별 생성) 호환용.
    editorial: { mood: "raw direct-flash fashion editorial aesthetic on a pure white #FFFFFF seamless backdrop, hard on-camera flash, crushed blacks #0A0A0A, Kodak Portra 400 film grain, 90s magazine test-shoot vibe",
                 acc: "a single thin silver #C0C0C0 ring and nothing else", extra: "wearing a fitted black #0A0A0A sleeveless camisole tank top with thin spaghetti straps, deep crimson matte red #7A1B2E lipstick, loose undone waves" },
    // 글로우(오너 레퍼런스 2026-09-23): 스트립은 api/_lib/fourcutGlow.js 전용 프롬프트. 아래는 구버전 앱(컷별) 호환용.
    // 블루 무드(오너 레퍼런스 2026-10-15): 스트립은 api/_lib/fourcutBlue.js 전용(가로로 붙인 세로 컷). 아래는 컷별 생성 호환용.
    bluemood:  { mood: "cool lavender-blue self-photo-booth aesthetic on a plain lavender-grey #8D93B0 backdrop, soft frontal booth light with a cool #9AA6CF colour grade, slightly desaturated, dreamy",
                 acc: "no jewelry", extra: "wearing an oversized pastel periwinkle-blue #AFC0E6 crewneck sweatshirt with long cuffs covering part of the hands" },
    glow:      { mood: "fresh idol self-photo-booth aesthetic on a plain light grey-white #E9EAEC backdrop, soft bright beauty-dish lighting, dewy glass skin, subtle dreamy bloom",
                 acc: "no jewelry at all", extra: "wearing a fitted white #FFFFFF ribbed sleeveless mock-neck top, glossy peach-coral #EE8E86 gradient lips, long glossy voluminous hair with face-framing layers" },
  };
  // 컷별 포즈 — 과장된 연출(V사인·윙크·놀란표정)은 뺐다. 실제로 연속 촬영한 것처럼
  // 표정·시선·각도만 미묘하게 다른 자연스러운 프레임들.
  const FC_POSES = [
    "looking straight into the lens with a soft, relaxed closed-lip smile, shoulders at ease",
    "caught mid-laugh in a natural unposed moment, eyes softly crinkled, looking slightly off to the side",
    "head tilted just a little, calm gentle smile, chin lowered a touch",
    "looking softly away from the camera with a faint, easy smile, as if glancing at something nearby",
    "a quiet natural expression with soft eyes and lips barely parted, no forced smile",
    "one hand resting lightly near the collarbone or jaw, unforced warm smile",
    "shoulders turned slightly away with the face brought back toward the lens, natural relaxed smile",
    "a warm genuine smile straight to camera, eyes bright and calm",
  ];
  const fc = FC_STYLE[fourcutStyle] || FC_STYLE.cute;
  const fcPose = FC_POSES[(Number(cutIndex) || 0) % FC_POSES.length];

  // ── 스트립 한 장 생성 (2026-08-13) ──
  // 예전엔 컷 수만큼 따로 뽑아 앱에서 붙였다. 문제가 둘이었다:
  //   1) 컷마다 독립 생성이라 옷 주름·머리카락이 미묘하게 달라진다
  //   2) 앱이 /api/generate 를 컷 수만큼 동시에 불러 Vertex 429 를 유발
  // 나노바나나 프로는 한 장에 N분할을 일관되게 그린다(실측: 옷·귀걸이·머리까지 동일).
  // → 한 번의 호출로 스트립 전체를 만든다. 크레딧도 1장.
  const STRIP_GRID = { 2: "1 column x 2 rows", 3: "1 column x 3 rows",
                       4: "2 columns x 2 rows", 6: "2 columns x 3 rows" };
  const STRIP_RATIO = { 2: "3:4", 3: "9:16", 4: "3:4", 6: "3:4" };
  const stripN = STRIP_GRID[Number(cutCount)] ? Number(cutCount) : 4;
  const stripInstruction = fourcutStyle === "editorial"
    ? buildEditorialStrip(stripN, STRIP_GRID[stripN])
    : fourcutStyle === "glow"
    ? buildGlowStrip(stripN, STRIP_GRID[stripN])
    : fourcutStyle === "bluemood"
    ? buildBlueStrip(stripN)
    : `Create a Korean photo-booth (인생네컷) PHOTO STRIP as ONE single image, using the person in the provided photo.\n\n` +
    `LAYOUT: exactly ${stripN} photo cells arranged in ${STRIP_GRID[stripN]} on one clean strip. ` +
    `Even gutters between cells, a wider margin at the bottom. Each cell has slightly rounded corners. ` +
    `All ${stripN} cells fully inside the frame, none cropped.\n\n` +
    `THE PERSON: the SAME person in every cell — keep their exact face, identity and natural likeness from the provided photo. ` +
    `Identical hairstyle, outfit, accessories and makeup across all cells. Only pose, head angle and expression differ slightly, ` +
    `like ${stripN} consecutive frames from one photo-booth session. Head-and-shoulders framing, centered in each cell.\n\n` +
    `POSES (one per cell, in order): ` +
    FC_POSES.slice(0, stripN).map((p, i) => `cell ${i + 1} — ${p}`).join("; ") + ".\n" +
    `Expressions must look NATURAL and unforced, like candid frames from a real session. ` +
    `No exaggerated grins, no stiff or theatrical posing, no cheesy hand gestures.\n\n` +
    `The person is naturally wearing ${fc.acc}, tastefully styled to suit them (a real worn accessory, not a sticker). ` +
    (fc.extra ? `Wardrobe & styling: ${fc.extra}. ` : "") +
    `Overall aesthetic: ${fc.mood}. Simple, clean, uniform background behind the person in every cell.\n\n` +
    `Bright, clean, flattering lighting. Sharp focus, photorealistic, true-to-life skin. Exactly one person per cell.\n\n` +
    `STRICTLY: no text, no letters, no numbers, no date stamp, no logo, no watermark anywhere.`;

  const fourcutInstruction =
    "Create a single Korean photo-booth (인생네컷) style portrait CUT using the person in the provided photo. " +
    "Keep their exact face, identity, facial features and natural likeness — clearly recognizable; do not change who they are or beautify them unnaturally. " +
    "Framing: a head-and-shoulders / upper-body portrait, the person centered and photogenic, filling the frame nicely for a photo-strip cut. " +
    "Pose & expression for THIS cut: " + fcPose + ". " +
    "The expression and posture must look NATURAL and unforced — like a candid frame from a real " +
    "photo session, not a posed studio shot. No exaggerated grins, no stiff or theatrical posing, " +
    "no cheesy hand gestures unless explicitly described above. Subtle, believable, everyday. " +
    "The person is naturally wearing " + fc.acc + ", tastefully styled to suit them and matching the theme (it must look like a real worn accessory, not a sticker). " +
    // 테마 프리셋(교복/웨딩/파티 등)은 의상까지 바뀐다 — 프레임 색이 아니라 사진 자체가 달라지는 지점.
    (fc.extra ? "Wardrobe & styling for this theme: " + fc.extra + ". " : "") +
    "Overall aesthetic: " + fc.mood + ". " +
    "Background: a simple, clean, fairly uniform studio-style background that fits the theme, so the cut composites cleanly into a photo strip. " +
    "Bright, clean, flattering lighting. Sharp focus, photorealistic, true-to-life skin. Exactly one person in frame.";

  // 드레스룸 프롬프트는 api/_lib/dressroom.js 로 분리 — 테스트 스크립트가 같은 코드를 쓴다
  // instructionTemplate 에는 장면 자리가 __DRESS_SCENE__ 토큰으로 남아 있다 —
  // 배치(3/6/12장)에서 장마다 다른 배경을 끼우기 위해서다(아래 instructionAt).
  const { isDressroom, garmentList, measured: dressMeasured = null, instruction: _dressResolved, instructionTemplate: dressroomInstruction, sceneList: dressSceneList = [], fallbackCandidates: dressCandidates = [] } =
    await buildDressroom({ garments, dressStyle, apiKey });
  // 실측한 "밑단이 와야 할 자리" — 만든 뒤 이 값과 대조해 어긋나면 한 번 다시 뽑는다.
  const dressWantHem = isDressroom ? expectedHem(dressMeasured) : null;


  // cutCount 가 오면 스트립 한 장, 아니면 구버전(컷별) — 구버전 앱 호환
  const isStrip = isFourcut && !!STRIP_GRID[Number(cutCount)];
  const conceptInstruction = isStudio
    ? st.instruction
    : isWedding
    ? weddingInstruction
    : isDressroom
    ? dressroomInstruction
    : isFourcut
    ? (isStrip ? stripInstruction : fourcutInstruction)
    : isIdPhoto
    ? idInstruction
    : isRestore
    ? "Re-photograph this old photo as if the very same person, in the very same pose and outfit, " +
      "were photographed TODAY with a professional modern digital camera. The output must look like a " +
      "brand-new photograph taken this year — NOT like a repaired old photo.\n\n" +
      "KEEP EXACTLY THE SAME (identity must be unmistakable):\n" +
      "- The person's face, bone structure, eyes, nose, mouth, facial proportions and age\n" +
      "- Hairstyle, clothing, accessories and how they are worn\n" +
      "- Pose, head angle, gaze direction, expression\n" +
      "- Composition, crop and framing\n\n" +
      "MAKE IT A MODERN PHOTOGRAPH:\n" +
      "- Full natural color. If the original is black-and-white or sepia, render it in true, lifelike " +
      "color with healthy warm skin tones — absolutely NO sepia cast, NO yellow/brown tint, NO faded look.\n" +
      "- Clean neutral white balance and modern color grading, like a current studio portrait.\n" +
      "- Crisp modern studio or soft daylight lighting with gentle falloff; bright, clean exposure.\n" +
      "- Ultra-sharp focus with fine real detail: individual hair strands, natural skin texture with " +
      "visible pores, fabric weave. Realistic depth of field with a smoothly rendered background.\n" +
      "- Remove ALL age artifacts completely: film grain, noise, blur, scratches, creases, folds, tears, " +
      "stains, dust, halation, vignetting, paper texture, borders and any print edges. None may remain.\n" +
      "- Reconstruct damaged or missing areas naturally from context.\n\n" +
      "STRICTLY AVOID anything that reads as 'old': no vintage filter, no film emulation, no muted or " +
      "washed-out palette, no low resolution, no soft focus, no paper/print artifacts, no antique framing.\n\n" +
      "If several people are in the photo, every person must be restored with equal fidelity and keep " +
      "their own identity.\n\n" +
      "Result: a high-resolution, photorealistic portrait indistinguishable from one shot today on a " +
      "full-frame mirrorless camera with an 85mm f/1.4 lens — same person, same moment, modern photo."
    : isBaby
    ? BABY_INSTRUCTION(conceptRow.baby) + prompt
    : FREE_LAYOUT_IDS.has(String(conceptId))
    ? "Use the provided image only as the reference for who the subject is (a person, several people or a pet) — " +
      "keep them clearly recognisable. Build a completely new composition exactly as described below; do not " +
      "copy the photo's framing, background or aspect ratio.\n" + prompt
    : skipFacePrecheck
    ? "Re-render the provided image in a new artistic style. " +
      "The subject can be a person, landscape, animal, object, or anything else. " +
      "Preserve the overall composition, subject identity, and recognizable features " +
      "while transforming the medium/style. " +
      // 프레이밍 규칙은 매직 부스 전체에 공통이라 컨셉 프롬프트가 아니라 여기에 둔다
      // (컨셉 14개에 각각 적어 넣으면 새 컨셉을 추가할 때마다 빠뜨린다).
      // 실측 2026-08-20: 405 소프트 클레이 3D 가 머리·가슴 사진을 전신 인형으로
      // 바꿔 내놔서 원본과 결과의 프레이밍이 어긋났다.
      // ⚠️ 예외 조항이 필요하다. 여백을 크게 두는 스타일(787 여백 드로잉)은 피사체를
      //    일부러 작게 그리는 게 핵심인데, 이 규칙이 그대로면 정면 충돌한다.
      // ⚠️ 예외 조항을 "여백"에만 걸어야 한다. 예전엔 "…unless the style asks for different
      //    framing, scale or negative space" 라 한 문장에 re-pose 까지 묶여 있어서, 스타일
      //    프롬프트가 여백을 언급하기만 해도 포즈·구도까지 마음대로 바꿔도 되는 걸로 읽혔다.
      //    실측 2026-09-14: 407 색연필 + 위에서 내려찍은 앉은 강아지 → 눈높이 전신 서 있는 강아지.
      "Keep the same framing and crop as the provided image — a head-and-shoulders photo stays " +
      "head-and-shoulders, a full-body photo stays full-body — and keep the same camera angle " +
      "(a photo taken from above stays seen from above). NEVER re-pose the subject, never change " +
      "its body proportions, and never change which way it faces: the pose, the viewpoint and the " +
      "composition come from the photo, not from the style. Do not zoom in or out. Only the amount " +
      "of empty space around the subject may differ, and only if the style below explicitly asks " +
      "for it. Apply the following style:\n" + prompt
    : hasSecond
    ? "Using the TWO people in the two provided reference photos, generate a single new photograph " +
      "containing BOTH of them together. The FIRST reference image is the first person and the " +
      "SECOND reference image is the second person — keep each person's own face, identity and " +
      "facial features clearly recognizable, and never merge, swap or blend the two faces. " +
      "Exactly two people in frame. " + POSE_FROM_CONCEPT + "Apply the following concept:\n" + prompt
    : "Using the person in the provided photo, generate a new portrait. " +
      "Keep the same face, identity, and facial features clearly recognizable. " +
      // 2026-10-18 신고 #1848(339 바람결 셀피 "남녀가 바뀜"): 컨셉 글 상당수가 "a young woman"
      // 처럼 성별을 박아 둬서, 남자 사진을 넣으면 여자로 바뀌어 나왔다(재현 2회 중 1회).
      // 컨셉은 그대로 두고 여기서 "성별·나이는 사진이 정한다"를 못박는다.
      "The person's sex, age and ethnicity always come from the provided photo, never from the " +
      "concept text. If the concept describes a woman/girl but the photo shows a man (or the other " +
      "way round), keep the person exactly as they are in the photo and translate the concept's " +
      "gendered details — clothing, hairstyle and hair length, makeup, jewellery, pronouns — into " +
      "the natural equivalent for this person, while keeping the scene, pose, framing, mood, " +
      "colours and lighting of the concept. Never change the person's sex. " +
      // 2026-11-15 오너 "업로드된 샘플은 자세·표정이 다 다른데 실제로 만들면 비슷하게 나옴": 모델이 사용자 사진
      // (대개 정면·무표정 셀카, 얼굴 등록이면 정면 무표정 앵커)의 고개 각도·표정·구도를 그대로 따라갔다.
      // 컨셉 글의 "Keep the face exactly as in the reference photo" 도 표정까지 고정하라는 뜻으로 읽혔다.
      POSE_FROM_CONCEPT +
      "Apply the following concept:\n" + prompt;

  // ── 페이스 프로필: 얼굴 참조 절 (face-profile-v1.md §3) ──
  //
  // ⚠️ 개수 기반으로 서술하고 고정 서수("the second reference")를 쓰지 않는다.
  //    커플이면 앞에 사진이 2장, 아니면 1장이라 얼굴 참조의 시작 위치가 달라지는데,
  //    위치를 못박으면 한쪽에서 반드시 틀린 말이 된다. justin gemini.ts
  //    buildGenEditPrompt 가 같은 이유로 참조 수 기반 서술을 쓴다(스튜디오 실증본).
  //    이 문자열은 아래 bodyFor 가 실제로 붙이는 배열과 같은 값에서 계산되므로
  //    프롬프트와 이미지 순서가 어긋날 수 없다.
  //
  // 매직 부스(skipFacePrecheck)에는 붙이지 않는다 — 사람이 아닌 사진도 받는 모드라
  // "이 사람의 얼굴" 지시가 오히려 방해가 된다.
  // 표준 경로는 앵커 1장(angle="anchor")이지만, 혹시 여러 장이 와도 문장이 성립해야 한다.
  //
  // 드레스룸도 붙인다 (2026-08-26 — 오너 신고 "인물유지가 왜 이러냐"). 처음엔 의상
  // 서수(SECOND..SIXTH)와 "final N" 서수가 꼬일까 봐 뺐는데, 그게 바로 유지력 하락의
  // 원인이었다(본인 사진 1장에만 의존). 대신 드레스룸 전용 문구로 "의상이 아니다 /
  // 그 사진들 속 옷은 무시해라"를 명시해 두 서수 체계를 갈라준다.
  const faceClause =
    faceRefList.length && !skipFacePrecheck && !isStudio
      ? (isDressroom
          ? `\n\nAfter the garment references, the final ${faceRefList.length} reference ` +
            `image(s) at the very END are FACE REFERENCES of the same person from the FIRST ` +
            `image — they are NOT garments and NOT part of the outfit. Use them ONLY to ` +
            `reproduce this person's facial identity exactly (face, bone structure, eyes, nose, ` +
            `lips, skin tone). IGNORE the clothing, pose and background inside these face ` +
            `references — the outfit comes ONLY from the garment references listed above.`
          : faceRefList.length > 1
          ? `\n\nThe final ${faceRefList.length} reference images are ` +
            `the SAME person's face from multiple angles — reproduce this person's facial identity exactly. ` +
            `They are provided only to fix the face; they never change the composition, framing, pose, ` +
            `expression, head angle, clothing or background decided above.`
          : `\n\nThe final reference image shows this person's face — reproduce this person's ` +
            `facial identity exactly. It is provided only to fix the face; it never changes the ` +
            `composition, framing, pose, expression, head angle, clothing or background decided above.`)
      : "";

  // 비보관 증명용 로그 (face-profile-v1.md §2-3: "서버 코드로 비보관을 보장하고 로그로 증명").
  // 장수와 각도만 남긴다 — 이미지 바이트도, 사용자 식별자도 찍지 않는다.
  if (faceRefList.length) {
    console.log(
      `[generate] faceProfile refs=${faceRefList.length} ` +
        `angles=${faceRefList.map((r) => r.angle || "?").join(",")} ` +
        `used=${faceClause ? "yes" : "no(skipFacePrecheck)"} stored=never`
    );
  }

  // 클로즈업(뷰티샷) 컨셉 헤드 틸트 (2026-08-26 오너 지시) — 사용자가 클로즈업류
  // 컨셉을 고르면 얼굴이 완전 정면 얼빡으로 나와 증명사진처럼 굳는다. 요청마다
  // 2~5도 사이 랜덤으로 살짝 틀어준다(방향도 랜덤 — 매번 다른 결과).
  //   · 발동 조건: 컨셉 텍스트가 클로즈업/바스트업/헤드샷 프레이밍을 요구할 때만
  //   · 제외: 증명사진(정면이 규격), 매직부스(원본 구도 유지), 드레스룸/네컷/복원
  //   · 폴라로이드 교훈: 숫자만으론 안 먹힌다 — "완전 정면 금지"를 금지 조건으로 병기
  const wantsCloseup = /close[- ]?up|bust[- ]?up|head[- ]?shot|beauty (shot|portrait)|shoulders[- ]?up/i
    .test(prompt || "");
  const headTiltClause =
    wantsCloseup && !isStudio && !isWedding && !isIdPhoto && !skipFacePrecheck && !isDressroom && !isFourcut && !isRestore
      ? (() => {
          const deg = (2 + Math.random() * 3).toFixed(1);
          const dir = Math.random() < 0.5 ? "left" : "right";
          return (
            `\n\nHEAD ANGLE: the head is turned about ${deg} degrees to the ${dir} — a subtle, ` +
            `natural turn. The face must NOT be perfectly frontal and NOT perfectly symmetrical: ` +
            `the nose sits slightly off the vertical center line and one ear is a touch more ` +
            `visible than the other. Keep the gaze toward the camera; only the head angle changes. ` +
            // 2026-11-15: 컨셉이 고개·시선을 정해 둔 경우(뒤돌아보기·시선 아래·턱을 어깨 쪽) 이 규칙이 그걸 덮어 다 정면이 됐다.
            `If the concept above already describes a head turn, tilt, looking back, looking down or away, ` +
            `follow the concept instead of this rule.`
          );
        })()
      : "";

  // PHOTOREALISM(AI 티 억제)은 아트 스타일 변환 모드(skipFacePrecheck)만 제외하고 전 모드에 적용.
  //   제외 이유: 그 모드는 "일러스트/회화 등 다른 매체로 재해석"이 목적이라 "반드시 실제 사진처럼
  //   보여야 한다(not an illustration, not a digital painting)"는 지시와 정면 충돌한다.
  // 픽셀 캐릭터(964): 사진을 글로 옮긴 뒤 **사진 없이** 그린다(api/_lib/sprite.js 주석 — 사진을 넣으면
  // 원본이 새어 나온다). 설명을 못 얻으면 **실패로 끝낸다** — 예전엔 사진 편집 경로로 폴백했는데,
  // 그 경로가 바로 원본이 새는 불량(실사 배경 위 픽셀 머리)을 만든다(오너 지적 2026-09-24).
  // 아직 아무것도 차감하지 않은 시점이라 크레딧·무료 횟수는 그대로다.
  const wantsSprite = SPRITE_CONCEPT_IDS.has(String(conceptId));
  const spriteDesc = wantsSprite ? await describeForSprite({ base64, mimeType, apiKey }) : null;
  if (wantsSprite && !spriteDesc) {
    return res.status(503).json({
      busy: true,
      error: "사진을 읽지 못했어요. 잠시 후 다시 시도해 주세요. 크레딧은 차감되지 않았어요 🙂",
    });
  }
  const isSprite = !!spriteDesc;

  // 생성 불량 검사(api/_lib/qa.js) 설정 — 몇 명·몇 칸·그림체인지에 따라 기준이 다르다.
  // 얼굴 동일인 검사 — 내 얼굴로 만드는 컨셉 1인만(매직 부스·그림체·커플·픽셀은 원래 얼굴이 바뀌거나 2인이라 제외)
  // 오너 지시(2026-10-08): 얼굴 동일인 검사는 **모든 생성**에 — 커플은 두 사람 각각, 인생네컷은 칸마다,
  // 그림체(매직 부스·픽셀)는 인종·피부톤·성별·안경·머리색만 보는 완화판(qa.js identityPrompt).
  // 매직 부스는 그림체로 바꾸는 컨셉 — 앱이 skipFacePrecheck 를 빠뜨려도(구버전·게스트 경로) 서버가 알아서 그림체 검사로 본다.
  //   빠뜨리면 캐리커처를 "다른 사람·장면 다름"으로 매번 불합격시켜 두 번씩 만들었다(2026-10-14 실측).
  const magicBoothConcept = conceptId != null && NB21_IDS.has(String(conceptId));
  const postFx = conceptId != null ? ALL_CONCEPTS.find((c) => String(c.id) === String(conceptId))?.postFx || null : null;
  const wantIdentity = !isBaby; // 2세는 부모 누구와도 다른 사람이 정상
  const qaOpts = {
    people: isBaby ? 1 : hasSecond ? 2 : isRestore ? 0 : 1,
    panels: isFourcut && fourcutStyle && cutCount && Number(cutCount) > 1 ? Number(cutCount) : 1,
    art: !!skipFacePrecheck || magicBoothConcept,
  };
  const idOpts = {
    art: !!skipFacePrecheck || magicBoothConcept || SPRITE_CONCEPT_IDS.has(String(conceptId)),
    panels: qaOpts.panels,
    ref2Base64: hasSecond ? base64_2 : null, ref2Mime: hasSecond ? mimeType2 : null,
  };
  // 장면 검사(2026-10-08 "여러 장 만들면 배경을 이상하게 따온다") — 컨셉이 장소를 정하는 경로만.
  // 원본 배경을 살리는 매직 부스·복원, 장면을 따로 고르는 드레스룸, 칸 구성이 다른 인생네컷·픽셀은 제외.
  const wantScene = !skipFacePrecheck && !magicBoothConcept && !isRestore && !isDressroom && !isFourcut && !SPRITE_CONCEPT_IDS.has(String(conceptId));
  // 응답 본문은 뒤에서 다시 읽으므로 clone 으로 이미지 한 장만 꺼낸다.
  async function qaInline(r) {
    try {
      const j = await r.upstream.clone().json();
      const part = (j?.candidates?.[0]?.content?.parts || []).find((x) => x.inlineData || x.inline_data);
      const inl = part && (part.inlineData || part.inline_data);
      return inl ? { data: inl.data, mime: inl.mimeType || inl.mime_type || "image/png" } : null;
    } catch (_) { return null; }
  }
  // 템플릿 컨셉: 샘플 사진을 첫 이미지로 넣고 사람만 바꾼다(TEMPLATE_INSTRUCTION 주석).
  let templateImg = null;
  if (conceptRow?.template && !hasSecond && !isStudio && !isWedding && !isDressroom && !isFourcut && !isRestore && !isIdPhoto && !skipFacePrecheck) {
    try {
      const host = req.headers?.host ? `https://${req.headers.host}` : "https://rimikimi-app.vercel.app";
      const tr = await fetch(`${host}/${String(conceptRow.template).replace(/^\/+/, "")}`);
      if (tr.ok) templateImg = { mimeType: tr.headers.get("content-type") || "image/webp", base64: Buffer.from(await tr.arrayBuffer()).toString("base64") };
    } catch { templateImg = null; }
    console.log(`[generate] template concept=${conceptId} loaded=${!!templateImg}`);
  }
  // 브루클린 지시문은 사진 사실감·얼굴 참조 절까지 자체로 완결돼 있다 — 리미키미 포장을 씌우지 않는다.
  const instructionBase = templateImg
    // 사실감 블록(PHOTOREALISM·REALISTIC_GARMENT·SKIN_FINAL)을 함께 — 빠져 있어 피부·니트가 AI 같았다(오너 11/15).
    ? PHOTOREALISM + "\n\n" + TEMPLATE_INSTRUCTION + "\n\n" + REALISTIC_GARMENT + SKIN_FINAL + TEMPLATE_TEXTURE + faceClause
    : isStudio
    ? st.instruction
    : isWedding
    ? weddingInstruction + faceClause
    : isSprite
    ? prompt + "\n\nSUBJECT DESCRIPTION: " + spriteDesc
    : (skipFacePrecheck ? conceptInstruction : PHOTOREALISM + conceptInstruction + SKIN_FINAL) + headTiltClause + faceClause;

  // 대두 금지 — 맨 끝에 한 번 더(오너 2026-11-03 "모든 ai컨셉에서 대두 만들지 말랬잖아", "비율 똑바로 맞추라고").
  //   PHOTOREALISM 안의 BODY PROPORTIONS 는 맨 앞이라 뒤쪽 컨셉 문장에 밀렸고, 그림체(skipFacePrecheck)·스튜디오·웨딩
  //   경로엔 아예 없었다. SKIN_FINAL 처럼 마지막에 두면 이긴다. 1.5등신 피규어(1127)·픽셀 캐릭터만 일부러 머리가 커서 뺀다.
  const bodyFinal = isSprite || BIG_HEAD_OK_IDS.has(String(conceptId))
    ? ""
    : CHILD_IDS.has(String(conceptId))
    ? BODY_FINAL_CHILD
    : skipFacePrecheck || magicBoothConcept
    ? BODY_FINAL_ART
    : BODY_FINAL;
  const instruction = instructionBase + bodyFinal;

  // 드레스룸 일상컷: 장면 토큰을 "이 샷의 배경"으로 치환한다. 배치에서 shotIdx 가
  // 달라지면 같은 그룹 안의 다른 배경이 들어간다(오너: "그룹 안에서는 랜덤이어야").
  // 토큰이 없으면(다른 컨셉·거울셀카·분류 폴백) 그대로 돌려준다.
  const instructionAt = (shotIdx = 0) => {
    let s = instruction;
    // 분류 성공: 그룹을 섞은 목록에서 순번대로 — 그룹이 배치 최대(12장) 이상이라
    // 한 배치 안에서는 같은 배경이 두 번 나오지 않는다.
    if (dressSceneList.length && s.includes("__DRESS_SCENE__"))
      s = s.split("__DRESS_SCENE__").join(dressSceneList[shotIdx % dressSceneList.length]);
    // 분류 실패 폴백: 후보 목록을 샷마다 회전시켜 "첫 번째로 맞는 것"이 매번 달라지게.
    if (s.includes("__DRESS_CANDIDATES__")) {
      const n = dressCandidates.length || 1;
      const rot = dressCandidates.map((_, i) => dressCandidates[(i + shotIdx) % n]);
      s = s.split("__DRESS_CANDIDATES__").join(rot.map((c, i) => `  ${i + 1}) ${c}`).join("\n"));
    }
    return s;
  };

  // usePro: 과금/쿼터/CTA 판정 전용 플래그(그대로 유지) — 유료(크레딧 사용) / 무제한(어드민) /
  //   무료 Pro 체험일 때 true. ⚠️ 아래 로직에서 참조하지 않는다(과금 3경로 불변 유지) — "어떤
  //   모델로 호출할지"는 useProEngine 으로 완전히 분리한다.
  const usePro = unlimited || useCredit || freeProSample;

  // 엔진 정책 (2026-07-28 오너 지시): 현재는 전 티어 Pro 2K 통일.
  //   무료·유료 화질 차별을 없애는 대신 첫 결과물 품질을 올리는 실험.
  //   규모가 커져 원가가 부담되면 티어별 분기로 되돌린다 — 그때는 Vercel 환경변수
  //   ENGINE_POLICY=tiered 만 설정하면 코드 수정 없이 기존(무료=base / 유료=Pro) 동작으로 복귀.
  // 값: "all_pro"(기본) | "tiered"
  // 과금·체험 CTA 판정은 어느 정책이든 기존 usePro(= 유료 경로 여부)를 그대로 쓴다 — 위 참조.
  const ENGINE_POLICY = process.env.ENGINE_POLICY || "all_pro";
  const useProEngine = ENGINE_POLICY === "tiered" ? usePro : true;

  // 결과 비율: 생성 이미지는 **항상 세로 3:4** (오너 지시 2026-09-23).
  //   예전엔 "편집 모드에선 aspectRatio 를 무시하고 세로로 크롭하는 정황"이라며 설정을 빼고
  //   입력 비율을 따르게 했다 → 가로 사진을 올리면 결과도 가로로 나왔다(실측 입력 1019×764 →
  //   2390×1792). gemini-3-pro-image 에 "3:4" 를 주면 자르지 않고 세로로 다시 구도를 잡는다
  //   (같은 입력 → 1792×2400, 실측 9/23).
  //   예외: 네컷(칸 수별 비율) · 사진 복원(원본 구도 유지) · 아트 변환(사용자 사진을 그대로
  //   다시 그리는 것이라 원본 비율 유지).
  const keepSourceRatio = isRestore || (!!skipFacePrecheck && !FREE_LAYOUT_IDS.has(String(conceptId)));
  const ratioFor = () =>
    isStrip ? (fourcutStyle === "bluemood" ? BLUE_RATIO[stripN] : STRIP_RATIO[stripN]) : isDressroom || isSprite ? "3:4" : keepSourceRatio ? null : "3:4";
  const bodyFor = (isPro, shotIdx = 0) => ({
    contents: [
      {
        // ⚠️ role 은 Vertex 에서 필수다 (없으면 400 "Please use a valid role: user, model").
        //    AI Studio 는 생략해도 받아주므로 예전엔 빠져 있었다. 양쪽 다 이 형태로 동작한다.
        role: "user",
        parts: [
          { text: instructionAt(shotIdx) },
          // 픽셀 캐릭터는 사진을 넣지 않는다(설명만) — 넣으면 편집 모드로 원본이 섞인다.
          // 템플릿 컨셉: 샘플 사진이 첫 이미지("FIRST image"), 사용자 사진이 두 번째.
          ...(templateImg ? [{ inline_data: { mime_type: templateImg.mimeType, data: templateImg.base64 } }] : []),
          ...(isSprite ? [] : [{ inline_data: { mime_type: mimeType, data: base64 } }]),
          // 커플: 두 번째 참조 사진 (순서가 곧 "first/second reference image")
          ...(hasSecond
            ? [{ inline_data: { mime_type: mimeType2, data: base64_2 } }]
            : []),
          // 웨딩 드레스 컷(전면·후면) — 지시문의 "REMAINING reference photos"(얼굴 참조보다 앞)
          ...(isWedding ? weddingRefs.map((r) => ({ inline_data: { mime_type: r.mimeType, data: r.base64 } })) : []),
          // 드레스룸: 의상 1~5장 — 서수(SECOND..SIXTH)가 이 순서를 가리킨다
          ...(isDressroom
            ? garmentList.map((g) => ({
                inline_data: { mime_type: g.mimeType, data: g.base64 },
              }))
            : []),
          // 페이스 프로필 참조는 항상 맨 뒤 블록 (§3 "얼굴 참조는 항상 마지막 블록").
          // 위 faceClause 의 "The final N reference images" 가 이 위치를 가리킨다.
          ...(faceClause || isStudio
            ? faceRefList.map((r) => ({
                inline_data: { mime_type: r.mimeType, data: r.base64 },
              }))
            : []),
          // 브루클린: 옷 사진은 항상 맨 뒤("LAST image" — studio.js OUTFIT_REF_INSTRUCTION)
          ...(isStudio && hasOutfit ? [{ inline_data: { mime_type: outfitMime, data: outfitBase64 } }] : []),
        ],
      },
    ],
    // Pro 는 2K 고해상도로. (기본 모델은 편집모드 비율보존 위해 설정 생략 — 기존 동작 유지)
    // 스트립은 분할 수에 맞는 비율을 명시해야 칸이 잘리지 않는다.
    // 드레스룸도 3:4 를 명시한다 — 편집 모드는 입력 비율을 따라가는데, 의상이 쇼핑몰
    // 풀스크린 캡처(아이폰 화면비 1:2.16)면 출력이 그 비율로 늘어났다(실측 1408×3040).
    // 기본 모델(폴백)에도 비율은 준다 — 빠지면 폴백 결과만 입력 비율(가로)로 나온다.
    ...(isPro
      ? { generationConfig: { imageConfig: { imageSize: "2K",
          ...(ratioFor() ? { aspectRatio: ratioFor() } : {}) } } }
      : ratioFor() ? { generationConfig: { imageConfig: { aspectRatio: ratioFor() } } } : {}),
  });

  // Gemini 한 번 호출(타임아웃 포함). 네트워크 예외(hang/AbortError 포함)는 upstream 없이 반환.
  async function callGemini(model, isPro, timeoutMs, shotIdx = 0) {
    // AI Studio 크레딧 소진(402)을 본 직후 10분은 바로 실패로 돌려 Vertex 로 넘긴다(시간 낭비 방지).
    if (Date.now() < aiStudioBlockedUntil) return { upstream: { status: 402, ok: false, text: async () => "AI Studio 402 skip" } };
    const endpoint =
      "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(bodyFor(isPro, shotIdx)),
        signal: controller.signal,
      });
      if (upstream.status === 402) {
        aiStudioBlockedUntil = Date.now() + 10 * 60 * 1000;
        console.error("[generate] AI Studio 402(선불 크레딧 소진) → 10분간 Vertex 로");
      }
      return { upstream };
    } catch (e) {
      return { networkError: e };
    } finally {
      clearTimeout(timer);
    }
  }

  // Pro 서버 혼잡 판정: 네트워크 예외(타임아웃/hang 포함) · 404(빈 응답) · 5xx.
  // (2026-07-21 실측: 같은 키로 8/8 404 → 몇 분 뒤 15/15 성공 — 일시적 혼잡이지 우리 요청 문제가 아님.)
  // ⚠️ null/undefined 도 "실패" 로 본다 — 예산이 없어 시도조차 못 한 경로가 있어서,
  //    그대로 두면 구조분해에서 TypeError 가 나 500 이 떨어진다.
  function isBusyFailure(r) {
    if (!r) return true;
    if (r.networkError) return true;
    const up = r.upstream;
    if (!up) return true;
    // ⚠️ 429(RESOURCE_EXHAUSTED)도 "잠시 후 되는" 실패다. 빠져 있어서 폴백도
    //    재시도도 안 타고 원문 JSON 이 그대로 화면에 떴다(실측 2026-08-13).
    // 402·403 = AI Studio 선불 크레딧 소진/결제 문제(2026-11-29 실측: 402 "prepayment credits are depleted").
    //    폴백 없이 사용자에게 "오류 402" 가 그대로 떴다 → Vertex(별도 결제) 로 넘긴다.
    return up.status === 402 || up.status === 403 || up.status === 404 || up.status === 429 ||
      (up.status >= 500 && up.status <= 599);
  }
  // 매직부스 1순위 모델(NB21_MODEL)은 바쁨뿐 아니라 400 등 어떤 오류든 Pro 로 넘긴다 — 새 모델이 요청 옵션을 거부해도 생성이 깨지지 않게.
  const nbFail = (r) => isBusyFailure(r) || !r.upstream?.ok;

  // 남은 시간 예산. maxDuration(300s) 안에서 생성 시도 + precheck·축소·갤러리저장이
  // 모두 끝나야 한다. 예전엔 60s 라 Vertex(2K, ~42s)를 쥐어짜다 자주 잘렸다.
  //  → 200s 로 넉넉히 잡되, 롤백/응답 시간을 위해 300s 는 다 쓰지 않는다.
  const DEADLINE = Date.now() + 200000;
  const left = () => DEADLINE - Date.now();
  const budget = (want) => Math.min(want, left());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 카테고리 라우팅 — 매직 부스 등은 2.1 이 1순위(AI Studio 로만 부른다. Vertex 엔 이 모델이 없을 수 있다).
  // 2.1 vs Pro 실사용자 랜덤 A/B(오너 2026-11-12 "2.1로 바꾸자… 실제 사용자들한테 랜덤으로").
  //   일반 1인 컨셉 한 장 생성만 반반으로 나눈다. 따로 다듬은 경로(스튜디오·웨딩·드레스룸·복원·증명·네컷·
  //   커플·그림체·픽셀)와 묶음 생성은 Pro 그대로. 비율은 Vercel 환경변수 AB_NB21_SHARE(0~1, 기본 0.5).
  //   결과는 gen_ab 테이블(갤러리 id·컨셉·배정·첫 검사·재생성 여부) — 신고·재생성률을 두 쪽으로 비교한다.
  const abEligible = conceptId != null && !NB21_IDS.has(String(conceptId)) && !isStudio && !isWedding &&
    !isDressroom && !isRestore && !isIdPhoto && !isFourcut && !hasSecond && !skipFacePrecheck && !isSprite && !templateImg;
  // 2026-11-15 오너 "매직부스 말고는 다 프로 쓰자" — 2.1 반반 A/B 종료(환경변수와 무관하게 0).
  const abShare = 0;
  const abArm = abEligible ? (Math.random() < abShare ? "nb21" : "pro") : null;
  let abFirstModel = null, abFirstQa = null, abRegen = false;
  const useNb21 = (conceptId != null && NB21_IDS.has(String(conceptId))) || abArm === "nb21";
  const PRO_MODEL = "gemini-3-pro-image";
  const BASE_MODEL = "gemini-3.1-flash-image";
  // 최후 폴백 — 검증된 구세대 모델.
  // gemini-3 계열 이미지 모델이 종일 503("high demand")을 뱉는 날이 있는데,
  // 같은 키의 2.5 계열(precheck 의 gemini-2.5-flash-lite)은 멀쩡히 돌아간다.
  // 즉 키·쿼터 문제가 아니라 3 계열 용량 문제라, 계열을 바꾸는 게 같은 모델을
  // 재시도하는 것보다 훨씬 잘 먹는다.
  const LEGACY_MODEL = "gemini-2.5-flash-image";

  let engineUsed = useProEngine ? "pro" : "base";
  let busyFallback = false;
  let result;

  // Vertex 로 호출 (AI Studio 와 요청/응답 본문 형태가 같아 bodyFor 를 그대로 쓴다)
  async function callVertex(model, isPro, timeoutMs, shotIdx = 0) {
    const sa = vertexSA();
    if (!sa) return { networkError: new Error("VERTEX_SA_JSON 미설정") };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const token = await getVertexToken(sa);
      const url =
        `https://aiplatform.googleapis.com/v1/projects/${sa.project_id}` +
        `/locations/${VERTEX_LOCATION}/publishers/google/models/${model}:generateContent`;
      const upstream = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(bodyFor(isPro, shotIdx)),
        signal: controller.signal,
      });
      return { upstream };
    } catch (e) {
      return { networkError: e };
    } finally {
      clearTimeout(timer);
    }
  }

  // 429(RESOURCE_EXHAUSTED) 전용 백오프 재시도.
  // ⚠️ 인생네컷은 앱이 컷 수만큼 /api/generate 를 "동시에" 부른다(8컷 = 8동시).
  //    그러면 Vertex 분당 한도에 걸려 429 가 쏟아진다. 429 는 몇 초만 쉬면
  //    대개 풀리므로 폴백보다 "기다렸다 다시 던지기" 가 맞다.
  //    (maxDuration 300s / 예산 200s 라 여유가 있다)
  async function callVertexBackoff(model, isPro, timeoutMs, shotIdx = 0) {
    const waits = [2500, 6000, 12000];
    for (let i = 0; ; i++) {
      const r = await callVertex(model, isPro, Math.min(timeoutMs, Math.max(8000, left() - 4000)), shotIdx);
      if (r?.upstream?.status !== 429) return r;
      if (i >= waits.length || left() < waits[i] + 15000) {
        console.error("[generate] Vertex 429 — 재시도 여력 없음");
        return r;
      }
      console.error(`[generate] Vertex 429 → ${waits[i]}ms 후 재시도 (${i + 1}/${waits.length})`);
      await sleep(waits[i]);
    }
  }

  // ── 나노바나나 프로(3-pro)를 최대한 살린다 ──
  // 오너 방침: 기본 모델은 무조건 gemini-3-pro-image.
  // ⚠️ "더 오래 기다리기" 는 통하지 않는다 — 진단 실측상 45s 를 줘도 16s 에 503 이 온다.
  //    거절이 빠르므로 유일한 레버는 "예산이 남는 한 계속 다시 던지는 것" 이다.
  //    한 번 시도에 ~17s 가 걸려 60s 안에서 2~3회가 한계.
  async function proWithRetries(reserveForFallback) {
    let r = null;
    for (let attempt = 1; ; attempt++) {
      // 마지막 폴백 몫을 남겨두고, 한 번 더 던질 시간이 있는지 본다
      const usable = left() - reserveForFallback;
      if (usable < 9000) break;
      r = await callGemini(PRO_MODEL, true, Math.min(20000, usable));
      if (!isBusyFailure(r)) {
        if (attempt > 1) console.log(`[generate] 3-pro ${attempt}번째 시도에서 성공`);
        return r;
      }
      console.error(`[generate] 3-pro ${attempt}번째 실패:`,
        r.networkError?.message || `HTTP ${r.upstream?.status}`);
      await sleep(600); // 짧게만 — 거절 자체가 이미 오래 걸린다
    }
    return r;
  }

  // base(3.1) → 안 되면 구세대(2.5) 로 갈아탄다.
  // ⚠️ 같은 모델을 재시도하는 건 효과가 없었다 (실측: 재시도까지 3번 연속 같은 503).
  //    혼잡한 건 모델 자체라, 다른 계열로 넘어가야 뚫린다.
  async function baseThenLegacy(first) {
    let r = await callGemini(BASE_MODEL, false, budget(first));
    if (isBusyFailure(r) && left() > 6000) {
      console.error("[generate] base 실패 → 구세대(2.5) 폴백:",
        r.networkError?.message || `HTTP ${r.upstream?.status}`);
      r = await callGemini(LEGACY_MODEL, false, budget(left() - 1500));
      if (isBusyFailure(r)) {
        console.error("[generate] 구세대(2.5)도 실패:",
          r.networkError?.message || `HTTP ${r.upstream?.status}`);
      } else {
        console.log("[generate] 구세대(2.5) 로 성공");
      }
    }
    return r;
  }

  // ── 묶음 생성 (3/6/12장) — 유료 전용 ──
  // picbox/claire 와 동일한 요금표. 많이 만들수록 장당 단가가 싸진다.
  // 무료 한도(하루 1장)로는 애초에 불가능하므로 크레딧/무제한만 허용한다.
  if (batchCount > 1) {
    // ⚠️ 2026-09-18 실제 버그: 크레딧이 넉넉해도 **그날 무료 1장을 아직 안 썼으면**
    //    묶음 생성이 402 로 거절됐다. useCredit 이 위쪽 `usage.count >= dailyLimit`
    //    분기 안에서만 true 가 되기 때문 — "무료 한도를 다 썼는가" 를 "크레딧을 쓸 수
    //    있는가" 의 대리 지표로 쓴 게 원인이다. 묶음은 애초에 크레딧 전용이므로
    //    무료 한도와 무관하게 **잔액을 직접 보고** 판단한다.
    if (!unlimited && !isGuest && !useCredit) {
      const credit = await getCreditInfo(admin, user.id);
      creditsLeft = credit.error ? 0 : credit.creditsAvailable;
      if (creditsLeft >= batchCost) useCredit = true;
    }
    if (!unlimited && !isGuest && (!useCredit || creditsLeft < batchCost)) {
      return res.status(402).json({
        error: `${batchCount}장 만들기는 크레딧이 필요해요.\n크레딧을 충전하면 한 번에 여러 장을 만들 수 있어요.`,
        credits: creditsLeft,
        needed: batchCost,
      });
    }
    // ⚠️ 비싼 생성 호출 전에 원자적으로 예약한다. 나중에 차감하면 동시 요청이
    //    같은 잔액을 두 번 쓰는 레이스가 생긴다. 실패분은 아래에서 환불.
    if (!unlimited && !isGuest) {
      const reserved = await consumeCredits(admin, user.id, batchCost);
      if (!reserved) {
        return res.status(429).json({
          error: `크레딧이 부족해요. ${batchCount}장 만들기엔 ${batchCost}개가 필요해요.`,
          credits: creditsLeft,
          needed: batchCost,
        });
      }
      creditsLeft = Math.max(0, creditsLeft - batchCost);
    }

    // 한 장 생성 = Vertex 우선, 실패 시 AI Studio. (단건 경로와 같은 순서)
    async function attemptShot(shotIdx = 0) {
      if (useNb21) {
        const r0 = await callGemini(NB21_MODEL, true, budget(70000), shotIdx);
        if (!nbFail(r0)) { console.log(`[generate] NB3 성공 shot=${shotIdx} concept=${conceptId}`); return r0; }
        console.error("[generate] NB3 실패 → Pro 로:", r0.networkError?.message || `HTTP ${r0.upstream?.status}`);
      }
      // 2026-11-15: AI Studio 먼저 — Vertex 는 imageSize 2K 를 무시하고 1K(896×1200)로 돌려줬다(갤러리 실측 4장).
      const r1 = await callGemini(PRO_MODEL, true, budget(90000), shotIdx);
      if (!isBusyFailure(r1)) return r1;
      if (vertexSA()) {
        const r = await callVertexBackoff(PRO_MODEL, true, budget(90000), shotIdx);
        if (!isBusyFailure(r)) return r;
      }
      return await callGemini(BASE_MODEL, false, budget(30000), shotIdx);
    }

    // 만든 그림을 검사해서 불량이면 **한 번만** 다시 뽑는다. 두 가지 검사를 함께 돌린다.
    //  ① 드레스룸 기장 — 오너 반려(2026-09-18) "옷을 바꾸지 좀 마". 프롬프트에 수치를 박아도
    //     3장 중 1장은 기장이 늘어났다. 확률을 프롬프트로 0 으로 만들 수 없으니 결과를 보고 되뽑는다.
    //  ② 생성 불량(팔·손가락 개수, 뭉개진 얼굴, 인원수, 그림체에 섞인 실사) — 오너 지시 2026-09-24.
    // ⚠️ upstream 본문은 아래에서 한 번 더 읽는다 — 반드시 clone() 으로 검사할 것(qaInline).
    // ⚠️ 검사가 불가능하면(판단 불가·타임아웃) 그대로 통과시킨다. 검사가 생성을 막으면 안 된다.
    async function oneShot(shotIdx = 0) {
      const r = await attemptShot(shotIdx);
      if (isBusyFailure(r) || !r?.upstream?.ok) return r;
      if (left() < 45000) return r;                   // 다시 뽑을 시간이 없다
      const inline = await qaInline(r);
      if (!inline) return r;
      const [hemOk, qa, idt, scn] = await Promise.all([
        dressWantHem ? checkHem(inline.data, inline.mime, dressWantHem, apiKey).catch(() => null) : null,
        inspectImage({ base64: inline.data, mimeType: inline.mime, apiKey, ...qaOpts,
          timeoutMs: Math.max(5000, Math.min(20000, left() - 45000)) }),
        wantIdentity ? checkIdentity({ refBase64: base64, refMime: mimeType, base64: inline.data, mimeType: inline.mime, apiKey, ...idOpts,
          timeoutMs: Math.max(5000, Math.min(15000, left() - 45000)) }) : { ok: null },
        wantScene ? checkScene({ refBase64: base64, refMime: mimeType, base64: inline.data, mimeType: inline.mime, apiKey,
          sceneText: instructionAt(shotIdx), timeoutMs: Math.max(5000, Math.min(15000, left() - 45000)) }) : { ok: null },
      ]);
      console.log(`[qa] ${qa.ok === false ? "불량" : qa.ok ? "통과" : "판단불가"} concept=${conceptId} shot=${shotIdx}${qa.issue ? ` "${qa.issue}"` : ""}` +
        ` identity=${idt.ok === false ? "다른사람" : idt.ok ? "같음" : "-"} scene=${scn.ok === false ? "불량" : scn.ok ? "통과" : "-"}${scn.issue ? ` "${scn.issue}"` : ""}`);
      if (hemOk !== false && qa.ok !== false && idt.ok !== false && scn.ok !== false) return r;
      console.log(`[generate] 불량 → 재생성 shot=${shotIdx} concept=${conceptId}` +
        (hemOk === false ? ` 기장(기대 ${dressWantHem})` : "") + (qa.ok === false ? ` qa="${qa.issue}"` : "") +
        (idt.ok === false ? ` identity="${idt.issue}"` : "") + (scn.ok === false ? ` scene="${scn.issue}"` : ""));
      const again = await attemptShot(shotIdx);
      return (!isBusyFailure(again) && again?.upstream?.ok) ? again : r;
    }

    // ⚠️ 예전엔 batchCount 를 전부 동시에 던졌는데, 12장이면 Vertex 분당 한도에
    //    걸려 429 가 쏟아진다(실측 2026-08-13). 4개씩 나눠 보낸다.
    //    장당 ~42s 이므로 12장 = 3파 × 42s ≈ 126s — 예산 200s 안에 들어온다.
    const CONCURRENCY = 4;
    const settled = [];
    for (let i = 0; i < batchCount; i += CONCURRENCY) {
      const n = Math.min(CONCURRENCY, batchCount - i);
      const wave = await Promise.all(
        // shotIdx = 배치 내 순번 — 드레스룸 일상컷이 장마다 다른 배경을 받는 근거
        Array.from({ length: n }, (_, kk) => oneShot(i + kk).catch(() => null))
      );
      settled.push(...wave);
      // 다음 파 전에 잠깐 쉬어 분당 한도에 여유를 준다
      if (i + CONCURRENCY < batchCount && left() > 20000) await sleep(1200);
    }

    const images = [];
    const outs = [];
    for (const r of settled) {
      if (isBusyFailure(r) || !r?.upstream?.ok) continue;
      let j = null;
      try { j = await r.upstream.json(); } catch (_) { continue; }
      const part = (j?.candidates?.[0]?.content?.parts || [])
        .find((x) => x.inlineData || x.inline_data);
      if (!part) continue;
      const inline = part.inlineData || part.inline_data;
      outs.push({ data: inline.data, mime: inline.mimeType || inline.mime_type || "image/png" });
    }
    // 픽셀 캐릭터: 얼굴을 손님과 닮게 다시 그린다(api/_lib/sprite.js 2단계). 실패·불합격이면 1단계 그림 그대로.
    // 4장씩 — 12장을 한꺼번에 던지면 분당 한도에 걸린다(위 CONCURRENCY 와 같은 이유).
    for (let i = 0; isSprite && i < outs.length && left() > 35000; i += CONCURRENCY) {
      await Promise.all(outs.slice(i, i + CONCURRENCY).map(async (o) => {
        const ref = await refineSpriteFace({ spriteBase64: o.data, photoBase64: base64, spriteDesc, apiKey, timeLeftMs: left() - 5000 });
        if (ref) { o.data = ref.data; o.mime = ref.mime; }
      }));
    }
    for (const o of outs) {
      let rawMime = o.mime;
      let rawOut = o.data;
      if (postFx === "mspaint") { const px = await paintPixelate(rawOut, rawMime); rawOut = px.base64; rawMime = px.mime; }
      if (postFx === "dreamy") { const dr = await applyDreamy(rawOut, rawMime); rawOut = dr.base64; rawMime = dr.mime; }
      // 결제로 만든 것만 깨끗하다 — 원본에 찍어야 갤러리 다운로드로 우회되지 않는다
      // 3장까지는 원본 해상도(4.5MB 응답 한도: 2K JPEG base64 ≈ 1MB 안팎 × 3). 6·12장 묶음은 화면용 축소본.
      const fin = await finishOutput(rawOut, rawMime, !useCredit, outs.length <= 3);
      rawOut = fin.raw.base64; rawMime = fin.raw.mime;
      const small = fin.small;
      let gId = null, gExp = null;
      // 게스트는 계정 갤러리가 없다 — 사진은 응답으로만 가고, 앱이 "받기"(로그인) 뒤 앨범에 저장한다.
      if (!isGuest) try {
        const saved = await saveToGallery(admin, user, {
          conceptId: conceptId || 0, conceptTitle: conceptTitle || null, key: galleryKey,
          base64: rawOut, mimeType: rawMime,
        });
        if (saved.ok) { gId = saved.id; gExp = saved.expiresAt; }
      } catch (_) { /* 갤러리 저장 실패가 응답을 막지 않는다 */ }
      images.push({
        base64: small.base64, mimeType: small.mime,
        galleryId: gId, galleryExpiresAt: gExp,
      });
    }

    // 부분 실패 환불 — 만들어진 만큼만 받는다.
    if (!unlimited && !isGuest && images.length < batchCount) {
      const refundUnits = images.length === 0
        ? batchCost
        : batchCost - Math.ceil((batchCost * images.length) / batchCount);
      if (refundUnits > 0) {
        await refundCredits(admin, user.id, refundUnits).catch(() => {});
        creditsLeft += refundUnits;
      }
    }
    console.log(`[generate] batch ${batchCount}장 요청 → 성공 ${images.length} | cost=${batchCost}`);

    if (images.length === 0) {
      if (isGuest) await guestClaim.release();   // 하나도 못 만들었으면 첫 1장 기회를 되돌린다
      return res.status(503).json({
        error: "지금 이미지 서버가 많이 붐비고 있어요.\n1~2분 뒤에 다시 시도해 주세요.\n크레딧은 차감되지 않았어요 🙂",
        busy: true, credits: creditsLeft,
      });
    }
    if (images.length > 0 && !isGuest) {
      admin.from("usage_log").insert({ user_id: user.id }).then(() => {}).catch(() => {});
    }
    await notifyDone(pushToken, images.length, conceptTitle, images[0]?.galleryId, lang, conceptId, pushDiag);
    return res.status(200).json({
      images,
      requested: batchCount,
      produced: images.length,
      credits: creditsLeft,
      unlimited,
      // 구버전 앱 호환 — images 를 모르는 클라이언트도 첫 장은 받는다
      base64: images[0].base64,
      mimeType: images[0].mimeType,
      galleryId: images[0].galleryId,
      galleryExpiresAt: images[0].galleryExpiresAt,
      engine: "pro",
    });
  }

  let nb21Failed = false;
  if (useProEngine && useNb21) {
    result = await callGemini(NB21_MODEL, true, budget(70000));
    if (!nbFail(result)) console.log(`[generate] NB3 성공 concept=${conceptId}`);
    else { nb21Failed = true; console.error("[generate] NB3 실패 → Pro 로:", result.networkError?.message || `HTTP ${result.upstream?.status}`); }
  }
  if (useProEngine && (!useNb21 || nb21Failed)) {
    // 1) AI Studio 로 나노바나나 프로 (1순위, 2026-11-15 순서 바꿈).
    //    Vertex 는 같은 요청(imageSize "2K")에 1K(896×1200)를 돌려줘 피부·옷이 뭉개져 보였다(오너 "AI 티").
    //    AI Studio 는 1792×2400. Vertex 는 혼잡 대비 2순위로 남긴다(2026-08-06 AI Studio 종일 503 전례).
    result = await callGemini(PRO_MODEL, true, budget(90000));
    if (!isBusyFailure(result)) {
      console.log("[generate] AI Studio 3-pro 성공");
    } else {
      console.error("[generate] AI Studio 3-pro 실패:", result.networkError?.message || `HTTP ${result.upstream?.status}`);
      if (vertexSA()) {
        result = await callVertexBackoff(PRO_MODEL, true, budget(90000));
        if (!isBusyFailure(result)) console.log("[generate] Vertex 3-pro 성공(1K)");
        else console.error("[generate] Vertex 3-pro 실패:", result.networkError?.message || `HTTP ${result.upstream?.status}`);
      }
    }

    // 2) 둘 다 실패하면 AI Studio 로 짧게 재시도.
    if (!result || isBusyFailure(result)) {
      const r2 = await proWithRetries(10000);
      if (r2) result = r2;
    }

    // 3) 그래도 안 되면 하위 모델 폴백. 유저는 에러 대신 사진을 받는다.
    //    폴백으로 나간 요청은 크레딧/무료체험/하루한도를 전혀 차감하지 않는다(아래 6번 참고).
    if (isBusyFailure(result)) {
      console.error("[generate] 3-pro 전 경로 실패 → 하위 모델 폴백");
      engineUsed = "base";
      busyFallback = true;
      result = await baseThenLegacy(Math.max(6000, left() - 3000));
    }
  } else if (!useProEngine) {
    result = await baseThenLegacy(24000);
  }
  // A/B: 실제로 첫 장을 만든 모델(2.1 이 실패해 Pro 로 넘어간 경우를 구분하려고)
  abFirstModel = busyFallback || !useProEngine ? "base" : useNb21 && !nb21Failed ? "nb21" : "pro";

  // 생성 불량 검사 → 불량이면 같은 경로로 **한 번만** 다시 뽑는다(묶음 경로의 oneShot 과 같은 규칙).
  // 판단 불가·타임아웃·시간 부족이면 그대로 내보낸다 — 검사가 생성을 막으면 안 된다.
  if (result?.upstream?.ok && !isBusyFailure(result) && left() > 50000) {
    const inline = await qaInline(result);
    const [qa0, idt, scn] = inline
      ? await Promise.all([
          inspectImage({ base64: inline.data, mimeType: inline.mime, apiKey, ...qaOpts,
            timeoutMs: Math.max(5000, Math.min(20000, left() - 45000)) }),
          wantIdentity ? checkIdentity({ refBase64: base64, refMime: mimeType, base64: inline.data, mimeType: inline.mime, apiKey, ...idOpts,
            timeoutMs: Math.max(5000, Math.min(15000, left() - 45000)) }) : { ok: null },
          wantScene ? checkScene({ refBase64: base64, refMime: mimeType, base64: inline.data, mimeType: inline.mime, apiKey,
            sceneText: instructionAt(0), timeoutMs: Math.max(5000, Math.min(15000, left() - 45000)) }) : { ok: null },
        ])
      : [{ ok: null }, { ok: null }, { ok: null }];
    // 다른 사람이 나왔으면 불량과 같이 한 번 다시 뽑는다(2026-10-02 밴쿠버 다이너 서양인 얼굴)
    // 셀카 배경을 가져왔거나 장소가 컨셉과 딴판이어도 한 번 다시(2026-10-08)
    const qa = qa0.ok === false ? qa0
      : idt.ok === false ? { ok: false, issue: `다른 사람: ${idt.issue}` }
      : scn.ok === false ? { ok: false, issue: `장면: ${scn.issue}` } : qa0;
    console.log(`[qa] ${qa0.ok === false ? "불량" : qa0.ok ? "통과" : "판단불가"} concept=${conceptId}${qa0.issue ? ` "${qa0.issue}"` : ""}` +
      ` identity=${idt.ok === false ? "다른사람" : idt.ok ? "같음" : "-"} scene=${scn.ok === false ? "불량" : scn.ok ? "통과" : "-"}`);
    abFirstQa = qa.ok === false ? String(qa.issue || "불량").slice(0, 200) : qa0.ok ? "ok" : "unknown";
    if (qa.ok === false) {
      console.log(`[generate] 불량 → 재생성 concept=${conceptId} qa="${qa.issue}"`);
      let again = null;
      if (useProEngine && !busyFallback && useNb21) {
        again = await callGemini(NB21_MODEL, true, budget(70000));
        if (nbFail(again)) again = await proWithRetries(10000);
      } else if (useProEngine && !busyFallback) {
        again = await callGemini(PRO_MODEL, true, budget(90000));
        if (isBusyFailure(again) && vertexSA()) again = await callVertexBackoff(PRO_MODEL, true, budget(90000));
        if (!again || isBusyFailure(again)) again = await proWithRetries(10000);
      } else {
        again = await baseThenLegacy(Math.max(6000, left() - 3000));
      }
      if (again && !isBusyFailure(again) && again.upstream?.ok) { result = again; abRegen = true; }
    }
  }

  // ⚠️ 여기까지 왔다는 건 폴백·재시도까지 전부 실패했다는 뜻이다.
  //    예전엔 Gemini 원문 JSON("503 UNAVAILABLE...", "This operation was aborted")을
  //    그대로 화면에 뿌려서, 사용자는 무슨 일인지도 모르고 차감됐는지도 알 수 없었다.
  //    → 사람이 읽을 수 있는 안내 + "차감 안 됨" 을 명시한다. (실제로 차감은 이 아래에서 일어난다)
  const BUSY_MSG =
    "지금 이미지 서버가 많이 붐비고 있어요.\n1~2분 뒤에 다시 시도해 주세요.\n크레딧은 차감되지 않았어요 🙂";

  if (!result || result.networkError || !result.upstream) {
    console.error("[generate] 최종 실패(네트워크):",
      result?.networkError?.message || result?.networkError || "시도 없음");
    return res.status(503).json({
      error: BUSY_MSG,
      busy: true,
      quotaUsed: unlimited ? 0 : usage.count,
      quotaLimit: unlimited ? null : dailyLimit,
      unlimited,
    });
  }
  const upstream = result.upstream;

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => "");
    console.error("[generate] 최종 실패:", upstream.status, raw.slice(0, 300));
    // 혼잡 계열(5xx/404/429)은 사용자 잘못이 아니므로 안내 문구로, 그 외(400 등)만 원문을 보여준다.
    // ⚠️ 이미지 모델의 429(RESOURCE_EXHAUSTED)를 그대로 넘기면 앱은 429 를 **크레딧 부족**으로
    //    읽는다 — 크레딧이 있는데 충전 시트가 떴다(2026-09-23 iOS 스윕 H2). 우리 쿼터의 429 는
    //    위에서 이미 따로 돌려주므로, 여기 오는 429 는 전부 업스트림 혼잡이다 → 503.
    // 업스트림 402·403(구글 쪽 결제 문제)도 503 으로 — 402 를 넘기면 앱이 "크레딧 충전" 버튼을 띄운다(2026-11-29).
    if (upstream.status === 402 || upstream.status === 403 || upstream.status === 404 || upstream.status === 429 || upstream.status >= 500) {
      return res.status(503).json({
        error: BUSY_MSG,
        busy: true,
        quotaUsed: unlimited ? 0 : usage.count,
        quotaLimit: unlimited ? null : dailyLimit,
        unlimited,
      });
    }
    return res.status(upstream.status).json({
      error: "이미지를 만들지 못했어요 (오류 " + upstream.status + ")\n크레딧은 차감되지 않았어요.",
      detail: raw.slice(0, 500),
    });
  }

  const json = await upstream.json();
  const parts = json?.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find((p) => p.inlineData || p.inline_data);

  // 5) 이미지가 안 왔으면 (pre-check 통과했는데 본 모델이 거절/실패 — 드뭄)
  //    → 차감 X (우리가 OK 라고 했으니 책임 우리쪽)
  if (!imgPart) {
    const textPart = parts.find((p) => p.text);
    return res.status(502).json({
      error: textPart?.text
        ? "이미지 생성에 실패했어요: " + textPart.text.slice(0, 120)
        : "이미지를 만들지 못했어요. 다른 컨셉으로 시도해 주세요.",
      quotaUsed: unlimited ? 0 : usage.count,
      quotaLimit: unlimited ? null : dailyLimit,
      unlimited,
    });
  }

  // 6) 성공 → 사용 기록 (크레딧 사용 시 크레딧 차감, 아니면 오늘 한도 차감)
  //    Pro 혼잡 폴백(busyFallback)이면 무과금 — 크레딧/무료체험/하루한도 아무 것도 차감하지 않는다.
  if (!unlimited) {
    if (freeProSample) {
      // 무료 Pro 체험: 차감·한도기록 없이 "1회 소진"만 표시.
      // 폴백(base 로 나감)이면 체험을 안 쓴 것이므로 소진 처리하지 않는다.
      if (!busyFallback) await markProSampleUsed(admin, user.id);
    } else if (useCredit) {
      // 크레딧은 폴백이면 면제 — 사용자에게 "차감되지 않았어요"라고 고지한다.
      if (!busyFallback) {
        await consumeCredit(admin, user.id);
        creditsLeft = Math.max(0, creditsLeft - 1);
      }
    } else {
      // ⚠️ 무료 한도는 폴백이어도 차감한다. 예전엔 busyFallback 이면 이 insert 까지
      //    건너뛰어서, Pro 가 혼잡한 동안(재시도 계층이 3겹일 만큼 흔하다) 무료
      //    사용자가 하루 한도 없이 무제한 생성할 수 있었다 — 이미지는 실제로
      //    나가므로 API 비용은 그대로 발생한다. 크레딧 면제와 한도 기록은 별개다.
      await keepFreeUsage(hold, admin, user.id);
    }
  }

  const inline = imgPart.inlineData || imgPart.inline_data;
  // let — 아래 워터마크 단계에서 mime 이 바뀔 수 있다
  let rawMime = inline.mimeType || inline.mime_type || "image/png";

  // 6.4) 사진 복원: 결과를 "올린 사진과 똑같은 비율"로 가운데 크롭.
  //      Gemini 가 편집 모드에서 입력 비율을 대체로 유지하지만 프리셋으로 스냅되는
  //      경우가 있어 원본 구도가 틀어진다. 여기서 맞춰 두면 응답·갤러리 원본이
  //      모두 정확해지고, 구버전 앱에서도 저장본은 제대로 나온다.
  let rawData = inline.data;
  if (isRestore) {
    rawData = await cropToRatio(rawData, srcAspect(base64, mimeType));
  }
  // 픽셀 캐릭터: 얼굴을 손님과 닮게 다시 그린다(api/_lib/sprite.js 2단계). 실패·불합격이면 1단계 그림 그대로.
  if (isSprite && left() > 35000) {
    const ref = await refineSpriteFace({ spriteBase64: rawData, photoBase64: base64, spriteDesc, apiKey, timeLeftMs: left() - 5000 });
    if (ref) { rawData = ref.data; rawMime = ref.mime; }
  }

  if (postFx === "mspaint") { const px = await paintPixelate(rawData, rawMime); rawData = px.base64; rawMime = px.mime; }
  if (postFx === "dreamy") { const dr = await applyDreamy(rawData, rawMime); rawData = dr.base64; rawMime = dr.mime; }

  // 6.4) 워터마크 — 결제(크레딧)로 만든 것만 깨끗하다.
  //      축소 전 원본에 찍어야 아래 갤러리 저장분에도 함께 들어간다.
  // 6.5) 응답 전 이미지 축소 (Vercel 4.5MB 한도 초과로 본문 잘리는 "오류 200" 방지 + 전송 속도↑)
  //      응답(화면 표시)만 축소. 갤러리/다운로드는 아래에서 원본 그대로 저장. 워터마크와 한 번에(finishOutput).
  const fin = await finishOutput(rawData, rawMime, !useCredit, true);
  rawData = fin.raw.base64; rawMime = fin.raw.mime;
  const small = fin.small;
  const outMime = small.mime;
  const outData = small.base64;

  // 7) 결과를 갤러리에 24시간 보관 — ⚠️ 원본 화질로 저장 (갤러리 다운로드 = 원본).
  //    갤러리는 Supabase signed URL 직접 다운로드라 Vercel 응답 한도와 무관.
  let galleryId = null;
  let galleryExpiresAt = null;
  try {
    const saved = await saveToGallery(admin, user, {
      conceptId: conceptId || 0,
      key: galleryKey,
      conceptTitle: conceptTitle || null,
      base64: rawData,
      mimeType: rawMime,
    });
    if (saved.ok) {
      galleryId = saved.id;
      galleryExpiresAt = saved.expiresAt;
    } else {
      console.error("[gallery save failed]", saved.error);
    }
  } catch (e) {
    console.error("[gallery save throw]", e?.message || e);
  }
  // A/B 기록 — 실패해도 응답에는 영향 없음
  if (abArm) {
    console.log(`[ab] arm=${abArm} first=${abFirstModel} qa=${abFirstQa ?? "-"} regen=${abRegen} concept=${conceptId} gallery=${galleryId}`);
    admin.from("gen_ab").insert({
      gallery_id: galleryId, user_id: user.id, concept_id: Number(conceptId) || null, arm: abArm,
      first_model: abFirstModel, first_qa: abFirstQa, regenerated: abRegen,
    }).then(({ error }) => { if (error) console.error("[gen_ab]", error.message); }, () => {});
  }

  // 무료 유저가 아직 무료 Pro 체험을 쓸 수 있는지 (결과화면 CTA 노출용).
  //  - 방금 생성이 Pro로 실제로 완료된 게 아닐 때만 의미(폴백으로 base가 나간 경우도 포함 — 안 썼으니 여전히 가능).
  let proSampleAvailable = false;
  if (!unlimited && engineUsed !== "pro") {
    proSampleAvailable = !(await getProSampleUsed(admin, user.id));
  }

  await notifyDone(pushToken, 1, conceptTitle, galleryId, lang, conceptId, pushDiag);
  return res.status(200).json({
    mimeType: outMime,
    base64: outData,
    quotaUsed: unlimited ? 0 : (useCredit || freeProSample) ? usage.count : usage.count + 1,
    quotaLimit: unlimited ? null : dailyLimit,
    usedCredit: useCredit,
    credits: unlimited ? null : creditsLeft,
    unlimited,
    engine: engineUsed,
    // Pro 혼잡으로 base 로 대체된 경우만 true — 클라가 "크레딧 안 썼어요" 고지에 사용.
    busyFallback,
    proSample: freeProSample,
    proSampleAvailable,
    galleryId,
    galleryExpiresAt,
  });
}
