export const maxDuration = 30;

const TARGET_MODEL = 'gemini-3.6-flash';
const SINGLE_ITEM_TIMEOUT_MS = 12000;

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
  const compactLen = coreKeyword.replace(/[^가-힣a-zA-Z0-9]/g, '').length;

  if (compactLen <= 3 && brandCtx && brandCtx !== '없음' && !coreKeyword.includes(brandCtx)) {
    return `${brandCtx} ${coreKeyword}`.trim();
  }
  return coreKeyword;
}

function isGroundedInSearchResult(ocr, coreKeyword, candidateName) {
  if (!candidateName || candidateName.length < 2 || candidateName.length > 80) {
    return false;
  }
  if (candidateName === ocr) return true;

  const baseText = (coreKeyword || ocr).trim();
  const tokens = baseText.split(/\s+/);
  const targetCore = tokens.length > 1 ? tokens.slice(1).join('') : baseText;

  const normalizedCore = targetCore.replace(/[^가-힣a-zA-Z0-9]/g, '').toLowerCase();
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

  return (orderedCharHits / normalizedCore.length) >= 0.6 && bigramHits >= 1;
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
반드시 Google 검색 도구를 실행하여 국내 쇼핑몰 및 브랜드 공식몰에 실제로 존재하는 정식 상품명을 찾으십시오.

[검색 및 정제 원칙]
1. (넓은 검색) 핵심검색어("${queryKw}")(필요시 품목코드 "${codeText}" 보조 활용)를 사용해 실제 판매 상품 후보군을 넓게 검색하십시오.
2. (단서 교차 검증) 검증단서(규격·수량: "${specText}", 품목코드: "${codeText}", 참고가격: "${priceText}")를 활용해 후보를 선별하십시오. 단, 검증단서(규격·수량)가 "없음"인 경우에는 검색 상품에 중량·용량(예: 200g)이 붙어 있더라도 배제하지 말고, 브랜드·앞부분 명칭이 일치하는 실제 상품의 뒷음절을 완성하십시오.
3. (줄임말·절단 음절 복원) POS 영수증 인쇄 너비 제한으로 끝 음절이 잘렸거나(예: '소소한하루 무농약 콩' -> '소소한하루 무농약 콩나물') 앞·중간 음절이 축약된 경우, 검색 결과에서 브랜드와 문맥이 일치하는 실제 상품명이 확인되면 온전한 정식 명칭으로 복원하십시오.
4. (순수 제품명 정제 - 임의 삭제 금지) 특정된 상품명에서 오직 [특가], 무료배송, 1+1, 판매처 같은 판촉 문구와 **숫자+단위 표기(예: 125g, 500ml, x2, 3개입)**만 정확히 걷어내십시오. 숫자가 붙지 않은 한글 단어(예: 컵, 바, 콘 등)는 제품 고유명칭의 일부이므로 단 한 글자도 빼거나 고치지 말고 검색된 상품명 그대로 출력하십시오.
5. (안전 폴백) 검색 결과에서 일치하는 실제 상품명을 전혀 찾지 못한 경우에만 원본제품명(${ocr})을 그대로 출력하십시오.
6. 설명, 번호, 따옴표, 줄바꿈 없이 최종 제품명 한 줄만 출력하십시오.`;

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
            text: `핵심검색어="${queryKw}" | 검증단서(규격·수량)="${specText}" | 품목코드="${codeText}" | 참고가격="${priceText}" | 원본제품명="${ocr}"`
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
          thinkingConfig: { thinkingBudget: 1024 }
        },
        contents: [{
          parts: [
            { text: "영수증에 인쇄된 모든 품목과 금액을 보충이나 추측 없이 판독하되, 화이트리스트 원칙에 따라 실제 거래 가감 항목만 추출하고 합계 정합성에 맞춰 산출하여 출력하십시오." },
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

    // 화이트리스트 허용 판별: 실제 거래 일괄 할인(음수) 또는 명시적 추가 부대비용만 허용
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
        const name = parts[0].replace(/^[*\s]+/, '') || '전체 일괄 할인';
        const rawAmt = parts[1] || '0';
        const amt = Number(cleanNum(rawAmt, '0'));
        if (amt > 0 && isAllowedEtcItem(name, rawAmt)) {
          const isMinus = rawAmt.includes('-') || /할인|DC|차감|쿠폰|포인트|마일리지|에누리/i.test(name.replace(/\s+/g, ''));
          resultData.overallElements.push({ name, amount: isMinus ? `-${amt}` : String(amt) });
        }
      }
    }

    // 개별 품목 내역이 없는 단독 카드 매출전표 보완: 최종 결제 금액을 대표 품목 1건으로 설정
    if (resultData.products.length === 0 && resultData.receiptTotal > 0) {
      const fallbackTitle = (resultData.shopName && resultData.shopName !== '정보없음')
        ? `${resultData.shopName} (일괄 결제)`
        : '카드 매출전표 일괄 결제';
      resultData.products.push({
        productOcr: fallbackTitle,
        productAi: fallbackTitle,
        productCode: '',
        totalPrice: String(resultData.receiptTotal),
        discount: '0',
        finalPrice: String(resultData.receiptTotal)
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
