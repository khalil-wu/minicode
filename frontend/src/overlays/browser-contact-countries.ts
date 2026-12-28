import type { BrowserContact } from "../desktop/runtime";
import type { Locale, Translate, TranslationKey } from "../i18n";

export interface ContactCountryOption {
  countryCode: string;
  name: string;
  disabled: boolean;
}

export type ContactFormFieldKey = Exclude<keyof Omit<BrowserContact, "id">, "country">;

export interface ContactAddressFieldDescriptor {
  field: ContactFormFieldKey;
  labelKey: TranslationKey;
}

export interface ContactAddressFormat {
  countryCode: string;
  fields: ContactAddressFieldDescriptor[];
}

export const ISO_COUNTRY_CODES = [
  "AF", "AX", "AL", "DZ", "AS", "AD", "AO", "AI", "AQ", "AG", "AR", "AM", "AW", "AU", "AT", "AZ",
  "BS", "BH", "BD", "BB", "BY", "BE", "BZ", "BJ", "BM", "BT", "BO", "BQ", "BA", "BW", "BV", "BR",
  "IO", "BN", "BG", "BF", "BI", "CV", "KH", "CM", "CA", "KY", "CF", "TD", "CL", "CN", "CX", "CC",
  "CO", "KM", "CG", "CD", "CK", "CR", "CI", "HR", "CU", "CW", "CY", "CZ", "DK", "DJ", "DM", "DO",
  "EC", "EG", "SV", "GQ", "ER", "EE", "SZ", "ET", "FK", "FO", "FJ", "FI", "FR", "GF", "PF", "TF",
  "GA", "GM", "GE", "DE", "GH", "GI", "GR", "GL", "GD", "GP", "GU", "GT", "GG", "GN", "GW", "GY",
  "HT", "HM", "VA", "HN", "HK", "HU", "IS", "IN", "ID", "IR", "IQ", "IE", "IM", "IL", "IT", "JM",
  "JP", "JE", "JO", "KZ", "KE", "KI", "KP", "KR", "KW", "KG", "LA", "LV", "LB", "LS", "LR", "LY",
  "LI", "LT", "LU", "MO", "MG", "MW", "MY", "MV", "ML", "MT", "MH", "MQ", "MR", "MU", "YT", "MX",
  "FM", "MD", "MC", "MN", "ME", "MS", "MA", "MZ", "MM", "NA", "NR", "NP", "NL", "NC", "NZ", "NI",
  "NE", "NG", "NU", "NF", "MK", "MP", "NO", "OM", "PK", "PW", "PS", "PA", "PG", "PY", "PE", "PH",
  "PN", "PL", "PT", "PR", "QA", "RE", "RO", "RU", "RW", "BL", "SH", "KN", "LC", "MF", "PM", "VC",
  "WS", "SM", "ST", "SA", "SN", "RS", "SC", "SL", "SG", "SX", "SK", "SI", "SB", "SO", "ZA", "GS",
  "SS", "ES", "LK", "SD", "SR", "SJ", "SE", "CH", "SY", "TW", "TJ", "TZ", "TH", "TL", "TG", "TK",
  "TO", "TT", "TN", "TR", "TM", "TC", "TV", "UG", "UA", "AE", "GB", "US", "UM", "UY", "UZ", "VU",
  "VE", "VN", "VG", "VI", "WF", "EH", "YE", "ZM", "ZW",
] as const;

export function getDefaultContactCountryCode(locale: Locale): string {
  return locale === "zh-CN" ? "CN" : "US";
}

function getRegionDisplayName(displayNames: Intl.DisplayNames | null, code: string): string {
  if (!displayNames) return code;
  try {
    return displayNames.of(code) || code;
  } catch {
    return code;
  }
}

export function getContactCountryOptions(locale: Locale, preservedValue = ""): ContactCountryOption[] {
  let displayNames: Intl.DisplayNames | null = null;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
      displayNames = new Intl.DisplayNames([locale], { type: "region" });
    }
  } catch {
    displayNames = null;
  }

  const defaultCode = getDefaultContactCountryCode(locale);
  const collator = new Intl.Collator(locale);
  const defaultOption: ContactCountryOption = {
    countryCode: defaultCode,
    name: getRegionDisplayName(displayNames, defaultCode),
    disabled: false,
  };

  const remainingOptions: ContactCountryOption[] = ISO_COUNTRY_CODES
    .filter(code => code !== defaultCode)
    .map(code => ({
      countryCode: code,
      name: getRegionDisplayName(displayNames, code),
      disabled: false,
    }))
    .sort((a, b) => collator.compare(a.name, b.name));

  const options: ContactCountryOption[] = [
    defaultOption,
    { countryCode: "", name: "", disabled: true },
    ...remainingOptions,
  ];

  const preserved = preservedValue.trim();
  if (preserved && !options.some(option => option.countryCode === preserved)) {
    options.push({
      countryCode: preserved,
      name: /^[A-Z]{2}$/.test(preserved) ? getRegionDisplayName(displayNames, preserved) : preserved,
      disabled: false,
    });
  }

  return options;
}

const DEFAULT_FIELDS: ContactAddressFieldDescriptor[] = [
  { field: "fullName", labelKey: "姓名" },
  { field: "organization", labelKey: "公司" },
  { field: "addressLine1", labelKey: "地址行 1" },
  { field: "addressLine2", labelKey: "地址行 2" },
  { field: "city", labelKey: "城市" },
  { field: "region", labelKey: "省/州" },
  { field: "postalCode", labelKey: "邮政编码" },
  { field: "email", labelKey: "电子邮箱" },
  { field: "phone", labelKey: "电话号码" },
];

const FORMATS_BY_COUNTRY: Record<string, ContactAddressFieldDescriptor[]> = {
  US: [
    { field: "fullName", labelKey: "姓名" },
    { field: "organization", labelKey: "公司" },
    { field: "addressLine1", labelKey: "地址行 1" },
    { field: "addressLine2", labelKey: "地址行 2" },
    { field: "city", labelKey: "城市" },
    { field: "region", labelKey: "州" },
    { field: "postalCode", labelKey: "美国邮政编码" },
    { field: "email", labelKey: "电子邮箱" },
    { field: "phone", labelKey: "电话号码" },
  ],
  CN: [
    { field: "fullName", labelKey: "姓名" },
    { field: "organization", labelKey: "公司" },
    { field: "postalCode", labelKey: "邮政编码" },
    { field: "region", labelKey: "省/自治区/直辖市" },
    { field: "city", labelKey: "城市" },
    { field: "addressLine1", labelKey: "地址行 1" },
    { field: "addressLine2", labelKey: "地址行 2" },
    { field: "email", labelKey: "电子邮箱" },
    { field: "phone", labelKey: "电话号码" },
  ],
  CA: [
    { field: "fullName", labelKey: "姓名" },
    { field: "organization", labelKey: "公司" },
    { field: "addressLine1", labelKey: "地址行 1" },
    { field: "addressLine2", labelKey: "地址行 2" },
    { field: "city", labelKey: "城市" },
    { field: "region", labelKey: "省" },
    { field: "postalCode", labelKey: "邮政编码" },
    { field: "email", labelKey: "电子邮箱" },
    { field: "phone", labelKey: "电话号码" },
  ],
  GB: [
    { field: "fullName", labelKey: "姓名" },
    { field: "organization", labelKey: "公司" },
    { field: "addressLine1", labelKey: "地址行 1" },
    { field: "addressLine2", labelKey: "地址行 2" },
    { field: "city", labelKey: "城市" },
    { field: "region", labelKey: "郡/地区" },
    { field: "postalCode", labelKey: "英澳邮政编码" },
    { field: "email", labelKey: "电子邮箱" },
    { field: "phone", labelKey: "电话号码" },
  ],
  JP: [
    { field: "fullName", labelKey: "姓名" },
    { field: "organization", labelKey: "公司" },
    { field: "postalCode", labelKey: "邮政编码" },
    { field: "region", labelKey: "都道府县" },
    { field: "city", labelKey: "城市" },
    { field: "addressLine1", labelKey: "地址行 1" },
    { field: "addressLine2", labelKey: "地址行 2" },
    { field: "email", labelKey: "电子邮箱" },
    { field: "phone", labelKey: "电话号码" },
  ],
  AU: [
    { field: "fullName", labelKey: "姓名" },
    { field: "organization", labelKey: "公司" },
    { field: "addressLine1", labelKey: "地址行 1" },
    { field: "addressLine2", labelKey: "地址行 2" },
    { field: "city", labelKey: "城市" },
    { field: "region", labelKey: "州/领地" },
    { field: "postalCode", labelKey: "英澳邮政编码" },
    { field: "email", labelKey: "电子邮箱" },
    { field: "phone", labelKey: "电话号码" },
  ],
};

export function getContactAddressFormat(countryCode: string, _t?: Translate): ContactAddressFormat {
  const normalized = countryCode.trim().toUpperCase();
  return {
    countryCode: normalized || "DEFAULT",
    fields: FORMATS_BY_COUNTRY[normalized] ?? DEFAULT_FIELDS,
  };
}
