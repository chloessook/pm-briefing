#!/usr/bin/env node
/**
 * Daily News Auto-Fetcher for GitHub Actions (Zero dependencies, Node 20+)
 * - Fetches Korean business news (Maeil Business Newspaper RSS)
 * - Fetches Global Tech/PM news (TechCrunch, Smashing Magazine, The Verge RSS)
 * - Uses Gemini API (GEMINI_API_KEY) to generate structured summaries, translations & PM insights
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
  // Support both RSS <item> and Atom <entry>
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

async function callGeminiJson(prompt) {
  if (!GEMINI_API_KEY) return null;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json'
    }
  };
  if (GEMINI_MODEL === 'gemini-2.5-flash') {
    body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) {
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          await new Promise(r => setTimeout(r, 3000));
          continue;
        }
        throw new Error(`Gemini HTTP ${res.status}`);
      }
      const data = await res.json();
      const raw = (data?.candidates?.[0]?.content?.parts || [])
        .filter(p => !p.thought && typeof p.text === 'string')
        .map(p => p.text)
        .join('')
        .trim();
      const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      return JSON.parse(cleaned);
    } catch (err) {
      clearTimeout(timer);
      if (attempt === 1) {
        console.warn('[Gemini fallback]', err.message);
        return null;
      }
      await new Promise(r => setTimeout(r, 2000));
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

async function enrichMkArticle(raw, section, todayStr, idx) {
  const baseId = `mk-${todayStr.replace(/-/g, '')}-${String(idx + 1).padStart(2, '0')}`;
  const snippet = (raw.description || '').slice(0, 1200);

  const ai = await callGeminiJson(`
다음 한국어 경제/비즈니스 뉴스 기사를 프로덕트 매니저(PM) 관점으로 정리해 JSON으로만 출력하세요.
반드시 아래 키를 포함하세요:
- "summary": 1~2문장 핵심 요약 (한국어)
- "paragraphs": 기사 핵심 내용을 읽기 좋게 3개 문단 배열로 정리 (각 문단 2~3문장, 사실 기반, 한국어)
- "pmPoint": PM 실무 시사점 1~2문장 (제품 전략, UX, 지표, 과금, 규제 등 구체적 적용 포인트)
- "pmCategory": 다음 중 정확히 1개 선택: ${JSON.stringify(PM_CATEGORIES)}

제목: ${raw.title}
섹션: ${section}
내용: ${snippet}
`);

  return {
    id: baseId,
    tab: 'mk',
    section,
    source: '매일경제',
    date: todayStr,
    url: raw.link,
    title: raw.title,
    summary: ai?.summary || snippet.slice(0, 180) || raw.title,
    paragraphs: Array.isArray(ai?.paragraphs) && ai.paragraphs.length ? ai.paragraphs : splitSentencesToParas(snippet, 3),
    pmPoint: ai?.pmPoint || '이 이슈가 우리 제품의 사용자 행동, 수익 모델 또는 리스크 관리에 어떤 영향을 미치는지 검토해 보세요.',
    pmCategory: PM_CATEGORIES.includes(ai?.pmCategory) ? ai.pmCategory : undefined
  };
}

async function enrichTechArticle(raw, source, section, todayStr, idx) {
  const baseId = `tech-${todayStr.replace(/-/g, '')}-${String(idx + 1).padStart(2, '0')}`;
  const snippet = (raw.description || '').slice(0, 1500);

  const ai = await callGeminiJson(`
You are an editorial PM assistant. Convert the following English tech news item into a bilingual PM briefing JSON object with these exact keys:
- "titleKo": Natural Korean translation of the title
- "cefr": English difficulty level ("B1", "B2", or "C1")
- "summaryEn": 1-2 sentence concise English summary
- "summaryKo": Natural Korean translation of summaryEn
- "paragraphsEn": Array of 3 clean, well-written English paragraphs summarizing the article faithfully (2-3 sentences each)
- "paragraphsKo": Array of 3 Korean paragraphs matching paragraphsEn one-by-one
- "pmPoint": 1-2 sentence actionable Product Manager takeaway in Korean
- "pmCategory": Pick exactly one from ${JSON.stringify(PM_CATEGORIES)}

Title: ${raw.title}
Source: ${source}
Snippet: ${snippet}
`);

  const fallbackEn = splitSentencesToParas(snippet || raw.title, 3);
  return {
    id: baseId,
    tab: 'tech',
    section,
    source,
    date: todayStr,
    url: raw.link,
    title: raw.title,
    titleKo: ai?.titleKo || '',
    cefr: ['B1', 'B2', 'C1'].includes(ai?.cefr) ? ai.cefr : 'B2',
    summaryEn: ai?.summaryEn || snippet.slice(0, 200) || raw.title,
    summaryKo: ai?.summaryKo || ai?.summaryEn || snippet.slice(0, 200) || raw.title,
    paragraphsEn: Array.isArray(ai?.paragraphsEn) && ai.paragraphsEn.length ? ai.paragraphsEn : fallbackEn,
    paragraphsKo: Array.isArray(ai?.paragraphsKo) && ai.paragraphsKo.length ? ai.paragraphsKo : fallbackEn,
    pmPoint: ai?.pmPoint || '글로벌 테크 트렌드를 우리 제품 로드맵과 UX에 어떻게 적용할 수 있을지 검토해 보세요.',
    pmCategory: PM_CATEGORIES.includes(ai?.pmCategory) ? ai.pmCategory : undefined
  };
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

  const seenUrls = new Set(existing.map(a => a.url).filter(Boolean));
  const seenTitles = new Set(existing.map(a => a.title).filter(Boolean));

  // 1. Fetch Maeil Business Newspaper
  const mkCandidates = [];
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

  // 2. Fetch Global Tech News
  const techCandidates = [];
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

  const pickedMk = mkCandidates.slice(0, MAX_MK);
  const pickedTech = techCandidates.slice(0, MAX_TECH);
  console.log(`Found new candidates -> MK: ${pickedMk.length}, Tech: ${pickedTech.length}`);

  const newArticles = [];
  for (let i = 0; i < pickedMk.length; i++) {
    const { item, section } = pickedMk[i];
    const enriched = await enrichMkArticle(item, section, todayStr, i);
    newArticles.push(enriched);
    if (GEMINI_API_KEY) await new Promise(r => setTimeout(r, 800));
  }
  for (let i = 0; i < pickedTech.length; i++) {
    const { item, source, section } = pickedTech[i];
    const enriched = await enrichTechArticle(item, source, section, todayStr, i);
    newArticles.push(enriched);
    if (GEMINI_API_KEY) await new Promise(r => setTimeout(r, 800));
  }

  // Merge and prune older than KEEP_DAYS
  const cutoffDate = getKstDateStr(new Date(Date.now() - KEEP_DAYS * 86400 * 1000));
  const mergedMap = new Map();
  for (const art of [...newArticles, ...existing]) {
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

  console.log(`Saved ${finalArticles.length} total articles (${newArticles.length} newly added) to data/articles.json`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
