export interface CurrencyFormatConfig {
  code: string;
  symbol: string;
  numberLocale: string;
  minorUnit?: number;
}

export function formatCurrencyMinor(
  currency: CurrencyFormatConfig,
  minorAmount: number,
): string;
