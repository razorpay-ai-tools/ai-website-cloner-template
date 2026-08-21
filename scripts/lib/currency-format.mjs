/**
 * Format the mirror's historical 1/100-major-unit amount while preserving the
 * measured symbol and the locale's native currency placement/separators.
 */
export function formatCurrencyMinor(currency, minorAmount) {
  const parsedMinor = Number(minorAmount);
  const minorUnit = [0, 2, 3].includes(Number(currency.minorUnit)) ? Number(currency.minorUnit) : 2;
  const amount = Number.isFinite(parsedMinor) ? parsedMinor / (10 ** minorUnit) : 0;
  try {
    const parts = new Intl.NumberFormat(currency.numberLocale, {
      style: "currency",
      currency: currency.code,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      maximumFractionDigits: 2,
    }).formatToParts(amount);
    return parts.map((part) => part.type === "currency" ? currency.symbol : part.value).join("");
  } catch {
    const safeAmount = Math.round(amount);
    return `${currency.symbol}${safeAmount.toLocaleString("en-IN")}`;
  }
}
