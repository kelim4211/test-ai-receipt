export const maxDuration = 30;

const TARGET_MODEL = 'gemini-3.6-flash';
const SINGLE_ITEM_TIMEOUT_MS = 12000;

const KNOWN_BRAND_OR_MAKER_REGEX =
  /(?:CJ제일제당|CJ|백설|비비고|해찬들|농심|오뚜기|삼양|동원|오리온|롯데|해태|빙그레|매일|서울우유|남양|풀무원|사조|대상|청정원|광동|코카콜라|펩시|하이트|진로|카스|켈리|테라|소소한하루|피코크|노브랜드|다이소|올리브영|나이키|NIKE|다비치)/i;

const STORE_NEEDED_REGEX = /(?:PB|자체|매장|점포|정육|청과|야채|과일|생선|반찬|도시락|김밥|빵|워크|홈피스)/i;

function splitKeywordAndSpecs(raw) {
  const preCleaned = (raw || '')
    .replace(/^\((?:G|기획|행사|증정|냉동|냉장|특가)\)\s*/gi, '')
    .replace(/\([^)]*$/g, '')
    .trim();

  if (!preCleaned) {
    return { coreKeyword: '', specClues: '' };
  }

  const clueMatches = [];
  const specRegex = /(?:\d+(?:\.\d+)?\s*(?:kg|g|ml|mL|L|l|mg|oz)\s*(?:[*xX×]\s*\d+)?|\d+(?:\.\d+)?\s*(?:개|입|봉|팩|병|캔|컵|매|롤|ea|EA|p|P)\b|[*xX×]\s*\d+|\d+\s*(?:g|ml|mL|L|l)?\s*[*xX×]$|\d+\s*m$)/gi;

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

function buildOptimizedQuery(coreKeyword, brandCtx) {
  if (!coreKeyword) return '';

  const hasProductBrand = KNOWN_BRAND_OR_MAKER_REGEX.test(coreKeyword);
  const needsStoreContext =
    STORE_NEEDED_REGEX.test(coreKeyword) ||
    coreKeyword.replace(/[^가-힣a-zA-Z0-9]/g, '').length <= 3;

  if (!hasProductBrand && needsStoreContext && brandCtx && brandCtx !== '없음' && !coreKeyword.includes(brandCtx)) {
    return `${brandCtx} ${coreKeyword}`.trim();
  }
  return coreKeyword;
}

function isGroundedInSearchResult(ocr, coreKeyword, candidateName) {
  if (!candidateName || candidateName.length < 2 || candidateName.length > 80) {
    return false;
  }
  if (candidateName === ocr) return true;

  const stripBrand = (str) =>
    str.replace(/^(?:CJ제일제당|CJ|백설|비비고|해찬들|농심|오뚜기|삼양|동원|오리온|롯데|해태|빙그레|매일|서울우유|남양|풀무원|사조|대상|청정원|광동|코카콜라|펩시|하이트|진로|카스|켈리|테라|소소한하루|피코크|노브랜드|다이소|올리브영|나이키|NIKE|다비치안경|다비치)\s*/i, '');

  const rawCoreWithoutBrand = stripBrand((coreKeyword || ocr).trim());
  const normalizedCore = (rawCoreWithoutBrand || coreKeyword || ocr)
    .replace(/[^가-힣a-zA-Z0-9]/g, '')
    .toLowerCase();

  const normalizedCandidate = candidateName
    .replace(/[^가-힣a-zA-Z0-9]/g, '')
    .toLowerCase();

  if (!normalizedCore || !normalizedCandidate) return false;
  if (normalizedCandidate.includes(normalizedCore)) return true;

  // 2글자 이하 짧은 핵심어는 접두어 일치 여부 확인
  if (normalizedCore.length <= 2) {
    return normalizedCandidate.includes(normalizedCore);
  }

  // 순서 유지 + 다중 음절(60% 이상) 커버리지 검증
  // 예: '건그릴비엔' -> 후보 '더건강한그릴비엔나' 내에 ['건', '그', '릴', '비', '엔']이 순서대로 포함되는 비율 계산
  let searchFromIdx = 0;
  let orderedCharHits = 0;

  for (let i = 0; i < normalizedCore.length; i++) {
    const ch = normalizedCore[i];
    const foundIdx = normalizedCandidate.indexOf(ch, searchFromIdx);
    if (foundIdx !== -1) {
      orderedCharHits += 1;
      searchFromIdx = foundIdx + 1;
    }
  }

  const orderedCharRatio = orderedCharHits / normalizedCore.length;

  // 2글자 바이그램(조각) 일치 개수 확인 (우연한 단음절 일치 방지)
  let bigramHits = 0;
  const totalBigrams = normalizedCore.length - 1;
  for (let i = 0; i < totalBigrams; i++) {
    const bigram = normalizedCore.slice(i, i + 2);
    if (normalizedCandidate.includes(bigram)) {
      bigramHits += 1;
    }
  }

  // 조건: 핵심 음절의 60% 이상이 순서대로 포함되고, 최소 1개 이상의 2글자 연속 음절(예: '그릴', '비엔')이 정확히 일치할 때 통과
  if (orderedCharRatio >= 0.6 && bigramHits >= 1) {
    return true;
  }

  return false;
}

async function searchSingleProduct(apiUrl, item, brandCtx) {
  const ocr = (item?.productOcr || '').trim();
  if (!ocr) return ocr;

  const { coreKeyword, specClues } = splitKeywordAndSpecs(ocr);
  const queryKw = buildOptimizedQuery(coreKeyword, brandCtx);
  const specText = specClues || '없음';
  const codeText = (item?.productCode || '').trim() || '없음';
  const priceText = item?.totalPrice ? `${item.totalPrice}원` : '미상';

  const refinePrompt = `당신은 한국 유통·쇼핑몰 정식 제품명 매칭 전문가입니다.
반드시 Google 검색 도구를 실행하여 네이버 가격비교, 11번가, SSG닷컴, 이마트몰, 브랜드 공식몰 등 국내 쇼핑몰에 실제로 존재하는 상품명을 찾으십시오.

[3~5단계 검색 및 선별 규칙]
1. (넓은 검색) Google 검색 쿼리에는 용량·수량이나 가격을 섞지 말고, 핵심검색어("${queryKw}")(필요시 품목코드 "${codeText}" 보조 활용)만을 사용해 실제 쇼핑몰 상품 후보군을 넓게 검색하십시오.
2. (규격·가격 교차 검증 선별) 검색된 여러 상품 후보 중, 분리된 검증단서(규격·수량: "${specText}", 품목코드: "${codeText}", 참고가격: "${priceText}")와 가장 잘 일치하는 실제 상품을 우선 특정하십시오. 규격(예: 280g)이나 참고가격과 현저히 어긋나는 다른 라인업 상품은 반드시 배제하십시오.
3. (줄임말·음절 및 영문 표기 복원) 영수증 POS 특성상 앞·중간·끝 음절이 생략된 줄임말(예: 'CJ 건그릴비엔' -> 'CJ 더건강한 그릴비엔나', '피코크 오징어먹물 빠' -> '피코크 오징어먹물 빠에야', '로' -> '로즈마리')이나 훼손된 영문·한글 모델명(예: 'MIDASM 워크 홈피스' -> '마이더스엠 워크 홈피스')에 대응하는 실제 쇼핑몰·공식 상품명이 규격·가격 단서와 함께 확인되면 해당 정식 상품명을 채택하십시오.
4. (순수 제품명 정제 반환) 특정된 상품명에서 [특가], 무료배송, 1+1, 최저가, 판매처 등 판촉 문구는 물론, 용량·중량·수량 표기(예: 280g, 500ml, x 2개, 2입 등)도 모두 제거하고 순수 정식 제품명 본명만 출력하십시오.
5. (안전 폴백) 검색 결과에서 규격·단서와 일치하는 실제 상품명을 찾지 못한 경우에만 원본제품명(${ocr})을 그대로 출력하십시오.
6. 설명, 번호, 따옴표, 줄바꿈 없이 오직 최종 제품명 한 줄만 출력하십시오.`;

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
          max_output_tokens: 256,
          thinkingConfig: { thinkingBudget: 0 }
        },
        contents: [{
          parts: [{
            text: `핵심검색어="${queryKw}" | 선별용검증단서(규격·수량)="${specText}" | 품목코드="${codeText}" | 참고가격="${priceText}" | 원본제품명="${ocr}"`
          }]
        }]
      })
    });

    if (!response.ok) return ocr;
    const data = await response.json();
    const rawOut = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = rawOut
      .split('\n')[0]
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/^(정식\s*제품명|제품명|결과)\s*[:：]\s*/i, '')
      .trim();

    if (!isGroundedInSearchResult(ocr, coreKeyword, cleaned)) return ocr;
    return cleaned;
  } catch (e) {
    return ocr;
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
      const resolvedName = await searchSingleProduct(apiUrl, item, (brand || '').trim());
      return res.status(200).json({ productAi: resolvedName });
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
- 영수증에 인쇄된 글자가 잘려 있거나 줄임말이라도 절대 단어를 완성하거나 보충하지 마십시오. (예: 영수증에 'CJ 건그릴비엔280g*2'로 찍혀 있으면 절대 '비엔나'로 바꾸지 말고 인쇄된 글자 그대로 'CJ 건그릴비엔280g*2' 출력)
- 붉은 선이나 훼손으로 인해 개별 품목 금액의 앞·뒷자리 숫자가 희미하거나 지워진 경우, 영수증 하단의 합계(TOTAL)·과세·부가세 금액과의 수학적 합산 정합성을 대조하여 실제 금액 숫자를 정확히 복원하십시오.

[출력 양식]
SHOP: 상호명[OCR] | 상호명[AI복원] | 일자(YYYY-MM-DD, 시간 제외) | 주소
ITEM: 원본제품명 | 단가곱하기수량의합 | 할인액 | 품목코드(없으면 '없음') | 최종금액
ETC: 항목명 | 부호를포함한금액
TOTAL: 앱산출_최종결제총액

[상호명 규칙]
1. 상호명[OCR]: 식별 가능한 경우만 표기, 없으면 '정보없음'.
2. 상호명[AI복원]: OCR이 '정보없음'일 때 고유 제품명 등을 통해 확실한 경우만 상호명 기재, 모호하면 '정보없음'.

[할인 분류 원칙]
1. 상품 종속 할인 (ITEM 라인 반영): 특정 개별 품목 바로 아래에 인쇄되어 귀속되는 경우. 한 품목 아래에 2줄 이상의 할인(예: All 20% off, Item Discount 10%)이 연달아 붙어 있으면 모두 합산하여 해당 품목의 '할인액'에 기록하십시오.
2. 거래/결제 종속 할인 (ETC 라인): 통신사, 제휴, 쿠폰 등 전체 구매조건 차감.`;

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: step1Prompt }] },
        generationConfig: {
          max_output_tokens: 65536,
          thinkingConfig: { thinkingBudget: 1024 }
        },
        contents: [{
          parts: [
            { text: "영수증에 인쇄된 모든 품목과 금액을 보충이나 추측 없이 판독하되, 훼손된 금액 숫자와 다중 품목 할인은 합계 정합성에 맞춰 정확히 산출하여 출력하십시오." },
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
    const excludedRegex = /과세|부가세|세액|면세|총매출|받은돈|받을금액|거스름|결제금액|합계금액|카드결제|할인합계|총할인|할인총액|할인액합계|상품금액/i;
    const isExcluded = (name) => excludedRegex.test(name.replace(/\s+/g, ''));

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
        if (parts[0] && !isExcluded(parts[0])) {
          const totalPrice = cleanNum(parts[1], '0');
          const discount = cleanNum(parts[2], '0');
          const productCode = (parts[3] && parts[3] !== '없음') ? parts[3] : '';
          const finalPrice = cleanNum(parts[4], totalPrice);
          resultData.products.push({
            productOcr: parts[0],
            productAi: parts[0],
            productCode,
            totalPrice,
            discount,
            finalPrice
          });
        }
      } else if (trimmed.startsWith('TOTAL:')) {
        resultData.receiptTotal = Number(cleanNum(trimmed.substring(6), '0'));
      } else if (trimmed.startsWith('ETC:')) {
        const parts = trimmed.substring(4).split('|').map(cleanStr);
        const name = parts[0].replace(/^[*\s]+/, '') || '전체 할인/추가';
        if (!isExcluded(name)) {
          const amt = Number(cleanNum(parts[1] || '0', '0'));
          if (amt > 0) {
            const isMinus = parts[1]?.includes('-') || /할인|DC|차감|쿠폰|마이너스/i.test(name);
            resultData.overallElements.push({ name, amount: isMinus ? `-${amt}` : String(amt) });
          }
        }
      }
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
