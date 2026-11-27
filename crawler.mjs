import fs from 'node:fs/promises';
import { load } from 'cheerio';

// ── prices.json 형식 ─────────────────────────────────────────────────────────
// {
//   "updated_at": "수집을 실행한 시각 (언어별 성공·실패와 관계없이 실행할 때마다 바뀜)",
//   "languages": {
//     "ko": {
//       "name": "한국어",
//       "updated_at": "이 언어의 event·regular 를 실제로 수집한 시각 (화면의 '가격 기준일'은 이 값을 쓴다)",
//       "stale": { "since": "실패가 시작된 실행 시각", "reason": "가장 최근 실패 이유" },
//       "event":   [{ "category", "group", "groupPriceFrom", "items": [{ "name", "price" }] }],
//       "regular": [ ...같은 모양... ]
//     },
//     "en": { ... }, "jp": { ... }, "cn": { ... }, "th": { ... }
//   }
// }
//
// 수집에 실패한 언어는 빈 목록으로 덮어쓰지 않고, 이전 prices.json 의 event·regular 를 그대로 둔다.
//   - 그 언어의 updated_at 은 예전 시각으로 남고, stale 이 붙는다. stale 은 그런 언어에만 있다.
//   - 다시 수집에 성공하면 stale 은 사라지고 updated_at 이 그 실행 시각으로 바뀐다.
//   - error 는 지킬 이전 데이터가 아예 없을 때만 예전처럼 남는다 (event·regular 는 빈 목록).
//
// "실패"로 보는 경우
//   1) 수집 중 오류: 접속 실패, HTTP 오류, 응답에 목록 틀이 없음(빈 응답·점검 화면·사이트 구조 변경)
//   2) 오류는 없었지만 결과가 이전보다 눈에 띄게 나쁨 (findProblems 참고):
//      목록이 통째로 비었거나, 그룹 수·시술 수가 이전의 절반 아래이거나,
//      사이트에는 그대로 있는 카테고리·그룹이 내용만 빈 채로 돌아온 경우
//
// 사이트에서 실제로 항목을 크게 줄여서 2)에 걸린 것이라면, GitHub Actions 의 "Run workflow" 에서
// "accept_shrink" 를 켜고 한 번 실행한다 (환경 변수 ACCEPT_SHRINK=1). 그 실행의 결과가 새 기준이 된다.
// 이 경우에도 1)과 "regular 가 통째로 빈 결과"는 받아들이지 않는다.
// ─────────────────────────────────────────────────────────────────────────────

const LANGUAGES = [
  { code: 'ko', name: '한국어',   base: 'https://dioreclinic.com' },
  { code: 'en', name: 'English',  base: 'https://en.dioreclinic.com' },
  { code: 'jp', name: '日本語',    base: 'https://jp.dioreclinic.com' },
  { code: 'cn', name: '中文',      base: 'https://cn.dioreclinic.com' },
  { code: 'th', name: 'ไทย',      base: 'https://thai.dioreclinic.com' },
];

const PAGES = {
  event:   { idx: 'c685117779db8e', mvwiz: 'c685117779db8e/column_6859018812128' },
  regular: { idx: 'c6833bcd49498d', mvwiz: 'c6833bcd49498d/column_6853cf3052e70' },
};

const LIST_TYPES = ['event', 'regular'];
const PRICES_FILE = 'prices.json';

// 이전 대비 이 비율 아래로 줄면 수집이 덜 된 것으로 본다.
// (2026년 4~11월 기록 225개에서 정상적인 하루 변화는 그룹 수 -20%, 시술 수 -24.5%가 가장 컸다.)
const MIN_RATIO = 0.5;

const ACCEPT_SHRINK = /^(1|true)$/i.test(process.env.ACCEPT_SHRINK ?? '');

async function fetchHTML(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 DioreCSBot/1.0 (+github-actions)',
      'Accept': 'text/html,*/*',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

// 정상 응답에는 내용이 없어도 목록을 감싸는 틀이 항상 들어 있다
// (없는 카테고리를 조회해도 <div class="prodlstgu2"></div> 가 온다).
// 틀이 없으면 빈 응답·점검 화면·구조 변경이므로, 빈 목록으로 착각하지 않도록 오류로 처리한다.
function loadPage(html, frameSelector, url) {
  const $ = load(html);
  if ($(frameSelector).length === 0) {
    throw new Error(`응답에 목록 틀(${frameSelector})이 없음 — 빈 응답이거나 사이트 구조가 바뀜: ${url}`);
  }
  return $;
}

function parseItems(html, url) {
  const $ = loadPage(html, '.prodlstgu2', url);
  const items = [];
  $('.prodlstgu2 > div').each((_, el) => {
    const $el = $(el);
    const title = $el.find('.rc2_title').first().text().trim();
    const price = $el.find('.rc2_price').first().text().trim().replace(/\s+/g, ' ');
    const onclick = $el.find('.rc2_more span').attr('onclick') || '';
    const idMatch = onclick.match(/_id=([a-z0-9]+)/i);
    items.push({ title, price, groupId: idMatch ? idMatch[1] : null });
  });
  return items;
}

function buildUrl(base, page, { exec, category, id }) {
  const params = new URLSearchParams({
    _simpleApps: 'etc/cart_resv2',
    _dbpath: '',
    mvwizhistory_id: '',
    mvwiz: page.mvwiz,
    _get: `{"idx":"${page.idx}"}`,
    exec,
    _ajaxpage: 'true',
  });
  if (category) params.set('category', category);
  if (id) params.set('_id', id);
  return `${base}/index.php?${params.toString()}`;
}

async function getCategories(lang, pageType) {
  const page = PAGES[pageType];
  // 메인 URL은 JS 렌더링이라 카테고리가 없음. AJAX 베이스 엔드포인트(exec 없음)에
  // #main_ct_lstd > div 형태로 카테고리가 서버-렌더되어 들어있음.
  const params = new URLSearchParams({
    _simpleApps: 'etc/cart_resv2',
    _dbpath: '',
    mvwizhistory_id: '',
    mvwiz: page.mvwiz,
    _get: `{"idx":"${page.idx}"}`,
    _ajaxpage: 'true',
  });
  const url = `${lang.base}/index.php?${params.toString()}`;
  const $ = loadPage(await fetchHTML(url), '#main_ct_lstd', url);
  // 각 카테고리는 표시 라벨과 별도의 API 키를 가질 수 있음 (예: 일본어 "時短パス" → API key "FAST TRACK").
  // onclick 내 jframe 호출의 category 파라미터에서 실제 API 키를 추출.
  return $('#main_ct_lstd > div').map((_, el) => {
    const onclick = $(el).attr('onclick') || '';
    const display = $(el).text().trim().replace(/\s+/g, ' ');
    const m = onclick.match(/jframe\([^,]*?[?&]category=([^&']+)[^']*','cartresv2lst_dsp/);
    const apiKey = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : display;
    return { apiKey, display };
  }).get().filter(c => c.apiKey && c.display);
}

async function crawlLanguage(lang) {
  // emptyCategories: 사이트의 카테고리 줄에는 있는데 목록이 빈 채로 온 카테고리 (findProblems 가 이전 데이터와 비교)
  const result = { name: lang.name, event: [], regular: [], emptyCategories: { event: [], regular: [] } };
  for (const pageType of LIST_TYPES) {
    const page = PAGES[pageType];
    const categories = await getCategories(lang, pageType);
    console.log(`  [${lang.code}/${pageType}] ${categories.length}개 카테고리`);
    for (const cat of categories) {
      const listUrl = buildUrl(lang.base, page, { exec: 'prod_lst', category: cat.apiKey });
      const groups = parseItems(await fetchHTML(listUrl), listUrl);
      if (groups.length === 0) result.emptyCategories[pageType].push(cat.display);
      for (const g of groups) {
        if (!g.groupId) continue;
        const viewUrl = buildUrl(lang.base, page, { exec: 'prod_view', id: g.groupId });
        const items = parseItems(await fetchHTML(viewUrl), viewUrl).filter(i => i.price && !/부터$|\+$/.test(i.price));
        result[pageType].push({
          category: cat.display,
          group: g.title,
          groupPriceFrom: g.price,
          items: items.map(i => ({ name: i.title, price: i.price })),
        });
        await new Promise(r => setTimeout(r, 120));
      }
    }
  }
  return result;
}

// ── 이전 데이터와 비교해서 지킬지 정하는 부분 ─────────────────────────────────

const asList = (value) => (Array.isArray(value) ? value : []);
const countItems = (groups) => asList(groups).reduce((sum, g) => sum + asList(g?.items).length, 0);
const hasData = (language) => asList(language?.event).length + asList(language?.regular).length > 0;
const groupKey = (g) => `${g?.category ?? ''}\n${g?.group ?? ''}`;
const sample = (names) => names.slice(0, 3).join(', ') + (names.length > 3 ? ` 외 ${names.length - 3}개` : '');

async function readPrevious(file = PRICES_FILE) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') console.log(`이전 ${file} 없음 — 이전 데이터 없이 진행`);
    else console.warn(`⚠ 이전 ${file} 을 읽지 못함 — 이전 데이터 없이 진행: ${e.message}`);
    return null;
  }
  try {
    // 파일 맨 앞에 BOM(0xFEFF)이 붙어 있으면 JSON.parse 가 실패하므로 떼고 읽는다.
    const data = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
    if (data && typeof data.languages === 'object' && data.languages !== null) return data;
    console.warn(`⚠ 이전 ${file} 형식이 예상과 다름 — 이전 데이터 없이 진행`);
  } catch (e) {
    console.warn(`⚠ 이전 ${file} 을 해석하지 못함 — 이전 데이터 없이 진행: ${e.message}`);
  }
  return null;
}

// 오류 없이 끝난 수집 결과가 이상한지 검사한다.
//   blocking   : 어떤 경우에도 받아들이지 않는 문제
//   overridable: 이전 데이터와 비교해 나빠진 점. ACCEPT_SHRINK=1 이면 받아들인다.
// 비교 기준이 모두 "이전 데이터"라서, 한 번 받아들인 결과는 다음 실행부터 새 기준이 된다.
function findProblems(fresh, prev) {
  const blocking = [];
  const overridable = [];
  for (const type of LIST_TYPES) {
    const now = asList(fresh[type]);
    const before = asList(prev?.[type]);

    if (now.length === 0) {
      if (type === 'regular') blocking.push('regular 목록이 비어 있음');
      else if (before.length > 0) overridable.push(`${type} 목록이 비어 있음 (이전 ${before.length}그룹)`);
      continue;
    }
    if (now.length < before.length * MIN_RATIO) {
      overridable.push(`${type} 그룹 수가 ${before.length} → ${now.length} 로 절반 아래`);
      continue;
    }
    const itemsNow = countItems(now);
    const itemsBefore = countItems(before);
    if (itemsNow < itemsBefore * MIN_RATIO) {
      overridable.push(`${type} 시술 수가 ${itemsBefore} → ${itemsNow} 로 절반 아래`);
      continue;
    }

    // 사이트가 잠깐 빈 내용을 돌려주면 목록 일부만 비어서 들어온다 (2026-06-29 일본어 이벤트가 그랬다).
    // 이전에는 내용이 있었고 사이트에도 그대로 있는데 내용만 빈 카테고리·그룹이 있으면 덜 수집된 것으로 본다.
    const itemsBeforeByGroup = new Map();
    for (const g of before) {
      const key = groupKey(g);
      itemsBeforeByGroup.set(key, Math.max(itemsBeforeByGroup.get(key) ?? 0, asList(g?.items).length));
    }
    const emptiedGroups = now
      .filter((g) => asList(g.items).length === 0 && itemsBeforeByGroup.get(groupKey(g)) > 0)
      .map((g) => g.group);
    if (emptiedGroups.length > 0) {
      overridable.push(`${type} 에서 이전에는 시술이 있던 그룹 ${emptiedGroups.length}개가 비어 있음 (${sample(emptiedGroups)})`);
    }
    const categoriesBefore = new Set(before.map((g) => g?.category));
    const emptiedCategories = asList(fresh.emptyCategories?.[type]).filter((c) => categoriesBefore.has(c));
    if (emptiedCategories.length > 0) {
      overridable.push(`${type} 에서 이전에는 그룹이 있던 카테고리 ${emptiedCategories.length}개가 비어 있음 (${sample(emptiedCategories)})`);
    }
  }
  return { blocking, overridable };
}

// 한 언어에 대해 prices.json 에 쓸 내용을 정한다.
//   fresh : 이번 수집 결과 (수집 중 오류가 났으면 null)
//   crawlError : 수집 중 오류 메시지 (없으면 null)
//   previous : 이전 prices.json 전체 (없으면 null)
// 돌려주는 값: { entry, status: 'ok' | 'kept' | 'failed', reason }
function resolveLanguage({ lang, fresh, crawlError, previous, runAt, acceptShrink = false }) {
  const prev = previous?.languages?.[lang.code];
  let reason = fresh ? null : (crawlError ?? '수집 결과 없음');
  let accepted = null; // ACCEPT_SHRINK 덕분에 받아들인 문제 (기록용)

  if (fresh) {
    const { blocking, overridable } = findProblems(fresh, prev);
    if (acceptShrink && blocking.length === 0 && overridable.length > 0) {
      accepted = overridable.join(' / ');
    } else {
      reason = [...blocking, ...overridable].join(' / ') || null;
    }
  }

  if (!reason) {
    return {
      entry: { name: lang.name, updated_at: runAt, event: fresh.event, regular: fresh.regular },
      status: 'ok',
      reason: null,
      accepted,
    };
  }

  if (hasData(prev)) {
    // 이전 목록을 그대로 둔다. 날짜도 그 목록을 수집한 때 그대로다.
    // (언어별 updated_at 이 없던 예전 파일에서는 파일 전체의 updated_at 이 곧 수집 시각이다.)
    const lastGood = typeof prev.updated_at === 'string' ? prev.updated_at : previous.updated_at;
    return {
      entry: {
        name: lang.name,
        updated_at: lastGood,
        stale: { since: prev.stale?.since ?? runAt, reason },
        event: asList(prev.event),
        regular: asList(prev.regular),
      },
      status: 'kept',
      reason,
      accepted,
    };
  }

  // 지킬 이전 데이터가 없으면 예전과 같이 동작한다:
  // 오류가 났으면 빈 목록 + error, 오류 없이 끝났으면 수집한 그대로.
  const entry = fresh
    ? { name: lang.name, updated_at: runAt, event: fresh.event, regular: fresh.regular }
    : { name: lang.name, event: [], regular: [], error: reason };
  return { entry, status: 'failed', reason, accepted };
}

// "fetch failed" 만으로는 원인을 알 수 없어서 안쪽 원인(ENOTFOUND, ETIMEDOUT 등)을 덧붙인다.
function describeError(e) {
  const message = e?.message ?? String(e);
  const cause = e?.cause?.code ?? e?.cause?.message;
  return cause && !message.includes(cause) ? `${message} (${cause})` : message;
}

async function main() {
  const runAt = new Date().toISOString();
  const previous = await readPrevious();
  const data = { updated_at: runAt, languages: {} };
  const outcomes = [];

  if (ACCEPT_SHRINK) console.log('ACCEPT_SHRINK 켜짐 — 이전보다 줄어든 결과도 이번 실행에서는 받아들임');

  for (const lang of LANGUAGES) {
    console.log(`\n=== ${lang.name} (${lang.code}) ===`);
    let fresh = null;
    let crawlError = null;
    try {
      fresh = await crawlLanguage(lang);
      const total = countItems(fresh.event) + countItems(fresh.regular);
      console.log(`  → event ${fresh.event.length}그룹, regular ${fresh.regular.length}그룹, 총 ${total}개 시술`);
    } catch (e) {
      crawlError = describeError(e);
      console.error(`  ✗ ${lang.code} 수집 중 오류: ${crawlError}`);
    }

    const outcome = resolveLanguage({ lang, fresh, crawlError, previous, runAt, acceptShrink: ACCEPT_SHRINK });
    data.languages[lang.code] = outcome.entry;
    outcomes.push({ code: lang.code, ...outcome });

    const { entry, status, reason, accepted } = outcome;
    if (accepted) console.warn(`  ⚠ ${lang.code}: ACCEPT_SHRINK 로 받아들임 — ${accepted}`);
    if (status === 'kept') {
      console.warn(`  ⚠ ${lang.code}: 이번 수집 결과를 쓰지 않고 이전 데이터를 유지함 — ${reason}`);
      console.warn(`     유지한 데이터: event ${entry.event.length}그룹, regular ${entry.regular.length}그룹, 수집 시각 ${entry.updated_at ?? '알 수 없음'}`);
    } else if (status === 'failed') {
      console.error(`  ✗ ${lang.code}: 실패했고 유지할 이전 데이터도 없음 — ${reason}`);
    }
  }

  const json = JSON.stringify(data, null, 2);
  await fs.writeFile(PRICES_FILE, json);
  console.log(`\n${PRICES_FILE} 저장 (${(json.length / 1024).toFixed(1)}KB)`);

  const html = await fs.readFile('index.html', 'utf8');
  // 바꿀 내용을 함수로 넘긴다. 문자열로 넘기면 가격·이름에 "$1" 같은 글자가 있을 때 치환 기호로 해석된다.
  const updated = html.replace(
    /(<script id="embedded-data" type="application\/json">)[\s\S]*?(<\/script>)/,
    (_, open, close) => `${open}\n${json}\n${close}`
  );
  if (updated === html) throw new Error('index.html의 embedded-data 블록을 찾지 못했습니다');
  await fs.writeFile('index.html', updated);
  console.log('index.html embedded data 업데이트 완료');

  // 실패한 언어가 있어도 여기까지는 정상 종료한다. 그래야 워크플로가 수집에 성공한 언어를 커밋할 수 있다.
  // 실패 사실은 GitHub Actions 출력으로 넘기고, 워크플로의 마지막 단계가 커밋 뒤에 실행을 실패(빨간색)로 표시한다.
  const problems = outcomes.filter((o) => o.status !== 'ok');
  if (problems.length > 0) {
    console.warn(`\n⚠ 수집에 실패한 언어 ${problems.length}개:`);
    for (const o of problems) {
      console.warn(`  - ${o.code}: ${o.status === 'kept' ? '이전 데이터 유지' : '유지할 이전 데이터 없음'} — ${o.reason}`);
    }
  } else {
    console.log('\n모든 언어 수집 성공');
  }
  if (process.env.GITHUB_OUTPUT) {
    const line = (key, value) => `${key}=${String(value).replace(/\s+/g, ' ')}\n`;
    try {
      await fs.appendFile(
        process.env.GITHUB_OUTPUT,
        line('failed', problems.map((o) => o.code).join(',')) +
          line('failed_detail', problems.map((o) => `${o.code}: ${o.reason}`).join(' | '))
      );
    } catch (e) {
      console.warn(`⚠ GitHub Actions 출력을 쓰지 못함: ${e.message}`);
    }
  }
}

export { crawlLanguage, findProblems, resolveLanguage, LANGUAGES };

// 시험용: CRAWLER_IMPORT_ONLY=1 이면 위 함수만 가져다 쓰고 수집은 시작하지 않는다.
if (process.env.CRAWLER_IMPORT_ONLY !== '1') {
  main().catch(e => { console.error(e); process.exit(1); });
}
