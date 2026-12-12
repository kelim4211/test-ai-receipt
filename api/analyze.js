export const maxDuration = 30;

const TARGET_MODEL = 'gemini-3.6-flash';
const SINGLE_ITEM_TIMEOUT_MS = 12000;

const KNOWN_BRAND_PATTERN =
  /(?:CJ|백설|비비고|해찬들|농심|오뚜기|삼양|동원|오리온|롯데|해태|빙그레|매일|서울우유|남양|풀무원|사조|대상|청정원|광동|코카콜라|펩시|하이트|진로|카스|켈리|테라|소소한하루|피코크|노브랜드|올리브영|나이키|NIKE|다비치|크런키|하이아이|스위스미스|맥심|카누|포카리스웨트|게토레이|칠성|삼다수|백산수|아이시스|비타500|레쓰비|조지아|썬키스트|델몬트|해태제과|크라운|농심켈로그|시리얼|아몬드브리즈|오트사이드|미닛메이드|트로피카나)/i;

function splitKeywordAndSpecs(raw) {
  const preCleaned = (raw || '')
    .replace(/^\((?:G|기획|행사|증정|냉동|냉장|특가)\)\s*/gi, '')
    .replace(/\([^)]*$/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .trim();

  if (!preCleaned) {
    return { coreKeyword: '', specClues: '' };
  }

  const clueMatches = [];
  const specRegex = /(?:\d+(?:\.\d+)?\s*(?:kg|g|ml|mL|L|l|mg|oz|cm|mm)\s*(?:[*xX×]\s*\d+)?|\d+(?:\.\d+)?\s*(?:개|입|봉|팩|병|캔|컵|매|롤|ea|EA|p|P|ct|CT)\b|[*xX×]\s*\d+|\b\d+\s*[*xX×]\b|\d+\s*(?:g|ml|mL|L|l)?\s*[*xX×]$|\d+\s*m$)/gi;

  const withoutSpecs = preCleaned.replace(specRegex, (match) => {
    const trimmedMatch = match.trim();
    if (trimmedMatch) clueMatches.push(trimmedMatch);
    return ' ';
  });

  const cleanText = (str) => str
    .replace(/[^가-힣a-zA-Z0-9\s._-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    coreKeyword: cleanText(withoutSpecs) || cleanText(preCleaned),
    specClues: clueMatches.join(' ')
  };
}

function buildOptimizedQuery(coreKeyword, brandCtx, productCode) {
  if (!coreKeyword) return '';
  const cleanBrand = (brandCtx || '').trim();
  const cleanCode = (productCode || '').trim();
  const hasBrand = KNOWN_BRAND_PATTERN.test(coreKeyword);

  const parts = [];
  if (!hasBrand && cleanBrand && cleanBrand !== '없음' && cleanBrand !== '정보없음' && !coreKeyword.includes(cleanBrand)) {
    parts.push(cleanBrand);
  }
  parts.push(coreKeyword);
  if (cleanCode && cleanCode !== '없음' && !coreKeyword.includes(cleanCode)) {
    parts.push(cleanCode);
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function extractGroundingReferences(data) {
  const candidate = data?.candidates?.[0];
  const chunks = candidate?.groundingMetadata?.groundingChunks || [];
  const refs = [];
  const seen = new Set();

  for (const ch of chunks) {
    const uri = ch?.web?.uri || ch?.uri || '';
    const title = (ch?.web?.title || ch?.title || '').trim();
    if (!uri || !/^https?:\/\//i.test(uri)) continue;
    if (seen.has(uri)) continue;
    seen.add(uri);
    refs.push({ uri, title });
  }

  const isShoppingOrPriceUrl = (u) =>
    /(?:shopping|smartstore|brand\.naver|coupang|gmarket|auction|11st|ssg|lotteon|kurly|ohou|daisomall|oliveyoung|danawa|enuri)/i.test(u) ||
    /(?:쇼핑|가격비교|스마트스토어|공식몰)/i.test(refs.find(r => r.uri === u)?.title || '');

  refs.sort((a, b) => Number(isShoppingOrPriceUrl(b.uri)) - Number(isShoppingOrPriceUrl(a.uri)));

  return {
    referenceUrl: refs[0]?.uri || '',
    referenceTitle: refs[0]?.title || '',
    references: refs.slice(0, 5)
  };
}

function isGroundedInSearchResult(ocr, coreKeyword, candidateName) {
  if (!candidateName || candidateName.length < 2 || candidateName.length > 90) {
    return false;
  }
  if (candidateName === ocr) return true;

  const baseText = (coreKeyword || ocr).trim();
  const normalizedCore = baseText.replace(/[^가-힣a-zA-Z0-9]/g, '').toLowerCase();
  const normalizedCandidate = candidateName.replace(/[^가-힣a-zA-Z0-9]/g, '').toLowerCase();

  if (!normalizedCore || !normalizedCandidate) return false;
  if (normalizedCandidate.includes(normalizedCore)) return true;
  if (normalizedCore.length <= 2) return normalizedCandidate.includes(normalizedCore);

  let searchFromIdx = 0;
  let orderedCharHits = 0;
  for (let i = 0; i < normalizedCore.length; i++) {
    const foundIdx = normalizedCandidate.indexOf(normalizedCore[i], searchFromIdx);
    if (foundIdx !== -1) {
      orderedCharHits += 1;
      searchFromIdx = foundIdx + 1;
    }
  }

  let bigramHits = 0;
  for (let i = 0; i < normalizedCore.length - 1; i++) {
    if (normalizedCandidate.includes(normalizedCore.slice(i, i + 2))) {
      bigramHits += 1;
    }
  }

  return (orderedCharHits / normalizedCore.length) >= 0.55 && bigramHits >= 1;
}

async function searchSingleProduct(apiUrl, item, brandCtx) {
  const ocr = (item?.productOcr || '').trim();
  const fallback = { productAi: ocr, productSpec: '', referenceUrl: '', referenceTitle: '', references: [] };
  if (!ocr) return fallback;

  const codeText = (item?.productCode || '').trim() || '없음';
  const { coreKeyword, specClues } = splitKeywordAndSpecs(ocr);
  const queryKw = buildOptimizedQuery(coreKeyword, brandCtx, codeText);
  const specText = specClues || '없음';
  const priceText = item?.totalPrice ? `${item.totalPrice}원` : '미상';

  const refinePrompt = `당신은 한국 유통·쇼핑몰 정식 제품명 및 제품 특성 매칭 전문가입니다.
반드시 Google 검색 도구를 실행하여 국내 쇼핑몰 및 가격비교·브랜드몰에 실제로 존재하는 상품 중 가장 일치도가 높은 상품을 찾으십시오.

[검색 및 발췌 원칙]
1. (핵심 키워드 및 품번 검색) 핵심 검색어("${queryKw}")를 사용해 실제 판매 상품 후보군을 검색하십시오. 품번("${codeText}")이 있는 경우 품번을 최우선 식별 단서로 활용하십시오.
2. (다건 검색 결과 선택 우선순위) 검색 결과가 여러 개 노출될 때는 반드시 **[① 품번 일치 → ② 용량·수량(규격 단서) 일치 → ③ 브랜드·옵션(색상·맛·형태) 일치]** 순으로 가장 근접한 단일 상품을 선택하십시오. 같은 계열 상품이라도 품번 끝자리나 용량·옵션이 다르면(예: 300ml vs 750ml) 규격 단서("${specText}") 및 참고가격("${priceText}")과 대조해 다른 옵션 상품을 배제하십시오.
3. (쇼핑·가격비교 최우선 및 온전한 명칭 발췌) 선택된 상품에 대해 쇼핑·가격비교 영역에서 통용되는 온전한 정식 제품명 전체를 발췌하십시오. 영수증 글자가 잘렸거나 줄여진 경우 검색 결과에 근거해 실제 상품명의 전체 명칭을 복원하십시오.
4. (규격·수량·판촉 문구 제외) 발췌한 제품명에서 수량, 중량, 용량, 입수, 규격(예: 45g, 100g, 500ml, x2, 4개입 등)과 [특가], 무료배송, 1+1, 행사 같은 판촉 문구만 제거하고 **순수한 제품명 전체**를 산출하십시오. 단, 제품 고유명칭의 일부인 단어(예: 바, 콘, 컵, 스틱, 볼 등)는 임의로 빼지 마십시오.
5. (제품 특성 요약) 검색으로 확인된 실제 상품의 핵심 용도·재질·형태(예: "초콜릿 코팅 비스킷 과자", "접착 테이프형 먼지 제거 롤클리너 리필" 등)를 1문장 이내(30자 내외)로 간결히 정리하십시오.
6. (안전 폴백) 검색 결과에서 일치하는 실제 상품명을 찾지 못한 경우에만 순수 제품명에 원본 핵심명칭(${coreKeyword || ocr}), 제품 특성에는 "미확인"을 출력하십시오.
7. 설명, 번호, 따옴표, 줄바꿈, URL 없이 반드시 아래 한 줄 형식으로만 출력하십시오.
순수제품명 | 제품특성요약`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SINGLE_ITEM_TIMEOUT_MS);

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: refinePrompt }] },
        tools: [{ google_search: {} }],
        generationConfig: {
          max_output_tokens: 1024,
          thinkingConfig: { thinkingBudget: 512 }
        },
        contents: [{
          parts: [{
            text: `핵심검색어="${queryKw}" | 핵심제품명="${coreKeyword}" | 규격단서="${specText}" | 품번="${codeText}" | 참고가격="${priceText}" | 원본OCR="${ocr}"`
          }]
        }]
      })
    });

    if (!response.ok) return fallback;
    const data = await response.json();
    const rawOut = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const firstLine = rawOut.split('\n')[0].trim();
    const [rawNamePart = '', rawSpecPart = ''] = firstLine.split('|');

    const cleanedName = rawNamePart
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/^(정식\s*제품명|순수\s*제품명|제품명|결과)\s*[:：]\s*/i, '')
      .trim();

    const cleanedSpec = rawSpecPart
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/^(제품\s*특성|특성)\s*[:：]\s*/i, '')
      .trim();

    const refs = extractGroundingReferences(data);
    const isMatched = isGroundedInSearchResult(ocr, coreKeyword, cleanedName);
    const finalName = isMatched ? cleanedName : (coreKeyword || ocr);
    const finalSpec = (isMatched && cleanedSpec && cleanedSpec !== '미확인' && cleanedSpec !== '없음')
      ? cleanedSpec
      : '';

    return {
      productAi: finalName,
      productSpec: finalSpec,
      referenceUrl: refs.referenceUrl,
      referenceTitle: refs.referenceTitle,
      references: refs.references
    };
  } catch (e) {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: '잘못된 접근입니다.' });
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'Vercel 환경 변수에 GEMINI_API_KEY가 설정되지 않았습니다.' });

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${TARGET_MODEL}:generateContent?key=${apiKey}`;
    const { mode = 'ocr', image, item, brand } = req.body || {};

    if (mode === 'refine') {
      if (!item || !item.productOcr) return res.status(400).json({ error: '검색할 품목 데이터가 없습니다.' });
      const refined = await searchSingleProduct(apiUrl, item, (brand || '').trim());
      return res.status(200).json(refined);
    }

    if (!image) return res.status(400).json({ error: '이미지 데이터가 없습니다.' });
    const imageBase64 = image.replace(/^data:image\/(png|jpeg|jpg|webp);base64,/, '');

    const step1Prompt = `정밀 영수증 글자 판독기(OCR)입니다. JSON이나 마크다운 코드블록을 절대 출력하지 마십시오. 오직 아래 규칙에 맞춰 출력하십시오.

[데이터 수집 원칙 (화이트리스트)]
- 영수증에서 오직 가계지출 분석에 필요한 '날짜, 상호명, 주소, 품목명, 품목코드, 단가, 수량, 할인, 결제총액' 데이터만 추출하십시오.
- 사업자등록번호, 대표자 성명, 매장 전화번호, 사업장 직통 연락처, 카드번호·승인번호 등 민감·결합 정보는 절대 추출하거나 출력하지 말고 완벽히 배제하십시오.

[가장 중요한 규칙 1: 전체 출력 보장]
- 긴 영수증이라도 중간에 임의로 생략하거나 멈추지 말고, 영수증에 인쇄된 모든 품목과 마지막 TOTAL 라인까지 누락 없이 100% 전부 출력하십시오.

[가장 중요한 규칙 2: 원문 100% 그대로 판독 (추측·자동완성 엄금)]
- 영수증에 인쇄된 글자가 잘려 있거나 줄임말이라도 절대 단어를 완성하거나 보충하지 말고 인쇄된 글자 그대로 출력하십시오.
- 붉은 선이나 훼손으로 인해 개별 품목 금액의 앞·뒷자리 숫자가 희미하거나 지워진 경우, 영수증 하단의 합계(TOTAL)·과세·부가세 금액과의 수학적 합산 정합성을 대조하여 실제 금액 숫자를 정확히 복원하십시오.

[출력 양식]
SHOP: 상호명[OCR] | 상호명[AI복원] | 일자(YYYY-MM-DD, 시간 제외) | 주소
ITEM: 원본제품명 | 단가곱하기수량의합 | 할인액 | 품목코드(없으면 '없음') | 최종금액
ETC: 항목명 | 부호를포함한금액
TOTAL: 영수증_최종결제총액

[항목 허용 원칙 (화이트리스트)]
1. ITEM 라인: 실제 구매한 개별 상품·서비스 내역만 기록하십시오. 개별 품목 내역이 전혀 없는 단독 카드 매출전표인 경우 ITEM 라인을 비워두십시오.
2. 상품 종속 할인 (ITEM 라인 반영): 특정 개별 품목 바로 아래에 인쇄되어 귀속되는 경우. 한 품목 아래에 2줄 이상의 할인이 연달아 붙어 있으면 모두 합산하여 해당 품목의 '할인액'에 기록하십시오.
3. ETC 라인 (엄격한 화이트리스트): 오직 품목 합계 외에 최종 결제 금액을 실제로 가감하는 ① '영수증 전체 일괄 할인(쿠폰·통신사·포인트·전체 DC 차감 등, 반드시 음수 - 표기)' 또는 ② '실제 추가 부대비용(봉투값·배달비 등, 양수 + 표기)'만 허용합니다. 공급가액, 부가세, 세액, 과세·면세 물품가액, 총매출, 받은돈, 거스름돈, 할인합계 등 단순 세무·합계 요약 수치는 절대 ETC로 출력하지 마십시오.`;

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: step1Prompt }] },
        generationConfig: {
          max_output_tokens: 65536,
          thinkingConfig: { thinkingBudget: 512 }
        },
        contents: [{
          parts: [
            { text: "영수증에 인쇄된 모든 품목과 금액을 보충이나 추측 없이 빠르고 정확하게 판독하여 정해진 양식으로 출력하십시오." },
            { inline_data: { mime_type: "image/jpeg", data: imageBase64 } }
          ]
        }]
      })
    });

    const responseText = await response.text();
    if (!response.ok) return res.status(500).json({ error: `AI 서버 통신 실패 (${response.status}): ${responseText}` });

    let parsedApiResponse;
    try { parsedApiResponse = JSON.parse(responseText); } catch (e) { return res.status(500).json({ error: 'AI 응답 파싱 실패' }); }

    const rawText = parsedApiResponse.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) return res.status(500).json({ error: 'AI 분석 결과가 비어 있습니다.' });

    const resultData = {
      activeModel: TARGET_MODEL,
      shopOcr: '정보없음',
      shopName: '정보없음',
      shopConfidence: 'none',
      date: '미확인',
      address: '정보없음',
      overallElements: [],
      products: [],
      receiptTotal: 0
    };

    const cleanStr = (str) => (str ? str.replace(/^["']|["']$/g, '').trim() : '');
    const cleanNum = (str, fallback = '0') => (str ? (str.replace(/[^0-9]/g, '') || fallback) : fallback);

    const isAllowedEtcItem = (name, rawAmtStr) => {
      const normalized = name.replace(/\s+/g, '');
      const isDiscount = rawAmtStr.includes('-') || /할인|DC|차감|쿠폰|포인트|마일리지|에누리/i.test(normalized);
      const isExtraCharge = /봉투|배달|배송|포장|수수료|보증금/i.test(normalized);
      return isDiscount || isExtraCharge;
    };

    for (const line of rawText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('SHOP:')) {
        const parts = trimmed.substring(5).split('|').map(cleanStr);
        const rawShopOcr = parts[0] || '정보없음';
        const isOcrValid = !(rawShopOcr.includes('미확인') || rawShopOcr.includes('정보없음') || rawShopOcr.length < 2);
        resultData.shopOcr = isOcrValid ? rawShopOcr : '정보없음';
        if (!isOcrValid && parts[1] && !parts[1].includes('정보없음') && parts[1].length >= 2) {
          resultData.shopName = parts[1];
          resultData.shopConfidence = 'estimated';
        } else {
          resultData.shopName = isOcrValid ? rawShopOcr : '정보없음';
          resultData.shopConfidence = isOcrValid ? 'official' : 'none';
        }
        resultData.date = parts[2] || '미확인';
        resultData.address = parts[3] || '정보없음';
      } else if (trimmed.startsWith('ITEM:')) {
        const parts = trimmed.substring(5).split('|').map(cleanStr);
        if (parts[0]) {
          const totalPrice = cleanNum(parts[1], '0');
          const discount = cleanNum(parts[2], '0');
          const productCode = (parts[3] && parts[3] !== '없음') ? parts[3] : '';
          const finalPrice = cleanNum(parts[4], totalPrice);
          resultData.products.push({
            productOcr: parts[0],
            productAi: parts[0],
            productSpec: '',
            productCode,
            totalPrice,
            discount,
            finalPrice,
            referenceUrl: ''
          });
        }
      } else if (trimmed.startsWith('TOTAL:')) {
        resultData.receiptTotal = Number(cleanNum(trimmed.substring(6), '0'));
      } else if (trimmed.startsWith('ETC:')) {
        const parts = trimmed.substring(4).split('|').map(cleanStr);
        const name = parts[0].replace(/^[*\s]+/, '') || '전체 일괄 할인';
        const rawAmt = parts[1] || '0';
        const amt = Number(cleanNum(rawAmt, '0'));
        if (amt > 0 && isAllowedEtcItem(name, rawAmt)) {
          const isMinus = rawAmt.includes('-') || /할인|DC|차감|쿠폰|포인트|마일리지|에누리/i.test(name.replace(/\s+/g, ''));
          resultData.overallElements.push({ name, amount: isMinus ? `-${amt}` : String(amt) });
        }
      }
    }

    if (resultData.products.length === 0 && resultData.receiptTotal > 0) {
      const fallbackTitle = (resultData.shopName && resultData.shopName !== '정보없음')
        ? `${resultData.shopName} (일괄 결제)`
        : '카드 매출전표 일괄 결제';
      resultData.products.push({
        productOcr: fallbackTitle,
        productAi: fallbackTitle,
        productSpec: '',
        productCode: '',
        totalPrice: String(resultData.receiptTotal),
        discount: '0',
        finalPrice: String(resultData.receiptTotal),
        referenceUrl: ''
      });
    }

    const sumProductsFinal = resultData.products.reduce((acc, p) => acc + Number(p.finalPrice), 0);
    const sumOverallEtc = resultData.overallElements.reduce((acc, el) => acc + Number(el.amount), 0);
    const calculatedTotal = sumProductsFinal + sumOverallEtc;

    if (resultData.receiptTotal > 0) {
      const discrepancy = resultData.receiptTotal - calculatedTotal;
      if (discrepancy !== 0) {
        resultData.overallElements.push({ name: "오류 보정액", amount: String(discrepancy) });
      }
    }

    return res.status(200).json(resultData);
  } catch (error) {
    return res.status(500).json({ error: error.message || '서버 내부 오류가 발생했습니다.' });
  }
}
