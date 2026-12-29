import { format } from "date-fns";

export function formatCurrency(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value);
}

export function formatPercent(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value / 100);
}

export function formatDateTime(dateString: string): string {
  try {
    return format(new Date(dateString), "MMM dd, HH:mm:ss");
  } catch (e) {
    return dateString;
  }
}

/**
 * A USDC amount at its full 6 decimals. Rounded DOWN, because this is shown
 * as something the operator can withdraw: rounding up would offer an amount
 * the server then refuses.
 */
export function formatUsdcDown(value: number): string {
  return (Math.floor(value * 1e6 + 1e-6) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });
}
