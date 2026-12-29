import { HttpError } from "./model";

// 場所の候補。OpenStreetMap のデータを検索する Photon（komoot が無料で公開。API キー不要）を使う
const PHOTON = "https://photon.komoot.io/api/";

export interface PlaceSuggestion {
  name: string; // 施設名（住所の候補なら住所）
  detail: string; // 住所
}

interface PhotonProps {
  name?: string;
  countrycode?: string;
  country?: string;
  state?: string;
  county?: string;
  city?: string;
  district?: string;
  locality?: string;
  street?: string;
  housenumber?: string;
}

// 日本の住所は「都道府県 市区町村 町名 番地」の順につなげる。海外は「市, 州, 国」
function address(p: PhotonProps): string {
  // 日本の番地は street に「丁目の後の番」、housenumber に「号」が入る（例 3 と 61 → 3-61）
  const number = p.street && /^\d+$/.test(p.street)
    ? [p.housenumber ? `${p.street}-${p.housenumber}` : p.street]
    : [p.street, p.housenumber];
  const parts = p.countrycode === "JP"
    ? [p.state, p.county, p.city, p.district, p.locality, ...number]
    : [p.city ?? p.county, p.state, p.country];
  const seen = new Set<string>();
  const list = parts.filter((s): s is string => Boolean(s) && !seen.has(s!) && Boolean(seen.add(s!)));
  return list.join(p.countrycode === "JP" ? "" : ", ");
}

export async function searchPlaces(q: string): Promise<PlaceSuggestion[]> {
  const params = new URLSearchParams({ q, limit: "6" });
  const res = await fetch(`${PHOTON}?${params}`, {
    headers: { "User-Agent": "futari-no-yotei/1.0 (private family calendar)" },
  });
  if (!res.ok) {
    console.warn("Photon", res.status, await res.text().catch(() => ""));
    throw new HttpError(502, "場所を検索できませんでした");
  }
  const data = (await res.json()) as { features?: { properties?: PhotonProps }[] };
  const found: PlaceSuggestion[] = [];
  for (const f of data.features ?? []) {
    const p = f.properties ?? {};
    const detail = address(p);
    const name = p.name || detail;
    if (!name) continue;
    const item = { name, detail: detail === name ? "" : detail };
    // 同じ名前・住所の候補は 1 つにまとめる
    if (!found.some((x) => x.name === item.name && x.detail === item.detail)) found.push(item);
  }
  return found;
}
