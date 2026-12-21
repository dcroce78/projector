// Built-in categories for well-known merchants that Plaid often leaves as OTHER.
// Matched against the normalized merchant key (lowercase, no digits/symbols; see merchantKey).
// Only applied when Plaid's own category is OTHER or missing; a category you set in the app wins.
// Add chains and online services here (never local or personal businesses).
export const BUILTIN_MERCHANTS: [RegExp, string][] = [
  // Shopping
  [/^(ebay|amazon|amzn|walmart com|target com|etsy|alipay|aliexpress|temu|shein)\b/, 'GENERAL_MERCHANDISE'],
  [/^(nike|nikepos|macys|fanatics|uline|micro center|cycle gear|best buy|home goods|tj maxx|marshalls|kohls)\b/, 'GENERAL_MERCHANDISE'],
  [/^(blade hq|all clad|sp babylist|sp figs|blowoutcard|dave & adam's|restaurant depot|restaurant store|pmusa)\b/, 'GENERAL_MERCHANDISE'],
  // Groceries and restaurants
  [/^(acme|shoprite|redner s|giant|weis|aldi|lidl|wegmans|safeway|kroger|publix|trader joe's|whole foods)\b/, 'FOOD_AND_DRINK'],
  [/^(tst|mcdonald s|bartaco|grotto pizza|maple street biscuit|starbucks|dunkin|chick fil a|chipotle|wendy's|taco bell|panera)\b/, 'FOOD_AND_DRINK'],
  // Gas, tolls, cars
  [/^(royal farms|dash in|centre road dash|bp|buc ee's|wawa|sheetz|shell|exxon|sunoco|speedway|7 eleven)\b/, 'TRANSPORTATION'],
  [/^(e ?zpass|ezpass|uber|lyft)\b/, 'TRANSPORTATION'],
  // Phone, internet
  [/^(verizon|visible|t mobile|at&t|comcast|xfinity|spectrum|mint mobile)\b/, 'RENT_AND_UTILITIES'],
  // Streaming and memberships
  [/^(patreon|youtube|google youtube|netflix|spotify|hulu|disney plus|max com|apple com bill)\b/, 'ENTERTAINMENT'],
  [/^(peloton|planet fitness)\b/, 'PERSONAL_CARE'],
  // Software, AI, data, web services
  [/^(openai|chatgpt|claude ai|anthropic|openrouter|ideogram|digitalocean|github|aws|google cloud|cloudflare)\b/, 'GENERAL_SERVICES'],
  [/^(facebk|facebook|meta pay)\b/, 'GENERAL_SERVICES'],
  [/^(sec api|scanz|quotemedia|financialmodelingprep|eoddata|tiingo|warrior trading|whop|floxy|usenetblock|cardladder|soldcomps)\b/, 'GENERAL_SERVICES'],
  [/^(www psacard|simplisafe|minute key|wmt plus|walmart plus|federal express|fedex|ups store|usps)\b/, 'GENERAL_SERVICES'],
  // Mortgage escrow paying an insurance bill
  [/^insurance premium disbursement\b/, 'GENERAL_SERVICES'],
];

export function builtinCategory(key: string): string | null {
  for (const [re, cat] of BUILTIN_MERCHANTS) if (re.test(key)) return cat;
  return null;
}
