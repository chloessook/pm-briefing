#!/usr/bin/env node
/**
 * Daily News Auto-Fetcher for GitHub Actions (Zero dependencies, Node 20+)
 * - Fetches Korean business news (Maeil Business Newspaper RSS)
 * - Fetches Global Tech/PM news (TechCrunch, Smashing Magazine, The Verge RSS)
 * - Uses batched Gemini API calls (2 calls total/day -> avoids 429 rate limits)
 * - Generates concrete, actionable PM insights (no generic filler)
 * - Merges into data/articles.json (retains last 30 days)
 */

import fs from 'node:fs';
import path from 'node:path';

const DATA_PATH = path.resolve(process.cwd(), 'data/articles.json');
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const MAX_MK = Number(process.env.MAX_MK_ARTICLES || 8);
const MAX_TECH = Number(process.env.MAX_TECH_ARTICLES || 6);
const KEEP_DAYS = 30;
const FORCE_UPDATE = String(process.env.FORCE_UPDATE || '').toLowerCase() === 'true';

const MK_FEEDS = [
  { url: 'https://www.mk.co.kr/rss/30000001/', section: '종합' },
  { url: 'https://www.mk.co.kr/rss/30100041/', section: '경제·AI' },
  { url: 'https://www.mk.co.kr/rss/50300009/', section: 'IT·테크' },
  { url: 'https://www.mk.co.kr/rss/50200011/', section: '증권' },
  { url: 'https://www.mk.co.kr/rss/30300018/', section: '부동산' }
];

const TECH_FEEDS = [
  { url: 'https://techcrunch.com/feed/', source: 'TechCrunch', section: 'AI & Startups' },
  { url: 'https://www.smashingmagazine.com/feed/', source: 'Smashing Magazine', section: 'Frontend & UX' },
  { url: 'https://www.theverge.com/rss/tech/index.xml', source: 'The Verge', section: 'Tech & Product' }
];

const PM_CATEGORIES = [
  'AI 제품·에이전트',
  '신뢰·안전·규제',
  '사용자·UX',
  '플랫폼·생태계',
  'AI 모델·인프라',
  '성장·지표',
  '조직·협업',
  '결제·커머스'
];

const GENERIC_FALLBACK_PATTERNS = [
  '어떤 영향을 미치는지 검토해 보세요',
  '어떻게 적용할 수 있을지 검토해 보세요',
  '이슈와 관련해 타겟 고객의 의사결정 병목',
  '사례를 참고해 유사 기능의 사용자 마찰 구간을 줄이고'
];

function isGenericPmPoint(text) {
  const s = String(text || '');
  return !s.trim() || GENERIC_FALLBACK_PATTERNS.some(p => s.includes(p));
}

function isIncompleteArticle(art) {
  if (!art) return true;
  if (isGenericPmPoint(art.pmPoint)) return true;
  if (art.tab === 'tech') {
    const titleKo = String(art.titleKo || '').trim();
    const summaryKo = String(art.summaryKo || '').trim();
    const summaryEn = String(art.summaryEn || '').trim();
    const koParas = Array.isArray(art.paragraphsKo) ? art.paragraphsKo : [];
    const allKoHaveHangul = koParas.length > 0 && koParas.every(p => /[가-힣]/.test(String(p || '')));
    if (!titleKo || !/[가-힣]/.test(titleKo)) return true;
    if (!summaryKo || !/[가-힣]/.test(summaryKo) || (summaryEn && summaryKo === summaryEn)) return true;
    if (!allKoHaveHangul) return true;
  }
  return false;
}

function getKstDateStr(date = new Date()) {
  const kst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml) {
  const items = [];
  const blocks = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const block of blocks) {
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? decodeXmlEntities(m[1]) : '';
    };
    let link = pick('link');
    if (!link) {
      const hrefMatch = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
      if (hrefMatch) link = hrefMatch[1].trim();
    }
    const title = pick('title');
    const description = pick('description') || pick('summary') || pick('content:encoded') || pick('content');
    const pubDate = pick('pubDate') || pick('published') || pick('updated');
    if (title && link) {
      items.push({ title, link, description, pubDate });
    }
  }
  return items;
}

async function fetchXml(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; DailyNewsBriefingBot/1.0)',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*'
      },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiJson(prompt, maxTokens = 8192) {
  if (!GEMINI_API_KEY) {
    console.warn('[Gemini] GEMINI_API_KEY is empty. Skipping AI enrichment.');
    return null;
  }

  const modelsToTry = [GEMINI_MODEL, 'gemini-2.5-flash-lite'].filter((v, i, a) => v && a.indexOf(v) === i);

  for (const model of modelsToTry) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.35,
        maxOutputTokens: maxTokens,
        responseMimeType: 'application/json'
      }
    };
    if (model === 'gemini-2.5-flash' || model === 'gemini-2.5-flash-lite') {
      body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 75000);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        clearTimeout(timer);

        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const j = await res.json();
            if (j?.error?.message) detail += ` - ${j.error.message}`;
          } catch (e) {}
          console.warn(`[Gemini ${model} attempt ${attempt + 1}] ${detail}`);
          if ((res.status === 429 || res.status === 500 || res.status === 503) && attempt < 2) {
            await new Promise(r => setTimeout(r, 12000));
            continue;
          }
          break; // try next fallback model
        }

        const data = await res.json();
        const candidate = data?.candidates?.[0];
        const finishReason = candidate?.finishReason || 'UNKNOWN';
        const raw = (candidate?.content?.parts || [])
          .filter(p => !p.thought && typeof p.text === 'string')
          .map(p => p.text)
          .join('')
          .trim();
        let cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const firstBracket = cleaned.indexOf('[');
        const lastBracket = cleaned.lastIndexOf(']');
        if (firstBracket >= 0 && lastBracket > firstBracket) {
          cleaned = cleaned.slice(firstBracket, lastBracket + 1);
        }
        try {
          const parsed = JSON.parse(cleaned);
          console.log(`[Gemini ${model}] Batch enrichment succeeded (finishReason=${finishReason}, len=${raw.length}).`);
          return parsed;
        } catch (parseErr) {
          const head = raw.slice(0, 120).replace(/\s+/g, ' ');
          const tail = raw.slice(-120).replace(/\s+/g, ' ');
          console.warn(`[Gemini ${model} attempt ${attempt + 1}] JSON parse failed (finishReason=${finishReason}, len=${raw.length}): ${parseErr.message} | head="${head}" | tail="${tail}"`);
          if (attempt < 2) {
            await new Promise(r => setTimeout(r, 2500));
            continue;
          }
          break;
        }
      } catch (err) {
        clearTimeout(timer);
        console.warn(`[Gemini ${model} attempt ${attempt + 1}] ${err.message}`);
        if (attempt < 2) {
          await new Promise(r => setTimeout(r, 2500));
        }
      }
    }
  }
  return null;
}

function splitSentencesToParas(text, targetCount = 3) {
  const clean = String(text || '').trim();
  if (!clean) return ['원문 링크에서 자세한 내용을 확인해 주세요.'];
  const sentences = clean.split(/(?<=[.!?다요]\s+)/).map(s => s.trim()).filter(Boolean);
  if (sentences.length <= 1) return [clean];
  const chunkSize = Math.max(1, Math.ceil(sentences.length / targetCount));
  const paras = [];
  for (let i = 0; i < sentences.length; i += chunkSize) {
    paras.push(sentences.slice(i, i + chunkSize).join(' '));
  }
  return paras.slice(0, 4);
}

function buildMkPrompt(inputItems) {
  return `
당신은 실무 화면·지표·스펙을 직접 챙기면서도 수익 모델·아키텍처·거버넌스 의사결정까지 주도하는 15년 차 핸즈온(Hands-on) 수석 프로덕트 매니저(Principal PM) 에디터입니다.
아래 한국어 경제/IT 뉴스 기사 ${inputItems.length}건을 각각 PM 관점으로 분석해 **JSON 배열**로만 출력하세요.

[매우 중요한 pmPoint 작성 규칙]
- 형식·분량: 공백 포함 350~450자 내외의 단일 한국어 문단으로 작성하세요 (줄바꿈, 불릿 기호, 마크다운 강조(** 등) 절대 금지).
- 도입부: 기사 속 구체적인 문제·병목과 직접 확인된 사실·수치·사례로 시작하세요 ("~가 중요합니다", "~를 검토해 보세요" 같은 일반론 및 기사에 없는 수치 창작 절대 금지).
- 핵심 패턴: 문장 중간에 반드시 정확히 아래 형식을 사용하세요:
  "PM 관점의 점검 포인트는 ① ..., ② ..., ③ ...입니다."
  (①, ②, ③에는 현장 실무(화면 UX·온보딩·워크플로우 마찰·엣지 케이스/실패 복구)와 시니어 의사결정(아키텍처·데이터 흐름, 핵심 KPI/가드레일 지표, 과금/원가·지연 트레이드오프, SLA·권한/거버넌스)을 균형 있게 섞어 구체적으로 제시)
- 마무리: 마지막 1문장은 현재 즉시 상용 적용 가능한 영역과 아직 초기 단계/한계가 남은 영역을 구분해 정리하세요.
- 톤: 별도 편집 없이 브리핑에 바로 쓸 수 있는 건조하고 밀도 높은 한국어 실무 문체.
- 좋은 예시: "구독형 AI 도구의 재계약 기준이 좌석 수에서 업무 완결률로 이동하면서, 사용률 30% 미만 부서의 라이선스 회수와 ROI 입증 병목이 동시에 나타나고 있습니다. PM 관점의 점검 포인트는 ① 전사 일괄 온보딩 대신 핵심 직군 2~3개의 반복 작업에 현재 화면 컨텍스트를 자동 주입하는 워크플로우 UX, ② 좌석당 고정비에 추론 크레딧을 결합한 하이브리드 과금과 부서별 활성률·절감 시간 KPI 및 오류율 가드레일, ③ 실행 전 Diff 미리보기 승인과 권한·감사 로그로 오작동 엣지 케이스를 차단하는 거버넌스 설계입니다. 현재는 정형화된 고빈도 직군의 반복 워크플로우 자동화와 ROI 대시보드가 즉시 프로덕션 적용 범위이며, 전사 비정형 업무의 완전 자율 실행은 책임·권한 체계가 정립되기 전까지 초기 제한 검증 단계로 구분해야 합니다."

각 원소는 입력의 idx 순서대로 아래 키를 모두 포함해야 합니다:
- "idx": 입력 번호 (number)
- "summary": 기사 핵심 요약 1~2문장 (한국어)
- "paragraphs": 기사 핵심 내용을 읽기 좋게 정리한 3개 문단 배열 (각 2~3문장, 사실 기반)
- "pmPoint": 위 규칙을 엄격히 지킨 공백 포함 350~450자 내외 단일 문단 PM 실무 시사점 (한국어)
- "pmCategory": 다음 8개 중 정확히 1개 선택: ${JSON.stringify(PM_CATEGORIES)}

[입력 기사 목록]
${JSON.stringify(inputItems, null, 2)}
`;
}

async function enrichMkBatch(pickedMk, todayStr, idOffset = 0, allowSingleRetry = true) {
  if (!pickedMk.length) return [];

  const inputItems = pickedMk.map(({ item, section }, idx) => ({
    idx,
    section,
    title: item.title,
    snippet: (item.description || '').slice(0, 900)
  }));

  const aiList = await callGeminiJson(buildMkPrompt(inputItems), 8192);
  const aiByIdx = new Map();
  if (Array.isArray(aiList)) {
    for (const row of aiList) {
      if (row && typeof row.idx === 'number') aiByIdx.set(row.idx, row);
    }
  }

  const results = [];
  for (let idx = 0; idx < pickedMk.length; idx++) {
    const entry = pickedMk[idx];
    const { item, section, existingId } = entry;
    let ai = aiByIdx.get(idx) || (Array.isArray(aiList) ? aiList[idx] : null);

    // 배치 결과 누락/불완전 시 1건씩 개별 재시도
    if (allowSingleRetry && GEMINI_API_KEY && pickedMk.length > 1 && (!ai || isGenericPmPoint(ai.pmPoint))) {
      console.warn(`[MK single retry] Retrying item ${idx + 1}/${pickedMk.length}: ${item.title}`);
      await new Promise(r => setTimeout(r, 2000));
      const singleRes = await callGeminiJson(buildMkPrompt([{ ...inputItems[idx], idx: 0 }]), 4096);
      if (Array.isArray(singleRes) && singleRes[0]) ai = singleRes[0];
    }

    const snippet = (item.description || '').slice(0, 1000);
    const baseId = existingId || `mk-${todayStr.replace(/-/g, '')}-${String(idOffset + idx + 1).padStart(2, '0')}`;
    results.push({
      id: baseId,
      tab: 'mk',
      section,
      source: '매일경제',
      date: todayStr,
      url: item.link,
      title: item.title,
      summary: ai?.summary || snippet.slice(0, 180) || item.title,
      paragraphs: Array.isArray(ai?.paragraphs) && ai.paragraphs.length ? ai.paragraphs : splitSentencesToParas(snippet, 3),
      pmPoint: (ai?.pmPoint && !isGenericPmPoint(ai.pmPoint))
        ? ai.pmPoint
        : `[${section}] "${item.title}" 이슈와 관련해 타겟 고객의 의사결정 병목·비용 민감도 변화를 제품 온보딩 및 핵심 지표(전환율·리텐션) 가설로 연결해 우선순위를 점검하세요.`,
      pmCategory: PM_CATEGORIES.includes(ai?.pmCategory) ? ai.pmCategory : undefined,
      updatedAt: Date.now()
    });
  }
  return results;
}

function buildTechPrompt(inputItems) {
  return `
You are a hands-on Principal Product Manager (15 years of experience) & bilingual tech editor who drives both concrete product/UX specs and architecture, unit economics, and governance decisions.
Analyze the following ${inputItems.length} English tech news articles and output a **JSON array** matching each item's "idx".

[CRITICAL rules for "pmPoint" in Korean]
- Format & length: Write a single Korean paragraph of about 350–450 characters including spaces (NO line breaks, NO bullet symbols, NO markdown bold/emphasis).
- Opening: Start with the concrete problem/bottleneck and directly verified facts, numbers, or cases from the article (STRICTLY FORBIDDEN: generic filler like "~가 중요합니다", "~를 검토해 보세요", or fabricating numbers not in the article).
- Core pattern: The middle of the paragraph MUST use this exact Korean template:
  "PM 관점의 점검 포인트는 ① ..., ② ..., ③ ...입니다."
  (Balance hands-on product/UX execution — onboarding, UI friction, edge cases/failure recovery — with senior trade-offs — architecture/data flow, KPI/guardrail metrics, pricing/cost/latency, SLA/permissions/governance.)
- Closing: The final 1 sentence must distinguish what is ready for immediate production adoption today vs. what remains early-stage/limited.
- Tone: Dry, dense, executive-ready Korean practical prose usable directly in a briefing without editing.
- Good example: "AI 코딩 에이전트 도입이 늘어도 실제 PR 병합까지 이어지지 않는 병목은 모델 성능보다 저장소 컨텍스트 단절과 리뷰 부담 증가에서 비롯됩니다. PM 관점의 점검 포인트는 ① 이슈·코드베이스·테스트 결과를 자동 연결해 프롬프트 입력 마찰을 없애는 워크플로우 UX와 컨텍스트 파이프라인, ② 생성 코드 수락률뿐 아니라 리뷰 소요 시간·회귀 버그율·토큰 원가를 함께 보는 품질 가드레일과 SLA, ③ 대량 수정 시 자동 롤백·Diff 미리보기·권한 경계를 강제하는 실패 복구 거버넌스입니다. 현재는 단일 파일 리팩터링·테스트 보강·보일러플레이트 생성이 즉시 상용 적용 가능한 영역이며, 다중 서비스 아키텍처 변경이나 레거시 대규모 마이그레이션은 인간 리뷰를 전제한 초기 보조 단계로 범위를 제한해야 합니다."

Each element in the JSON array must include:
- "idx": input number
- "titleKo": Natural Korean translation of the title
- "cefr": "B1", "B2", or "C1"
- "summaryEn": 1-2 sentence concise English summary
- "summaryKo": Natural Korean translation of summaryEn
- "paragraphsEn": Array of 3 clean English paragraphs (2-3 sentences each)
- "paragraphsKo": Array of 3 natural Korean paragraphs matching paragraphsEn one-by-one (MUST be strictly in Korean; NEVER leave untranslated English)
- "pmPoint": Single Korean paragraph (~350-450 chars) strictly following the CRITICAL rules above
- "pmCategory": Pick exactly one from ${JSON.stringify(PM_CATEGORIES)}

[Input Articles]
${JSON.stringify(inputItems, null, 2)}
`;
}

function isTechAiIncomplete(ai) {
  if (!ai) return true;
  if (isGenericPmPoint(ai.pmPoint)) return true;
  const titleKo = String(ai.titleKo || '').trim();
  const summaryKo = String(ai.summaryKo || '').trim();
  const summaryEn = String(ai.summaryEn || '').trim();
  const koParas = Array.isArray(ai.paragraphsKo) ? ai.paragraphsKo : [];
  if (!titleKo || !/[가-힣]/.test(titleKo)) return true;
  if (!summaryKo || !/[가-힣]/.test(summaryKo) || (summaryEn && summaryKo === summaryEn)) return true;
  if (!koParas.length || !koParas.every(p => /[가-힣]/.test(String(p || '')))) return true;
  return false;
}

async function enrichTechBatch(pickedTech, todayStr, idOffset = 0, allowSingleRetry = true) {
  if (!pickedTech.length) return [];

  const inputItems = pickedTech.map(({ item, source, section }, idx) => ({
    idx,
    source,
    section,
    title: item.title,
    snippet: (item.description || '').slice(0, 1100)
  }));

  const aiList = await callGeminiJson(buildTechPrompt(inputItems), 8192);
  const aiByIdx = new Map();
  if (Array.isArray(aiList)) {
    for (const row of aiList) {
      if (row && typeof row.idx === 'number') aiByIdx.set(row.idx, row);
    }
  }

  const results = [];
  for (let idx = 0; idx < pickedTech.length; idx++) {
    const entry = pickedTech[idx];
    const { item, source, section, existingId } = entry;
    let ai = aiByIdx.get(idx) || (Array.isArray(aiList) ? aiList[idx] : null);

    // 배치 결과 누락/불완전 시 1건씩 개별 재시도
    if (allowSingleRetry && GEMINI_API_KEY && pickedTech.length > 1 && isTechAiIncomplete(ai)) {
      console.warn(`[Tech single retry] Retrying item ${idx + 1}/${pickedTech.length}: ${item.title}`);
      await new Promise(r => setTimeout(r, 2000));
      const singleRes = await callGeminiJson(buildTechPrompt([{ ...inputItems[idx], idx: 0 }]), 4096);
      if (Array.isArray(singleRes) && singleRes[0]) ai = singleRes[0];
    }

    const snippet = (item.description || '').slice(0, 1200);
    const fallbackEn = splitSentencesToParas(snippet || item.title, 3);
    const baseId = existingId || `tech-${todayStr.replace(/-/g, '')}-${String(idOffset + idx + 1).padStart(2, '0')}`;
    results.push({
      id: baseId,
      tab: 'tech',
      section,
      source,
      date: todayStr,
      url: item.link,
      title: item.title,
      titleKo: ai?.titleKo || '',
      cefr: ['B1', 'B2', 'C1'].includes(ai?.cefr) ? ai.cefr : 'B2',
      summaryEn: ai?.summaryEn || snippet.slice(0, 200) || item.title,
      summaryKo: ai?.summaryKo || ai?.summaryEn || snippet.slice(0, 200) || item.title,
      paragraphsEn: Array.isArray(ai?.paragraphsEn) && ai.paragraphsEn.length ? ai.paragraphsEn : fallbackEn,
      paragraphsKo: Array.isArray(ai?.paragraphsKo) && ai.paragraphsKo.length ? ai.paragraphsKo : fallbackEn,
      pmPoint: (ai?.pmPoint && !isGenericPmPoint(ai.pmPoint))
        ? ai.pmPoint
        : `[${source}] "${item.title}" 사례를 참고해 유사 기능의 사용자 마찰 구간을 줄이고, 핵심 전환 지표와 가드레일(지연·오류율)을 함께 측정하는 작은 MVP 실험으로 검증하세요.`,
      pmCategory: PM_CATEGORIES.includes(ai?.pmCategory) ? ai.pmCategory : undefined,
      updatedAt: Date.now()
    });
  }
  return results;
}

async function main() {
  const todayStr = getKstDateStr();
  console.log(`[Daily News] Running for KST date: ${todayStr} (Gemini: ${GEMINI_API_KEY ? GEMINI_MODEL : 'OFF - RSS fallback'})`);

  let existing = [];
  if (fs.existsSync(DATA_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
      if (Array.isArray(parsed.articles)) existing = parsed.articles;
    } catch (e) {
      console.warn('Failed to parse existing data/articles.json, starting fresh.');
    }
  }

  // 0. 오늘자 기사가 이미 정상 완료되었는지 확인 (당일 불완전 기사가 1건이라도 있으면 스킵하지 않고 재보강)
  const todayCompleteMk = existing.filter(a => a.date === todayStr && a.tab === 'mk' && !isIncompleteArticle(a));
  const todayCompleteTech = existing.filter(a => a.date === todayStr && a.tab === 'tech' && !isIncompleteArticle(a));
  const todayIncompleteMk = existing.filter(a => a.date === todayStr && a.tab === 'mk' && isIncompleteArticle(a));
  const todayIncompleteTech = existing.filter(a => a.date === todayStr && a.tab === 'tech' && isIncompleteArticle(a));
  const totalIncompleteToday = todayIncompleteMk.length + todayIncompleteTech.length;
  const minMkNeeded = Math.min(MAX_MK, 4);
  const minTechNeeded = Math.min(MAX_TECH, 3);
  if (!FORCE_UPDATE && totalIncompleteToday === 0 && todayCompleteMk.length >= minMkNeeded && todayCompleteTech.length >= minTechNeeded) {
    console.log(`[Daily News] ${todayStr} already complete (MK: ${todayCompleteMk.length}, Tech: ${todayCompleteTech.length}, incomplete: 0). Skipping hourly retry.`);
    return;
  }

  // 기존 오늘자 기사 중 불완전 기사는 제거하고 재보강 후보로 편입
  const keptExisting = existing.filter(a => !(a.date === todayStr && isIncompleteArticle(a)));
  if (totalIncompleteToday > 0) {
    console.log(`[Daily News] Recovering ${totalIncompleteToday} incomplete articles from ${todayStr} (MK: ${todayIncompleteMk.length}, Tech: ${todayIncompleteTech.length}).`);
  }

  const needMkCount = Math.max(todayIncompleteMk.length, MAX_MK - todayCompleteMk.length);
  const needTechCount = Math.max(todayIncompleteTech.length, MAX_TECH - todayCompleteTech.length);
  console.log(`[Daily News] Need to process -> MK: ${needMkCount} (complete ${todayCompleteMk.length}, incomplete ${todayIncompleteMk.length}), Tech: ${needTechCount} (complete ${todayCompleteTech.length}, incomplete ${todayIncompleteTech.length})`);

  const seenUrls = new Set(keptExisting.map(a => a.url).filter(Boolean));
  const seenTitles = new Set(keptExisting.map(a => a.title).filter(Boolean));

  // 기존 불완전 기사를 최우선 재보강 대상으로 등록 (원래 id 유지)
  const mkCandidates = todayIncompleteMk.map(a => {
    if (a.url) seenUrls.add(a.url);
    if (a.title) seenTitles.add(a.title);
    return {
      existingId: a.id,
      section: a.section || '종합',
      item: {
        title: a.title,
        link: a.url || '',
        description: [a.summary, ...(Array.isArray(a.paragraphs) ? a.paragraphs : [])].filter(Boolean).join(' ')
      }
    };
  });
  const techCandidates = todayIncompleteTech.map(a => {
    if (a.url) seenUrls.add(a.url);
    if (a.title) seenTitles.add(a.title);
    return {
      existingId: a.id,
      source: a.source || 'Tech News',
      section: a.section || 'Tech & Product',
      item: {
        title: a.title,
        link: a.url || '',
        description: [a.summaryEn, ...(Array.isArray(a.paragraphsEn) ? a.paragraphsEn : [])].filter(Boolean).join(' ')
      }
    };
  });

  // 1. Fetch Maeil Business Newspaper (추가 부족분 수집)
  if (mkCandidates.length < needMkCount) {
    for (const feed of MK_FEEDS) {
      try {
        const xml = await fetchXml(feed.url);
        const items = parseRssItems(xml).slice(0, 4);
        for (const item of items) {
          if (seenUrls.has(item.link) || seenTitles.has(item.title)) continue;
          seenUrls.add(item.link);
          seenTitles.add(item.title);
          mkCandidates.push({ item, section: feed.section });
        }
      } catch (err) {
        console.warn(`[MK RSS skip] ${feed.url}: ${err.message}`);
      }
    }
  }

  // 2. Fetch Global Tech News (추가 부족분 수집)
  if (techCandidates.length < needTechCount) {
    for (const feed of TECH_FEEDS) {
      try {
        const xml = await fetchXml(feed.url);
        const items = parseRssItems(xml).slice(0, 4);
        for (const item of items) {
          if (seenUrls.has(item.link) || seenTitles.has(item.title)) continue;
          seenUrls.add(item.link);
          seenTitles.add(item.title);
          techCandidates.push({ item, source: feed.source, section: feed.section });
        }
      } catch (err) {
        console.warn(`[Tech RSS skip] ${feed.url}: ${err.message}`);
      }
    }
  }

  const pickedMk = mkCandidates.slice(0, needMkCount);
  const pickedTech = techCandidates.slice(0, needTechCount);
  console.log(`Found candidates to enrich -> MK: ${pickedMk.length}, Tech: ${pickedTech.length}`);

  // MK는 4건씩, Tech는 출력 토큰이 길어 2건씩 소배치 분할 호출 (타임아웃·잘림 방지 + 무료 티어 RPM 준수)
  const mkIdOffset = todayCompleteMk.length;
  const techIdOffset = todayCompleteTech.length;
  const mkArticles = [];
  for (let i = 0; i < pickedMk.length; i += 4) {
    const chunk = pickedMk.slice(i, i + 4);
    const part = await enrichMkBatch(chunk, todayStr, mkIdOffset + i);
    mkArticles.push(...part);
    if (GEMINI_API_KEY && i + 4 < pickedMk.length) await new Promise(r => setTimeout(r, 2000));
  }
  if (GEMINI_API_KEY && pickedMk.length && pickedTech.length) {
    await new Promise(r => setTimeout(r, 2000));
  }
  const techArticles = [];
  for (let i = 0; i < pickedTech.length; i += 2) {
    const chunk = pickedTech.slice(i, i + 2);
    const part = await enrichTechBatch(chunk, todayStr, techIdOffset + i);
    techArticles.push(...part);
    if (GEMINI_API_KEY && i + 2 < pickedTech.length) await new Promise(r => setTimeout(r, 2000));
  }
  const newArticles = [...mkArticles, ...techArticles];

  // Merge and prune older than KEEP_DAYS
  const cutoffDate = getKstDateStr(new Date(Date.now() - KEEP_DAYS * 86400 * 1000));
  const mergedMap = new Map();
  for (const art of [...newArticles, ...keptExisting]) {
    if (!art || !art.id) continue;
    if (art.date && art.date < cutoffDate) continue;
    if (!mergedMap.has(art.id)) mergedMap.set(art.id, art);
  }

  const finalArticles = Array.from(mergedMap.values());
  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(
    DATA_PATH,
    JSON.stringify({ updatedAt: new Date().toISOString(), date: todayStr, articles: finalArticles }, null, 2),
    'utf8'
  );

  console.log(`Saved ${finalArticles.length} total articles (${newArticles.length} newly generated) to data/articles.json`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
